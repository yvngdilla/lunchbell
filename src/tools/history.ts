import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type RestaurantRow, getSetting, getTimezone, type RotationPolicy } from "../db.js";
import { daysBetween, todayLocal } from "../dates.js";
import { buildPlan, candidatesFrom, horizonDays } from "../queue.js";
import { IsoDateSchema, MealSchema, fail, guard, ok, type ToolContext } from "./common.js";

export function registerHistoryTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    "lunchbell_get_history",
    {
      title: "Get order history",
      description:
        "Paginated history of what happened each day, newest first. Filterable by date range, " +
        "restaurant, and outcome ('posted', 'skipped', 'failed', or a provisioning_issue:* string).",
      inputSchema: {
        meal: MealSchema.optional(),
        start_date: IsoDateSchema.optional(),
        end_date: IsoDateSchema.optional(),
        restaurant_id_or_name: z.string().optional(),
        outcome: z.string().optional().describe("Exact match, e.g. 'posted'."),
        limit: z.number().int().min(1).max(200).optional().describe("Default 25."),
        offset: z.number().int().min(0).optional(),
      },
      outputSchema: {
        ok: z.boolean(),
        total_matching: z.number(),
        returned: z.number(),
        offset: z.number(),
        has_more: z.boolean(),
        entries: z.array(
          z.object({
            id: z.string(),
            date: z.string(),
            meal: z.string(),
            restaurant_name: z.string().nullable(),
            outcome: z.string().nullable(),
            slack_ts: z.string().nullable(),
            actor: z.string().nullable(),
          }),
        ),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args) => {
      const wheres: string[] = [];
      const params: unknown[] = [];

      if (args.meal) {
        wheres.push("h.meal = ?");
        params.push(args.meal);
      }
      if (args.start_date) {
        wheres.push("h.date >= ?");
        params.push(args.start_date);
      }
      if (args.end_date) {
        wheres.push("h.date <= ?");
        params.push(args.end_date);
      }
      if (args.outcome) {
        wheres.push("h.outcome = ?");
        params.push(args.outcome);
      }
      if (args.restaurant_id_or_name) {
        const r = resolve(ctx, args.restaurant_id_or_name);
        if (!r) return fail(`No restaurant matches "${args.restaurant_id_or_name}".`);
        wheres.push("h.restaurant_id = ?");
        params.push(r.id);
      }

      const where = wheres.length ? `WHERE ${wheres.join(" AND ")}` : "";
      const limit = args.limit ?? 25;
      const offset = args.offset ?? 0;

      const total = (
        ctx.db.prepare(`SELECT COUNT(*) AS n FROM order_history h ${where}`).get(...params) as {
          n: number;
        }
      ).n;

      const entries = ctx.db
        .prepare(
          `SELECT h.id, h.date, h.meal, h.outcome, h.slack_ts, h.actor, r.name AS restaurant_name
           FROM order_history h LEFT JOIN restaurant r ON r.id = h.restaurant_id
           ${where}
           ORDER BY h.date DESC, h.created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset) as Record<string, unknown>[];

      return ok(
        total === 0
          ? "No history entries match those filters."
          : `${entries.length} of ${total} matching entries (offset ${offset}).`,
        {
          ok: true,
          total_matching: total,
          returned: entries.length,
          offset,
          has_more: offset + entries.length < total,
          entries,
        },
      );
    }),
  );

  server.registerTool(
    "lunchbell_get_rotation_stats",
    {
      title: "Get rotation stats",
      description:
        "How often each restaurant has come up, how long since each was last ordered, and a " +
        "preview of upcoming picks. Use this to sanity-check that the rotation feels fair.",
      inputSchema: {
        meal: MealSchema.optional(),
        since_date: IsoDateSchema.optional().describe("Count orders from this date onward."),
      },
      outputSchema: {
        ok: z.boolean(),
        today: z.string(),
        rotation_policy: z.string(),
        no_repeat_days: z.number(),
        restaurants: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            active: z.boolean(),
            weight: z.number(),
            times_ordered: z.number(),
            last_ordered_date: z.string().nullable(),
            days_since_last_ordered: z.number().nullable(),
            eligible_today: z.boolean(),
          }),
        ),
        upcoming: z.array(
          z.object({ date: z.string(), restaurant: z.string().nullable(), state: z.string() }),
        ),
        observations: z.array(z.string()),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const tz = getTimezone(ctx.db);
      const today = todayLocal(tz);
      const noRepeat = Number(getSetting(ctx.db, "no_repeat_days") || 0);
      const policy = getSetting(ctx.db, "rotation_policy") as RotationPolicy;

      const counts = new Map<string, number>();
      const countRows = ctx.db
        .prepare(
          `SELECT restaurant_id, COUNT(*) AS n FROM order_history
           WHERE outcome = 'posted' AND meal = ? ${args.since_date ? "AND date >= ?" : ""}
           GROUP BY restaurant_id`,
        )
        .all(...(args.since_date ? [meal, args.since_date] : [meal])) as {
        restaurant_id: string;
        n: number;
      }[];
      for (const row of countRows) counts.set(row.restaurant_id, row.n);

      const restaurants = candidatesFrom(ctx.db).map((c) => {
        const since = c.lastOrderedDate ? daysBetween(c.lastOrderedDate, today) : null;
        return {
          id: c.id,
          name: c.name,
          active: c.active,
          weight: c.weight,
          times_ordered: counts.get(c.id) ?? 0,
          last_ordered_date: c.lastOrderedDate,
          days_since_last_ordered: since,
          eligible_today: c.active && (since === null || since >= noRepeat),
        };
      });

      const upcoming = buildPlan(ctx.db, meal, horizonDays(ctx.db)).map((p) => ({
        date: p.date,
        restaurant: p.restaurantName,
        state: p.state,
      }));

      const observations: string[] = [];
      const eligible = restaurants.filter((r) => r.eligible_today).length;
      const activeCount = restaurants.filter((r) => r.active).length;
      if (activeCount > 0 && activeCount <= noRepeat) {
        observations.push(
          `Only ${activeCount} active restaurant(s) but no_repeat_days is ${noRepeat} — the window can't always be honored. Add restaurants or lower no_repeat_days.`,
        );
      }
      if (eligible === 0 && activeCount > 0) {
        observations.push(
          "Every restaurant is inside the no-repeat window right now, so the next pick will relax it.",
        );
      }
      const never = restaurants.filter((r) => r.active && r.times_ordered === 0);
      if (never.length) {
        observations.push(`Never ordered yet: ${never.map((r) => r.name).join(", ")}.`);
      }
      const top = [...restaurants].sort((a, b) => b.times_ordered - a.times_ordered)[0];
      if (top && top.times_ordered > 0) {
        observations.push(`Most frequent: ${top.name} (${top.times_ordered}×).`);
      }

      return ok(
        `Policy ${policy}, no-repeat ${noRepeat} days. ${eligible}/${activeCount} active restaurants are eligible today.`,
        {
          ok: true,
          today,
          rotation_policy: policy,
          no_repeat_days: noRepeat,
          restaurants,
          upcoming,
          observations,
        },
      );
    }),
  );
}

function resolve(ctx: ToolContext, idOrName: string): RestaurantRow | undefined {
  return (ctx.db.prepare("SELECT * FROM restaurant WHERE id = ?").get(idOrName) ??
    ctx.db.prepare("SELECT * FROM restaurant WHERE name = ? COLLATE NOCASE").get(idOrName)) as
    | RestaurantRow
    | undefined;
}
