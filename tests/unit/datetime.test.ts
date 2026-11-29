import { describe, expect, it } from "vitest";

import {
  addDays,
  dateKeyInZone,
  formatInZone,
  formatOffset,
  isSupportedTimeZone,
  offsetMinutes,
  zonedTimeToUtc,
} from "@/lib/datetime/timezone";

/** Zones chosen to cover whole-hour, half-hour, DST and southern-hemisphere rules. */
const ZONES = [
  "America/New_York",
  "Europe/London",
  "Asia/Kolkata",
  "Australia/Sydney",
  "America/Los_Angeles",
] as const;

describe("timezone offsets", () => {
  it("computes standard and daylight offsets", () => {
    expect(offsetMinutes(new Date("2026-01-15T12:00:00Z"), "America/New_York")).toBe(-300);
    expect(offsetMinutes(new Date("2026-07-15T12:00:00Z"), "America/New_York")).toBe(-240);
    expect(offsetMinutes(new Date("2026-01-15T12:00:00Z"), "Europe/London")).toBe(0);
    expect(offsetMinutes(new Date("2026-07-15T12:00:00Z"), "Europe/London")).toBe(60);
    expect(offsetMinutes(new Date("2026-01-15T12:00:00Z"), "Asia/Kolkata")).toBe(330);
    expect(offsetMinutes(new Date("2026-01-15T12:00:00Z"), "Australia/Sydney")).toBe(660);
    expect(offsetMinutes(new Date("2026-07-15T12:00:00Z"), "Australia/Sydney")).toBe(600);
  });

  it("formats offsets including half-hour zones", () => {
    expect(formatOffset(new Date("2026-01-15T12:00:00Z"), "Asia/Kolkata")).toBe("GMT+5:30");
    expect(formatOffset(new Date("2026-01-15T12:00:00Z"), "America/New_York")).toBe("GMT-5");
    expect(formatOffset(new Date("2026-01-15T12:00:00Z"), "UTC")).toBe("GMT");
  });
});

describe("zoned wall time to UTC", () => {
  it("converts unambiguous wall times in each zone", () => {
    for (const zone of ZONES) {
      const instant = zonedTimeToUtc({ year: 2026, month: 6, day: 15, hour: 9, minute: 5 }, zone);
      // Round-trip: the instant must render back to the same wall time.
      expect(dateKeyInZone(instant, zone)).toBe("2026-06-15");
      expect(formatInZone(instant, zone)).toContain("09:05");
    }
  });

  it("resolves a spring-forward gap forward (New York)", () => {
    // 02:30 does not exist on 2026-03-08; it becomes 03:30 EDT = 07:30Z.
    const instant = zonedTimeToUtc(
      { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
      "America/New_York",
    );
    expect(instant.toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });

  it("resolves spring-forward gaps in five DST zones", () => {
    const cases = [
      {
        zone: "America/New_York",
        wall: { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
        expected: "2026-03-08T07:30:00.000Z",
      },
      {
        zone: "America/Los_Angeles",
        wall: { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
        expected: "2026-03-08T10:30:00.000Z",
      },
      {
        zone: "Europe/London",
        wall: { year: 2026, month: 3, day: 29, hour: 1, minute: 30 },
        expected: "2026-03-29T01:30:00.000Z",
      },
      {
        zone: "Europe/Berlin",
        wall: { year: 2026, month: 3, day: 29, hour: 2, minute: 30 },
        expected: "2026-03-29T01:30:00.000Z",
      },
      {
        zone: "Australia/Sydney",
        wall: { year: 2026, month: 10, day: 4, hour: 2, minute: 30 },
        expected: "2026-10-03T16:30:00.000Z",
      },
    ] as const;

    for (const { zone, wall, expected } of cases) {
      expect(zonedTimeToUtc(wall, zone).toISOString(), zone).toBe(expected);
    }
  });

  it("resolves fall-back overlaps in five DST zones using the requested occurrence", () => {
    const cases = [
      {
        zone: "America/New_York",
        wall: { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
        earlier: "2026-11-01T05:30:00.000Z",
        later: "2026-11-01T06:30:00.000Z",
      },
      {
        zone: "America/Los_Angeles",
        wall: { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
        earlier: "2026-11-01T08:30:00.000Z",
        later: "2026-11-01T09:30:00.000Z",
      },
      {
        zone: "Europe/London",
        wall: { year: 2026, month: 10, day: 25, hour: 1, minute: 30 },
        earlier: "2026-10-25T00:30:00.000Z",
        later: "2026-10-25T01:30:00.000Z",
      },
      {
        zone: "Europe/Berlin",
        wall: { year: 2026, month: 10, day: 25, hour: 2, minute: 30 },
        earlier: "2026-10-25T00:30:00.000Z",
        later: "2026-10-25T01:30:00.000Z",
      },
      {
        zone: "Australia/Sydney",
        wall: { year: 2026, month: 4, day: 5, hour: 2, minute: 30 },
        earlier: "2026-04-04T15:30:00.000Z",
        later: "2026-04-04T16:30:00.000Z",
      },
    ] as const;

    for (const { zone, wall, earlier, later } of cases) {
      expect(zonedTimeToUtc(wall, zone, "earlier").toISOString(), `${zone} earlier`).toBe(earlier);
      expect(zonedTimeToUtc(wall, zone, "later").toISOString(), `${zone} later`).toBe(later);
    }
  });

  it("picks the earlier and later occurrence in a fall-back overlap", () => {
    const wall = { year: 2026, month: 11, day: 1, hour: 1, minute: 30 };
    const earlier = zonedTimeToUtc(wall, "America/New_York", "earlier");
    const later = zonedTimeToUtc(wall, "America/New_York", "later");
    expect(earlier.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(later.toISOString()).toBe("2026-11-01T06:30:00.000Z");
  });

  it("keeps the wall time when adding days across a DST boundary", () => {
    const before = zonedTimeToUtc(
      { year: 2026, month: 3, day: 7, hour: 12, minute: 0 },
      "America/New_York",
    );
    const after = addDays(before, 1, "America/New_York");
    // Same wall clock (12:00) one day later, now in EDT (UTC-4).
    expect(after.toISOString()).toBe("2026-03-08T16:00:00.000Z");
    expect(formatInZone(after, "America/New_York")).toContain("12:00");
  });
});

describe("time zone validation", () => {
  it("accepts IANA zones and UTC", () => {
    expect(isSupportedTimeZone("UTC")).toBe(true);
    expect(isSupportedTimeZone("America/New_York")).toBe(true);
    expect(isSupportedTimeZone("Asia/Kolkata")).toBe(true);
  });

  it("rejects unknown zones and oversized input", () => {
    expect(isSupportedTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(isSupportedTimeZone("")).toBe(false);
    expect(isSupportedTimeZone("A".repeat(65))).toBe(false);
  });
});
