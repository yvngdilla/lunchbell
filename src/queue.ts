/**
 * Link queue operations: what's provisioned, what's needed, what's stale.
 */

import {
  type DB,
  type LinkQueueRow,
  type Meal,
  type RestaurantRow,
  type RotationPolicy,
  getJsonSetting,
  getSetting,
  getTimezone,
  newId,
} from "./db.js";
import { addDays, nextWeekdays, nowIso, todayLocal, type IsoDate } from "./dates.js";
import { planRotation, type RotationCandidate, type RotationPick } from "./rotation.js";

export interface PlannedDay {
  date: IsoDate;
  restaurantId: string | null;
  restaurantName: string | null;
  /** 'queued' when a link already exists, 'planned' when it still needs provisioning. */
  state: "queued" | "planned" | "unfillable" | "skipped";
  reason: string;
  linkId?: string;
  relaxed?: boolean;
}

export function candidatesFrom(db: DB): RotationCandidate[] {
  const rows = db.prepare("SELECT * FROM restaurant ORDER BY rowid").all() as RestaurantRow[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    weight: r.weight,
    active: r.active === 1,
    lastOrderedDate: r.last_ordered_date,
  }));
}

export function skipDates(db: DB): Set<string> {
  return new Set(getJsonSetting<string[]>(db, "skip_dates", []));
}

/** Live (queued or posted) links for a meal on the given dates, keyed by date. */
export function liveLinksByDate(db: DB, meal: Meal, dates: IsoDate[]): Map<string, LinkQueueRow> {
  if (dates.length === 0) return new Map();
  const placeholders = dates.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT * FROM link_queue
       WHERE meal = ? AND status IN ('queued','posted') AND target_date IN (${placeholders})`,
    )
    .all(meal, ...dates) as LinkQueueRow[];
  return new Map(rows.map((r) => [r.target_date, r]));
}

export function getLiveLink(db: DB, meal: Meal, date: IsoDate): LinkQueueRow | undefined {
  return db
    .prepare(
      `SELECT * FROM link_queue
       WHERE meal = ? AND target_date = ? AND status IN ('queued','posted')`,
    )
    .get(meal, date) as LinkQueueRow | undefined;
}

/**
 * The plan for the next `horizonDays` weekdays: which days are already covered
 * by a link, and which still need provisioning (with a rotation pick attached).
 *
 * `rng` is injectable so tests get deterministic plans.
 */
export function buildPlan(
  db: DB,
  meal: Meal,
  horizonDays: number,
  opts: { fromDate?: IsoDate; rng?: () => number } = {},
): PlannedDay[] {
  const tz = getTimezone(db);
  const from = opts.fromDate ?? todayLocal(tz);
  const skips = skipDates(db);

  // Look at more weekdays than we need so skip dates don't shorten the horizon.
  const window = nextWeekdays(from, horizonDays + skips.size + 2).slice(0, horizonDays + skips.size + 2);
  const workdays = window.filter((d) => !skips.has(d)).slice(0, horizonDays);

  const existing = liveLinksByDate(db, meal, workdays);
  const existingByDate: Record<string, string | undefined> = {};
  for (const [date, row] of existing) existingByDate[date] = row.restaurant_id;

  const result = planRotation({
    candidates: candidatesFrom(db),
    policy: getSetting(db, "rotation_policy") as RotationPolicy,
    noRepeatDays: Number(getSetting(db, "no_repeat_days") || 0),
    dates: workdays,
    existingByDate,
    manualQueue: getJsonSetting<string[]>(db, "manual_queue", []),
    rng: opts.rng,
  });

  const names = restaurantNames(db);
  const pickByDate = new Map<string, RotationPick>(result.picks.map((p) => [p.date, p]));

  return workdays.map((date): PlannedDay => {
    const link = existing.get(date);
    if (link) {
      return {
        date,
        restaurantId: link.restaurant_id,
        restaurantName: names.get(link.restaurant_id) ?? null,
        state: "queued",
        reason: `link already provisioned (${link.status})`,
        linkId: link.id,
      };
    }
    const pick = pickByDate.get(date);
    if (!pick) {
      return {
        date,
        restaurantId: null,
        restaurantName: null,
        state: "unfillable",
        reason: "no active restaurants available — add or reactivate one",
      };
    }
    return {
      date,
      restaurantId: pick.restaurantId,
      restaurantName: names.get(pick.restaurantId) ?? null,
      state: "planned",
      reason: pick.reason,
      relaxed: pick.relaxed,
    };
  });
}

export function restaurantNames(db: DB): Map<string, string> {
  const rows = db.prepare("SELECT id, name FROM restaurant").all() as { id: string; name: string }[];
  return new Map(rows.map((r) => [r.id, r.name]));
}

export function insertLink(
  db: DB,
  args: {
    restaurantId: string;
    meal: Meal;
    targetDate: IsoDate;
    url: string;
    budgetCents: number;
  },
): LinkQueueRow {
  const id = newId("link");
  db.prepare(
    `INSERT INTO link_queue
       (id, restaurant_id, meal, target_date, group_order_url, budget_cents, created_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued')`,
  ).run(id, args.restaurantId, args.meal, args.targetDate, args.url, args.budgetCents, nowIso());
  return db.prepare("SELECT * FROM link_queue WHERE id = ?").get(id) as LinkQueueRow;
}

