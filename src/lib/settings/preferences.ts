import { z } from "zod";

import { ACCENTS, DENSITIES, THEMES } from "@/lib/theme/theme";

/**
 * Preference enums and validation shared by settings forms, server actions and
 * the owner-profile repository. Client-safe: no server imports.
 */
export const START_PAGES = ["inbox", "starred", "last"] as const;
export const REMOTE_IMAGE_POLICIES = ["block", "ask", "always"] as const;
export const READING_PANE_POSITIONS = ["right", "bottom", "off"] as const;
export const REPLY_BEHAVIORS = ["reply", "reply_all"] as const;

export type StartPage = (typeof START_PAGES)[number];
export type RemoteImagePolicy = (typeof REMOTE_IMAGE_POLICIES)[number];
export type ReadingPanePosition = (typeof READING_PANE_POSITIONS)[number];
export type ReplyBehavior = (typeof REPLY_BEHAVIORS)[number];

export const generalPreferencesSchema = z.object({
  theme: z.enum(THEMES),
  accent: z.enum(ACCENTS),
  density: z.enum(DENSITIES),
  startPage: z.enum(START_PAGES),
  locale: z
    .string()
    .min(2)
    .max(35)
    .refine(
      (value) => {
        const parts = value.split("-");
        return parts.every((part, index) =>
          index === 0 ? /^[a-z]{2,3}$/u.test(part) : /^[A-Za-z0-9]{2,8}$/u.test(part),
        );
      },
      { error: "Use a BCP 47 locale such as en-GB" },
    ),
});

export const readingPreferencesSchema = z.object({
  remoteImagePolicy: z.enum(REMOTE_IMAGE_POLICIES),
  conversationView: z.boolean(),
  markReadDelaySeconds: z.int().min(0).max(60),
  readingPanePosition: z.enum(READING_PANE_POSITIONS),
});

export const composingPreferencesSchema = z.object({
  replyBehavior: z.enum(REPLY_BEHAVIORS),
  undoSendSeconds: z.int().min(5).max(30),
});

export type GeneralPreferences = z.infer<typeof generalPreferencesSchema>;
export type ReadingPreferences = z.infer<typeof readingPreferencesSchema>;
export type ComposingPreferences = z.infer<typeof composingPreferencesSchema>;

const CLOCK_TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/u;

export const notificationPreferencesSchema = z.object({
  inApp: z.boolean(),
  browserPush: z.boolean(),
  quietHoursEnabled: z.boolean(),
  quietHoursStart: z.string().regex(CLOCK_TIME, "Use HH:MM"),
  quietHoursEnd: z.string().regex(CLOCK_TIME, "Use HH:MM"),
});

export const schedulingPreferencesSchema = z.object({
  dripIntervalSeconds: z.int().min(5).max(3600),
  dailySendCap: z.int().min(1).max(100_000),
  lateSendThresholdMinutes: z.int().min(0).max(1440),
  maxBatchSize: z.int().min(1).max(500),
  /** Owner-wide emergency stop; queued mail waits instead of failing. */
  sendPaused: z.boolean(),
});

export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;
export type SchedulingPreferences = z.infer<typeof schedulingPreferencesSchema>;

/** Quick spacing choices from the drip-scheduling brief, in seconds. */
export const DRIP_INTERVAL_PRESETS = [10, 20, 30, 60, 120, 300] as const;

/** Languages offered for date/number formatting. */
export const LOCALE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "en-GB", label: "English (United Kingdom)" },
  { value: "en-US", label: "English (United States)" },
  { value: "de-DE", label: "Deutsch (Deutschland)" },
  { value: "fr-FR", label: "Français (France)" },
  { value: "es-ES", label: "Español (España)" },
];
