import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  DEFAULT_SETTINGS,
  type MealConfigRow,
  formatMoney,
  getMealConfig,
  getPlatformCaps,
  getSetting,
  getTimezone,
  listPlatformCaps,
  platformsInUse,
  setSetting,
} from "../db.js";
import { assertLocalTime, formatTime12h, subtractMinutes, todayLocal } from "../dates.js";
import { buildPlan, horizonDays, queueDepth } from "../queue.js";
import { MealSchema, PlatformSchema, fail, guard, ok, type ToolContext } from "./common.js";

const SETTABLE_KEYS = [
  "rotation_policy",
  "no_repeat_days",
  "slack_channel",
  "timezone",
  "skip_dates",
  "manual_queue",
  "provisioning_horizon_days",
  "low_queue_threshold",
  "admin_slack_user_id",
] as const;

/** Validate a setting before it lands in the DB — a bad value here breaks the morning run. */
function validateSetting(key: string, value: string): string | null {
  switch (key) {
    case "rotation_policy":
      return ["round_robin", "weighted_random", "manual_queue"].includes(value)
        ? null
        : `rotation_policy must be one of round_robin, weighted_random, manual_queue (got "${value}").`;
    case "no_repeat_days":
    case "low_queue_threshold":
      return /^\d+$/.test(value) ? null : `${key} must be a non-negative integer (got "${value}").`;
    case "provisioning_horizon_days": {
      const n = Number(value);
      // The effective horizon is further clamped at plan time by platform_caps
      // (the tightest pre-order window on the active roster); this just bounds
      // the stored preference to something sane.
      return Number.isInteger(n) && n >= 1 && n <= 14
        ? null
        : `provisioning_horizon_days must be 1–14 (got "${value}"). Note the effective horizon is capped by each platform's pre-order window — see platform_caps in lunchbell_get_status.`;
    }
    case "timezone":
      try {
        new Intl.DateTimeFormat("en-CA", { timeZone: value });
        return null;
      } catch {
        return `"${value}" is not a valid IANA timezone (e.g. America/Los_Angeles).`;
      }
    case "skip_dates":
    case "manual_queue": {
      try {
        const parsed = JSON.parse(value);
        if (!Array.isArray(parsed)) return `${key} must be a JSON array.`;
        if (key === "skip_dates") {
          const bad = parsed.find((d: unknown) => typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d));
          if (bad !== undefined) return `skip_dates entries must be YYYY-MM-DD strings (got ${JSON.stringify(bad)}).`;
        }
        return null;
      } catch {
        return `${key} must be valid JSON (an array). Got: ${value}`;
      }
    }
    default:
      return null;
  }
}

