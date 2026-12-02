import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  formatCountdown,
  formatDate,
  formatDateTime,
  formatMailboxTimestamp,
  formatMonth,
  formatMonthYear,
  formatTime,
} from "@/lib/datetime/format";

const ROOT = path.resolve(import.meta.dirname, "../..");
const UI_DIRS = ["src/app", "src/components"];
const SKIP_DIRS = new Set(["node_modules", ".next", "coverage"]);

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(fullPath);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      yield fullPath;
    }
  }
}

const hasSeconds = (value: string): boolean => /(?:\d{1,2}:\d{2}:\d{2})/.test(value);

describe("formatTime", () => {
  const instant = new Date("2026-11-18T21:05:00Z");

  it("renders 24-hour time without seconds", () => {
    expect(formatTime(instant, { timeZone: "UTC", locale: "en-GB" })).toBe("21:05");
  });

  it("renders 12-hour time without seconds", () => {
    expect(formatTime(instant, { timeZone: "UTC", locale: "en-US", hourCycle: 12 })).toBe(
      "9:05 PM",
    );
  });

  it("renders non-hour offsets correctly", () => {
    expect(formatTime(instant, { timeZone: "Asia/Kolkata", locale: "en-GB" })).toBe("02:35");
    expect(formatTime(instant, { timeZone: "Asia/Kathmandu", locale: "en-GB" })).toBe("02:50");
  });

  it("respects DST in at least five zones", () => {
    // Wiring tests for offset resolution: the same instant must show the
    // zone's summer and winter offsets respectively.
    const summer = new Date("2026-07-15T12:00:00Z");
    const winter = new Date("2026-01-15T12:00:00Z");

    expect(formatTime(new Date("2026-07-01T12:00:00Z"), { timeZone: "America/New_York" })).toBe(
      "08:00",
    );
    expect(formatTime(winter, { timeZone: "America/New_York" })).toBe("07:00");
    expect(formatTime(summer, { timeZone: "Australia/Adelaide" })).toBe("21:30");
    expect(formatTime(winter, { timeZone: "Australia/Adelaide" })).toBe("22:30");
    expect(formatTime(summer, { timeZone: "Europe/London" })).toBe("13:00");
    expect(formatTime(winter, { timeZone: "Europe/London" })).toBe("12:00");
    expect(formatTime(summer, { timeZone: "America/Los_Angeles" })).toBe("05:00");
    expect(formatTime(winter, { timeZone: "Pacific/Auckland" })).toBe("01:00");
  });

  it("never emits a seconds field in any locale or zone", () => {
    const locales = ["en-GB", "en-US", "de-DE", "fr-FR", "ja-JP", "ar-EG", "hi-IN"];
    const zones = [
      "UTC",
      "America/New_York",
      "Europe/London",
      "Asia/Kolkata",
      "Australia/Adelaide",
      "Pacific/Chatham",
    ];
    for (const locale of locales) {
      for (const timeZone of zones) {
        for (const hourCycle of [12, 24] as const) {
          const output = formatTime(new Date("2026-11-18T21:05:33Z"), {
            timeZone,
            locale,
            hourCycle,
          });
          expect(hasSeconds(output), `${locale}/${timeZone}/${String(hourCycle)}: ${output}`).toBe(
            false,
          );
        }
      }
    }
  });
});

describe("formatDateTime and formatDate", () => {
  const instant = new Date("2026-11-18T21:05:33Z");

  it("renders date and time with minute precision", () => {
    expect(formatDateTime(instant, { timeZone: "UTC", locale: "en-GB" })).toBe(
      "18 Nov 2026, 21:05",
    );
  });

  it("renders date-only values", () => {
    expect(formatDate(instant, { timeZone: "UTC", locale: "en-GB" })).toBe("18 Nov 2026");
  });

  it("renders a month heading", () => {
    expect(formatMonthYear(new Date("2026-11-01T00:00:00Z"), "UTC")).toBe("November 2026");
  });

  it("never emits a seconds field", () => {
    expect(hasSeconds(formatDateTime(instant, { timeZone: "Asia/Kathmandu" }))).toBe(false);
  });
});

