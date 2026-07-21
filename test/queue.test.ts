import { beforeEach, describe, expect, it } from "vitest";
import { type DB, getTimezone, setSetting } from "../src/db.js";
import { nextWeekdays, todayLocal } from "../src/dates.js";
import { buildPlan, expireStaleLinks, getLiveLink, insertLink, queueDepth } from "../src/queue.js";
import { addLink, addRestaurant, testDb, MON, TUE, WED, THU, FRI } from "./helpers.js";

describe("link queue", () => {
  let db: DB;
  beforeEach(() => {
    db = testDb();
  });

  it("rejects a second live link for the same day and meal", () => {
    const a = addRestaurant(db, "Thai Basil");
    const b = addRestaurant(db, "Sushi Ren");
    insertLink(db, { restaurantId: a, meal: "lunch", targetDate: TUE, url: "https://x", budgetCents: 2000 });

    // The partial unique index is what stops a double provisioning run from
    // stacking two group orders onto one lunch.
    expect(() =>
      insertLink(db, { restaurantId: b, meal: "lunch", targetDate: TUE, url: "https://y", budgetCents: 2000 }),
    ).toThrow();
  });

  it("allows a replacement link once the original is cancelled", () => {
    const a = addRestaurant(db, "Thai Basil");
    const b = addRestaurant(db, "Sushi Ren");
    const first = insertLink(db, {
      restaurantId: a,
      meal: "lunch",
      targetDate: TUE,
      url: "https://x",
      budgetCents: 2000,
    });
    db.prepare("UPDATE link_queue SET status = 'cancelled' WHERE id = ?").run(first.id);

    const second = insertLink(db, {
      restaurantId: b,
      meal: "lunch",
      targetDate: TUE,
      url: "https://y",
      budgetCents: 2000,
    });
    expect(getLiveLink(db, "lunch", TUE)?.id).toBe(second.id);
  });

  it("allows different meals on the same day", () => {
    const a = addRestaurant(db, "Thai Basil");
    insertLink(db, { restaurantId: a, meal: "lunch", targetDate: TUE, url: "https://x", budgetCents: 2000 });
    expect(() =>
      insertLink(db, {
        restaurantId: a,
        meal: "dinner",
        targetDate: TUE,
        url: "https://y",
        budgetCents: 2500,
      }),
    ).not.toThrow();
  });

  it("expires queued links whose day has passed", () => {
    const a = addRestaurant(db, "Thai Basil");
    addLink(db, a, MON);
    const changed = expireStaleLinks(db, WED);
    expect(changed).toBe(1);
    expect(getLiveLink(db, "lunch", MON)).toBeUndefined();
  });

  it("does not expire links for today", () => {
    const a = addRestaurant(db, "Thai Basil");
    addLink(db, a, WED);
    expect(expireStaleLinks(db, WED)).toBe(0);
  });
});

describe("buildPlan", () => {
  let db: DB;
  beforeEach(() => {
    db = testDb();
  });

  it("marks provisioned days as queued and the rest as planned", () => {
    const a = addRestaurant(db, "Thai Basil");
    addRestaurant(db, "Sushi Ren");
    addRestaurant(db, "Taco Loco");
    addRestaurant(db, "Pho House");
    addLink(db, a, MON);

    const plan = buildPlan(db, "lunch", 4, { fromDate: MON });
    expect(plan.map((p) => p.date)).toEqual([MON, TUE, WED, THU]);
    expect(plan[0].state).toBe("queued");
    expect(plan[0].restaurantName).toBe("Thai Basil");
    expect(plan.slice(1).every((p) => p.state === "planned")).toBe(true);
  });

  it("skips weekends when building the horizon", () => {
    addRestaurant(db, "Thai Basil");
    const plan = buildPlan(db, "lunch", 3, { fromDate: FRI });
    // Fri -> Mon -> Tue, never Sat/Sun.
    expect(plan.map((p) => p.date)).toEqual([FRI, "2026-07-27", "2026-07-28"]);
  });

  it("skips configured holidays", () => {
    addRestaurant(db, "Thai Basil");
    setSetting(db, "skip_dates", JSON.stringify([TUE]));
    const plan = buildPlan(db, "lunch", 3, { fromDate: MON });
    expect(plan.map((p) => p.date)).toEqual([MON, WED, THU]);
  });

  it("reports unfillable days when the roster is empty", () => {
    const plan = buildPlan(db, "lunch", 2, { fromDate: MON });
    expect(plan.every((p) => p.state === "unfillable")).toBe(true);
  });
});

describe("queueDepth", () => {
  it("counts consecutive covered days from today, stopping at the first gap", () => {
    const db = testDb();
    const a = addRestaurant(db, "Thai Basil");
    const b = addRestaurant(db, "Sushi Ren");
    const c = addRestaurant(db, "Taco Loco");

    // The horizon is relative to the real clock, so derive the business days
    // the same way queueDepth does rather than hardcoding dates.
    const today = todayLocal(getTimezone(db));
    const [d1, d2, d3, d4] = nextWeekdays(today, 4);

    // Cover the first two days, skip the third, cover the fourth.
    addLink(db, a, d1);
    addLink(db, b, d2);
    addLink(db, c, d4);

    const depth = queueDepth(db, "lunch", 4);
    // Depth stops at the gap on day 3, even though day 4 has a link — a hole
    // tomorrow matters more than coverage later in the week.
    expect(depth.depth).toBe(2);
    expect(depth.coveredDates).toEqual([d1, d2, d4]);
    expect(depth.missingDates).toEqual([d3]);
    expect(depth.lowQueueWarning).toBeNull();
  });

  it("warns when depth is below the threshold", () => {
    const db = testDb();
    addRestaurant(db, "Thai Basil");
    const depth = queueDepth(db, "lunch", 4);
    expect(depth.depth).toBe(0);
    expect(depth.lowQueueWarning).toMatch(/lunchbell_get_provisioning_plan/);
  });
});
