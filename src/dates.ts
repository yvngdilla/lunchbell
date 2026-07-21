/**
 * Date helpers. Everything the program reasons about is a *local* calendar day
 * in the configured timezone, stored as "YYYY-MM-DD". The only place we need a
 * real instant is scheduling Slack messages, which wants a unix timestamp.
 */

export type IsoDate = string; // YYYY-MM-DD
export type LocalTime = string; // HH:MM (24h)

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function assertIsoDate(d: string): IsoDate {
  if (!DATE_RE.test(d)) throw new Error(`Invalid date "${d}" — expected YYYY-MM-DD.`);
  return d;
}

export function assertLocalTime(t: string): LocalTime {
  if (!TIME_RE.test(t)) throw new Error(`Invalid time "${t}" — expected HH:MM (24-hour).`);
  return t;
}

/** Today's calendar date in the given IANA timezone. */
export function todayLocal(tz: string, now: Date = new Date()): IsoDate {
  return formatInTz(now, tz);
}

function formatInTz(d: Date, tz: string): IsoDate {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Calendar arithmetic on YYYY-MM-DD, timezone-free (UTC noon anchor avoids DST edges). */
export function addDays(date: IsoDate, n: number): IsoDate {
  const [y, m, d] = assertIsoDate(date).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

export function daysBetween(a: IsoDate, b: IsoDate): number {
  const toUtc = (s: IsoDate) => {
    const [y, m, d] = assertIsoDate(s).split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000);
}

/** 0 = Sunday … 6 = Saturday, for a bare calendar date. */
export function dayOfWeek(date: IsoDate): number {
  const [y, m, d] = assertIsoDate(date).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function isWeekend(date: IsoDate): boolean {
  const dow = dayOfWeek(date);
  return dow === 0 || dow === 6;
}

/** The next `count` weekdays starting at `from` (inclusive if `from` is a weekday). */
export function nextWeekdays(from: IsoDate, count: number): IsoDate[] {
  const out: IsoDate[] = [];
  let cursor = from;
  // Bounded so a bad count can never spin forever.
  for (let i = 0; i < count * 7 + 14 && out.length < count; i++) {
    if (!isWeekend(cursor)) out.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return out;
}

/**
 * Convert a local wall-clock date+time in `tz` to a unix timestamp (seconds).
 * Works by guessing UTC, measuring how far the guess lands from the target in
 * `tz`, and correcting — which resolves offsets without a tz database.
 */
export function localToEpochSeconds(date: IsoDate, time: LocalTime, tz: string): number {
  assertIsoDate(date);
  assertLocalTime(time);
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const targetUtcMs = Date.UTC(y, m - 1, d, hh, mm);

  let guess = targetUtcMs;
  for (let i = 0; i < 3; i++) {
    const asLocal = wallClockUtcMs(new Date(guess), tz);
    const drift = targetUtcMs - asLocal;
    if (drift === 0) break;
    guess += drift;
  }
  return Math.floor(guess / 1000);
}

/** What the instant `d` reads as on a wall clock in `tz`, expressed as a UTC ms value. */
function wallClockUtcMs(d: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  // en-CA renders midnight as 24; normalize so Date.UTC doesn't roll the day.
  const hour = get("hour") % 24;
  return Date.UTC(get("year"), get("month") - 1, get("day"), hour, get("minute"), get("second"));
}

/** Subtract minutes from an HH:MM wall time, clamping at 00:00 (same day). */
export function subtractMinutes(time: LocalTime, minutes: number): LocalTime {
  assertLocalTime(time);
  const [hh, mm] = time.split(":").map(Number);
  const total = Math.max(0, hh * 60 + mm - minutes);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** "10:45" -> "10:45am", for human-facing message copy. */
export function formatTime12h(time: LocalTime): string {
  assertLocalTime(time);
  const [hh, mm] = time.split(":").map(Number);
  const suffix = hh < 12 ? "am" : "pm";
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${String(mm).padStart(2, "0")}${suffix}`;
}

/** "2026-07-21" -> "Tuesday, Jul 21". */
export function formatDateHuman(date: IsoDate): string {
  const [y, m, d] = assertIsoDate(date).split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "short",
    day: "numeric",
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function nowIso(): string {
  return new Date().toISOString();
}
