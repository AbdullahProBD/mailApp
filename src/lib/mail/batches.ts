import { batchSpacingRate } from "@/lib/mail/batch-ui";

/**
 * Client-safe drip-batch progress contract.
 *
 * A batch row carries no recipient, subject or body data. The list endpoint
 * exposes only the account label, timing, spacing and queue counts so the
 * management page can render progress without reading any message content.
 */

export const SCHEDULE_BATCH_STATES = [
  "scheduled",
  "running",
  "paused",
  "completed",
  "cancelled",
] as const;

export type ScheduleBatchState = (typeof SCHEDULE_BATCH_STATES)[number];

export const ACTIVE_SCHEDULE_BATCH_STATES = [
  "scheduled",
  "running",
  "paused",
] as const satisfies readonly ScheduleBatchState[];

/** States from which `cancel remaining` may move a batch. */
export const CANCELLABLE_SCHEDULE_BATCH_STATES = ACTIVE_SCHEDULE_BATCH_STATES;

export function isScheduleBatchState(value: string): value is ScheduleBatchState {
  return (SCHEDULE_BATCH_STATES as readonly string[]).includes(value);
}

export function isActiveScheduleBatchState(value: string): boolean {
  return (ACTIVE_SCHEDULE_BATCH_STATES as readonly string[]).includes(value);
}

/** One row of `GET /api/mail/batches`. Times are ISO strings, never seconds. */
export interface BatchProgressItem {
  id: string;
  state: ScheduleBatchState;
  accountName: string;
  accountColor: string | null;
  startAtUtc: string;
  intervalSeconds: number;
  totalCount: number;
  sentCount: number;
  failedCount: number;
  cancelledCount: number;
  /** `scheduled` plus a row already claimed by a dispatcher (`sending`). */
  remainingCount: number;
  /**
   * Earliest not-yet-claimed instant, or null when no row is waiting. This is
   * derived from the queue, not from the original batch start, so a shifted
   * or re-spaced remainder is reported honestly.
   */
  nextSendAtUtc: string | null;
}

/**
 * One waiting message in the owner-only batch editor.
 *
 * The list endpoint deliberately returns only the recipient and subject needed
 * to identify a message; bodies, Cc/Bcc and draft ids stay on the server.
 */
export interface BatchRemainderMessage {
  id: string;
  position: number;
  sendAtUtc: string;
  recipient: { address: string; name: string | null } | null;
  subject: string;
}

/** Editable content for one waiting batch message. */
export interface BatchMessageContent {
  id: string;
  sendAtUtc: string;
  recipient: { address: string; name: string | null } | null;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  version: number;
}

export type BatchStateTone = "neutral" | "accent" | "success" | "warning" | "danger";

export const BATCH_STATE_LABELS: Record<ScheduleBatchState, string> = {
  scheduled: "Scheduled",
  running: "Sending",
  paused: "Paused",
  completed: "Completed",
  cancelled: "Cancelled",
};

export const BATCH_STATE_TONES: Record<ScheduleBatchState, BatchStateTone> = {
  scheduled: "accent",
  running: "accent",
  paused: "warning",
  completed: "success",
  cancelled: "neutral",
};

export function batchStateLabel(state: ScheduleBatchState): string {
  return BATCH_STATE_LABELS[state];
}

/** Whole-percent progress for the sent portion of a batch. */
export function batchProgressPercent(sentCount: number, totalCount: number): number {
  if (totalCount <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((sentCount / totalCount) * 100)));
}

/**
 * Seconds-free spacing copy. This uses the shared rate formatter so a batch
 * page can show the same “3 per minute” value as the composer summary.
 */
export function batchSpacingLabel(intervalSeconds: number): string {
  return batchSpacingRate(intervalSeconds);
}
