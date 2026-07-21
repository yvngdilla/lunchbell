import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type RestaurantRow,
  effectiveBudgetCents,
  formatMoney,
  getMealConfig,
  newId,
  parseTags,
} from "../db.js";
import { daysBetween, todayLocal } from "../dates.js";
import { getTimezone } from "../db.js";
import { MealSchema, PlatformSchema, fail, guard, ok, type ToolContext } from "./common.js";

const RestaurantShape = {
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  store_url: z.string(),
  cuisine_tags: z.array(z.string()),
  weight: z.number(),
  active: z.boolean(),
  budget_override_cents: z.number().nullable(),
  effective_budget_cents: z.number(),
  effective_budget: z.string(),
  notes: z.string().nullable(),
  last_ordered_date: z.string().nullable(),
  days_since_last_ordered: z.number().nullable(),
};

function serialize(
  ctx: ToolContext,
  r: RestaurantRow,
  meal: "breakfast" | "lunch" | "dinner",
): Record<string, unknown> {
  const cfg = getMealConfig(ctx.db, meal);
  const budget = effectiveBudgetCents(r, cfg);
  const today = todayLocal(getTimezone(ctx.db));
  return {
    id: r.id,
    name: r.name,
    platform: r.platform,
    store_url: r.store_url,
    cuisine_tags: parseTags(r),
    weight: r.weight,
    active: r.active === 1,
    budget_override_cents: r.budget_override_cents,
    effective_budget_cents: budget,
    effective_budget: formatMoney(budget),
    notes: r.notes,
    last_ordered_date: r.last_ordered_date,
    days_since_last_ordered: r.last_ordered_date ? daysBetween(r.last_ordered_date, today) : null,
  };
}

function findRestaurant(ctx: ToolContext, idOrName: string): RestaurantRow | undefined {
  const byId = ctx.db.prepare("SELECT * FROM restaurant WHERE id = ?").get(idOrName) as
    | RestaurantRow
    | undefined;
  if (byId) return byId;
  return ctx.db
    .prepare("SELECT * FROM restaurant WHERE name = ? COLLATE NOCASE")
    .get(idOrName) as RestaurantRow | undefined;
}