export function registerConfigTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    "lunchbell_set_meal_config",
    {
      title: "Set meal config",
      description:
        "Set the default budget, post time, cutoff, and reminder lead for a meal. " +
        "The budget here applies to restaurants without their own override. " +
        "Changing it does NOT change budgets on links already provisioned — DoorDash budgets are fixed at creation.",
      inputSchema: {
        meal: MealSchema,
        default_budget_cents: z.number().int().positive().optional(),
        post_time_local: z.string().optional().describe("HH:MM, 24-hour, in the configured timezone."),
        cutoff_time_local: z.string().optional().describe("HH:MM — when ordering closes."),
        reminder_lead_minutes: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Reminder fires this many minutes before cutoff."),
        enabled: z.boolean().optional(),
      },
      outputSchema: {
        ok: z.boolean(),
        meal_config: z.object({
          meal: z.string(),
          default_budget_cents: z.number(),
          default_budget: z.string(),
          post_time_local: z.string(),
          cutoff_time_local: z.string(),
          reminder_time_local: z.string(),
          reminder_lead_minutes: z.number(),
          enabled: z.boolean(),
        }),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const current = getMealConfig(ctx.db, meal);

      const post = args.post_time_local ?? current.post_time_local;
      const cutoff = args.cutoff_time_local ?? current.cutoff_time_local;
      try {
        assertLocalTime(post);
        assertLocalTime(cutoff);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      if (post >= cutoff) {
        return fail(
          `post_time_local (${post}) must be earlier than cutoff_time_local (${cutoff}) — otherwise the link would go out after ordering closes.`,
        );
      }

      const lead = args.reminder_lead_minutes ?? current.reminder_lead_minutes;
      if (subtractMinutes(cutoff, lead) <= post) {
        return fail(
          `A reminder lead of ${lead} min puts the reminder at ${subtractMinutes(cutoff, lead)}, at or before the ${post} post. Shorten the lead or move the post earlier.`,
        );
      }

      ctx.db
        .prepare(
          `UPDATE meal_config SET
             default_budget_cents = ?, post_time_local = ?, cutoff_time_local = ?,
             reminder_lead_minutes = ?, enabled = ?
           WHERE meal = ?`,
        )
        .run(
          args.default_budget_cents ?? current.default_budget_cents,
          post,
          cutoff,
          lead,
          args.enabled === undefined ? current.enabled : args.enabled ? 1 : 0,
          meal,
        );

      const row = getMealConfig(ctx.db, meal);
      return ok(
        `${meal}: ${formatMoney(row.default_budget_cents)}/person, posts ${formatTime12h(
          row.post_time_local,
        )}, cutoff ${formatTime12h(row.cutoff_time_local)}, reminder ${row.reminder_lead_minutes} min before. ${
          row.enabled ? "Enabled." : "Disabled."
        }`,
        { ok: true, meal_config: serializeMealConfig(row) },
      );
    }),
  );

  server.registerTool(
    "lunchbell_set_setting",
    {
      title: "Set program setting",
      description:
        `Set a program setting. Valid keys: ${SETTABLE_KEYS.join(", ")}. ` +
        "skip_dates and manual_queue take JSON arrays. Values are validated before they're stored.",
      inputSchema: {
        key: z.enum(SETTABLE_KEYS),
        value: z
          .string()
          .describe("The value as a string. JSON-encode arrays, e.g. '[\"2026-07-04\"]'."),
      },
      outputSchema: { ok: z.boolean(), key: z.string(), value: z.string(), previous: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    guard(async (args) => {
      const problem = validateSetting(args.key, args.value);
      if (problem) return fail(problem);
      const previous = getSetting(ctx.db, args.key);
      setSetting(ctx.db, args.key, args.value);
      return ok(`Set ${args.key} = ${args.value} (was: ${previous || "unset"}).`, {
        ok: true,
        key: args.key,
        value: args.value,
        previous,
      });
    }),
  );

  server.registerTool(
    "lunchbell_set_platform_caps",
    {
      title: "Set platform capabilities",
      description:
        "Record what a delivery platform actually allows (pre-order window, budget mutability), " +
        "typically after a Phase 0 validation run. These facts clamp the planning horizon and " +
        "drive budget-mismatch handling — mark verified=true once empirically confirmed.",
      inputSchema: {
        platform: PlatformSchema,
        max_preorder_days: z
          .number()
          .int()
          .min(1)
          .max(14)
          .optional()
          .describe("How many days ahead the platform accepts scheduled group orders."),
        budget_mutable: z
          .boolean()
          .optional()
          .describe("Can the per-person budget be changed after the order is created?"),
        group_orders_supported: z.boolean().optional(),
        verified: z.boolean().optional().describe("Set true once confirmed by a real test."),
        notes: z.string().optional().describe("How this was verified, e.g. 'Phase 0 run 2026-07-25'."),
      },
      outputSchema: {
        ok: z.boolean(),
        caps: z.object({
          platform: z.string(),
          max_preorder_days: z.number(),
          budget_mutable: z.boolean(),
          group_orders_supported: z.boolean(),
          verified: z.boolean(),
          notes: z.string().nullable(),
        }),
        effective_horizon_days: z.number(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    guard(async (args) => {
      const current = getPlatformCaps(ctx.db, args.platform);
      ctx.db
        .prepare(
          `UPDATE platform_caps SET
             max_preorder_days = ?, budget_mutable = ?, group_orders_supported = ?, verified = ?, notes = ?
           WHERE platform = ?`,
        )
        .run(
          args.max_preorder_days ?? current.max_preorder_days,
          args.budget_mutable === undefined ? current.budget_mutable : args.budget_mutable ? 1 : 0,
          args.group_orders_supported === undefined
            ? current.group_orders_supported
            : args.group_orders_supported
              ? 1
              : 0,
          args.verified === undefined ? current.verified : args.verified ? 1 : 0,
          args.notes ?? current.notes,
          args.platform,
        );
      const row = getPlatformCaps(ctx.db, args.platform);
      const horizon = horizonDays(ctx.db);
      return ok(
        `${args.platform}: pre-order ≤${row.max_preorder_days} day(s), budget ${
          row.budget_mutable ? "editable" : "immutable"
        } after creation${row.verified ? " (verified)" : " (UNVERIFIED)"}. Effective planning horizon is now ${horizon} day(s).`,
        {
          ok: true,
          caps: {
            platform: row.platform,
            max_preorder_days: row.max_preorder_days,
            budget_mutable: row.budget_mutable === 1,
            group_orders_supported: row.group_orders_supported === 1,
            verified: row.verified === 1,
            notes: row.notes,
          },
          effective_horizon_days: horizon,
        },
      );
    }),
  );

  server.registerTool(
    "lunchbell_get_status",
    {
      title: "Get status dashboard",
      description:
        "One-call situational awareness: queue depth, the next few days' plan, recent outcomes, " +
        "config summary, and any warnings. Start here before deciding what to do.",
      inputSchema: { meal: MealSchema.optional() },
      outputSchema: {
        ok: z.boolean(),
        today: z.string(),
        timezone: z.string(),
        queue: z.object({
          depth_business_days: z.number(),
          covered_dates: z.array(z.string()),
          missing_dates: z.array(z.string()),
        }),
        plan: z.array(
          z.object({
            date: z.string(),
            restaurant: z.string().nullable(),
            state: z.string(),
            reason: z.string(),
          }),
        ),
        recent_outcomes: z.array(
          z.object({
            date: z.string(),
            restaurant: z.string().nullable(),
            outcome: z.string().nullable(),
          }),
        ),
        config: z.object({
          rotation_policy: z.string(),
          no_repeat_days: z.number(),
          slack_channel: z.string(),
          slack_configured: z.boolean(),
          provisioning_horizon_days: z.number(),
          meal: z.object({
            meal: z.string(),
            default_budget_cents: z.number(),
            default_budget: z.string(),
            post_time_local: z.string(),
            cutoff_time_local: z.string(),
            reminder_time_local: z.string(),
            reminder_lead_minutes: z.number(),
            enabled: z.boolean(),
          }),
          active_restaurants: z.number(),
          skip_dates: z.array(z.string()),
          platform_caps: z.array(
            z.object({
              platform: z.string(),
              max_preorder_days: z.number(),
              budget_mutable: z.boolean(),
              verified: z.boolean(),
              in_use: z.boolean(),
            }),
          ),
        }),
        warnings: z.array(z.string()),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const tz = getTimezone(ctx.db);
      const today = todayLocal(tz);
      const horizon = horizonDays(ctx.db);
      const depth = queueDepth(ctx.db, meal, horizon);
      const plan = buildPlan(ctx.db, meal, horizon);
      const cfg = getMealConfig(ctx.db, meal);

      const recent = ctx.db
        .prepare(
          `SELECT h.date, h.outcome, r.name AS restaurant
           FROM order_history h LEFT JOIN restaurant r ON r.id = h.restaurant_id
           WHERE h.meal = ? ORDER BY h.date DESC, h.created_at DESC LIMIT 5`,
        )
        .all(meal) as { date: string; outcome: string | null; restaurant: string | null }[];

      const activeCount = (
        ctx.db.prepare("SELECT COUNT(*) AS n FROM restaurant WHERE active = 1").get() as {
          n: number;
        }
      ).n;

      const inUse = new Set(platformsInUse(ctx.db));
      const caps = listPlatformCaps(ctx.db);

      const warnings: string[] = [];
      if (depth.lowQueueWarning) warnings.push(depth.lowQueueWarning);
      for (const c of caps) {
        if (inUse.has(c.platform) && c.verified !== 1) {
          warnings.push(
            `${c.platform} capabilities are UNVERIFIED (assumed: ≤${c.max_preorder_days}-day pre-order, budget ${
              c.budget_mutable ? "editable" : "immutable"
            }). Run a Phase 0 test and record the result with lunchbell_set_platform_caps.`,
          );
        }
      }
      if (activeCount === 0)
        warnings.push("No active restaurants — rotation cannot pick anything. Add one.");
      if (cfg.enabled !== 1) warnings.push(`${meal} is disabled; nothing will post.`);
      if (!ctx.adapter.isConfigured())
        warnings.push(
          "Messaging adapter is not configured (missing SLACK_BOT_TOKEN or SLACK_CHANNEL_ID) — posts will fail.",
        );
      for (const p of plan) {
        if (p.state === "unfillable")
          warnings.push(`${p.date} cannot be filled: ${p.reason}`);
        if (p.relaxed)
          warnings.push(
            `${p.date} (${p.restaurantName}) reuses a restaurant inside the no-repeat window — the roster may be too small.`,
          );
      }

      const nextMissing = depth.missingDates[0];
      const summary = [
        `Today ${today} (${tz}). Queue depth ${depth.depth} business day(s).`,
        nextMissing ? `Next unprovisioned day: ${nextMissing}.` : "All planned days are covered.",
        warnings.length ? `${warnings.length} warning(s).` : "No warnings.",
      ].join(" ");

      return ok(summary, {
        ok: true,
        today,
        timezone: tz,
        queue: {
          depth_business_days: depth.depth,
          covered_dates: depth.coveredDates,
          missing_dates: depth.missingDates,
        },
        plan: plan.map((p) => ({
          date: p.date,
          restaurant: p.restaurantName,
          state: p.state,
          reason: p.reason,
        })),
        recent_outcomes: recent,
        config: {
          rotation_policy: getSetting(ctx.db, "rotation_policy"),
          no_repeat_days: Number(getSetting(ctx.db, "no_repeat_days")),
          slack_channel: getSetting(ctx.db, "slack_channel"),
          slack_configured: ctx.adapter.isConfigured(),
          provisioning_horizon_days: horizon,
          meal: serializeMealConfig(cfg),
          active_restaurants: activeCount,
          skip_dates: JSON.parse(getSetting(ctx.db, "skip_dates") || "[]"),
          platform_caps: caps.map((c) => ({
            platform: c.platform,
            max_preorder_days: c.max_preorder_days,
            budget_mutable: c.budget_mutable === 1,
            verified: c.verified === 1,
            in_use: inUse.has(c.platform),
          })),
        },
        warnings,
      });
    }),
  );
}

function serializeMealConfig(row: MealConfigRow): Record<string, unknown> {
  return {
    meal: row.meal,
    default_budget_cents: row.default_budget_cents,
    default_budget: formatMoney(row.default_budget_cents),
    post_time_local: row.post_time_local,
    cutoff_time_local: row.cutoff_time_local,
    reminder_time_local: subtractMinutes(row.cutoff_time_local, row.reminder_lead_minutes),
    reminder_lead_minutes: row.reminder_lead_minutes,
    enabled: row.enabled === 1,
  };
}

export { DEFAULT_SETTINGS };
