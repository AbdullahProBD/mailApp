import { describe, expect, it } from "vitest";

import { resolveDateTimePreset, isDateTimePresetWithinBounds } from "./presets";
import { dateKeyInZone, dateTimePartsInZone } from "./timezone";

describe("date-time presets", () => {
  it("resolves later today in the selected zone, or tomorrow if 17:00 passed", () => {
    const before = resolveDateTimePreset(
      "later-today",
      "America/New_York",
      new Date("2026-03-15T13:00:00Z"),
    );
    expect(dateKeyInZone(before.instant, before.timeZone)).toBe("2026-03-15");
    expect(dateTimePartsInZone(before.instant, before.timeZone).hour).toBe(17);

    const after = resolveDateTimePreset(
      "later-today",
      "America/New_York",
      new Date("2026-03-15T22:30:00Z"),
    );
    expect(dateKeyInZone(after.instant, after.timeZone)).toBe("2026-03-16");
    expect(dateTimePartsInZone(after.instant, after.timeZone).hour).toBe(9);
  });

  it("computes tomorrow and the next Monday in calendar days across month/year boundaries", () => {
    const tomorrow = resolveDateTimePreset(
      "tomorrow-morning",
      "Europe/London",
      new Date("2026-12-31T12:00:00Z"),
    );
    expect(dateKeyInZone(tomorrow.instant, tomorrow.timeZone)).toBe("2027-01-01");
    expect(dateTimePartsInZone(tomorrow.instant, tomorrow.timeZone).hour).toBe(9);

    const monday = resolveDateTimePreset(
      "next-monday",
      "Europe/London",
      new Date("2026-03-16T08:00:00Z"),
    );
    expect(dateKeyInZone(monday.instant, monday.timeZone)).toBe("2026-03-23");
    expect(dateTimePartsInZone(monday.instant, monday.timeZone).hour).toBe(9);
  });

  it("keeps the chosen zone and resolves a preset through a DST transition", () => {
    const result = resolveDateTimePreset(
      "tomorrow-morning",
      "America/New_York",
      new Date("2026-03-07T15:00:00Z"),
    );
    expect(result.timeZone).toBe("America/New_York");
    expect(result.instant.toISOString()).toBe("2026-03-08T13:00:00.000Z");
  });

  it("reports preset dates outside date-picker bounds", () => {
    expect(
      isDateTimePresetWithinBounds(
        "tomorrow-morning",
        "UTC",
        new Date("2026-03-15T12:00:00Z"),
        "2026-03-20",
      ),
    ).toBe(false);
    expect(
      isDateTimePresetWithinBounds(
        "tomorrow-morning",
        "UTC",
        new Date("2026-03-15T12:00:00Z"),
        undefined,
        "2026-03-16",
      ),
    ).toBe(true);
  });
});
