import { describe, expect, it } from "vitest";

import {
  BATCH_ATTACHMENT_WARNING,
  BATCH_ERRORS,
  BATCH_FALLBACK_ERROR,
  batchAttachmentGate,
  batchErrorMessage,
  batchIdempotencyKey,
  batchIntervalOptions,
  batchRecipientPayload,
  batchQuotaCheck,
  batchQuotaOverflowMessage,
  batchSpacingRate,
  batchTimelineSummary,
  batchWallClockParts,
  defaultBatchIntervalSeconds,
  formatBatchIntervalLabel,
  initialBatchShiftValue,
  moveBatchMessage,
  parseBatchRecipientList,
  retainBatchKey,
  validateBatchIntent,
} from "@/lib/mail/batch-ui";

const hasClockSeconds = (value: string): boolean => /\b\d{1,2}:\d{2}:\d{2}\b/u.test(value);

describe("batch recipient preview", () => {
  it("parses named and bare recipients, reports invalid fragments and removes duplicates", () => {
    const preview = parseBatchRecipientList(
      "ada@example.com, Ada <ADA@example.com>; not-an-address\nGrace <grace@example.com>",
    );

    expect(preview.recipients).toEqual([
      { address: "ada@example.com", name: null },
      { address: "grace@example.com", name: "Grace" },
    ]);
    expect(preview.invalid).toEqual(["not-an-address"]);
    expect(preview.duplicateCount).toBe(1);
    expect(batchRecipientPayload(preview.recipients)).toEqual([
      { address: "ada@example.com", name: null },
      { address: "grace@example.com", name: "Grace" },
    ]);
  });

  it("keeps commas inside quoted display names and reports zero valid recipients", () => {
    const preview = parseBatchRecipientList('"Lovelace, Ada" <ada@example.com>');
    expect(preview.recipients).toEqual([{ address: "ada@example.com", name: "Lovelace, Ada" }]);
    expect(preview.invalid).toEqual([]);
    expect(preview.duplicateCount).toBe(0);

    expect(parseBatchRecipientList("not-an-address, also-not-an-address")).toMatchObject({
      recipients: [],
      invalid: ["not-an-address", "also-not-an-address"],
      duplicateCount: 0,
    });
    expect(parseBatchRecipientList("")).toEqual({
      recipients: [],
      invalid: [],
      duplicateCount: 0,
    });
  });
});

describe("batch spacing defaults", () => {
  it("uses the owner default when valid and otherwise falls back to 20 seconds", () => {
    expect(defaultBatchIntervalSeconds(undefined)).toBe(20);
    expect(defaultBatchIntervalSeconds(45)).toBe(45);
    expect(defaultBatchIntervalSeconds(4)).toBe(20);
    expect(defaultBatchIntervalSeconds(3_601)).toBe(20);
  });

  it("offers the presets plus a valid custom owner value", () => {
    expect(batchIntervalOptions(20)).toEqual([10, 20, 30, 60, 120, 300]);
    expect(batchIntervalOptions(45)).toEqual([10, 20, 30, 45, 60, 120, 300]);
    expect(batchIntervalOptions(4)).toEqual([10, 20, 30, 60, 120, 300]);
  });

  it("formats labels and rates without a clock-seconds field", () => {
    expect(formatBatchIntervalLabel(10)).toBe("10 seconds");
    expect(formatBatchIntervalLabel(60)).toBe("1 minute");
    expect(formatBatchIntervalLabel(120)).toBe("2 minutes");
    expect(formatBatchIntervalLabel(45)).toBe("45 seconds");

    expect(batchSpacingRate(10)).toBe("6 per minute");
    expect(batchSpacingRate(20)).toBe("3 per minute");
    expect(batchSpacingRate(30)).toBe("2 per minute");
    expect(batchSpacingRate(60)).toBe("1 per minute");
    expect(batchSpacingRate(120)).toBe("1 every 2 minutes");
    expect(batchSpacingRate(300)).toBe("1 every 5 minutes");
    expect(batchSpacingRate(45)).toBe("80 per hour");
  });
});

