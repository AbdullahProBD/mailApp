import { describe, expect, it } from "vitest";

import {
  composingPreferencesSchema,
  generalPreferencesSchema,
  notificationPreferencesSchema,
  readingPreferencesSchema,
  schedulingPreferencesSchema,
} from "@/lib/settings/preferences";

describe("general preferences", () => {
  const valid = {
    theme: "dark",
    accent: "rose",
    density: "compact",
    startPage: "starred",
    locale: "en-GB",
  };

  it("accepts a complete valid payload", () => {
    expect(generalPreferencesSchema.parse(valid)).toEqual(valid);
  });

  it("rejects unknown themes, accents, densities, start pages and locales", () => {
    expect(() => generalPreferencesSchema.parse({ ...valid, theme: "neon" })).toThrow();
    expect(() => generalPreferencesSchema.parse({ ...valid, accent: "pink" })).toThrow();
    expect(() => generalPreferencesSchema.parse({ ...valid, density: "airy" })).toThrow();
    expect(() => generalPreferencesSchema.parse({ ...valid, startPage: "calendar" })).toThrow();
    expect(() => generalPreferencesSchema.parse({ ...valid, locale: "not a locale" })).toThrow();
    expect(() => generalPreferencesSchema.parse({ ...valid, locale: "<script>" })).toThrow();
  });
});

describe("reading preferences", () => {
  it("accepts each documented option", () => {
    expect(
      readingPreferencesSchema.parse({
        remoteImagePolicy: "block",
        conversationView: true,
        markReadDelaySeconds: 0,
        readingPanePosition: "right",
      }),
    ).toBeDefined();
    expect(
      readingPreferencesSchema.parse({
        remoteImagePolicy: "always",
        conversationView: false,
        markReadDelaySeconds: 60,
        readingPanePosition: "off",
      }),
    ).toBeDefined();
  });

  it("rejects out-of-range delays and unknown positions", () => {
    const base = {
      remoteImagePolicy: "ask",
      conversationView: true,
      markReadDelaySeconds: 5,
      readingPanePosition: "right",
    };
    expect(() => readingPreferencesSchema.parse({ ...base, markReadDelaySeconds: 61 })).toThrow();
    expect(() => readingPreferencesSchema.parse({ ...base, markReadDelaySeconds: -1 })).toThrow();
    expect(() =>
      readingPreferencesSchema.parse({ ...base, readingPanePosition: "left" }),
    ).toThrow();
  });
});

describe("composing preferences", () => {
  it("accepts reply options and a 5–30 second undo window", () => {
    expect(
      composingPreferencesSchema.parse({ replyBehavior: "reply", undoSendSeconds: 5 }),
    ).toBeDefined();
    expect(
      composingPreferencesSchema.parse({ replyBehavior: "reply_all", undoSendSeconds: 30 }),
    ).toBeDefined();
  });

  it("rejects an invalid reply mode and undo window", () => {
    expect(() =>
      composingPreferencesSchema.parse({ replyBehavior: "forward", undoSendSeconds: 10 }),
    ).toThrow();
    expect(() =>
      composingPreferencesSchema.parse({ replyBehavior: "reply", undoSendSeconds: 4 }),
    ).toThrow();
    expect(() =>
      composingPreferencesSchema.parse({ replyBehavior: "reply", undoSendSeconds: 31 }),
    ).toThrow();
  });
});

describe("notification preferences", () => {
  const base = {
    inApp: true,
    browserPush: false,
    quietHoursEnabled: true,
    quietHoursStart: "22:00",
    quietHoursEnd: "07:00",
  };

  it("accepts a valid quiet-hours window", () => {
    expect(notificationPreferencesSchema.parse(base)).toEqual(base);
  });

  it("rejects malformed or out-of-range times", () => {
    expect(() =>
      notificationPreferencesSchema.parse({ ...base, quietHoursStart: "24:00" }),
    ).toThrow();
    expect(() => notificationPreferencesSchema.parse({ ...base, quietHoursEnd: "7:00" })).toThrow();
    expect(() =>
      notificationPreferencesSchema.parse({ ...base, quietHoursEnd: "07:60" }),
    ).toThrow();
  });
});

describe("scheduling preferences", () => {
  const base = {
    dripIntervalSeconds: 20,
    dailySendCap: 500,
    lateSendThresholdMinutes: 10,
    maxBatchSize: 500,
  };

  it("accepts the documented bounds", () => {
    expect(schedulingPreferencesSchema.parse(base)).toEqual(base);
    expect(
      schedulingPreferencesSchema.parse({
        dripIntervalSeconds: 3600,
        dailySendCap: 100_000,
        lateSendThresholdMinutes: 1440,
        maxBatchSize: 1,
      }),
    ).toBeDefined();
  });

  it("rejects spacing, caps and batch sizes outside their ranges", () => {
    expect(() => schedulingPreferencesSchema.parse({ ...base, dripIntervalSeconds: 4 })).toThrow();
    expect(() =>
      schedulingPreferencesSchema.parse({ ...base, dripIntervalSeconds: 3601 }),
    ).toThrow();
    expect(() => schedulingPreferencesSchema.parse({ ...base, dailySendCap: 0 })).toThrow();
    expect(() =>
      schedulingPreferencesSchema.parse({ ...base, lateSendThresholdMinutes: -1 }),
    ).toThrow();
    expect(() => schedulingPreferencesSchema.parse({ ...base, maxBatchSize: 501 })).toThrow();
  });
});
