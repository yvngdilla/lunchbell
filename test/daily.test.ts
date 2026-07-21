import { beforeEach, describe, expect, it } from "vitest";
import { NoopAdapter } from "../src/adapters.js";
import { decideDaily, postDaily, skipToday } from "../src/daily.js";
import { type DB, setSetting } from "../src/db.js";
import { addLink, addRestaurant, testDb, MON, TUE, SAT } from "./helpers.js";

describe("decideDaily — state machine", () => {
  let db: DB;
  beforeEach(() => {
    db = testDb();
  });

  it("skips weekends", () => {
    const r = addRestaurant(db, "Thai Basil");
    addLink(db, r, SAT);
    expect(decideDaily(db, "lunch", { date: SAT }).action).toBe("skip");
  });

  it("skips dates on the skip list", () => {
    const r = addRestaurant(db, "Thai Basil");
    addLink(db, r, TUE);
    setSetting(db, "skip_dates", JSON.stringify([TUE]));
    const d = decideDaily(db, "lunch", { date: TUE });
    expect(d.action).toBe("skip");
    expect(d.reason).toMatch(/skip list/i);
  });

  it("skips when the meal is disabled", () => {
    db.prepare("UPDATE meal_config SET enabled = 0 WHERE meal = 'lunch'").run();
    const d = decideDaily(db, "lunch", { date: TUE });
    expect(d.action).toBe("skip");
    expect(d.reason).toMatch(/not enabled/i);
  });

  it("alerts the admin when the queue is empty", () => {
    addRestaurant(db, "Thai Basil");
    const d = decideDaily(db, "lunch", { date: TUE });
    expect(d.action).toBe("alert_admin");
    // The error should name the fix, not just the problem.
    expect(d.reason).toMatch(/lunchbell_get_provisioning_plan/);
  });

  it("returns post with full context when a link is queued", () => {
    const r = addRestaurant(db, "Thai Basil", { tags: ["thai"] });
    addLink(db, r, TUE, { budgetCents: 2200 });
    const d = decideDaily(db, "lunch", { date: TUE });
    expect(d.action).toBe("post");
    expect(d.link?.restaurantName).toBe("Thai Basil");
    expect(d.link?.budgetCents).toBe(2200);
    expect(d.link?.cuisineTags).toEqual(["thai"]);
    expect(d.cutoffTimeLocal).toBe("10:45");
    expect(d.reminderTimeLocal).toBe("10:30");
  });

  it("alerts rather than crashing when a link points at a missing restaurant", () => {
    const r = addRestaurant(db, "Ghost Kitchen");
    addLink(db, r, TUE);
    db.pragma("foreign_keys = OFF");
    db.prepare("DELETE FROM restaurant WHERE id = ?").run(r);
    const d = decideDaily(db, "lunch", { date: TUE });
    expect(d.action).toBe("alert_admin");
  });

  it("ignores cancelled and expired links", () => {
    const r = addRestaurant(db, "Thai Basil");
    addLink(db, r, TUE, { status: "cancelled" });
    expect(decideDaily(db, "lunch", { date: TUE }).action).toBe("alert_admin");
  });
});