describe("batch timeline summary", () => {
  it("matches the 30-message example and never renders clock seconds", () => {
    const summary = batchTimelineSummary({
      total: 30,
      startAt: new Date("2026-03-10T15:00:00.000Z"),
      intervalSeconds: 20,
      timeZone: "Asia/Karachi",
      hourCycle: 12,
      locale: "en-US",
    });

    expect(summary.lastAt.toISOString()).toBe("2026-03-10T15:09:40.000Z");
    expect(summary.firstTime).toBe("8:00 PM");
    expect(summary.lastTime).toBe("8:09 PM");
    expect(summary.rate).toBe("3 per minute");
    expect(summary.summary).toBe("30 messages, 8:00 PM to 8:09 PM, 3 per minute");
    expect(hasClockSeconds(summary.summary)).toBe(false);
  });

  it("uses singular copy for one message and a safe empty state", () => {
    const single = batchTimelineSummary({
      total: 1,
      startAt: new Date("2026-03-10T15:00:00.000Z"),
      intervalSeconds: 60,
      timeZone: "Asia/Karachi",
      hourCycle: 24,
      locale: "en-GB",
    });
    expect(single.summary).toBe("1 message at 20:00, 1 per minute");
    expect(hasClockSeconds(single.summary)).toBe(false);

    const empty = batchTimelineSummary({
      total: 0,
      startAt: new Date("2026-03-10T15:00:00.000Z"),
      intervalSeconds: 20,
      timeZone: "Asia/Karachi",
    });
    expect(empty.summary).toBe("No messages");
  });

  it("formats the chosen instant as strict wall-clock request parts", () => {
    expect(batchWallClockParts(new Date("2026-03-10T15:00:00.000Z"), "Asia/Karachi")).toEqual({
      localDate: "2026-03-10",
      localTime: "20:00",
    });
  });

  it("opens the shift picker on the next message, rounded up to a whole minute", () => {
    const now = new Date("2026-03-10T10:00:00.000Z");
    expect(initialBatchShiftValue("2026-03-11T04:00:40.000Z", "Asia/Karachi", now)).toEqual({
      instant: new Date("2026-03-11T04:01:00.000Z"),
      timeZone: "Asia/Karachi",
    });
  });

  it("falls back to later today when the next instant is missing, invalid, past or too far", () => {
    const now = new Date("2026-03-10T10:00:00.000Z");
    const fallback = { instant: new Date("2026-03-10T12:00:00.000Z"), timeZone: "Asia/Karachi" };

    expect(initialBatchShiftValue(null, "Asia/Karachi", now)).toEqual(fallback);
    expect(initialBatchShiftValue("not-a-date", "Asia/Karachi", now)).toEqual(fallback);
    expect(initialBatchShiftValue("2026-03-10T09:59:00.000Z", "Asia/Karachi", now)).toEqual(
      fallback,
    );
    expect(initialBatchShiftValue("2027-04-01T12:00:00.000Z", "Asia/Karachi", now)).toEqual(
      fallback,
    );
  });

  it("moves one waiting message without mutating the current order", () => {
    const order = ["a", "b", "c"];

    expect(moveBatchMessage(order, 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveBatchMessage(order, 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveBatchMessage(order, 0, -1)).toEqual(order);
    expect(moveBatchMessage(order, 2, 1)).toEqual(order);
    expect(moveBatchMessage(order, 9, -1)).toEqual(order);
    expect(order).toEqual(["a", "b", "c"]);
  });

  it("uses tomorrow morning when later today is inside the one-minute lead", () => {
    // 16:59:30 in Asia/Karachi: the 17:00 preset is only 30 seconds ahead.
    const almostFive = new Date("2026-03-10T11:59:30.000Z");
    expect(initialBatchShiftValue(null, "Asia/Karachi", almostFive)).toEqual({
      instant: new Date("2026-03-11T04:00:00.000Z"),
      timeZone: "Asia/Karachi",
    });
  });
});

describe("batch attachment gate", () => {
  it("blocks creation until every source attachment is removed", () => {
    expect(batchAttachmentGate(0)).toBeNull();
    expect(batchAttachmentGate(1)).toBe(BATCH_ATTACHMENT_WARNING);

    const message = batchAttachmentGate(2) ?? "";
    expect(message).toContain("Attachments are not copied");
    expect(message).toContain("Remove every attachment");
    expect(message).toContain("including its files");
    expect(message).toContain("will be removed");
  });
});

describe("batch intent validation", () => {
  const now = new Date("2026-03-10T10:00:00.000Z");

  it("rejects empty, oversized, badly spaced and out-of-bounds intents", () => {
    const base = {
      recipientCount: 2,
      intervalSeconds: 20,
      startAt: new Date("2026-03-10T10:01:00.000Z"),
      now,
    };
    expect(validateBatchIntent(base)).toBeNull();
    expect(validateBatchIntent({ ...base, recipientCount: 0 })).toBe("recipients-required");
    expect(validateBatchIntent({ ...base, recipientCount: 501 })).toBe("too-many-recipients");
    expect(validateBatchIntent({ ...base, intervalSeconds: 4 })).toBe("invalid-spacing");
    expect(validateBatchIntent({ ...base, intervalSeconds: 3_601 })).toBe("invalid-spacing");
    expect(validateBatchIntent({ ...base, startAt: new Date("2026-03-10T09:59:30.000Z") })).toBe(
      "too-soon",
    );
    expect(validateBatchIntent({ ...base, startAt: new Date("2027-03-11T10:01:00.000Z") })).toBe(
      "too-far",
    );
  });
});

describe("batch idempotency retry state", () => {
  it("creates one key per attempt and reuses it until a definitive outcome", () => {
    let key: string | null = null;
    let created = 0;
    const create = () => {
      created += 1;
      return `key-${String(created)}`;
    };

    key = batchIdempotencyKey(key, create);
    expect(key).toBe("key-1");
    key = batchIdempotencyKey(key, create);
    expect(key).toBe("key-1");
    expect(created).toBe(1);

    // A network failure may have created the batch, so the key survives.
    expect(retainBatchKey(null)).toBe(true);
    expect(retainBatchKey("send-failed")).toBe(true);
    // These run before the replay lookup, so an earlier attempt may have
    // committed: keeping the key makes the eventual retry a replay.
    expect(retainBatchKey("rate-limited")).toBe(true);
    expect(retainBatchKey("unavailable")).toBe(true);
    key = batchIdempotencyKey(key, create);
    expect(key).toBe("key-1");

    // A definitive failure proves nothing was created; the next attempt is a
    // new intent.
    expect(retainBatchKey("conflict")).toBe(false);
    key = null;
    key = batchIdempotencyKey(key, create);
    expect(key).toBe("key-2");
  });
});

describe("batch error mapping", () => {
  it("maps every stable error code to safe copy and falls back safely", () => {
    const codes = [
      "cap-exceeded",
      "recipients-required",
      "invalid",
      "conflict",
      "not-found",
      "account-unavailable",
      "unauthorized",
      "send-paused",
      "rate-limited",
      "unavailable",
      "step-up-required",
      "daily-cap-confirmation",
    ];
    for (const code of codes) {
      expect(batchErrorMessage(code)).toBe(BATCH_ERRORS[code]);
      expect(batchErrorMessage(code)).not.toContain("@");
    }
    expect(batchErrorMessage("send-failed")).toBe(BATCH_FALLBACK_ERROR);
    expect(batchErrorMessage(null)).toBe(BATCH_FALLBACK_ERROR);
    expect(batchErrorMessage(undefined)).toBe(BATCH_FALLBACK_ERROR);
  });
});

describe("batch daily quota check", () => {
  it("reports remaining quota and the overflow that would continue the next day", () => {
    const sameDay = batchQuotaCheck({
      sentCount: 40,
      cap: 50,
      total: 30,
      startAt: new Date("2026-03-10T15:00:00Z"),
      now: new Date("2026-03-10T10:00:00Z"),
    });
    expect(sameDay).toEqual({
      cap: 50,
      sentCount: 40,
      sameDay: true,
      remaining: 10,
      overflow: true,
      overflowCount: 20,
    });
    expect(batchQuotaOverflowMessage(sameDay)).toContain("20 messages");
    expect(batchQuotaOverflowMessage(sameDay)).not.toMatch(/\b\d{1,2}:\d{2}:\d{2}\b/u);
  });

  it("treats a batch that fits exactly as no overflow", () => {
    expect(
      batchQuotaCheck({
        sentCount: 40,
        cap: 50,
        total: 10,
        startAt: new Date("2026-03-10T15:00:00Z"),
        now: new Date("2026-03-10T10:00:00Z"),
      }),
    ).toMatchObject({ remaining: 10, overflow: false, overflowCount: 0 });
  });

  it("uses a fresh cap when the batch starts on a later UTC day", () => {
    const laterDay = batchQuotaCheck({
      sentCount: 50,
      cap: 50,
      total: 30,
      startAt: new Date("2026-03-11T15:00:00Z"),
      now: new Date("2026-03-10T10:00:00Z"),
    });
    expect(laterDay).toMatchObject({
      sameDay: false,
      sentCount: 0,
      remaining: 50,
      overflow: false,
    });
  });

  it("names a single overflow message without pluralising", () => {
    const one = batchQuotaCheck({ sentCount: 9, cap: 10, total: 2 });
    expect(batchQuotaOverflowMessage(one)).toContain("1 message");
    expect(batchQuotaOverflowMessage(one)).not.toContain("1 messages");
  });
});
