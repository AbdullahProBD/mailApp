import { z } from "zod";

import {
  SEND_DAILY_CAP_DEFAULT,
  SEND_DAILY_CAP_MAX,
  SEND_DAILY_CAP_MIN,
  SEND_MIN_INTERVAL_SECONDS_DEFAULT,
  SEND_MIN_INTERVAL_SECONDS_MAX,
  SEND_MIN_INTERVAL_SECONDS_MIN,
} from "./mail/send-quota";

/**
 * Environment schemas and pure parsers.
 *
 * This module deliberately has no `server-only` marker: `next.config.ts` runs
 * in a plain Node context during `next build` and must validate the same
 * contract. Never import it from a client component. Use `src/lib/env.ts`
 * (server) or `src/lib/env.public.ts` (browser) instead.
 */
const ENCRYPTION_KEY_PATTERN = /^v[1-9]\d*$/;

const encryptionKeysSchema = z
  .string()
  .min(1)
  .refine((value) => {
    const entries = value.split(",").map((entry) => entry.trim());
    const versions = new Set<string>();
    return entries.every((entry) => {
      const separatorIndex = entry.indexOf(":");
      if (separatorIndex < 2) {
        return false;
      }
      const version = entry.slice(0, separatorIndex);
      const encodedKey = entry.slice(separatorIndex + 1);
      if (!ENCRYPTION_KEY_PATTERN.test(version) || versions.has(version)) {
        return false;
      }
      versions.add(version);
      const decoded = Buffer.from(encodedKey, "base64");
      return decoded.length === 32 && decoded.toString("base64") === encodedKey;
    });
  }, "ENCRYPTION_KEYS must contain unique vN-prefixed base64-encoded 32-byte keys");

export const serverEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  OWNER_EMAIL: z.email("OWNER_EMAIL must be a valid email address"),
  SETUP_TOKEN: z.string().min(32, "SETUP_TOKEN must be at least 32 characters"),
  DATABASE_URL: z.url("DATABASE_URL must be a valid URL"),
  SUPABASE_URL: z.url("SUPABASE_URL must be a valid URL"),
  SUPABASE_SERVICE_ROLE_KEY: z
    .string()
    .min(32, "SUPABASE_SERVICE_ROLE_KEY must be at least 32 characters"),
  ENCRYPTION_KEYS: encryptionKeysSchema,
  SESSION_PEPPER: z.string().min(32, "SESSION_PEPPER must be at least 32 characters"),
  CRON_SECRET: z.string().min(32, "CRON_SECRET must be at least 32 characters"),
  UPSTASH_REDIS_REST_URL: z.url("UPSTASH_REDIS_REST_URL must be a valid URL"),
  UPSTASH_REDIS_REST_TOKEN: z
    .string()
    .min(16, "UPSTASH_REDIS_REST_TOKEN must be at least 16 characters"),
  APP_URL: z.url("APP_URL must be a valid URL"),
  TRUSTED_PROXY_HEADERS: z.enum(["true", "false"]).default("false"),
  AUTH_SESSION_IDLE_MINUTES: z.coerce
    .number()
    .int()
    .min(5, "AUTH_SESSION_IDLE_MINUTES must be at least 5")
    .max(720, "AUTH_SESSION_IDLE_MINUTES must be at most 720")
    .default(30),
  AUTH_SESSION_ABSOLUTE_HOURS: z.coerce
    .number()
    .int()
    .min(1, "AUTH_SESSION_ABSOLUTE_HOURS must be at least 1")
    .max(168, "AUTH_SESSION_ABSOLUTE_HOURS must be at most 168")
    .default(12),
  /** Default spacing between drip-batch messages when the owner has not chosen one. */
  DRIP_DEFAULT_INTERVAL_SECONDS: z.coerce
    .number()
    .int()
    .min(5, "DRIP_DEFAULT_INTERVAL_SECONDS must be at least 5")
    .max(3600, "DRIP_DEFAULT_INTERVAL_SECONDS must be at most 3600")
    .default(20),
  /** Hard cap on messages in one batch (bounds checked in code and in the database). */
  MAX_BATCH_SIZE: z.coerce
    .number()
    .int()
    .min(1, "MAX_BATCH_SIZE must be at least 1")
    .max(500, "MAX_BATCH_SIZE must be at most 500")
    .default(500),
  /** Hard cap on pending scheduled emails across every account. */
  MAX_PENDING_SCHEDULED_EMAILS: z.coerce
    .number()
    .int()
    .min(1, "MAX_PENDING_SCHEDULED_EMAILS must be at least 1")
    .max(100_000, "MAX_PENDING_SCHEDULED_EMAILS must be at most 100000")
    .default(2000),
  /**
   * A drip batch above this many recipients needs a fresh owner step-up before
   * it is created. Bounded by `MAX_BATCH_SIZE`; the effective threshold is the
   * smaller of the two.
   */
  BATCH_STEP_UP_THRESHOLD: z.coerce
    .number()
    .int()
    .min(1, "BATCH_STEP_UP_THRESHOLD must be at least 1")
    .max(500, "BATCH_STEP_UP_THRESHOLD must be at most 500")
    // Kept in step with `BATCH_STEP_UP_THRESHOLD_DEFAULT` in `lib/mail/batch.ts`.
    // This schema runs in the `next.config.ts` transpile context, which cannot
    // resolve the `@/` aliases that module uses.
    .default(50),
  /**
   * How many hours late a scheduled row may be before the dispatcher holds it
   * for owner confirmation instead of sending it automatically.
   */
  SCHEDULED_OVERDUE_HOLD_HOURS: z.coerce
    .number()
    .int()
    .min(1, "SCHEDULED_OVERDUE_HOLD_HOURS must be at least 1")
    .max(720, "SCHEDULED_OVERDUE_HOLD_HOURS must be at most 720")
    .default(6),
  /** Default per-account daily send cap until the owner changes it. */
  DEFAULT_DAILY_SEND_CAP: z.coerce
    .number()
    .int()
    .min(1, "DEFAULT_DAILY_SEND_CAP must be at least 1")
    .max(100_000, "DEFAULT_DAILY_SEND_CAP must be at most 100000")
    .default(500),
  /**
   * Fallback per-account send-safety cap for a UTC day. The owner profile's
   * `defaultDailySendCap` is authoritative; this value is used only while the
   * profile is unavailable. A new UTC day starts from the current profile cap.
   */
  SEND_DAILY_CAP: z.coerce
    .number()
    .int()
    .min(SEND_DAILY_CAP_MIN, `SEND_DAILY_CAP must be at least ${String(SEND_DAILY_CAP_MIN)}`)
    .max(SEND_DAILY_CAP_MAX, `SEND_DAILY_CAP must be at most ${String(SEND_DAILY_CAP_MAX)}`)
    .default(SEND_DAILY_CAP_DEFAULT),
  /** Minimum time between two sends from one account, shared by every send path. */
  SEND_MIN_INTERVAL_SECONDS: z.coerce
    .number()
    .int()
    .min(
      SEND_MIN_INTERVAL_SECONDS_MIN,
      `SEND_MIN_INTERVAL_SECONDS must be at least ${String(SEND_MIN_INTERVAL_SECONDS_MIN)}`,
    )
    .max(
      SEND_MIN_INTERVAL_SECONDS_MAX,
      `SEND_MIN_INTERVAL_SECONDS must be at most ${String(SEND_MIN_INTERVAL_SECONDS_MAX)}`,
    )
    .default(SEND_MIN_INTERVAL_SECONDS_DEFAULT),
  /** Have I Been Pwned range API base. Overridable so tests never hit the network. */
  HIBP_API_URL: z.url("HIBP_API_URL must be a valid URL").default("https://api.pwnedpasswords.com"),
  SENTRY_DSN: z.url("SENTRY_DSN must be a valid URL").optional(),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  MICROSOFT_CLIENT_ID: z.string().min(1).optional(),
  MICROSOFT_CLIENT_SECRET: z.string().min(1).optional(),
  /**
   * Gmail Pub/Sub push configuration. Both values are required together in
   * production; leaving both empty keeps polling-only installations working.
   */
  GMAIL_PUBSUB_TOPIC: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .max(320, "GMAIL_PUBSUB_TOPIC must be at most 320 characters")
      .regex(
        /^projects\/[a-z0-9-]+\/topics\/[A-Za-z0-9._~+%-]+$/u,
        "GMAIL_PUBSUB_TOPIC must be a Google Cloud topic resource name",
      )
      .optional(),
  ),
  GMAIL_PUBSUB_SERVICE_ACCOUNT: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.email("GMAIL_PUBSUB_SERVICE_ACCOUNT must be a valid email address").max(320).optional(),
  ),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/**
 * Parses and validates the full environment.
 *
 * Errors name the offending variables but never include their values.
 */
