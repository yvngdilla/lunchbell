import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";

export type DB = Database.Database;

export type Platform = "doordash" | "ubereats";
export type Meal = "breakfast" | "lunch" | "dinner";
export type LinkStatus = "queued" | "posted" | "expired" | "cancelled" | "failed";
export type RotationPolicy = "round_robin" | "weighted_random" | "manual_queue";

export interface RestaurantRow {
  id: string;
  name: string;
  platform: Platform;
  store_url: string;
  cuisine_tags: string | null; // JSON array
  budget_override_cents: number | null;
  weight: number;
  active: number;
  notes: string | null;
  last_ordered_date: string | null;
}

export interface MealConfigRow {
  meal: Meal;
  default_budget_cents: number;
  post_time_local: string;
  cutoff_time_local: string;
  reminder_lead_minutes: number;
  enabled: number;
}

export interface LinkQueueRow {
  id: string;
  restaurant_id: string;
  meal: Meal;
  target_date: string;
  group_order_url: string;
  budget_cents: number;
  created_at: string;
  status: LinkStatus;
}

export interface OrderHistoryRow {
  id: string;
  date: string;
  meal: Meal;
  restaurant_id: string | null;
  link_id: string | null;
  slack_ts: string | null;
  reminder_scheduled_id: string | null;
  outcome: string | null;
  actor: string | null;
  created_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS restaurant (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('doordash','ubereats')),
  store_url TEXT NOT NULL,
  cuisine_tags TEXT,
  budget_override_cents INTEGER,
  weight REAL NOT NULL DEFAULT 1.0,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  last_ordered_date TEXT
);

