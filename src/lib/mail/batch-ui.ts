import { formatTime } from "@/lib/datetime/format";
import { resolveDateTimePreset } from "@/lib/datetime/presets";
import { dateKeyInZone, dateTimePartsInZone, type DateTimeValue } from "@/lib/datetime/timezone";
import {
  MAX_BATCH_INTERVAL_SECONDS,
  MAX_BATCH_RECIPIENTS,
  MIN_BATCH_INTERVAL_SECONDS,
} from "@/lib/mail/batch";
import { parseRecipientList, splitRecipientText, type DraftRecipient } from "@/lib/mail/compose";
import { scheduleBoundsError, type ScheduleBoundsError } from "@/lib/mail/schedule";
import { DRIP_INTERVAL_PRESETS } from "@/lib/settings/preferences";

/**
 * Client-side batch composer helpers.
 *
 * Everything here is pure and shared by the composer dialog and its unit
 * tests. The route and service still validate the request independently; these
 * helpers only make the form honest before it is submitted and keep every
 * displayed time at minute precision.
 */

export const DEFAULT_BATCH_INTERVAL_SECONDS = 20;

export interface BatchRecipientPreview {
  /** Parsed, case-insensitively de-duplicated recipients in input order. */
  recipients: DraftRecipient[];
  /** Fragments that were not valid addresses or `Name <address>` values. */
  invalid: string[];
  /** Valid entries dropped because their address already appeared earlier. */
  duplicateCount: number;
}

/**
 * Parses the pasted recipient list with the composer's existing parser, then
 * reports how many duplicates it removed so the dialog can preview the dedupe.
 */
export function parseBatchRecipientList(text: string): BatchRecipientPreview {
  const { recipients, invalid } = parseRecipientList(text);
  const validEntries = splitRecipientText(text).length - invalid.length;
  return {
    recipients,
    invalid,
    duplicateCount: Math.max(validEntries - recipients.length, 0),
  };
}

/** Maps the preview back to the strict request shape. */
export function batchRecipientPayload(
  recipients: readonly DraftRecipient[],
): { address: string; name: string | null }[] {
  return recipients.map((recipient) => ({ address: recipient.address, name: recipient.name }));
}

/** Valid server spacing values, with the owner's custom value added when needed. */
export function batchIntervalOptions(ownerSeconds?: number | null): number[] {
  const values: number[] = [...DRIP_INTERVAL_PRESETS];
  if (isBatchInterval(ownerSeconds) && !values.includes(ownerSeconds)) {
    values.push(ownerSeconds);
    values.sort((first, second) => first - second);
  }
  return values;
}

/** The owner's saved default when it is a valid batch spacing, otherwise 20s. */
export function defaultBatchIntervalSeconds(ownerSeconds?: number | null): number {
  return isBatchInterval(ownerSeconds) ? ownerSeconds : DEFAULT_BATCH_INTERVAL_SECONDS;
}

function isBatchInterval(value: number | null | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_BATCH_INTERVAL_SECONDS &&
    value <= MAX_BATCH_INTERVAL_SECONDS
  );
}

/** Select label. This is the spacing itself, never a clock time. */
export function formatBatchIntervalLabel(seconds: number): string {
  if (seconds === 60) return "1 minute";
  if (seconds > 60 && seconds % 60 === 0) {
    return `${String(seconds / 60)} minutes`;
  }
  return `${String(seconds)} seconds`;
}

/**
 * A seconds-free rate for the live summary: "3 per minute",
 * "1 every 2 minutes" or, for an unusual custom value, "80 per hour".
 */
export function batchSpacingRate(seconds: number): string {
  if (seconds <= 60 && 60 % seconds === 0) {
    return `${String(60 / seconds)} per minute`;
  }
  if (seconds > 60 && seconds % 60 === 0) {
    return `1 every ${String(seconds / 60)} minutes`;
  }
  return `${String(Math.round(3600 / seconds))} per hour`;
}

export interface BatchTimelineSummary {
  total: number;
  firstAt: Date;
  lastAt: Date;
  /** Clock times only; these strings never contain a seconds field. */
  firstTime: string;
  lastTime: string;
  rate: string;
  /** e.g. "30 messages, 8:00 PM to 8:09 PM, 3 per minute". */
  summary: string;
}

