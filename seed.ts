/**
 * Seed a database with a realistic roster, lunch config, and a few weeks of
 * history — enough for the eval suite and for poking at the server in MCP
 * Inspector. Safe to re-run: it clears the tables it owns first.
 *
 *   npm run seed                 # writes ./lunchbell.db
 *   LUNCHBELL_DB_PATH=/tmp/x.db npm run seed
 */

import { newId, openDb, setSetting, type DB, type Meal } from "./src/db.js";
import { addDays, isWeekend, todayLocal } from "./src/dates.js";

const RESTAURANTS = [
  { name: "Thai Basil", tags: ["thai", "noodles"], weight: 1.5, notes: null, budget: null },
  { name: "Sushi Ren", tags: ["japanese", "sushi"], weight: 1.0, notes: "Slow on Fridays.", budget: 2600 },
  { name: "Taqueria Luna", tags: ["mexican", "tacos"], weight: 2.0, notes: null, budget: 1800 },
  { name: "Pho Saigon", tags: ["vietnamese", "soup"], weight: 1.0, notes: null, budget: null },
  { name: "Nonna's Pizza", tags: ["italian", "pizza"], weight: 1.0, notes: "Closed Mondays.", budget: null },
  { name: "Green Bowl", tags: ["salads", "healthy"], weight: 0.5, notes: "The salad option.", budget: null },
  { name: "Seoul Kitchen", tags: ["korean", "bbq"], weight: 1.0, notes: null, budget: 2400 },
  { name: "Curry House", tags: ["indian", "curry"], weight: 1.0, notes: null, budget: null },
] as const;

function seed(db: DB) {
  db.prepare("DELETE FROM order_history").run();
  db.prepare("DELETE FROM link_queue").run();
  db.prepare("DELETE FROM restaurant").run();

  const tz = "America/Los_Angeles";
  const today = todayLocal(tz);

  setSetting(db, "timezone", tz);
  setSetting(db, "rotation_policy", "weighted_random");
  setSetting(db, "no_repeat_days", "7");
  setSetting(db, "slack_channel", process.env.SLACK_CHANNEL_ID ?? "");
  setSetting(db, "skip_dates", JSON.stringify([]));
  setSetting(db, "manual_queue", JSON.stringify([]));
  setSetting(db, "provisioning_horizon_days", "4");
  setSetting(db, "low_queue_threshold", "2");

  db.prepare(
    `UPDATE meal_config SET default_budget_cents = 2000, post_time_local = '08:30',
       cutoff_time_local = '10:45', reminder_lead_minutes = 15, enabled = 1 WHERE meal = 'lunch'`,
  ).run();

  const ids: string[] = [];
  const insert = db.prepare(
    `INSERT INTO restaurant
       (id, name, platform, store_url, cuisine_tags, budget_override_cents, weight, active, notes, last_ordered_date)
     VALUES (?, ?, 'doordash', ?, ?, ?, ?, 1, ?, NULL)`,
  );
  for (const r of RESTAURANTS) {
    const id = newId("rest");
    ids.push(id);
    insert.run(
      id,
      r.name,
      `https://www.doordash.com/store/${r.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      JSON.stringify(r.tags),
      r.budget,
      r.weight,
      r.notes,
    );
  }

  // Three weeks of plausible past lunches, one per weekday, cycling the roster.
  const pastWeekdays: string[] = [];
  let cursor = addDays(today, -1);
  while (pastWeekdays.length < 15) {
    if (!isWeekend(cursor)) pastWeekdays.push(cursor);
    cursor = addDays(cursor, -1);
  }
  pastWeekdays.reverse();

  const meal: Meal = "lunch";
  const histInsert = db.prepare(
    `INSERT INTO order_history
       (id, date, meal, restaurant_id, link_id, slack_ts, reminder_scheduled_id, outcome, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'seed', ?)`,
  );
  const linkInsert = db.prepare(
    `INSERT INTO link_queue
       (id, restaurant_id, meal, target_date, group_order_url, budget_cents, created_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const lastOrdered = new Map<string, string>();
  pastWeekdays.forEach((date, i) => {
    const restaurantId = ids[i % ids.length];
    const linkId = newId("link");
    linkInsert.run(
      linkId,
      restaurantId,
      meal,
      date,
      `https://www.doordash.com/group-order/seed-${i}`,
      2000,
      `${date}T08:00:00.000Z`,
      "posted",
    );
    histInsert.run(
      newId("hist"),
      date,
      meal,
      restaurantId,
      linkId,
      `17${String(1000000 + i)}.000${i}`,
      "posted",
      `${date}T08:30:00.000Z`,
    );
    lastOrdered.set(restaurantId, date);
  });

  // One skipped day for history filtering to have something to find.
  const skipped = pastWeekdays[pastWeekdays.length - 3];
  db.prepare("UPDATE order_history SET outcome = 'skipped' WHERE date = ? AND meal = ?").run(
    skipped,
    meal,
  );

  const setLast = db.prepare("UPDATE restaurant SET last_ordered_date = ? WHERE id = ?");
  for (const [id, date] of lastOrdered) setLast.run(date, id);

  // Leave the queue deliberately shallow: one upcoming day covered, the rest
  // empty, so get_provisioning_plan and the low-queue warning both have work.
  let next = addDays(today, 1);
  while (isWeekend(next)) next = addDays(next, 1);
  const stale = [...lastOrdered.entries()].sort((a, b) => a[1].localeCompare(b[1]))[0][0];
  linkInsert.run(
    newId("link"),
    stale,
    meal,
    next,
    "https://www.doordash.com/group-order/seed-upcoming",
    2000,
    new Date().toISOString(),
    "queued",
  );

  const name = (id: string) =>
    (db.prepare("SELECT name FROM restaurant WHERE id = ?").get(id) as { name: string }).name;

  console.log(`Seeded ${RESTAURANTS.length} restaurants and ${pastWeekdays.length} days of history.`);
  console.log(`Today is ${today}. One queued link: ${next} → ${name(stale)}.`);
  console.log(`Queue is intentionally shallow so lunchbell_get_provisioning_plan has work to do.`);
}

const db = openDb();
seed(db);
db.close();
