/**
 * Rotation engine. Deliberately pure: it takes a snapshot of the roster plus
 * what's already been assigned, and returns picks. No DB, no clock, no
 * randomness except through an injected `rng` — so every branch is unit-testable.
 */

import { addDays, daysBetween, type IsoDate } from "./dates.js";
import type { RotationPolicy } from "./db.js";

export interface RotationCandidate {
  id: string;
  name: string;
  weight: number;
  active: boolean;
  /** Last date this restaurant was actually ordered, if ever. */
  lastOrderedDate: IsoDate | null;
}

export interface RotationInput {
  candidates: RotationCandidate[];
  policy: RotationPolicy;
  noRepeatDays: number;
  /** Dates to fill, ascending. */
  dates: IsoDate[];
  /** Restaurant already committed to a given date (queued link, or history). */
  existingByDate: Record<IsoDate, string | undefined>;
  /** Ordered restaurant ids for the `manual_queue` policy. */
  manualQueue?: string[];
  rng?: () => number;
}

export interface RotationPick {
  date: IsoDate;
  restaurantId: string;
  /** Why this one — surfaced to the admin so picks aren't a black box. */
  reason: string;
  /** True when the no-repeat window had to be relaxed to fill the day. */
  relaxed: boolean;
}

export interface RotationResult {
  picks: RotationPick[];
  /** Dates we could not fill at all (no active restaurants). */
  unfilled: IsoDate[];
}

/**
 * Plan restaurants for a run of dates.
 *
 * The no-repeat window is enforced against both real order history and the
 * picks made earlier in this same run — otherwise a 4-day plan happily
 * schedules Thai on Monday and Thai again on Tuesday.
 */
export function planRotation(input: RotationInput): RotationResult {
  const { candidates, policy, noRepeatDays, dates, existingByDate, rng = Math.random } = input;

  const active = candidates.filter((c) => c.active);
  const picks: RotationPick[] = [];
  const unfilled: IsoDate[] = [];

  // Working copy of "when was each restaurant last used", advanced as we plan.
  const lastUsed = new Map<string, IsoDate>();
  for (const c of active) {
    if (c.lastOrderedDate) lastUsed.set(c.id, c.lastOrderedDate);
  }

  // Days already committed still consume their restaurant's no-repeat window.
  for (const [date, restaurantId] of Object.entries(existingByDate)) {
    if (!restaurantId) continue;
    const prev = lastUsed.get(restaurantId);
    if (!prev || date > prev) lastUsed.set(restaurantId, date);
  }

  const manual = [...(input.manualQueue ?? [])];

  for (const date of dates) {
    if (existingByDate[date]) continue; // already has a link; leave it alone

    if (active.length === 0) {
      unfilled.push(date);
      continue;
    }

    const pick = pickOne({ active, policy, noRepeatDays, date, lastUsed, manual, rng });
    if (!pick) {
      unfilled.push(date);
      continue;
    }

    picks.push({ date, ...pick });
    lastUsed.set(pick.restaurantId, date);
  }

  return { picks, unfilled };
}

interface PickOneArgs {
  active: RotationCandidate[];
  policy: RotationPolicy;
  noRepeatDays: number;
  date: IsoDate;
  lastUsed: Map<string, IsoDate>;
  manual: string[];
  rng: () => number;
}

function pickOne(args: PickOneArgs): Omit<RotationPick, "date"> | null {
  const { active, policy, noRepeatDays, date, lastUsed, manual, rng } = args;

  if (policy === "manual_queue") {
    // Consume the admin's explicit sequence; fall through to weighted random
    // once it's exhausted rather than leaving the day empty.
    while (manual.length > 0) {
      const id = manual.shift()!;
      if (active.some((c) => c.id === id)) {
        return { restaurantId: id, reason: "next entry in the manual queue", relaxed: false };
      }
    }
  }

  const eligible = active.filter((c) => isEligible(c, date, noRepeatDays, lastUsed));
  const pool = eligible.length > 0 ? eligible : active;
  const relaxed = eligible.length === 0;

  if (policy === "round_robin") {
    return { ...roundRobin(active, pool, lastUsed), relaxed };
  }
  return { ...weightedRandom(pool, rng, relaxed), relaxed };
}

function isEligible(
  c: RotationCandidate,
  date: IsoDate,
  noRepeatDays: number,
  lastUsed: Map<string, IsoDate>,
): boolean {
  if (noRepeatDays <= 0) return true;
  const last = lastUsed.get(c.id);
  if (!last) return true;
  return daysBetween(last, date) >= noRepeatDays;
}

/**
 * Round robin over roster order: start after whoever was used most recently
 * and take the first restaurant in the eligible pool.
 */
function roundRobin(
  active: RotationCandidate[],
  pool: RotationCandidate[],
  lastUsed: Map<string, IsoDate>,
): Omit<RotationPick, "date" | "relaxed"> {
  let mostRecentId: string | null = null;
  let mostRecentDate = "";
  for (const c of active) {
    const last = lastUsed.get(c.id);
    if (last && last >= mostRecentDate) {
      mostRecentDate = last;
      mostRecentId = c.id;
    }
  }

  const startIdx = mostRecentId ? active.findIndex((c) => c.id === mostRecentId) + 1 : 0;
  const poolIds = new Set(pool.map((c) => c.id));

  for (let i = 0; i < active.length; i++) {
    const c = active[(startIdx + i) % active.length];
    if (poolIds.has(c.id)) {
      return { restaurantId: c.id, reason: "next in round-robin roster order" };
    }
  }
  return { restaurantId: pool[0].id, reason: "round-robin fallback (roster exhausted)" };
}

function weightedRandom(
  pool: RotationCandidate[],
  rng: () => number,
  relaxed: boolean,
): Omit<RotationPick, "date" | "relaxed"> {
  const total = pool.reduce((sum, c) => sum + Math.max(0, c.weight), 0);
  const reason = relaxed
    ? "weighted random — no-repeat window relaxed (every restaurant was recently used)"
    : "weighted random among restaurants outside the no-repeat window";

  if (total <= 0) {
    // All weights zero/negative: degrade to uniform rather than dividing by zero.
    const idx = Math.min(pool.length - 1, Math.floor(rng() * pool.length));
    return { restaurantId: pool[idx].id, reason: `${reason} (uniform: all weights are zero)` };
  }

  let threshold = rng() * total;
  for (const c of pool) {
    threshold -= Math.max(0, c.weight);
    if (threshold < 0) return { restaurantId: c.id, reason };
  }
  return { restaurantId: pool[pool.length - 1].id, reason };
}

/** Restaurants ordered by how long it's been, for the stats tool. */
export function daysSinceLastOrdered(
  c: RotationCandidate,
  today: IsoDate,
): number | null {
  return c.lastOrderedDate ? daysBetween(c.lastOrderedDate, today) : null;
}

/** Preview the next few picks without committing anything. */
export function previewUpcoming(
  input: Omit<RotationInput, "dates">,
  fromDate: IsoDate,
  count: number,
): RotationPick[] {
  const dates: IsoDate[] = [];
  let cursor = fromDate;
  while (dates.length < count) {
    dates.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return planRotation({ ...input, dates }).picks;
}
