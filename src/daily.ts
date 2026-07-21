/**
 * The daily state machine: decide what should happen today, then do it exactly
 * once. Kept free of MCP plumbing so every branch is directly testable.
 */

import type { MessageAdapter, OrderPostContext } from "./adapters.js";
import {
  type DB,
  type LinkQueueRow,
  type Meal,
  type OrderHistoryRow,
  type RestaurantRow,
  effectiveBudgetCents,
  formatMoney,
  getMealConfig,
  getTimezone,
  newId,
  parseTags,
} from "./db.js";
import {
  formatTime12h,
  isWeekend,
  localToEpochSeconds,
  nowIso,
  subtractMinutes,
  todayLocal,
  type IsoDate,
} from "./dates.js";
import { buildPlan, expireStaleLinks, getLiveLink, horizonDays, skipDates } from "./queue.js";
import { ReminderTooSoonError } from "./slack.js";

export type DailyAction = "post" | "skip" | "alert_admin" | "already_posted";

export interface DailyDecision {
  action: DailyAction;
  date: IsoDate;
  meal: Meal;
  reason: string;
  link?: {
    id: string;
    url: string;
    budgetCents: number;
    restaurantId: string;
    restaurantName: string;
    cuisineTags: string[];
  };
  cutoffTimeLocal?: string;
  reminderTimeLocal?: string;
  tomorrowPick?: string | null;
  /** Present on already_posted. */
  postedAt?: { slackTs: string | null; historyId: string };
}

export function decideDaily(
  db: DB,
  meal: Meal,
  opts: { date?: IsoDate } = {},
): DailyDecision {
  const tz = getTimezone(db);
  const date = opts.date ?? todayLocal(tz);
  expireStaleLinks(db, date);

  const cfg = getMealConfig(db, meal);
  const base = { date, meal };

  if (cfg.enabled !== 1) {
    return { ...base, action: "skip", reason: `${meal} is not enabled in meal_config.` };
  }

  // Already posted wins over every other branch — that's what makes a duplicate
  // morning run a no-op rather than a second post.
  const posted = db
    .prepare("SELECT * FROM order_history WHERE date = ? AND meal = ? AND outcome = 'posted'")
    .get(date, meal) as OrderHistoryRow | undefined;
  if (posted) {
    return {
      ...base,
      action: "already_posted",
      reason: `Already posted for ${date}; nothing to do.`,
      postedAt: { slackTs: posted.slack_ts, historyId: posted.id },
    };
  }

  if (isWeekend(date)) {
    return { ...base, action: "skip", reason: `${date} is a weekend.` };
  }

  if (skipDates(db).has(date)) {
    return { ...base, action: "skip", reason: `${date} is on the skip list (holiday/offsite).` };
  }

  const link = getLiveLink(db, meal, date);
  if (!link || link.status !== "queued") {
    return {
      ...base,
      action: "alert_admin",
      reason: `No queued ${meal} link for ${date}. Run a provisioning session (lunchbell_get_provisioning_plan) or post manually.`,
    };
  }

  const restaurant = db
    .prepare("SELECT * FROM restaurant WHERE id = ?")
    .get(link.restaurant_id) as RestaurantRow | undefined;
  if (!restaurant) {
    return {
      ...base,
      action: "alert_admin",
      reason: `Link ${link.id} references restaurant ${link.restaurant_id}, which no longer exists.`,
    };
  }

  return {
    ...base,
    action: "post",
    reason: `Queued link ready for ${restaurant.name}.`,
    link: {
      id: link.id,
      url: link.group_order_url,
      budgetCents: link.budget_cents,
      restaurantId: restaurant.id,
      restaurantName: restaurant.name,
      cuisineTags: parseTags(restaurant),
    },
    cutoffTimeLocal: cfg.cutoff_time_local,
    reminderTimeLocal: subtractMinutes(cfg.cutoff_time_local, cfg.reminder_lead_minutes),
    tomorrowPick: lookaheadPick(db, meal, date),
  };
}

/** Name of the next weekday's restaurant, for the "tomorrow:" footer. */
function lookaheadPick(db: DB, meal: Meal, date: IsoDate): string | null {
  try {
    const plan = buildPlan(db, meal, Math.min(2, horizonDays(db)), { fromDate: date });
    const next = plan.find((p) => p.date > date);
    return next?.restaurantName ?? null;
  } catch {
    return null;
  }
}