CREATE TABLE IF NOT EXISTS meal_config (
  meal TEXT PRIMARY KEY CHECK (meal IN ('breakfast','lunch','dinner')),
  default_budget_cents INTEGER NOT NULL,
  post_time_local TEXT NOT NULL,
  cutoff_time_local TEXT NOT NULL,
  reminder_lead_minutes INTEGER NOT NULL DEFAULT 15,
  enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS link_queue (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurant(id),
  meal TEXT NOT NULL CHECK (meal IN ('breakfast','lunch','dinner')),
  target_date TEXT NOT NULL,
  group_order_url TEXT NOT NULL,
  budget_cents INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','posted','expired','cancelled','failed'))
);

CREATE TABLE IF NOT EXISTS order_history (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  meal TEXT NOT NULL,
  restaurant_id TEXT,
  link_id TEXT REFERENCES link_queue(id),
  slack_ts TEXT,
  reminder_scheduled_id TEXT,
  outcome TEXT,
  actor TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- What each delivery platform actually allows. These are empirical facts
-- (Phase 0 findings), stored as data instead of hardcoded assumptions, so
-- adding a platform or correcting a limit never touches planner code.
CREATE TABLE IF NOT EXISTS platform_caps (
  platform TEXT PRIMARY KEY CHECK (platform IN ('doordash','ubereats')),
  max_preorder_days INTEGER NOT NULL,
  budget_mutable INTEGER NOT NULL DEFAULT 0,   -- can per-person budget change after creation?
  group_orders_supported INTEGER NOT NULL DEFAULT 1,
  verified INTEGER NOT NULL DEFAULT 0,         -- has Phase 0 confirmed these numbers?
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_link_queue_date ON link_queue(target_date, meal, status);
CREATE INDEX IF NOT EXISTS idx_history_date ON order_history(date, meal);

-- One successful post per (date, meal). This is the hard guarantee behind
-- get_daily_post idempotency: a duplicate morning run hits the unique index
-- rather than relying on read-then-write timing.
CREATE UNIQUE INDEX IF NOT EXISTS idx_history_posted_once
  ON order_history(date, meal) WHERE outcome = 'posted';

-- A day can hold at most one live (queued or posted) link per meal, so a
-- double provisioning run can't stack two links onto the same lunch.
CREATE UNIQUE INDEX IF NOT EXISTS idx_link_queue_one_live
  ON link_queue(target_date, meal) WHERE status IN ('queued','posted');
`;

export const DEFAULT_SETTINGS: Record<string, string> = {
  rotation_policy: "weighted_random",
  no_repeat_days: "7",
  slack_channel: "",
  timezone: process.env.LUNCHBELL_TZ ?? "America/Los_Angeles",
  skip_dates: "[]",
  manual_queue: "[]",
  provisioning_horizon_days: "4",
  low_queue_threshold: "2",
  admin_slack_user_id: "",
};

export function openDb(path = process.env.LUNCHBELL_DB_PATH ?? "./lunchbell.db"): DB {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);
  seedDefaults(db);
  return db;
}

function seedDefaults(db: DB) {
  const insert = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insert.run(k, v);

  // Lunch is the only meal enabled in v1; the other two exist so their config
  // is editable before anyone turns them on.
  // DoorDash numbers are documented publicly; Uber Eats is seeded with the
  // same conservative shape but flagged unverified until Phase 0 confirms.
  db.prepare(
    `INSERT OR IGNORE INTO platform_caps
       (platform, max_preorder_days, budget_mutable, group_orders_supported, verified, notes)
     VALUES
       ('doordash', 4, 0, 1, 1, 'Documented: 4-day pre-order window; per-person budget immutable after cart creation.'),
       ('ubereats', 4, 0, 1, 0, 'UNVERIFIED: advance window and budget mutability need Phase 0 validation.')`,
  ).run();

  db.prepare(
    `INSERT OR IGNORE INTO meal_config
       (meal, default_budget_cents, post_time_local, cutoff_time_local, reminder_lead_minutes, enabled)
     VALUES
       ('breakfast', 1500, '07:30', '09:00', 15, 0),
       ('lunch',     2000, '08:30', '10:45', 15, 1),
       ('dinner',    2500, '15:30', '17:00', 15, 0)`,
  ).run();
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().slice(0, 12)}`;
}

// ---- settings helpers -------------------------------------------------

export function getSetting(db: DB, key: string): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? DEFAULT_SETTINGS[key] ?? "";
}

export function setSetting(db: DB, key: string, value: string): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function getJsonSetting<T>(db: DB, key: string, fallback: T): T {
  const raw = getSetting(db, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getTimezone(db: DB): string {
  return getSetting(db, "timezone") || "America/Los_Angeles";
}

export interface PlatformCapsRow {
  platform: Platform;
  max_preorder_days: number;
  budget_mutable: number;
  group_orders_supported: number;
  verified: number;
  notes: string | null;
}

export function getPlatformCaps(db: DB, platform: Platform): PlatformCapsRow {
  const row = db.prepare("SELECT * FROM platform_caps WHERE platform = ?").get(platform) as
    | PlatformCapsRow
    | undefined;
  if (!row) throw new Error(`No capability row for platform "${platform}".`);
  return row;
}

export function listPlatformCaps(db: DB): PlatformCapsRow[] {
  return db.prepare("SELECT * FROM platform_caps ORDER BY platform").all() as PlatformCapsRow[];
}

/** Platforms actually present on the active roster. */
export function platformsInUse(db: DB): Platform[] {
  return (
    db.prepare("SELECT DISTINCT platform FROM restaurant WHERE active = 1").all() as {
      platform: Platform;
    }[]
  ).map((r) => r.platform);
}

export function getMealConfig(db: DB, meal: Meal): MealConfigRow {
  const row = db.prepare("SELECT * FROM meal_config WHERE meal = ?").get(meal) as
    | MealConfigRow
    | undefined;
  if (!row) throw new Error(`No config for meal "${meal}". Call lunchbell_set_meal_config first.`);
  return row;
}

/** Budget that actually applies for a restaurant at a meal: override, else meal default. */
export function effectiveBudgetCents(r: RestaurantRow, mealCfg: MealConfigRow): number {
  return r.budget_override_cents ?? mealCfg.default_budget_cents;
}

export function parseTags(r: RestaurantRow): string[] {
  if (!r.cuisine_tags) return [];
  try {
    const v = JSON.parse(r.cuisine_tags);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}`;
}