export function parseServerEnv(source: Record<string, string | undefined>): ServerEnv {
  const parsed = serverEnvSchema.safeParse(source);

  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))].join(", ");
    throw new Error(`Invalid server environment configuration: ${names}`);
  }

  if (parsed.data.NODE_ENV === "production") {
    assertProductionSafety(parsed.data);
  }

  return parsed.data;
}

/**
 * Parses the versioned encryption key list into an ordered array. The first
 * entry is the active key for new writes; the rest support decryption during
 * rotation. Call only with a validated value.
 */
export function parseEncryptionKeys(value: string): ReadonlyArray<{
  version: string;
  key: Buffer;
}> {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .map((entry) => {
      const separatorIndex = entry.indexOf(":");
      return {
        version: entry.slice(0, separatorIndex),
        key: Buffer.from(entry.slice(separatorIndex + 1), "base64"),
      };
    });
}

/** Production invariants that must never be relaxed for convenience. */
function assertProductionSafety(env: ServerEnv): void {
  if (new URL(env.APP_URL).protocol !== "https:") {
    throw new Error("APP_URL must use HTTPS in production");
  }

  if (env.TRUSTED_PROXY_HEADERS !== "true") {
    throw new Error("TRUSTED_PROXY_HEADERS must be true in production");
  }

  const hasGmailTopic = env.GMAIL_PUBSUB_TOPIC !== undefined;
  const hasGmailServiceAccount = env.GMAIL_PUBSUB_SERVICE_ACCOUNT !== undefined;
  if (hasGmailTopic !== hasGmailServiceAccount) {
    throw new Error(
      "GMAIL_PUBSUB_TOPIC and GMAIL_PUBSUB_SERVICE_ACCOUNT must be set together in production",
    );
  }
}
