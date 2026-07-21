import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { postDaily, decideDaily, skipToday } from "../daily.js";
import { formatMoney, getMealConfig, getTimezone } from "../db.js";
import { formatTime12h, todayLocal } from "../dates.js";
import { queueDepth, horizonDays } from "../queue.js";
import { IsoDateSchema, MealSchema, fail, guard, ok, type ToolContext } from "./common.js";

export function registerDailyTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    "lunchbell_get_daily_post",
    {
      title: "Get today's post decision",
      description:
        "The daily driver, called by the morning scheduled task. Decides what should happen today " +
        "and returns one of: 'post' (link is ready — follow with lunchbell_post_to_slack), 'skip' " +
        "(weekend/holiday/meal disabled), 'alert_admin' (no link queued), or 'already_posted'. " +
        "Read-only and safe to call repeatedly.",
      inputSchema: {
        meal: MealSchema.optional(),
        date: IsoDateSchema.optional().describe("Defaults to today in the configured timezone."),
      },
      outputSchema: {
        ok: z.boolean(),
        action: z.enum(["post", "skip", "alert_admin", "already_posted"]),
        date: z.string(),
        meal: z.string(),
        reason: z.string(),
        next_step: z.string(),
        link: z
          .object({
            id: z.string(),
            url: z.string(),
            budget_cents: z.number(),
            budget_display: z.string(),
            restaurant_id: z.string(),
            restaurant_name: z.string(),
            cuisine_tags: z.array(z.string()),
          })
          .nullable(),
        cutoff_time_local: z.string().nullable(),
        reminder_time_local: z.string().nullable(),
        tomorrow_pick: z.string().nullable(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const d = decideDaily(ctx.db, meal, { date: args.date });

      const nextStep = {
        post: "Call lunchbell_post_to_slack to publish it and schedule the reminder.",
        skip: "Nothing to do today.",
        alert_admin:
          "Run a provisioning session (lunchbell_get_provisioning_plan) to create today's link, or post manually.",
        already_posted: "Nothing to do — today's link is already out.",
      }[d.action];

      return ok(`${d.action}: ${d.reason} ${nextStep}`, {
        ok: true,
        action: d.action,
        date: d.date,
        meal: d.meal,
        reason: d.reason,
        next_step: nextStep,
        link: d.link
          ? {
              id: d.link.id,
              url: d.link.url,
              budget_cents: d.link.budgetCents,
              budget_display: formatMoney(d.link.budgetCents),
              restaurant_id: d.link.restaurantId,
              restaurant_name: d.link.restaurantName,
              cuisine_tags: d.link.cuisineTags,
            }
          : null,
        cutoff_time_local: d.cutoffTimeLocal ?? null,
        reminder_time_local: d.reminderTimeLocal ?? null,
        tomorrow_pick: d.tomorrowPick ?? null,
      });
    }),
  );

  server.registerTool(
    "lunchbell_post_to_slack",
    {
      title: "Post today's link to Slack",
      description:
        "Publish today's group-order link and schedule the pre-cutoff reminder. Idempotent: " +
        "calling it twice on the same day posts once and returns already_posted the second time. " +
        "If Slack fails, the day is NOT marked posted, so a retry can succeed.",
      inputSchema: {
        meal: MealSchema.optional(),
        date: IsoDateSchema.optional(),
        override_message: z
          .string()
          .optional()
          .describe("Replace the Block Kit message with plain text. Rarely needed."),
      },
      outputSchema: {
        ok: z.boolean(),
        status: z.enum(["posted", "already_posted"]),
        date: z.string(),
        restaurant_name: z.string(),
        budget_display: z.string(),
        cutoff_time: z.string(),
        slack_ts: z.string().nullable(),
        reminder_scheduled_id: z.string().nullable(),
        reminder_note: z.string().nullable(),
        history_id: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const decision = decideDaily(ctx.db, meal, { date: args.date });

      if (decision.action === "skip") {
        return fail(
          `Nothing to post for ${decision.date}: ${decision.reason} If this is wrong, check the skip_dates setting or enable the meal with lunchbell_set_meal_config.`,
        );
      }
      if (decision.action === "alert_admin") {
        return fail(
          `${decision.reason} Nothing was posted. Call lunchbell_get_provisioning_plan to create a link.`,
        );
      }
      if (!ctx.adapter.isConfigured()) {
        return fail(
          "Messaging adapter is not configured. Set SLACK_BOT_TOKEN and SLACK_CHANNEL_ID (or the slack_channel setting) and restart the server.",
        );
      }

      const res = await postDaily(ctx.db, ctx.adapter, meal, {
        date: args.date,
        overrideText: args.override_message,
        actor: ctx.actor,
      });

      const summary =
        res.status === "already_posted"
          ? `Already posted for ${decision.date} — no second message sent.`
          : `Posted ${res.restaurantName} (${formatMoney(res.budgetCents)}/person, cutoff ${formatTime12h(
              res.cutoffTimeLocal,
            )}).${res.reminderNote ? ` ${res.reminderNote}` : " Reminder scheduled."}`;

      return ok(summary, {
        ok: true,
        status: res.status,
        date: decision.date,
        restaurant_name: res.restaurantName,
        budget_display: formatMoney(res.budgetCents),
        cutoff_time: formatTime12h(res.cutoffTimeLocal),
        slack_ts: res.slackTs,
        reminder_scheduled_id: res.reminderScheduledId,
        reminder_note: res.reminderNote,
        history_id: res.historyId,
      });
    }),
  );

  server.registerTool(
    "lunchbell_skip_today",
    {
      title: "Skip today",
      description:
        "Cancel today's lunch. Deletes the scheduled reminder if one exists and returns the link " +
        "to the queue when its date hasn't passed. Note: an already-posted Slack message is not " +
        "deleted — post a follow-up if people have seen it.",
      inputSchema: {
        meal: MealSchema.optional(),
        date: IsoDateSchema.optional(),
        reason: z.string().optional(),
      },
      outputSchema: {
        ok: z.boolean(),
        date: z.string(),
        cancelled_reminder: z.boolean(),
        link_returned_to_queue: z.boolean(),
        note: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const date = args.date ?? todayLocal(getTimezone(ctx.db));
      const res = await skipToday(ctx.db, ctx.adapter, meal, { date, actor: ctx.actor });
      return ok(res.note, {
        ok: true,
        date,
        cancelled_reminder: res.cancelledReminder,
        link_returned_to_queue: res.linkReturned,
        note: res.note,
      });
    }),
  );
}

export { queueDepth, horizonDays, getMealConfig };