export interface PostOutcome {
  status: "posted" | "already_posted";
  historyId: string;
  slackTs: string | null;
  reminderScheduledId: string | null;
  reminderNote: string | null;
  restaurantName: string;
  budgetCents: number;
  cutoffTimeLocal: string;
}

/**
 * Post today's link and schedule its reminder.
 *
 * Ordering matters: the history row is claimed *first*, inside a transaction
 * guarded by the unique posted-per-day index. Whoever wins the insert does the
 * Slack call; a concurrent duplicate run loses and returns already_posted
 * instead of double-posting. If Slack then fails, the claim is rolled back so
 * a retry can succeed.
 */
export async function postDaily(
  db: DB,
  adapter: MessageAdapter,
  meal: Meal,
  opts: { date?: IsoDate; overrideText?: string; actor?: string } = {},
): Promise<PostOutcome> {
  const decision = decideDaily(db, meal, { date: opts.date });

  if (decision.action === "already_posted") {
    const row = db
      .prepare("SELECT * FROM order_history WHERE id = ?")
      .get(decision.postedAt!.historyId) as OrderHistoryRow;
    const name =
      (db.prepare("SELECT name FROM restaurant WHERE id = ?").get(row.restaurant_id ?? "") as
        | { name: string }
        | undefined)?.name ?? "unknown";
    return {
      status: "already_posted",
      historyId: row.id,
      slackTs: row.slack_ts,
      reminderScheduledId: row.reminder_scheduled_id,
      reminderNote: null,
      restaurantName: name,
      budgetCents: 0,
      cutoffTimeLocal: getMealConfig(db, meal).cutoff_time_local,
    };
  }

  if (decision.action !== "post") {
    throw new Error(
      `Cannot post ${meal} for ${decision.date}: ${decision.reason} (action=${decision.action})`,
    );
  }

  const link = decision.link!;
  const historyId = newId("hist");

  // Claim the day. The partial unique index makes this the arbitration point.
  try {
    db.prepare(
      `INSERT INTO order_history
         (id, date, meal, restaurant_id, link_id, slack_ts, reminder_scheduled_id, outcome, actor, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 'posted', ?, ?)`,
    ).run(
      historyId,
      decision.date,
      meal,
      link.restaurantId,
      link.id,
      opts.actor ?? "scheduled_task",
      nowIso(),
    );
  } catch (err) {
    if (isUniqueViolation(err)) {
      const existing = db
        .prepare("SELECT * FROM order_history WHERE date = ? AND meal = ? AND outcome = 'posted'")
        .get(decision.date, meal) as OrderHistoryRow;
      return {
        status: "already_posted",
        historyId: existing.id,
        slackTs: existing.slack_ts,
        reminderScheduledId: existing.reminder_scheduled_id,
        reminderNote: null,
        restaurantName: link.restaurantName,
        budgetCents: link.budgetCents,
        cutoffTimeLocal: decision.cutoffTimeLocal!,
      };
    }
    throw err;
  }

  const ctx: OrderPostContext = {
    restaurantName: link.restaurantName,
    cuisineTags: link.cuisineTags,
    budgetCents: link.budgetCents,
    cutoffTimeLocal: decision.cutoffTimeLocal!,
    groupOrderUrl: link.url,
    date: decision.date,
    meal,
    tomorrowPick: decision.tomorrowPick,
  };

  let slackTs: string;
  try {
    const res = await adapter.post(ctx, opts.overrideText);
    slackTs = res.messageId;
  } catch (err) {
    // Release the claim so the next attempt isn't locked out by our own row.
    db.prepare("DELETE FROM order_history WHERE id = ?").run(historyId);
    db.prepare(
      `INSERT INTO order_history
         (id, date, meal, restaurant_id, link_id, slack_ts, reminder_scheduled_id, outcome, actor, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 'failed', ?, ?)`,
    ).run(
      newId("hist"),
      decision.date,
      meal,
      link.restaurantId,
      link.id,
      opts.actor ?? "scheduled_task",
      nowIso(),
    );
    throw new Error(
      `Slack post failed for ${link.restaurantName} on ${decision.date}: ${
        err instanceof Error ? err.message : String(err)
      }. The day was not marked posted — fix Slack credentials and retry lunchbell_post_to_slack.`,
    );
  }

  // Reminder failure must not undo a successful post; report it instead.
  const cfg = getMealConfig(db, meal);
  let reminderScheduledId: string | null = null;
  let reminderNote: string | null = null;
  const reminderAt = localToEpochSeconds(
    decision.date,
    decision.reminderTimeLocal!,
    getTimezone(db),
  );
  try {
    const sched = await adapter.scheduleReminder({
      threadId: slackTs,
      postAtEpochSeconds: reminderAt,
      text: `<!here> ${cfg.reminder_lead_minutes} minutes left to get your ${meal} order in — ${formatMoney(
        link.budgetCents,
      )}/person at ${link.restaurantName}. Cutoff ${formatTime12h(cfg.cutoff_time_local)}.`,
    });
    reminderScheduledId = sched.scheduledMessageId;
  } catch (err) {
    reminderNote =
      err instanceof ReminderTooSoonError
        ? `Post succeeded, but the reminder was skipped: ${err.message}`
        : `Post succeeded, but scheduling the reminder failed: ${
            err instanceof Error ? err.message : String(err)
          }`;
  }

  db.prepare("UPDATE order_history SET slack_ts = ?, reminder_scheduled_id = ? WHERE id = ?").run(
    slackTs,
    reminderScheduledId,
    historyId,
  );
  db.prepare("UPDATE link_queue SET status = 'posted' WHERE id = ?").run(link.id);
  db.prepare("UPDATE restaurant SET last_ordered_date = ? WHERE id = ?").run(
    decision.date,
    link.restaurantId,
  );

  return {
    status: "posted",
    historyId,
    slackTs,
    reminderScheduledId,
    reminderNote,
    restaurantName: link.restaurantName,
    budgetCents: link.budgetCents,
    cutoffTimeLocal: cfg.cutoff_time_local,
  };
}

