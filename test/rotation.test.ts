import { describe, expect, it } from "vitest";
import { planRotation, type RotationCandidate } from "../src/rotation.js";
import { MON, TUE, WED, THU, FRI, seededRng } from "./helpers.js";

function cand(id: string, over: Partial<RotationCandidate> = {}): RotationCandidate {
  return { id, name: id, weight: 1, active: true, lastOrderedDate: null, ...over };
}

describe("planRotation", () => {
  it("fills every requested date when the roster is large enough", () => {
    const res = planRotation({
      candidates: [cand("a"), cand("b"), cand("c"), cand("d")],
      policy: "round_robin",
      noRepeatDays: 7,
      dates: [MON, TUE, WED, THU],
      existingByDate: {},
    });
    expect(res.picks).toHaveLength(4);
    expect(res.unfilled).toEqual([]);
  });

  it("does not repeat a restaurant within the same run", () => {
    const res = planRotation({
      candidates: [cand("a"), cand("b"), cand("c"), cand("d")],
      policy: "weighted_random",
      noRepeatDays: 7,
      dates: [MON, TUE, WED, THU],
      existingByDate: {},
      rng: seededRng([0.1, 0.4, 0.6, 0.9]),
    });
    const ids = res.picks.map((p) => p.restaurantId);
    expect(new Set(ids).size).toBe(4);
  });

  it("honors the no-repeat window against real order history", () => {
    // 'a' was ordered yesterday; with a 7-day window it must not come up today.
    const res = planRotation({
      candidates: [cand("a", { lastOrderedDate: MON }), cand("b"), cand("c")],
      policy: "weighted_random",
      noRepeatDays: 7,
      dates: [TUE],
      existingByDate: {},
      rng: seededRng([0]),
    });
    expect(res.picks[0].restaurantId).not.toBe("a");
    expect(res.picks[0].relaxed).toBe(false);
  });

  it("relaxes the window (and flags it) when every restaurant is too recent", () => {
    const res = planRotation({
      candidates: [cand("a", { lastOrderedDate: MON }), cand("b", { lastOrderedDate: MON })],
      policy: "weighted_random",
      noRepeatDays: 30,
      dates: [TUE],
      existingByDate: {},
      rng: seededRng([0]),
    });
    expect(res.picks).toHaveLength(1);
    expect(res.picks[0].relaxed).toBe(true);
    expect(res.picks[0].reason).toMatch(/relaxed/i);
  });

  it("skips dates that already have a link, and counts them against the window", () => {
    const res = planRotation({
      candidates: [cand("a"), cand("b")],
      policy: "weighted_random",
      noRepeatDays: 7,
      dates: [MON, TUE],
      existingByDate: { [MON]: "a" },
      rng: seededRng([0]),
    });
    // Monday is untouched, and Tuesday must avoid 'a' because Monday used it.
    expect(res.picks).toHaveLength(1);
    expect(res.picks[0].date).toBe(TUE);
    expect(res.picks[0].restaurantId).toBe("b");
  });

  it("excludes inactive restaurants", () => {
    const res = planRotation({
      candidates: [cand("a", { active: false }), cand("b")],
      policy: "round_robin",
      noRepeatDays: 0,
      dates: [MON, TUE],
      existingByDate: {},
    });
    expect(res.picks.map((p) => p.restaurantId)).toEqual(["b", "b"]);
  });

  it("reports unfilled days when no restaurant is active", () => {
    const res = planRotation({
      candidates: [cand("a", { active: false })],
      policy: "round_robin",
      noRepeatDays: 0,
      dates: [MON, TUE],
      existingByDate: {},
    });
    expect(res.picks).toEqual([]);
    expect(res.unfilled).toEqual([MON, TUE]);
  });

  describe("round_robin", () => {
    it("advances through roster order", () => {
      const res = planRotation({
        candidates: [cand("a"), cand("b"), cand("c")],
        policy: "round_robin",
        noRepeatDays: 0,
        dates: [MON, TUE, WED, THU],
        existingByDate: {},
      });
      expect(res.picks.map((p) => p.restaurantId)).toEqual(["a", "b", "c", "a"]);
    });

    it("resumes after whoever was ordered most recently", () => {
      const res = planRotation({
        candidates: [cand("a", { lastOrderedDate: MON }), cand("b"), cand("c")],
        policy: "round_robin",
        noRepeatDays: 0,
        dates: [TUE],
        existingByDate: {},
      });
      expect(res.picks[0].restaurantId).toBe("b");
    });
  });

  describe("weighted_random", () => {
    it("respects weights", () => {
      // 'heavy' holds 9/10 of the weight; a draw at 0.5 must land on it.
      const res = planRotation({
        candidates: [cand("heavy", { weight: 9 }), cand("light", { weight: 1 })],
        policy: "weighted_random",
        noRepeatDays: 0,
        dates: [MON],
        existingByDate: {},
        rng: seededRng([0.5]),
      });
      expect(res.picks[0].restaurantId).toBe("heavy");
    });

    it("reaches the tail of the distribution", () => {
      const res = planRotation({
        candidates: [cand("heavy", { weight: 9 }), cand("light", { weight: 1 })],
        policy: "weighted_random",
        noRepeatDays: 0,
        dates: [MON],
        existingByDate: {},
        rng: seededRng([0.95]),
      });
      expect(res.picks[0].restaurantId).toBe("light");
    });

    it("degrades to uniform instead of dividing by zero when all weights are 0", () => {
      const res = planRotation({
        candidates: [cand("a", { weight: 0 }), cand("b", { weight: 0 })],
        policy: "weighted_random",
        noRepeatDays: 0,
        dates: [MON],
        existingByDate: {},
        rng: seededRng([0.99]),
      });
      expect(["a", "b"]).toContain(res.picks[0].restaurantId);
    });
  });

  describe("manual_queue", () => {
    it("consumes the admin's sequence in order", () => {
      const res = planRotation({
        candidates: [cand("a"), cand("b"), cand("c")],
        policy: "manual_queue",
        noRepeatDays: 7,
        dates: [MON, TUE],
        existingByDate: {},
        manualQueue: ["c", "a"],
      });
      expect(res.picks.map((p) => p.restaurantId)).toEqual(["c", "a"]);
    });

    it("ignores queue entries for restaurants that no longer exist", () => {
      const res = planRotation({
        candidates: [cand("a")],
        policy: "manual_queue",
        noRepeatDays: 0,
        dates: [MON],
        existingByDate: {},
        manualQueue: ["deleted-id", "a"],
      });
      expect(res.picks[0].restaurantId).toBe("a");
    });

    it("falls back to weighted random once the queue is exhausted", () => {
      const res = planRotation({
        candidates: [cand("a"), cand("b")],
        policy: "manual_queue",
        noRepeatDays: 0,
        dates: [MON, TUE, WED],
        existingByDate: {},
        manualQueue: ["a"],
        rng: seededRng([0]),
      });
      expect(res.picks).toHaveLength(3);
      expect(res.picks[0].restaurantId).toBe("a");
      expect(res.picks[0].reason).toMatch(/manual/i);
      expect(res.picks[1].reason).toMatch(/weighted/i);
    });
  });

  it("treats noRepeatDays=0 as no restriction", () => {
    const res = planRotation({
      candidates: [cand("a", { lastOrderedDate: FRI })],
      policy: "weighted_random",
      noRepeatDays: 0,
      dates: [FRI],
      existingByDate: {},
      rng: seededRng([0]),
    });
    expect(res.picks[0].restaurantId).toBe("a");
    expect(res.picks[0].relaxed).toBe(false);
  });
});
