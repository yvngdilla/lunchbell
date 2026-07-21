import { openDb, type DB, type Meal, newId, setSetting } from "../src/db.js";

export function testDb(): DB {
  const db = openDb(":memory:");
  setSetting(db, "timezone", "America/Los_Angeles");
  return db;
}

export function addRestaurant(
  db: DB,
  name: string,
  opts: {
    weight?: number;
    active?: boolean;
    lastOrdered?: string | null;
    budgetOverride?: number | null;
    platform?: "doordash" | "ubereats";
    tags?: string[];
  } = {},
): string {
  const id = newId("rest");
  db.prepare(
    `INSERT INTO restaurant
       (id, name, platform, store_url, cuisine_tags, budget_override_cents, weight, active, notes, last_ordered_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    id,
    name,
    opts.platform ?? "doordash",
    `https://www.doordash.com/store/${encodeURIComponent(name)}`,
    JSON.stringify(opts.tags ?? []),
    opts.budgetOverride ?? null,
    opts.weight ?? 1,
    opts.active === false ? 0 : 1,
    opts.lastOrdered ?? null,
  );
  return id;
}

export function addLink(
  db: DB,
  restaurantId: string,
  targetDate: string,
  opts: { meal?: Meal; budgetCents?: number; url?: string; status?: string } = {},
): string {
  const id = newId("link");
  db.prepare(
    `INSERT INTO link_queue
       (id, restaurant_id, meal, target_date, group_order_url, budget_cents, created_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    restaurantId,
    opts.meal ?? "lunch",
    targetDate,
    opts.url ?? "https://www.doordash.com/group-order/abc123",
    opts.budgetCents ?? 2000,
    new Date().toISOString(),
    opts.status ?? "queued",
  );
  return id;
}

/** Deterministic rng: cycles through the supplied values. */
export function seededRng(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length];
}

// Fixed reference dates used across tests (all weekdays unless noted).
export const MON = "2026-07-20";
export const TUE = "2026-07-21";
export const WED = "2026-07-22";
export const THU = "2026-07-23";
export const FRI = "2026-07-24";
export const SAT = "2026-07-25";
export const SUN = "2026-07-26";
