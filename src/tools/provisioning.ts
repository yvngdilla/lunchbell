import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type LinkQueueRow,
  type RestaurantRow,
  effectiveBudgetCents,
  formatMoney,
  getMealConfig,
  getPlatformCaps,
  getSetting,
  getTimezone,
  newId,
  parseTags,
  setSetting,
} from "../db.js";
import { formatDateHuman, formatTime12h, nowIso, todayLocal } from "../dates.js";
import { buildPlan, getLiveLink, horizonDays, insertLink } from "../queue.js";
import { IsoDateSchema, MealSchema, fail, guard, ok, type ToolContext } from "./common.js";

/** Shape of the URL we expect back from each platform's share button. */
const URL_PATTERNS: Record<string, RegExp> = {
  doordash: /^https:\/\/(www\.)?doordash\.com\/.+/i,
  ubereats: /^https:\/\/(www\.)?ubereats\.com\/.+/i,
};

function checklistFor(
  platform: string,
  restaurantName: string,
  date: string,
  budgetCents: number,
  cutoff: string,
  budgetMutable: boolean,
): string[] {
  return [
    `Open the store page for ${restaurantName} in the logged-in browser.`,
    `Confirm the store accepts scheduled orders for ${formatDateHuman(date)}. If not, call lunchbell_report_provisioning_issue and use the replacement pick it returns.`,
    `Start a group order and choose "schedule for later" → ${date}, delivery shortly after ${formatTime12h(cutoff)}.`,
    `Set the per-person spending limit to exactly ${formatMoney(budgetCents)}. ${budgetMutable ? "Verify before confirming." : `${platform} budgets CANNOT be edited after the order is created — verify before confirming.`}`,
    "Copy the shareable group order link.",
    `Call lunchbell_record_link with target_date=${date}, the URL, and the budget you actually set.`,
    "Do NOT invite anyone from inside the platform — Slack is the distribution channel.",
  ];
}

