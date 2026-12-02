import { describe, expect, it } from "vitest";

import {
  MAX_SCHEDULE_AHEAD_DAYS,
  MIN_SCHEDULE_LEAD_MS,
  parseLocalScheduleDateTime,
  resolveScheduledSend,
  scheduleBoundsError,
  scheduleDraftSchema,
} from "@/lib/mail/schedule";

const NOW = new Date("2026-01-01T00:00:00Z");

describe("schedule request parsing", () => {
  it("accepts the strict body and exact date/time shapes", () => {
    expect(
      scheduleDraftSchema.safeParse({
        version: 4,
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
        timeZone: "Asia/Karachi",
        localDate: "2026-03-10",
        localTime: "17:30",
      }).success,
    ).toBe(true);

    expect(parseLocalScheduleDateTime("2026-03-10", "17:30")).toEqual({
      year: 2026,
      month: 3,
      day: 10,
      hour: 17,
      minute: 30,
    });
  });

  it("rejects non-exact, impossible and out-of-range values", () => {
    for (const [date, time] of [
      ["2026-3-10", "17:30"],
      ["2026-03-10", "7:30"],
      ["2026-03-10", "17:30:00"],
      ["2026-02-30", "09:00"],
      ["2025-02-29", "09:00"],
      ["2026-13-01", "09:00"],
      ["2026-00-10", "09:00"],
      ["2026-04-31", "09:00"],
      ["2026-03-10", "24:00"],
      ["2026-03-10", "17:60"],
    ] as const) {
      expect(parseLocalScheduleDateTime(date, time), `${date} ${time}`).toBeNull();
    }
    expect(parseLocalScheduleDateTime("2024-02-29", "00:00")).not.toBeNull();
  });

  it("rejects extra fields, a malformed key and bad date strings at the schema", () => {
    const base = {
      version: 1,
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
      timeZone: "UTC",
      localDate: "2026-03-10",
      localTime: "17:30",
    };
    expect(scheduleDraftSchema.safeParse({ ...base, extra: true }).success).toBe(false);
    expect(scheduleDraftSchema.safeParse({ ...base, idempotencyKey: "nope" }).success).toBe(false);
    expect(scheduleDraftSchema.safeParse({ ...base, version: 0 }).success).toBe(false);
    expect(scheduleDraftSchema.safeParse({ ...base, localDate: "10/03/2026" }).success).toBe(false);
    expect(scheduleDraftSchema.safeParse({ ...base, localTime: "5pm" }).success).toBe(false);
  });
});

describe("scheduled instant resolution", () => {
  it("resolves a normal wall time in the chosen zone", () => {
    const result = resolveScheduledSend(
      { timeZone: "Asia/Karachi", localDate: "2026-03-10", localTime: "17:30" },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sendAtUtc.toISOString()).toBe("2026-03-10T12:30:00.000Z");
    // The zone-free wall clock is stored for display/history.
    expect(result.localSendTime.toISOString()).toBe("2026-03-10T17:30:00.000Z");
  });

  it("rejects an unsupported zone and an impossible wall time", () => {
    for (const input of [
      { timeZone: "Mars/Olympus_Mons", localDate: "2026-03-10", localTime: "17:30" },
      { timeZone: "UTC", localDate: "2026-02-30", localTime: "17:30" },
    ]) {
      const result = resolveScheduledSend(input, NOW);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe("invalid");
    }
  });

  it("moves a DST spring-forward gap forward in five zones", () => {
    const cases = [
      ["America/New_York", "2026-03-08", "02:30", "2026-03-08T07:30:00.000Z"],
      ["America/Los_Angeles", "2026-03-08", "02:30", "2026-03-08T10:30:00.000Z"],
      ["Europe/London", "2026-03-29", "01:30", "2026-03-29T01:30:00.000Z"],
      ["Europe/Berlin", "2026-03-29", "02:30", "2026-03-29T01:30:00.000Z"],
      ["Australia/Sydney", "2026-10-04", "02:30", "2026-10-03T16:30:00.000Z"],
    ] as const;

    for (const [timeZone, localDate, localTime, expected] of cases) {
      const result = resolveScheduledSend({ timeZone, localDate, localTime }, NOW);
      expect(result.ok, timeZone).toBe(true);
      if (!result.ok) continue;
      expect(result.sendAtUtc.toISOString(), timeZone).toBe(expected);
    }
  });

  it("picks the earlier occurrence of a DST fall-back overlap in five zones", () => {
    const cases = [
      ["America/New_York", "2026-11-01", "01:30", "2026-11-01T05:30:00.000Z"],
      ["America/Los_Angeles", "2026-11-01", "01:30", "2026-11-01T08:30:00.000Z"],
      ["Europe/London", "2026-10-25", "01:30", "2026-10-25T00:30:00.000Z"],
      ["Europe/Berlin", "2026-10-25", "02:30", "2026-10-25T00:30:00.000Z"],
      ["Australia/Sydney", "2026-04-05", "02:30", "2026-04-04T15:30:00.000Z"],
    ] as const;

    for (const [timeZone, localDate, localTime, expected] of cases) {
      const result = resolveScheduledSend({ timeZone, localDate, localTime }, NOW);
      expect(result.ok, timeZone).toBe(true);
      if (!result.ok) continue;
      expect(result.sendAtUtc.toISOString(), timeZone).toBe(expected);
    }
  });
});

describe("scheduled future bounds", () => {
  it("allows exactly one minute ahead and rejects anything sooner", () => {
    expect(MIN_SCHEDULE_LEAD_MS).toBe(60_000);
    expect(
      resolveScheduledSend({ timeZone: "UTC", localDate: "2026-01-01", localTime: "00:01" }, NOW),
    ).toMatchObject({ ok: true });
    for (const localTime of ["00:00", "23:59"]) {
      const result = resolveScheduledSend(
        {
          timeZone: "UTC",
          localDate: localTime === "23:59" ? "2025-12-31" : "2026-01-01",
          localTime,
        },
        NOW,
      );
      expect(result.ok, localTime).toBe(false);
      if (result.ok) continue;
      expect(result.reason).toBe("too-soon");
    }
  });

  it("allows exactly 366 days ahead and rejects one minute more", () => {
    expect(MAX_SCHEDULE_AHEAD_DAYS).toBe(366);
    const exact = resolveScheduledSend(
      { timeZone: "UTC", localDate: "2027-01-02", localTime: "00:00" },
      NOW,
    );
    expect(exact).toMatchObject({ ok: true });

    const tooFar = resolveScheduledSend(
      { timeZone: "UTC", localDate: "2027-01-02", localTime: "00:01" },
      NOW,
    );
    expect(tooFar.ok).toBe(false);
    if (tooFar.ok) return;
    expect(tooFar.reason).toBe("too-far");
  });

  it("exposes the same bound check to the composer", () => {
    expect(scheduleBoundsError(new Date(NOW.getTime() + 59_999), NOW)).toBe("too-soon");
    expect(scheduleBoundsError(new Date(NOW.getTime() + 60_000), NOW)).toBeNull();
    expect(
      scheduleBoundsError(
        new Date(NOW.getTime() + MAX_SCHEDULE_AHEAD_DAYS * 24 * 60 * 60_000),
        NOW,
      ),
    ).toBeNull();
    expect(
      scheduleBoundsError(
        new Date(NOW.getTime() + MAX_SCHEDULE_AHEAD_DAYS * 24 * 60 * 60_000 + 1),
        NOW,
      ),
    ).toBe("too-far");
  });
});