export function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

/** Undo today's post: cancel the reminder, return the link to the queue. */
export async function skipToday(
  db: DB,
  adapter: MessageAdapter,
  meal: Meal,
  opts: { date?: IsoDate; actor?: string } = {},
): Promise<{ cancelledReminder: boolean; linkReturned: boolean; note: string }> {
  const tz = getTimezone(db);
  const date = opts.date ?? todayLocal(tz);

  const posted = db
    .prepare("SELECT * FROM order_history WHERE date = ? AND meal = ? AND outcome = 'posted'")
    .get(date, meal) as OrderHistoryRow | undefined;

  let cancelledReminder = false;
  if (posted?.reminder_scheduled_id) {
    await adapter.cancelReminder(posted.reminder_scheduled_id);
    cancelledReminder = true;
  }

  if (posted) {
    db.prepare("UPDATE order_history SET outcome = 'skipped' WHERE id = ?").run(posted.id);
  } else {
    db.prepare(
      `INSERT INTO order_history
         (id, date, meal, restaurant_id, link_id, slack_ts, reminder_scheduled_id, outcome, actor, created_at)
       VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 'skipped', ?, ?)`,
    ).run(newId("hist"), date, meal, opts.actor ?? "admin", nowIso());
  }

  // The link only goes back in the queue if its own day hasn't passed.
  let linkReturned = false;
  const link = posted?.link_id
    ? (db.prepare("SELECT * FROM link_queue WHERE id = ?").get(posted.link_id) as
        | LinkQueueRow
        | undefined)
    : undefined;
  if (link && link.target_date >= todayLocal(tz)) {
    db.prepare("UPDATE link_queue SET status = 'queued' WHERE id = ?").run(link.id);
    linkReturned = true;
  } else if (link) {
    db.prepare("UPDATE link_queue SET status = 'expired' WHERE id = ?").run(link.id);
  }

  const note = posted
    ? `Marked ${date} as skipped.${cancelledReminder ? " Reminder cancelled." : ""}${
        linkReturned
          ? " The group-order link is back in the queue."
          : link
            ? " The link's date has passed, so it was expired."
            : ""
      } Note: the Slack message itself was not deleted.`
    : `Marked ${date} as skipped before anything was posted.`;

  return { cancelledReminder, linkReturned, note };
}

export function effectiveBudgetFor(db: DB, restaurant: RestaurantRow, meal: Meal): number {
  return effectiveBudgetCents(restaurant, getMealConfig(db, meal));
}