/**
 * Mark queued links whose day has passed as expired. Called opportunistically
 * before anything reads queue depth, so stale rows never inflate the count.
 */
export function expireStaleLinks(db: DB, today: IsoDate): number {
  const res = db
    .prepare("UPDATE link_queue SET status = 'expired' WHERE status = 'queued' AND target_date < ?")
    .run(today);
  return res.changes;
}

export interface QueueDepth {
  /** Business days from today (inclusive) that have a queued link, in order. */
  coveredDates: IsoDate[];
  /** Upcoming business days with no link. */
  missingDates: IsoDate[];
  depth: number;
  lowQueueWarning: string | null;
}

export function queueDepth(db: DB, meal: Meal, horizonDays: number): QueueDepth {
  const tz = getTimezone(db);
  const today = todayLocal(tz);
  expireStaleLinks(db, today);

  const skips = skipDates(db);
  const workdays = nextWeekdays(today, horizonDays + skips.size + 2)
    .filter((d) => !skips.has(d))
    .slice(0, horizonDays);

  const live = liveLinksByDate(db, meal, workdays);
  const coveredDates = workdays.filter((d) => live.get(d)?.status === "queued");
  const missingDates = workdays.filter((d) => !live.has(d));

  // Depth = consecutive covered days from the front. A gap tomorrow matters more
  // than coverage on Friday, so a raw count would be misleading.
  let depth = 0;
  for (const d of workdays) {
    if (live.has(d)) depth++;
    else break;
  }

  const threshold = Number(getSetting(db, "low_queue_threshold") || 2);
  const lowQueueWarning =
    depth < threshold
      ? `Queue depth is ${depth} business day(s) — below the threshold of ${threshold}. Run a provisioning session: call lunchbell_get_provisioning_plan.`
      : null;

  return { coveredDates, missingDates, depth, lowQueueWarning };
}

/**
 * How far ahead planning may reach: the admin's setting, clamped to the
 * tightest pre-order window among platforms actually on the active roster.
 * A mixed DoorDash/Uber Eats roster is only as plannable as its most
 * restrictive platform — one un-provisionable day is worse than a shorter plan.
 */
export function horizonDays(db: DB): number {
  const setting = Number(getSetting(db, "provisioning_horizon_days") || 4);
  const row = db
    .prepare(
      `SELECT MIN(max_preorder_days) AS cap FROM platform_caps
       WHERE platform IN (SELECT DISTINCT platform FROM restaurant WHERE active = 1)`,
    )
    .get() as { cap: number | null };
  const cap = row.cap ?? 4; // empty roster: fall back to the strictest known default
  return Math.max(1, Math.min(cap, setting));
}

export { addDays };