/** Exact count, first/last instants and the seconds-free rate for one batch. */
export function batchTimelineSummary(input: {
  total: number;
  startAt: Date;
  intervalSeconds: number;
  timeZone: string;
  hourCycle?: 12 | 24;
  locale?: string;
}): BatchTimelineSummary {
  const total = Math.max(Math.trunc(input.total), 0);
  const firstAt = new Date(input.startAt.getTime());
  const lastAt = new Date(
    firstAt.getTime() + Math.max(total - 1, 0) * input.intervalSeconds * 1_000,
  );
  const options = {
    timeZone: input.timeZone,
    ...(input.hourCycle === undefined ? {} : { hourCycle: input.hourCycle }),
    ...(input.locale === undefined ? {} : { locale: input.locale }),
  };
  const firstTime = formatTime(firstAt, options);
  const lastTime = formatTime(lastAt, options);
  const rate = batchSpacingRate(input.intervalSeconds);
  const summary =
    total === 0
      ? "No messages"
      : total === 1
        ? `1 message at ${firstTime}, ${rate}`
        : `${String(total)} messages, ${firstTime} to ${lastTime}, ${rate}`;
  return { total, firstAt, lastAt, firstTime, lastTime, rate, summary };
}

/**
 * The initial value for the batch "shift remainder" picker.
 *
 * The picker works at minute precision, so a stored instant with seconds is
 * rounded up to the next whole minute instead of silently moving the value
 * backwards. A missing or already-past next instant falls back to "later today"
 * in the owner's zone, or tomorrow morning when that preset is less than the
 * one-minute lead away.
 */
export function initialBatchShiftValue(
  nextSendAtUtc: string | null,
  timeZone: string,
  now: Date,
): DateTimeValue {
  const next = nextSendAtUtc ? new Date(nextSendAtUtc) : null;
  if (next && !Number.isNaN(next.getTime())) {
    const rounded = new Date(Math.ceil(next.getTime() / 60_000) * 60_000);
    if (scheduleBoundsError(rounded, now) === null) {
      return { instant: rounded, timeZone };
    }
  }

  const laterToday = resolveDateTimePreset("later-today", timeZone, now);
  const rounded = new Date(Math.ceil(laterToday.instant.getTime() / 60_000) * 60_000);
  if (scheduleBoundsError(rounded, now) === null) {
    return { instant: rounded, timeZone };
  }
  return resolveDateTimePreset("tomorrow-morning", timeZone, now);
}

