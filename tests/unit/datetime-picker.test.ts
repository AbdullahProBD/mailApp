import { describe, expect, it } from "vitest";

import { dateKeyInZone, dateTimePartsInZone, zonedTimeToUtc } from "@/lib/datetime/timezone";

describe("date-time picker wall-time contract", () => {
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

  it("returns a UTC instant and the IANA zone for edited wall-time fields", () => {
    for (const { zone, wall, expected } of cases) {
      const result = { instant: zonedTimeToUtc(wall, zone), timeZone: zone };
      expect(result.instant.toISOString(), zone).toBe(expected);
      expect(dateKeyInZone(result.instant, result.timeZone), zone).toBe(
        `${String(wall.year).padStart(4, "0")}-${String(wall.month).padStart(2, "0")}-${String(wall.day).padStart(2, "0")}`,
      );
    }
  });

  it("round-trips an instant through its displayed date, time and zone", () => {
    for (const { zone, expected } of cases) {
      const value = { instant: new Date(expected), timeZone: zone };
      const displayed = dateTimePartsInZone(value.instant, value.timeZone);
      const resolved = zonedTimeToUtc({ ...displayed, second: 0 }, value.timeZone);
      expect(dateKeyInZone(resolved, value.timeZone), zone).toBe(
        dateKeyInZone(value.instant, value.timeZone),
      );
      expect(resolved.getUTCHours() * 60 + resolved.getUTCMinutes(), zone).toBe(
        value.instant.getUTCHours() * 60 + value.instant.getUTCMinutes(),
      );
    }
  });
});