describe("postDaily — idempotency", () => {
  let db: DB;
  let adapter: NoopAdapter;

  beforeEach(() => {
    db = testDb();
    adapter = new NoopAdapter();
  });

  it("posts once, schedules a reminder, and records history", async () => {
    const r = addRestaurant(db, "Thai Basil", { tags: ["thai"] });
    addLink(db, r, TUE, { budgetCents: 2000 });

    const res = await postDaily(db, adapter, "lunch", { date: TUE });

    expect(res.status).toBe("posted");
    expect(adapter.posts).toHaveLength(1);
    expect(adapter.reminders).toHaveLength(1);
    expect(res.reminderScheduledId).toBeTruthy();

    const hist = db
      .prepare("SELECT * FROM order_history WHERE date = ? AND outcome = 'posted'")
      .get(TUE) as { slack_ts: string; restaurant_id: string };
    expect(hist.slack_ts).toBe(res.slackTs);
    expect(hist.restaurant_id).toBe(r);

    const link = db.prepare("SELECT status FROM link_queue WHERE restaurant_id = ?").get(r) as {
      status: string;
    };
    expect(link.status).toBe("posted");

    const rest = db.prepare("SELECT last_ordered_date FROM restaurant WHERE id = ?").get(r) as {
      last_ordered_date: string;
    };
    expect(rest.last_ordered_date).toBe(TUE);
  });

  it("does not double-post when called twice on the same day", async () => {
    const r = addRestaurant(db, "Thai Basil");
    addLink(db, r, TUE);

    const first = await postDaily(db, adapter, "lunch", { date: TUE });
    const second = await postDaily(db, adapter, "lunch", { date: TUE });

    expect(first.status).toBe("posted");
    expect(second.status).toBe("already_posted");
    expect(adapter.posts).toHaveLength(1);
    expect(adapter.reminders).toHaveLength(1);

    const count = db
      .prepare("SELECT COUNT(*) AS n FROM order_history WHERE date = ? AND outcome = 'posted'")
      .get(TUE) as { n: number };
    expect(count.n).toBe(1);
  });

  it("leaves the day unposted when Slack fails, so a retry can succeed", async () => {
    const r = addRestaurant(db, "Thai Basil");
    addLink(db, r, TUE);

    let shouldFail = true;
    const flaky = new NoopAdapter();
    const realPost = flaky.post.bind(flaky);
    flaky.post = async (ctx) => {
      if (shouldFail) throw new Error("slack exploded");
      return realPost(ctx);
    };

    await expect(postDaily(db, flaky, "lunch", { date: TUE })).rejects.toThrow(/slack exploded/);

    // Failure is recorded, but the day is not claimed as posted.
    const posted = db
      .prepare("SELECT COUNT(*) AS n FROM order_history WHERE date = ? AND outcome = 'posted'")
      .get(TUE) as { n: number };
    expect(posted.n).toBe(0);
    const failed = db
      .prepare("SELECT COUNT(*) AS n FROM order_history WHERE date = ? AND outcome = 'failed'")
      .get(TUE) as { n: number };
    expect(failed.n).toBe(1);

    shouldFail = false;
    const retry = await postDaily(db, flaky, "lunch", { date: TUE });
    expect(retry.status).toBe("posted");
  });

  it("keeps the post when only the reminder fails", async () => {
    const r = addRestaurant(db, "Thai Basil");
    addLink(db, r, TUE);

    const adapterNoReminder = new NoopAdapter();
    adapterNoReminder.scheduleReminder = async () => {
      throw new Error("post_at is in the past");
    };

    const res = await postDaily(db, adapterNoReminder, "lunch", { date: TUE });
    expect(res.status).toBe("posted");
    expect(res.reminderScheduledId).toBeNull();
    expect(res.reminderNote).toMatch(/reminder/i);
  });

  it("refuses to post on a day the state machine says to skip", async () => {
    const r = addRestaurant(db, "Thai Basil");
    addLink(db, r, SAT);
    await expect(postDaily(db, adapter, "lunch", { date: SAT })).rejects.toThrow(/weekend/i);
  });
});

describe("skipToday", () => {
  it("cancels the reminder and returns a future link to the queue", async () => {
    const db = testDb();
    const adapter = new NoopAdapter();
    const r = addRestaurant(db, "Thai Basil");
    const linkId = addLink(db, r, TUE);

    await postDaily(db, adapter, "lunch", { date: TUE });
    // Skipping a past day expires the link; use a far-future date to test the
    // return-to-queue path deterministically.
    db.prepare("UPDATE link_queue SET target_date = '2099-01-01' WHERE id = ?").run(linkId);

    const res = await skipToday(db, adapter, "lunch", { date: TUE });

    expect(res.cancelledReminder).toBe(true);
    expect(adapter.cancelled).toHaveLength(1);
    expect(res.linkReturned).toBe(true);
    const link = db.prepare("SELECT status FROM link_queue WHERE id = ?").get(linkId) as {
      status: string;
    };
    expect(link.status).toBe("queued");

    const posted = db
      .prepare("SELECT COUNT(*) AS n FROM order_history WHERE date = ? AND outcome = 'posted'")
      .get(TUE) as { n: number };
    expect(posted.n).toBe(0);
  });

  it("records a skip even when nothing was posted", async () => {
    const db = testDb();
    const adapter = new NoopAdapter();
    const res = await skipToday(db, adapter, "lunch", { date: MON });
    expect(res.cancelledReminder).toBe(false);
    const row = db.prepare("SELECT outcome FROM order_history WHERE date = ?").get(MON) as {
      outcome: string;
    };
    expect(row.outcome).toBe("skipped");
  });
});