export interface BatchWallClockParts {
  localDate: string;
  localTime: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** The strict wall-clock body the batch route accepts for a chosen instant. */
export function batchWallClockParts(instant: Date, timeZone: string): BatchWallClockParts {
  const parts = dateTimePartsInZone(instant, timeZone);
  return {
    localDate: dateKeyInZone(instant, timeZone),
    localTime: `${pad2(parts.hour)}:${pad2(parts.minute)}`,
  };
}

export type BatchIntentError =
  "recipients-required" | "too-many-recipients" | "invalid-spacing" | "too-soon" | "too-far";

/**
 * Client-side pre-flight mirror of the server bounds. It never replaces the
 * server checks; it just stops a known-invalid request before a save.
 */
export function validateBatchIntent(input: {
  recipientCount: number;
  intervalSeconds: number;
  startAt: Date;
  now: Date;
}): BatchIntentError | null {
  if (input.recipientCount <= 0) return "recipients-required";
  if (input.recipientCount > MAX_BATCH_RECIPIENTS) return "too-many-recipients";
  if (!isBatchInterval(input.intervalSeconds)) return "invalid-spacing";
  const bounds: ScheduleBoundsError | null = scheduleBoundsError(input.startAt, input.now);
  return bounds;
}

export interface BatchQuotaCheck {
  /** The account's daily cap, from the owner profile. */
  cap: number;
  /** Messages already sent from this account on the batch's start UTC day. */
  sentCount: number;
  /** True when the batch starts on the current UTC day. */
  sameDay: boolean;
  /** How many messages may still be sent on that day. */
  remaining: number;
  /** True when the batch does not fit in the start day's remaining quota. */
  overflow: boolean;
  /** Messages that would continue on the next UTC day. */
  overflowCount: number;
}

/**
 * Compares a batch size with the account's remaining daily quota.
 *
 * The quota is per UTC day, so a batch that starts on a later day draws on a
 * fresh cap and today's usage does not apply. The result is advisory: the
 * server re-checks with fresh data and refuses an unacknowledged overflow.
 */
export function batchQuotaCheck(input: {
  sentCount: number;
  cap: number;
  total: number;
  startAt?: Date;
  now?: Date;
}): BatchQuotaCheck {
  const cap = Math.max(Math.trunc(input.cap), 0);
  const sameDay =
    !input.startAt ||
    !input.now ||
    input.startAt.toISOString().slice(0, 10) === input.now.toISOString().slice(0, 10);
  const sentCount = sameDay ? Math.max(Math.trunc(input.sentCount), 0) : 0;
  const total = Math.max(Math.trunc(input.total), 0);
  const remaining = Math.max(cap - sentCount, 0);
  const overflowCount = Math.max(total - remaining, 0);
  return { cap, sentCount, sameDay, remaining, overflow: overflowCount > 0, overflowCount };
}

/**
 * Seconds-free warning copy for a batch that overflows today's quota. No count
 * is ever printed with seconds, and the continuation day is named explicitly.
 */
export function batchQuotaOverflowMessage(check: BatchQuotaCheck): string {
  const messages =
    check.overflowCount === 1 ? "1 message" : `${String(check.overflowCount)} messages`;
  return `${messages} would continue on the next UTC day because this batch exceeds today's remaining daily limit of ${String(check.remaining)}.`;
}

/**
 * Batch messages are text-only and the source draft is deleted after creation.
 * A single attachment would therefore be lost permanently, so creation stays
 * blocked until the owner removes every file from the template.
 */
export const BATCH_ATTACHMENT_WARNING =
  "Attachments are not copied to batch messages. Remove every attachment from this draft first, or use a text-only template. The source template, including its files, will be removed after the batch is created.";

/** Returns the blocking warning when the draft still has attachments. */
export function batchAttachmentGate(attachmentCount: number): string | null {
  return attachmentCount > 0 ? BATCH_ATTACHMENT_WARNING : null;
}

/** Safe user-facing copy; no address or server text is ever interpolated. */
export const BATCH_ERRORS: Record<string, string> = {
  "recipients-required": "Add at least one valid recipient who is not your own address.",
  "too-many-recipients": `A batch can include at most ${String(MAX_BATCH_RECIPIENTS)} recipients.`,
  "invalid-spacing": "Choose a spacing between 5 seconds and 1 hour.",
  "too-soon": "Choose a start time at least a minute from now.",
  "too-far": "Choose a start time within the next year.",
  "cap-exceeded":
    "This batch is too large, too many batches are active, or the scheduled queue is full. Reduce the list or wait for one to finish.",
  invalid: "Check the recipients, start time and spacing, then try again.",
  conflict: "This draft changed elsewhere. Resolve the conflict and save it again.",
  "not-found": "This draft no longer exists.",
  "account-unavailable": "This account is no longer available for sending.",
  "send-paused": "Sending is paused. Resume it in Settings, then try again.",
  "step-up-required": "Verify it is you before creating a batch this large.",
  "daily-cap-confirmation":
    "This batch is larger than today's remaining daily limit. Confirm that the remainder should continue on the next UTC day.",
  "rate-limited": "Too many batches in a row. Wait a minute and try again.",
  unavailable: "Batch creation is temporarily unavailable. Try again shortly.",
  unauthorized: "Your session expired. Reload the page and try again.",
};

export const BATCH_FALLBACK_ERROR = "The batch could not be created. Your draft is still here.";

export function batchErrorMessage(code: string | null | undefined): string {
  if (!code) return BATCH_FALLBACK_ERROR;
  return BATCH_ERRORS[code] ?? BATCH_FALLBACK_ERROR;
}

/**
 * Failures that prove the server did not create a batch. A network error, a
 * timeout or an unexpected status may have created one, so the key must be
 * kept and reused to make the retry idempotent. `rate-limited` and
 * `unavailable` are also kept: the limiter runs before the idempotency replay
 * check, so an earlier attempt with this key may already have committed.
 */
export const DEFINITIVE_BATCH_ERRORS: ReadonlySet<string> = new Set([
  "invalid",
  "not-found",
  "conflict",
  "recipients-required",
  "cap-exceeded",
  "account-unavailable",
  "send-paused",
  "unauthorized",
]);

export function retainBatchKey(error: string | null | undefined): boolean {
  if (!error) return true;
  return !DEFINITIVE_BATCH_ERRORS.has(error);
}

/** Returns the existing intent key, or creates one for the first attempt. */
export function batchIdempotencyKey(current: string | null, createKey: () => string): string {
  return current ?? createKey();
}

/**
 * Moves one waiting message one slot earlier or later without mutating the
 * current order. Out-of-range moves return the same order, so the accessible
 * Up/Down buttons at the ends are harmless if a stale click arrives.
 */
export function moveBatchMessage(
  order: readonly string[],
  index: number,
  direction: -1 | 1,
): string[] {
  const next = [...order];
  const target = index + direction;
  if (index < 0 || index >= next.length || target < 0 || target >= next.length) return next;
  const current = next[index];
  const swapped = next[target];
  if (current === undefined || swapped === undefined) return next;
  next[index] = swapped;
  next[target] = current;
  return next;
}