export function registerRosterTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    "lunchbell_add_restaurant",
    {
      title: "Add restaurant",
      description:
        "Add a restaurant to the rotation roster. Adding the same name twice is rejected — " +
        "use lunchbell_update_restaurant to edit an existing entry instead.",
      inputSchema: {
        name: z.string().min(1).describe("Display name, e.g. 'Thai Basil'."),
        platform: PlatformSchema,
        store_url: z.string().url().describe("Deep link to the store page on the platform."),
        cuisine_tags: z
          .array(z.string())
          .optional()
          .describe("Tags for the Slack post, e.g. ['thai','noodles']."),
        budget_override_cents: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Per-person budget in cents for this restaurant. Omit to use the meal default."),
        weight: z
          .number()
          .positive()
          .optional()
          .describe("Relative likelihood under weighted_random rotation. Default 1.0."),
        notes: z.string().optional().describe("Free text, e.g. 'closed Mondays'."),
      },
      outputSchema: { ok: z.boolean(), restaurant: z.object(RestaurantShape) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    guard(async (args) => {
      if (findRestaurant(ctx, args.name)) {
        return fail(
          `A restaurant named "${args.name}" already exists. Call lunchbell_update_restaurant with that name to change it, or pick a different name.`,
        );
      }
      const id = newId("rest");
      ctx.db
        .prepare(
          `INSERT INTO restaurant
             (id, name, platform, store_url, cuisine_tags, budget_override_cents, weight, active, notes, last_ordered_date)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL)`,
        )
        .run(
          id,
          args.name,
          args.platform,
          args.store_url,
          JSON.stringify(args.cuisine_tags ?? []),
          args.budget_override_cents ?? null,
          args.weight ?? 1.0,
          args.notes ?? null,
        );
      const row = ctx.db.prepare("SELECT * FROM restaurant WHERE id = ?").get(id) as RestaurantRow;
      return ok(`Added ${row.name} (${row.platform}) to the roster as ${id}.`, {
        ok: true,
        restaurant: serialize(ctx, row, "lunch"),
      });
    }),
  );

  server.registerTool(
    "lunchbell_update_restaurant",
    {
      title: "Update restaurant",
      description:
        "Edit any field on a restaurant. To remove one from rotation set active=false — " +
        "restaurants are never deleted, so order history stays intact.",
      inputSchema: {
        id_or_name: z.string().describe("Restaurant id, or its exact name."),
        name: z.string().optional(),
        platform: PlatformSchema.optional(),
        store_url: z.string().url().optional(),
        cuisine_tags: z.array(z.string()).optional(),
        budget_override_cents: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe("Pass null to clear the override and fall back to the meal default."),
        weight: z.number().positive().optional(),
        active: z.boolean().optional(),
        notes: z.string().nullable().optional(),
      },
      outputSchema: { ok: z.boolean(), restaurant: z.object(RestaurantShape) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    guard(async (args) => {
      const existing = findRestaurant(ctx, args.id_or_name);
      if (!existing) {
        return fail(
          `No restaurant matches "${args.id_or_name}". Call lunchbell_list_restaurants to see the roster, or lunchbell_add_restaurant to create it.`,
        );
      }

      const sets: string[] = [];
      const vals: unknown[] = [];
      const put = (col: string, v: unknown) => {
        sets.push(`${col} = ?`);
        vals.push(v);
      };

      if (args.name !== undefined) put("name", args.name);
      if (args.platform !== undefined) put("platform", args.platform);
      if (args.store_url !== undefined) put("store_url", args.store_url);
      if (args.cuisine_tags !== undefined) put("cuisine_tags", JSON.stringify(args.cuisine_tags));
      if (args.budget_override_cents !== undefined)
        put("budget_override_cents", args.budget_override_cents);
      if (args.weight !== undefined) put("weight", args.weight);
      if (args.active !== undefined) put("active", args.active ? 1 : 0);
      if (args.notes !== undefined) put("notes", args.notes);

      if (sets.length === 0) {
        return fail("No fields to update — pass at least one field alongside id_or_name.");
      }

      vals.push(existing.id);
      ctx.db.prepare(`UPDATE restaurant SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
      const row = ctx.db
        .prepare("SELECT * FROM restaurant WHERE id = ?")
        .get(existing.id) as RestaurantRow;
      return ok(`Updated ${row.name}.`, { ok: true, restaurant: serialize(ctx, row, "lunch") });
    }),
  );

  server.registerTool(
    "lunchbell_list_restaurants",
    {
      title: "List restaurants",
      description:
        "The roster with effective budgets and how long since each was last ordered. " +
        "Effective budget = the restaurant's override if set, else the meal default.",
      inputSchema: {
        include_inactive: z.boolean().optional().describe("Default false."),
        meal: MealSchema.optional(),
        cuisine_tag: z.string().optional().describe("Only restaurants carrying this tag."),
      },
      outputSchema: {
        ok: z.boolean(),
        count: z.number(),
        restaurants: z.array(z.object(RestaurantShape)),
      },
      annotations: { readOnlyHint: true },
    },
    guard(async (args) => {
      const meal = args.meal ?? "lunch";
      const rows = ctx.db
        .prepare(
          `SELECT * FROM restaurant ${args.include_inactive ? "" : "WHERE active = 1"} ORDER BY rowid`,
        )
        .all() as RestaurantRow[];
      const filtered = args.cuisine_tag
        ? rows.filter((r) =>
            parseTags(r).some((t) => t.toLowerCase() === args.cuisine_tag!.toLowerCase()),
          )
        : rows;
      const out = filtered.map((r) => serialize(ctx, r, meal));
      return ok(
        out.length === 0
          ? "No restaurants match. Add one with lunchbell_add_restaurant."
          : `${out.length} restaurant(s): ${out.map((r) => r.name).join(", ")}.`,
        { ok: true, count: out.length, restaurants: out },
      );
    }),
  );
}
