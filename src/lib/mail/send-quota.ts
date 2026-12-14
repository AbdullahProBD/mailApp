/**
 * Client-safe send-quota constants and helpers.
 *
 * The quota is per account and per **UTC calendar day**. Every send path
 * (interactive, scheduled, and future drip) uses the same row, so the cap and
 * pacing interval are shared across the whole account.
 */

export const SEND_DAILY_CAP_DEFAULT = 500;
export const SEND_DAILY_CAP_MIN = 1;
export const SEND_DAILY_CAP_MAX = 10_000;

export const SEND_MIN_INTERVAL_SECONDS_DEFAULT = 3;
export const SEND_MIN_INTERVAL_SECONDS_MIN = 0;
export const SEND_MIN_INTERVAL_SECONDS_MAX = 3_600;

/**
 * The `account_send_quota.quota_date` value for an instant.
 *
 * `toISOString()` is always UTC, so the date rolls over at 00:00 UTC rather
 * than at the owner's or server's local midnight.
 */
export function sendQuotaDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The first instant of the UTC day after `now`, when a fresh quota row applies.
 *
 * A dispatcher that hits the account's daily cap defers the remainder to this
 * instant instead of retrying inside the exhausted day. Using UTC keeps the
 * boundary identical to `sendQuotaDate`.
 */
export function startOfNextSendQuotaDay(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
  );
}

/** Defensively bounds a cap before it reaches a database check constraint. */
export function clampSendDailyCap(value: number): number {
  if (!Number.isFinite(value)) return SEND_DAILY_CAP_DEFAULT;
  return Math.min(Math.max(Math.trunc(value), SEND_DAILY_CAP_MIN), SEND_DAILY_CAP_MAX);
}

/** Defensively bounds the minimum interval before it reaches the database. */
export function clampSendMinIntervalSeconds(value: number): number {
  if (!Number.isFinite(value)) return SEND_MIN_INTERVAL_SECONDS_DEFAULT;
  return Math.min(
    Math.max(Math.trunc(value), SEND_MIN_INTERVAL_SECONDS_MIN),
    SEND_MIN_INTERVAL_SECONDS_MAX,
  );
}
