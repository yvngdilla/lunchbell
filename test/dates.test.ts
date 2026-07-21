import { describe, expect, it } from "vitest";
import {
  addDays,
  daysBetween,
  formatTime12h,
  isWeekend,
  localToEpochSeconds,
  nextWeekdays,
  subtractMinutes,
  todayLocal,
} from "../src/dates.js";
import { FRI, MON, SAT, SUN } from "./helpers.js";

describe("date helpers", () => {
  it("adds days across month boundaries", () => {
    expect(addDays("2026-07-31", 1)).toBe("2026-08-01");
    expect(addDays("2026-01-01", -1)).toBe("2025-12-31");
  });

  it("adds days across a DST boundary without drifting", () => {
    // US DST ends 2026-11-01; naive local-midnight math slips a day here.
    expect(addDays("2026-10-31", 2)).toBe("2026-11-02");
    expect(addDays("2026-03-07", 2)).toBe("2026-03-09");
  });

  it("computes day differences", () => {
    expect(daysBetween(MON, FRI)).toBe(4);
    expect(daysBetween(FRI, MON)).toBe(-4);
    expect(daysBetween(MON, MON)).toBe(0);
  });

  it("identifies weekends", () => {
    expect(isWeekend(SAT)).toBe(true);
    expect(isWeekend(SUN)).toBe(true);
    expect(isWeekend(MON)).toBe(false);
  });

  it("lists weekdays, skipping the weekend", () => {
    expect(nextWeekdays(FRI, 3)).toEqual([FRI, "2026-07-27", "2026-07-28"]);
    expect(nextWeekdays(SAT, 2)).toEqual(["2026-07-27", "2026-07-28"]);
  });

  it("subtracts minutes, clamping at midnight", () => {
    expect(subtractMinutes("10:45", 15)).toBe("10:30");
    expect(subtractMinutes("10:00", 90)).toBe("08:30");
    expect(subtractMinutes("00:10", 30)).toBe("00:00");
  });

  it("formats 12-hour times", () => {
    expect(formatTime12h("10:45")).toBe("10:45am");
    expect(formatTime12h("13:05")).toBe("1:05pm");
    expect(formatTime12h("00:30")).toBe("12:30am");
    expect(formatTime12h("12:00")).toBe("12:00pm");
  });

  describe("localToEpochSeconds", () => {
    it("resolves a PDT wall time to the right instant", () => {
      // 2026-07-21 10:30 PDT (UTC-7) === 17:30 UTC.
      const ts = localToEpochSeconds("2026-07-21", "10:30", "America/Los_Angeles");
      expect(new Date(ts * 1000).toISOString()).toBe("2026-07-21T17:30:00.000Z");
    });

    it("resolves a PST wall time (standard time, UTC-8)", () => {
      const ts = localToEpochSeconds("2026-12-15", "10:30", "America/Los_Angeles");
      expect(new Date(ts * 1000).toISOString()).toBe("2026-12-15T18:30:00.000Z");
    });

    it("handles a timezone east of UTC", () => {
      const ts = localToEpochSeconds("2026-07-21", "09:00", "Europe/Berlin");
      expect(new Date(ts * 1000).toISOString()).toBe("2026-07-21T07:00:00.000Z");
    });

    it("handles a half-hour offset", () => {
      const ts = localToEpochSeconds("2026-07-21", "12:00", "Asia/Kolkata");
      expect(new Date(ts * 1000).toISOString()).toBe("2026-07-21T06:30:00.000Z");
    });

    it("handles midnight without rolling the date", () => {
      const ts = localToEpochSeconds("2026-07-21", "00:00", "America/Los_Angeles");
      expect(new Date(ts * 1000).toISOString()).toBe("2026-07-21T07:00:00.000Z");
    });
  });

  it("returns the local date for a given instant", () => {
    // 2026-07-22 02:00 UTC is still 2026-07-21 in Los Angeles.
    const instant = new Date("2026-07-22T02:00:00Z");
    expect(todayLocal("America/Los_Angeles", instant)).toBe("2026-07-21");
    expect(todayLocal("UTC", instant)).toBe("2026-07-22");
  });
});