describe("UI time rendering rule", () => {
  it("keeps Intl/locale formatting and seconds options out of UI source", async () => {
    const offenders: string[] = [];
    for (const dir of UI_DIRS) {
      for await (const file of walk(path.join(ROOT, dir))) {
        const content = await readFile(file, "utf8");
        const violations = [
          /Intl\.DateTimeFormat/.test(content) ? "Intl.DateTimeFormat" : null,
          /\.(?:toLocaleString|toLocaleTimeString|toLocaleDateString)\(/.test(content)
            ? "locale method"
            : null,
          /\bsecond\s*:\s*["']?(?:numeric|2-digit)["']?/.test(content) ? "second option" : null,
          /\bfractionalSecondDigits\b/.test(content) ? "fractionalSecondDigits" : null,
          /["'`][^"'`]*\bss\b[^"'`]*["'`]/.test(content) ? "ss token" : null,
        ].filter((entry): entry is string => entry !== null);
        if (violations.length > 0) {
          offenders.push(`${path.relative(ROOT, file)} (${violations.join(", ")})`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("explicit date order", () => {
  const instant = new Date("2026-11-18T21:05:00Z");

  it("renders day-month-year, month-day-year and year-month-day", () => {
    expect(formatDate(instant, { timeZone: "UTC", dateFormat: "dmy" })).toBe("18 Nov 2026");
    expect(formatDate(instant, { timeZone: "UTC", dateFormat: "mdy" })).toBe("Nov 18, 2026");
    expect(formatDate(instant, { timeZone: "UTC", dateFormat: "ymd" })).toBe("2026-11-18");
  });

  it("keeps the selected zone when ordering the date", () => {
    const lateUtc = new Date("2026-03-01T00:30:00Z");
    expect(formatDate(lateUtc, { timeZone: "America/Los_Angeles", dateFormat: "dmy" })).toBe(
      "28 Feb 2026",
    );
  });
});

describe("formatMailboxTimestamp", () => {
  it("shows the clock time for messages from today", () => {
    expect(
      formatMailboxTimestamp(new Date("2026-03-01T14:05:00Z"), {
        timeZone: "UTC",
        locale: "en-GB",
        now: new Date("2026-03-01T20:00:00Z"),
      }),
    ).toBe("14:05");
  });

  it("shows the date for an earlier day in the owner's zone", () => {
    expect(
      formatMailboxTimestamp(new Date("2026-03-01T00:30:00Z"), {
        timeZone: "America/Los_Angeles",
        locale: "en-GB",
        now: new Date("2026-03-01T20:00:00Z"),
      }),
    ).toBe("28 Feb 2026");
  });

  it("uses the owner's zone to decide what counts as today", () => {
    const value = new Date("2026-03-01T23:30:00Z");
    const now = new Date("2026-03-02T00:30:00Z");
    expect(formatMailboxTimestamp(value, { timeZone: "America/Los_Angeles", now })).toBe("15:30");
    expect(formatMailboxTimestamp(value, { timeZone: "UTC", now })).toBe("1 Mar 2026");
  });
});

describe("formatCountdown", () => {
  const now = new Date("2026-11-18T21:05:00Z");

  it("rounds to whole minutes and never shows seconds", () => {
    expect(formatCountdown(new Date("2026-11-18T21:09:20Z"), { now })).toBe("in 4 min");
    expect(formatCountdown(new Date("2026-11-18T21:05:20Z"), { now })).toBe("due now");
    expect(formatCountdown(new Date("2026-11-18T21:04:00Z"), { now })).toBe("due now");
  });

  it("renders larger gaps in hours and days without seconds", () => {
    expect(formatCountdown(new Date("2026-11-18T22:25:00Z"), { now })).toBe("in 1 hr 20 min");
    expect(formatCountdown(new Date("2026-11-20T21:05:00Z"), { now })).toBe("in 2 days");
    expect(formatCountdown(new Date("2026-11-20T23:05:00Z"), { now })).toBe("in 2 days 2 hr");
  });

  it("accepts an ISO timestamp and falls back safely for an invalid value", () => {
    expect(formatCountdown("2026-11-18T21:09:00Z", { now })).toBe("in 4 min");
    expect(formatCountdown("not-a-date", { now })).toBe("due now");
  });
});

describe("formatMonth", () => {
  it("renders only the month name", () => {
    expect(formatMonth(new Date("2026-11-18T21:05:00Z"), "UTC")).toBe("November");
  });

  it("respects the display zone at a month boundary", () => {
    const instant = new Date("2026-03-01T00:30:00Z");
    expect(formatMonth(instant, "UTC")).toBe("March");
    expect(formatMonth(instant, "America/Los_Angeles")).toBe("February");
  });
});