export function registerProvisioningTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    "lunchbell_get_provisioning_plan",
    {
      title: "Get provisioning plan",
      description:
        "The work list for a provisioning session: which restaurant to create a group order at, " +
        "on which day, at which budget, with a per-day checklist. Only returns days that still " +
        "need a link, within the platform's 4-day pre-order window. Call this first, then work " +
        "each entry and file the result with lunchbell_record_link.",
      inputSchema: {
        meal: MealSchema.optional(),
        days: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe("How many business days to plan. Capped at 4 by the pre-order window."),
      },
      outputSchema: {
        ok: z.boolean(),
        meal: z.string(),
        generated_at: z.string(),
        timezone: z.string(),
        entries: z.array(
          z.object({
            target_date: z.string(),
            date_human: z.string(),
            restaurant_id: z.string(),
            restaurant_name: z.string(),
            platform: z.string(),
            store_url: z.string(),
            budget_cents: z.number(),
            budget_display: z.string(),
            cuisine_tags: z.array(z.string()),
            notes: z.string().nullable(),
            delivery_window_local: z.string(),
            pick_reason: z.string(),
            checklist: z.array(z.string()),
          }),
        ),
        already_covered: z.array(
          z.object({ target_date: z.string(), restaurant_name: z.string().nullable() }),
        ),
        unfillable: z.array(z.object({ target_date: z.string(), reason: z.string() })),
        summary: z.string(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const tz = getTimezone(ctx.db);
      const horizon = Math.min(args.days ?? horizonDays(ctx.db), horizonDays(ctx.db));
      const cfg = getMealConfig(ctx.db, meal);
      const plan = buildPlan(ctx.db, meal, horizon);

      const entries = plan
        .filter((p) => p.state === "planned" && p.restaurantId)
        .map((p) => {
          const r = ctx.db
            .prepare("SELECT * FROM restaurant WHERE id = ?")
            .get(p.restaurantId!) as RestaurantRow;
          const budget = effectiveBudgetCents(r, cfg);
          return {
            target_date: p.date,
            date_human: formatDateHuman(p.date),
            restaurant_id: r.id,
            restaurant_name: r.name,
            platform: r.platform,
            store_url: r.store_url,
            budget_cents: budget,
            budget_display: formatMoney(budget),
            cuisine_tags: parseTags(r),
            notes: r.notes,
            delivery_window_local: `${formatTime12h(cfg.cutoff_time_local)}–${formatTime12h(
              bumpHour(cfg.cutoff_time_local),
            )}`,
            pick_reason: p.reason,
            checklist: checklistFor(
              r.platform,
              r.name,
              p.date,
              budget,
              cfg.cutoff_time_local,
              getPlatformCaps(ctx.db, r.platform).budget_mutable === 1,
            ),
          };
        });

      const covered = plan
        .filter((p) => p.state === "queued")
        .map((p) => ({ target_date: p.date, restaurant_name: p.restaurantName }));
      const unfillable = plan
        .filter((p) => p.state === "unfillable")
        .map((p) => ({ target_date: p.date, reason: p.reason }));

      const summary =
        entries.length === 0
          ? `Nothing to provision — the next ${horizon} business day(s) already have links.`
          : `${entries.length} group order(s) to create: ${entries
              .map((e) => `${e.target_date} ${e.restaurant_name} (${e.budget_display})`)
              .join(", ")}.`;

      return ok(summary, {
        ok: true,
        meal,
        generated_at: nowIso(),
        timezone: tz,
        entries,
        already_covered: covered,
        unfillable,
        summary,
      });
    }),
  );

  server.registerTool(
    "lunchbell_record_link",
    {
      title: "Record a created group-order link",
      description:
        "File a group-order link you just created against its day. Validates the URL shape and " +
        "checks the budget you actually set against the plan — a mismatch is a hard error because " +
        "DoorDash budgets cannot be edited after creation.",
      inputSchema: {
        target_date: IsoDateSchema,
        restaurant_id_or_name: z.string().describe("The restaurant the order was created at."),
        group_order_url: z.string().url().describe("The shareable group order link."),
        budget_cents: z
          .number()
          .int()
          .positive()
          .describe("The per-person budget ACTUALLY set on the order, in cents."),
        meal: MealSchema.optional(),
        confirm_budget_change: z
          .boolean()
          .optional()
          .describe("Set true to accept a budget that differs from the plan."),
      },
      outputSchema: {
        ok: z.boolean(),
        link: z.object({
          id: z.string(),
          target_date: z.string(),
          restaurant_id: z.string(),
          restaurant_name: z.string(),
          budget_cents: z.number(),
          budget_display: z.string(),
          status: z.string(),
        }),
        note: z.string().nullable(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const tz = getTimezone(ctx.db);
      const today = todayLocal(tz);

      const r = resolveRestaurant(ctx, args.restaurant_id_or_name);
      if (!r) {
        return fail(
          `No restaurant matches "${args.restaurant_id_or_name}". Call lunchbell_list_restaurants to see valid ids and names.`,
        );
      }

      if (args.target_date < today) {
        return fail(
          `target_date ${args.target_date} is in the past (today is ${today}). Record links for today or a future day.`,
        );
      }

      const pattern = URL_PATTERNS[r.platform];
      if (pattern && !pattern.test(args.group_order_url)) {
        return fail(
          `"${args.group_order_url}" doesn't look like a ${r.platform} link. Expected a ${r.platform}.com URL — check you copied the group order share link and not the store page.`,
        );
      }

      const existing = getLiveLink(ctx.db, meal, args.target_date);
      if (existing) {
        const name =
          (ctx.db.prepare("SELECT name FROM restaurant WHERE id = ?").get(existing.restaurant_id) as
            | { name: string }
            | undefined)?.name ?? existing.restaurant_id;
        return fail(
          `${args.target_date} already has a ${existing.status} ${meal} link for ${name}. Cancel it with lunchbell_cancel_link (id: ${existing.id}) before filing a replacement.`,
          { existing_link_id: existing.id },
        );
      }

      const cfg = getMealConfig(ctx.db, meal);
      const planned = effectiveBudgetCents(r, cfg);
      let note: string | null = null;
      if (args.budget_cents !== planned) {
        const caps = getPlatformCaps(ctx.db, r.platform);
        if (caps.budget_mutable === 1) {
          // Fixable later on this platform — flag it, don't block the filing.
          note = `Budget set (${formatMoney(args.budget_cents)}) differs from the plan (${formatMoney(planned)}). ${r.platform} allows editing budgets after creation — fix it in the browser, or leave it and the Slack post will advertise ${formatMoney(args.budget_cents)}.`;
        } else if (!args.confirm_budget_change) {
          return fail(
            `Budget on the created order (${formatMoney(args.budget_cents)}) ≠ planned (${formatMoney(planned)}). ` +
              `${r.platform} budgets cannot be edited after creation — cancel the group order in the browser and recreate it with ${formatMoney(planned)}, ` +
              `or call lunchbell_record_link again with confirm_budget_change=true to accept ${formatMoney(args.budget_cents)}.`,
            { planned_budget_cents: planned, submitted_budget_cents: args.budget_cents },
          );
        } else {
          note = `Accepted a budget of ${formatMoney(args.budget_cents)} against a plan of ${formatMoney(planned)}. The Slack post will advertise ${formatMoney(args.budget_cents)}.`;
        }
      }

      const link = insertLink(ctx.db, {
        restaurantId: r.id,
        meal,
        targetDate: args.target_date,
        url: args.group_order_url,
        budgetCents: args.budget_cents,
      });

      return ok(
        `Queued ${r.name} for ${args.target_date} at ${formatMoney(args.budget_cents)}/person.${
          note ? ` ${note}` : ""
        }`,
        {
          ok: true,
          link: {
            id: link.id,
            target_date: link.target_date,
            restaurant_id: r.id,
            restaurant_name: r.name,
            budget_cents: link.budget_cents,
            budget_display: formatMoney(link.budget_cents),
            status: link.status,
          },
          note,
        },
      );
    }),
  );

  server.registerTool(
    "lunchbell_report_provisioning_issue",
    {
      title: "Report a provisioning issue",
      description:
        "Report that a planned day couldn't be provisioned (store closed, item unavailable, " +
        "logged out). Returns the next rotation candidate for that day so the session can continue. " +
        "For a closed-that-day store, pass deactivate=false; for one that's gone, pass deactivate=true.",
      inputSchema: {
        target_date: IsoDateSchema,
        restaurant_id_or_name: z.string().describe("The restaurant that failed."),
        issue: z
          .enum(["store_closed", "item_unavailable", "logged_out", "budget_rejected", "other"])
          .describe("What went wrong."),
        details: z.string().optional(),
        meal: MealSchema.optional(),
        deactivate: z
          .boolean()
          .optional()
          .describe("Remove the restaurant from rotation entirely (default false)."),
      },
      outputSchema: {
        ok: z.boolean(),
        issue_recorded: z.string(),
        replacement: z
          .object({
            target_date: z.string(),
            restaurant_id: z.string(),
            restaurant_name: z.string(),
            platform: z.string(),
            store_url: z.string(),
            budget_cents: z.number(),
            budget_display: z.string(),
            checklist: z.array(z.string()),
          })
          .nullable(),
        guidance: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const r = resolveRestaurant(ctx, args.restaurant_id_or_name);
      if (!r) return fail(`No restaurant matches "${args.restaurant_id_or_name}".`);

      // A logged-out session isn't the restaurant's fault — no replacement helps.
      if (args.issue === "logged_out") {
        return ok(
          "Recorded a logged-out session. Log in to the delivery platform in the browser, then call lunchbell_get_provisioning_plan again to resume.",
          {
            ok: true,
            issue_recorded: `${args.issue} on ${args.target_date}`,
            replacement: null,
            guidance:
              "Log into the platform in the admin's browser, then re-run lunchbell_get_provisioning_plan. No rotation change was made.",
          },
        );
      }

      ctx.db
        .prepare(
          `INSERT INTO order_history
             (id, date, meal, restaurant_id, link_id, slack_ts, reminder_scheduled_id, outcome, actor, created_at)
           VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          newId("hist"),
          args.target_date,
          meal,
          r.id,
          `provisioning_issue:${args.issue}${args.details ? ` — ${args.details}` : ""}`,
          ctx.actor,
          nowIso(),
        );

      if (args.deactivate) {
        ctx.db.prepare("UPDATE restaurant SET active = 0 WHERE id = ?").run(r.id);
      } else {
        // Bump last_ordered so the no-repeat window steers the replanner away
        // from this restaurant for now, without permanently removing it.
        ctx.db
          .prepare("UPDATE restaurant SET last_ordered_date = ? WHERE id = ?")
          .run(args.target_date, r.id);
      }

      const replacement = replacementFor(ctx, meal, args.target_date, r.id);
      const guidance = replacement
        ? `Create the group order at ${replacement.restaurant_name} instead, then call lunchbell_record_link for ${args.target_date}.`
        : `No replacement available for ${args.target_date} — add another restaurant with lunchbell_add_restaurant, or leave the day unprovisioned and post manually.`;

      return ok(
        `Recorded ${args.issue} for ${r.name} on ${args.target_date}.${
          args.deactivate ? " Restaurant deactivated." : ""
        } ${guidance}`,
        {
          ok: true,
          issue_recorded: `${args.issue} on ${args.target_date}`,
          replacement,
          guidance,
        },
      );
    }),
  );

  server.registerTool(
    "lunchbell_reroll_pick",
    {
      title: "Reroll a day's pick",
      description:
        "Replan a specific day — 'not Thai again'. If the day already has a queued link, this " +
        "does NOT cancel it (cancel with lunchbell_cancel_link first); it only changes what an " +
        "unprovisioned day will be. Optionally force a specific restaurant.",
      inputSchema: {
        target_date: IsoDateSchema,
        meal: MealSchema.optional(),
        force_restaurant_id_or_name: z
          .string()
          .optional()
          .describe("Pin this day to a specific restaurant instead of rerolling randomly."),
        exclude_restaurant_id_or_name: z
          .string()
          .optional()
          .describe("Reroll away from this restaurant specifically."),
      },
      outputSchema: {
        ok: z.boolean(),
        target_date: z.string(),
        previous_pick: z.string().nullable(),
        new_pick: z.string().nullable(),
        new_pick_id: z.string().nullable(),
        note: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const existing = getLiveLink(ctx.db, meal, args.target_date);
      if (existing) {
        const name =
          (ctx.db.prepare("SELECT name FROM restaurant WHERE id = ?").get(existing.restaurant_id) as
            | { name: string }
            | undefined)?.name ?? existing.restaurant_id;
        return fail(
          `${args.target_date} already has a ${existing.status} link for ${name}. A created group order can't be repointed — cancel it with lunchbell_cancel_link (id: ${existing.id}), then reroll.`,
          { existing_link_id: existing.id },
        );
      }

      const plan = buildPlan(ctx.db, meal, horizonDays(ctx.db));
      const previous = plan.find((p) => p.date === args.target_date)?.restaurantName ?? null;

      if (args.force_restaurant_id_or_name) {
        const forced = resolveRestaurant(ctx, args.force_restaurant_id_or_name);
        if (!forced) return fail(`No restaurant matches "${args.force_restaurant_id_or_name}".`);
        if (forced.active !== 1) {
          return fail(
            `${forced.name} is inactive. Reactivate it with lunchbell_update_restaurant (active=true) before pinning a day to it.`,
          );
        }
        // manual_queue is how a pin survives until provisioning consumes it.
        pinToManualQueue(ctx, forced.id);
        return ok(
          `Pinned ${args.target_date} to ${forced.name}. Rotation policy set to manual_queue so the pin holds; set it back with lunchbell_set_setting when you're done.`,
          {
            ok: true,
            target_date: args.target_date,
            previous_pick: previous,
            new_pick: forced.name,
            new_pick_id: forced.id,
            note: "Policy switched to manual_queue to honor the pin.",
          },
        );
      }

      const excludeId = args.exclude_restaurant_id_or_name
        ? resolveRestaurant(ctx, args.exclude_restaurant_id_or_name)?.id
        : plan.find((p) => p.date === args.target_date)?.restaurantId ?? undefined;

      const replacement = replacementFor(ctx, meal, args.target_date, excludeId);
      if (!replacement) {
        return fail(
          `No alternative available for ${args.target_date} — the roster has no other active restaurant. Add one with lunchbell_add_restaurant.`,
        );
      }
      pinToManualQueue(ctx, replacement.restaurant_id);
      return ok(
        `Rerolled ${args.target_date}: ${previous ?? "unassigned"} → ${replacement.restaurant_name}.`,
        {
          ok: true,
          target_date: args.target_date,
          previous_pick: previous,
          new_pick: replacement.restaurant_name,
          new_pick_id: replacement.restaurant_id,
          note: "Policy switched to manual_queue to honor the reroll.",
        },
      );
    }),
  );

  server.registerTool(
    "lunchbell_cancel_link",
    {
      title: "Cancel a queued link",
      description:
        "Invalidate a queued group-order link (restaurant closed, plans changed). This only " +
        "updates Lunch Bell — cancel the actual group order in the browser too, or it may still " +
        "fire on the platform.",
      inputSchema: {
        link_id: z.string().optional().describe("The link id. Provide this or target_date."),
        target_date: IsoDateSchema.optional().describe("Cancel the live link for this date."),
        meal: MealSchema.optional(),
        reason: z.string().optional(),
      },
      outputSchema: {
        ok: z.boolean(),
        cancelled_link_id: z.string(),
        target_date: z.string(),
        restaurant_name: z.string(),
        reminder: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      let link: LinkQueueRow | undefined;
      if (args.link_id) {
        link = ctx.db.prepare("SELECT * FROM link_queue WHERE id = ?").get(args.link_id) as
          | LinkQueueRow
          | undefined;
        if (!link) return fail(`No link with id "${args.link_id}". Check lunchbell_get_status.`);
      } else if (args.target_date) {
        link = getLiveLink(ctx.db, meal, args.target_date);
        if (!link)
          return fail(`No live ${meal} link for ${args.target_date} — nothing to cancel.`);
      } else {
        return fail("Provide either link_id or target_date.");
      }

      if (link.status === "cancelled") {
        return ok(`Link ${link.id} was already cancelled.`, {
          ok: true,
          cancelled_link_id: link.id,
          target_date: link.target_date,
          restaurant_name: nameOf(ctx, link.restaurant_id),
          reminder: "No change — it was already cancelled.",
        });
      }
      if (link.status === "posted") {
        return fail(
          `Link ${link.id} was already posted to Slack on ${link.target_date}. Use lunchbell_skip_today to cancel the day instead.`,
        );
      }

      ctx.db.prepare("UPDATE link_queue SET status = 'cancelled' WHERE id = ?").run(link.id);
      ctx.db
        .prepare(
          `INSERT INTO order_history
             (id, date, meal, restaurant_id, link_id, slack_ts, reminder_scheduled_id, outcome, actor, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          newId("hist"),
          link.target_date,
          meal,
          link.restaurant_id,
          link.id,
          `cancelled${args.reason ? `: ${args.reason}` : ""}`,
          ctx.actor,
          nowIso(),
        );

      return ok(
        `Cancelled the ${link.target_date} link for ${nameOf(ctx, link.restaurant_id)}. Cancel the group order in the browser too.`,
        {
          ok: true,
          cancelled_link_id: link.id,
          target_date: link.target_date,
          restaurant_name: nameOf(ctx, link.restaurant_id),
          reminder:
            "Lunch Bell no longer tracks this link, but the group order still exists on the platform until you cancel it there.",
        },
      );
    }),
  );
}

// ---- helpers ----------------------------------------------------------

function resolveRestaurant(ctx: ToolContext, idOrName: string): RestaurantRow | undefined {
  return (ctx.db.prepare("SELECT * FROM restaurant WHERE id = ?").get(idOrName) ??
    ctx.db.prepare("SELECT * FROM restaurant WHERE name = ? COLLATE NOCASE").get(idOrName)) as
    | RestaurantRow
    | undefined;
}

function nameOf(ctx: ToolContext, id: string): string {
  return (
    (ctx.db.prepare("SELECT name FROM restaurant WHERE id = ?").get(id) as
      | { name: string }
      | undefined)?.name ?? id
  );
}

/** Best alternative for a day, excluding one restaurant. */
function replacementFor(
  ctx: ToolContext,
  meal: "breakfast" | "lunch" | "dinner",
  date: string,
  excludeId?: string,
): {
  target_date: string;
  restaurant_id: string;
  restaurant_name: string;
  platform: string;
  store_url: string;
  budget_cents: number;
  budget_display: string;
  checklist: string[];
} | null {
  const cfg = getMealConfig(ctx.db, meal);
  const noRepeat = Number(getSetting(ctx.db, "no_repeat_days") || 0);
  const rows = ctx.db
    .prepare("SELECT * FROM restaurant WHERE active = 1 ORDER BY rowid")
    .all() as RestaurantRow[];

  const pool = rows.filter((r) => r.id !== excludeId);
  if (pool.length === 0) return null;

  // Prefer whoever is furthest past the no-repeat window; never-ordered first.
  const scored = pool
    .map((r) => ({
      r,
      staleness: r.last_ordered_date ? daysBetweenSafe(r.last_ordered_date, date) : Infinity,
    }))
    .sort((a, b) => b.staleness - a.staleness);

  const outside = scored.filter((s) => s.staleness >= noRepeat);
  const chosen = (outside.length > 0 ? outside : scored)[0].r;
  const budget = effectiveBudgetCents(chosen, cfg);

  return {
    target_date: date,
    restaurant_id: chosen.id,
    restaurant_name: chosen.name,
    platform: chosen.platform,
    store_url: chosen.store_url,
    budget_cents: budget,
    budget_display: formatMoney(budget),
    checklist: checklistFor(
      chosen.platform,
      chosen.name,
      date,
      budget,
      cfg.cutoff_time_local,
      getPlatformCaps(ctx.db, chosen.platform).budget_mutable === 1,
    ),
  };
}

function daysBetweenSafe(a: string, b: string): number {
  const toUtc = (s: string) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000);
}

/** Put a restaurant at the front of the manual queue and switch policy to honor it. */
function pinToManualQueue(ctx: ToolContext, restaurantId: string) {
  const current: string[] = JSON.parse(getSetting(ctx.db, "manual_queue") || "[]");
  setSetting(ctx.db, "manual_queue", JSON.stringify([restaurantId, ...current]));
  setSetting(ctx.db, "rotation_policy", "manual_queue");
}

/** "10:45" -> "11:45", for a one-hour delivery window. */
function bumpHour(time: string): string {
  const [hh, mm] = time.split(":").map(Number);
  return `${String(Math.min(23, hh + 1)).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}
