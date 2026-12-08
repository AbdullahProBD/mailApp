import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import {
  removeBatchMessageSchema,
  reorderBatchMessagesSchema,
  updateBatchMessageContentSchema,
  updateBatchSpacingSchema,
} from "@/lib/mail/batch";
import { hasHeaderControlChars } from "@/lib/mail/compose";
import type { ScheduleBatchState } from "@/lib/mail/batches";
import { rescheduleScheduledEmailSchema, resolveScheduledSend } from "@/lib/mail/schedule";
import {
  countBatchDeliveryRows,
  getScheduleBatchMessageContent,
  listScheduleBatchMessages,
  removeScheduleBatchMessage,
  reorderScheduleBatchRemainder,
  resumeScheduleBatchWithRetime,
  retimeScheduleBatchRemainder,
  sendNextScheduleBatchMessage,
  updateScheduleBatchMessageContent,
  type BatchRemainderMessage as BatchRemainderMessageRecord,
  type BatchRemainderMessageContent,
} from "@/server/repositories/schedule-batch-remainder.repository";
import {
  cancelScheduleBatchRemaining,
  findScheduleBatchById,
  getScheduleBatchStateCounts,
  pauseScheduleBatch,
} from "@/server/repositories/schedule-batches.repository";
import {
  appendScheduleBatchActionAudit,
  type ScheduleAuditWriter,
  type ScheduleBatchActionAuditAction,
} from "@/server/services/mail-send/schedule-audit";

export type BatchActionError = "not-found" | "conflict";

export type BatchActionResult =
  | {
      ok: true;
      state: ScheduleBatchState;
      /** Rows moved to cancelled by this request; zero for pause/resume. */
      cancelledCount: number;
      remainingCount: number;
    }
  | { ok: false; error: BatchActionError; status: number };

const ERROR_STATUS: Record<BatchActionError, number> = {
  "not-found": 404,
  conflict: 409,
};

export interface BatchActionOptions {
  /** Fixed clock for deterministic tests. */
  now?: Date;
  db?: DbExecutor;
  /** Authenticated owner recorded on the audit entry. */
  actor?: string;
  /** Test seam for the best-effort audit append. */
  audit?: ScheduleAuditWriter;
}

function failure(error: BatchActionError): BatchActionResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

async function auditTransition(
  action: ScheduleBatchActionAuditAction,
  batchId: string,
  counts: { total: number; remaining: number; cancelled?: number },
  options: BatchActionOptions,
  db: DbExecutor,
): Promise<void> {
  await appendScheduleBatchActionAudit(
    {
      action,
      actor: options.actor ?? "owner",
      batchId,
      total: counts.total,
      remaining: counts.remaining,
      ...(counts.cancelled === undefined ? {} : { cancelled: counts.cancelled }),
    },
    db,
    options.audit,
  );
}

/**
 * Pauses an active batch. Only `scheduled`/`running` can move.
 *
 * A dispatcher row that is already claimed remains `sending` and may finish;
 * pausing prevents every future claim. A second pause, or a terminal batch, is
 * a stable conflict.
 */
export async function pauseDripBatch(
  batchId: string,
  options: BatchActionOptions = {},
): Promise<BatchActionResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  if (!(await pauseScheduleBatch(batchId, now, db))) {
    return failure((await findScheduleBatchById(batchId, db)) ? "conflict" : "not-found");
  }

  const counts = await getScheduleBatchStateCounts(batchId, db);
  await auditTransition(
    "mail.schedule.batch_pause",
    batchId,
    { total: counts?.totalCount ?? 0, remaining: counts?.remainingCount ?? 0 },
    options,
    db,
  );
  return {
    ok: true,
    state: "paused",
    cancelledCount: 0,
    remainingCount: counts?.remainingCount ?? 0,
  };
}

/**
 * Resumes a paused batch and re-times its remainder from the resume instant.
 *
 * A resumed batch never keeps the times that elapsed during the pause: the
 * earliest waiting message is due at `now` and the rest follow at the stored
 * spacing, preserving order. A claimed `sending` row may still finish; the
 * dispatcher's post-send re-pacing keeps the rest at least one interval behind.
 */
export async function resumeDripBatch(
  batchId: string,
  options: BatchActionOptions = {},
): Promise<BatchActionResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const outcome = await resumeScheduleBatchWithRetime(batchId, now, db);
  if (outcome.outcome === "not-found") return failure("not-found");
  if (outcome.outcome === "conflict") return failure("conflict");

  await auditTransition(
    "mail.schedule.batch_resume",
    batchId,
    { total: outcome.totalCount, remaining: outcome.remainingCount },
    options,
    db,
  );
  return {
    ok: true,
    state: "scheduled",
    cancelledCount: 0,
    remainingCount: outcome.remainingCount,
  };
}

/**
 * Cancels every remaining `scheduled` row and deletes its private draft.
 *
 * The repository transaction locks the batch and the rows. A row already
 * claimed by the dispatcher stays `sending` and may finish; that is the one
 * race outcome the owner cannot cancel. Sent and failed rows are immutable.
 */
export async function cancelDripBatchRemaining(
  batchId: string,
  options: BatchActionOptions = {},
): Promise<BatchActionResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const outcome = await cancelScheduleBatchRemaining(batchId, now, db);
  if (outcome.outcome === "not-found") return failure("not-found");
  if (outcome.outcome === "conflict") return failure("conflict");

  await auditTransition(
    "mail.schedule.batch_cancel",
    batchId,
    {
      total: outcome.totalCount,
      remaining: outcome.remainingCount,
      cancelled: outcome.cancelledCount,
    },
    options,
    db,
  );
  return {
    ok: true,
    state: "cancelled",
    cancelledCount: outcome.cancelledCount,
    remainingCount: outcome.remainingCount,
  };
}

export type BatchRemainderError = "invalid" | BatchActionError;

type RemainderFailureResult = { ok: false; error: BatchRemainderError; status: number };

export type BatchRemainderResult =
  | {
      ok: true;
      state: ScheduleBatchState;
      intervalSeconds: number;
      /** Rows still scheduled or claimed after the change, matching the list. */
      remainingCount: number;
      nextSendAtUtc: Date;
      lastSendAtUtc: Date;
    }
  | RemainderFailureResult;

const REMAINDER_ERROR_STATUS: Record<BatchRemainderError, number> = {
  invalid: 422,
  "not-found": 404,
  conflict: 409,
};

function remainderFailure(error: BatchRemainderError): RemainderFailureResult {
  return { ok: false, error, status: REMAINDER_ERROR_STATUS[error] };
}

interface RemainderAuditExtra {
  intervalSeconds?: number;
  timeZone?: string;
  moved?: number;
  removed?: number;
  gap?: "close" | "keep";
  edited?: number;
}

async function auditRemainder(
  action: ScheduleBatchActionAuditAction,
  batchId: string,
  counts: { total: number; remaining: number },
  extra: RemainderAuditExtra,
  options: BatchActionOptions,
  db: DbExecutor,
): Promise<void> {
  await appendScheduleBatchActionAudit(
    {
      action,
      actor: options.actor ?? "owner",
      batchId,
      total: counts.total,
      remaining: counts.remaining,
      ...extra,
    },
    db,
    options.audit,
  );
}

/**
 * Changes the spacing of the not-yet-claimed remainder.
 *
 * The earliest waiting message keeps its instant when it is still ahead; an
 * overdue head re-anchors the remainder at now, so a spacing change can never
 * move a row into the past or cause a burst. Sent, failed, cancelled and
 * claimed rows are immutable. The batch row is locked for the whole read,
 * re-time and interval update, and `next_attempt_at` is cleared so an old
 * backoff cannot override the owner's explicit schedule.
 */
export async function changeDripBatchSpacing(
  batchId: string,
  input: unknown,
  options: BatchActionOptions = {},
): Promise<BatchRemainderResult> {
  const parsed = updateBatchSpacingSchema.safeParse(input);
  if (!parsed.success) return remainderFailure("invalid");

  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const outcome = await retimeScheduleBatchRemainder(
    batchId,
    { intervalSeconds: parsed.data.intervalSeconds, anchor: "keep-first" },
    now,
    db,
  );
  if (outcome.outcome === "not-found") return remainderFailure("not-found");
  if (outcome.outcome === "conflict") return remainderFailure("conflict");

  const remainingCount = await countBatchDeliveryRows(batchId, db);
  await auditRemainder(
    "mail.schedule.batch_spacing",
    batchId,
    { total: outcome.totalCount, remaining: remainingCount },
    { intervalSeconds: outcome.intervalSeconds },
    options,
    db,
  );

  return {
    ok: true,
    state: outcome.state,
    intervalSeconds: outcome.intervalSeconds,
    remainingCount,
    nextSendAtUtc: outcome.nextSendAtUtc,
    lastSendAtUtc: outcome.lastSendAtUtc,
  };
}

/**
 * Moves the whole remainder to a new wall-clock start.
 *
 * The client supplies only the IANA zone and `YYYY-MM-DD` / `HH:mm`; the server
 * resolves the instant with the same DST and one-minute/366-day policy as
 * creation. The selected spacing is kept, so positions advance by real seconds
 * even across a DST change. The new anchor is always in the future, so no row
 * can land in the past.
 */
export async function shiftDripBatchRemainder(
  batchId: string,
  input: unknown,
  options: BatchActionOptions = {},
): Promise<BatchRemainderResult> {
  const parsed = rescheduleScheduledEmailSchema.safeParse(input);
  if (!parsed.success) return remainderFailure("invalid");

  const now = options.now ?? new Date();
  const resolved = resolveScheduledSend(parsed.data, now);
  if (!resolved.ok) return remainderFailure("invalid");

  const db = options.db ?? getDb();
  const outcome = await retimeScheduleBatchRemainder(
    batchId,
    {
      intervalSeconds: null,
      anchor: {
        sendAtUtc: resolved.sendAtUtc,
        localSendTime: resolved.localSendTime,
        timeZone: parsed.data.timeZone,
      },
    },
    now,
    db,
  );
  if (outcome.outcome === "not-found") return remainderFailure("not-found");
  if (outcome.outcome === "conflict") return remainderFailure("conflict");

  const remainingCount = await countBatchDeliveryRows(batchId, db);
  await auditRemainder(
    "mail.schedule.batch_shift",
    batchId,
    { total: outcome.totalCount, remaining: remainingCount },
    { timeZone: parsed.data.timeZone },
    options,
    db,
  );

  return {
    ok: true,
    state: outcome.state,
    intervalSeconds: outcome.intervalSeconds,
    remainingCount,
    nextSendAtUtc: outcome.nextSendAtUtc,
    lastSendAtUtc: outcome.lastSendAtUtc,
  };
}

export type BatchMessagesResult =
  | {
      ok: true;
      state: ScheduleBatchState;
      totalCount: number;
      intervalSeconds: number;
      messages: BatchRemainderMessageRecord[];
    }
  | { ok: false; error: BatchActionError; status: number };

export type BatchMessageMutationResult =
  | {
      ok: true;
      state: ScheduleBatchState;
      intervalSeconds: number;
      remainingCount: number;
      nextSendAtUtc: Date | null;
      lastSendAtUtc: Date | null;
      removedCount: number;
    }
  | RemainderFailureResult;

export type BatchMessageContentResult =
  | {
      ok: true;
      state: ScheduleBatchState;
      totalCount: number;
      message: BatchRemainderMessageContent;
    }
  | RemainderFailureResult;

export type EditBatchMessageResult =
  | {
      ok: true;
      state: ScheduleBatchState;
      remainingCount: number;
      version: number;
    }
  | RemainderFailureResult;

/**
 * Lists the waiting messages for the owner-only reorder/remove editor.
 *
 * This is the only batch response that carries per-message metadata. It is
 * scoped to `scheduled` rows and to the recipient and subject needed to
 * identify a message; no body, Cc/Bcc, draft id or provider value is returned.
 */
export async function listDripBatchMessages(
  batchId: string,
  options: BatchActionOptions = {},
): Promise<BatchMessagesResult> {
  const db = options.db ?? getDb();
  const outcome = await listScheduleBatchMessages(batchId, db);
  if (outcome.outcome === "not-found") {
    return { ok: false, error: "not-found", status: ERROR_STATUS["not-found"] };
  }
  if (outcome.outcome === "conflict") {
    return { ok: false, error: "conflict", status: ERROR_STATUS.conflict };
  }
  return {
    ok: true,
    state: outcome.state,
    totalCount: outcome.totalCount,
    intervalSeconds: outcome.intervalSeconds,
    messages: outcome.messages,
  };
}

/**
 * Reorders the complete waiting remainder.
 *
 * The body must name every currently `scheduled` row exactly once; a stale set
 * (a dispatcher claim or another tab) is a conflict, never a partial reorder.
 * Times are recomputed from the earliest waiting instant at the stored spacing.
 */
export async function reorderDripBatchMessages(
  batchId: string,
  input: unknown,
  options: BatchActionOptions = {},
): Promise<BatchMessageMutationResult> {
  const parsed = reorderBatchMessagesSchema.safeParse(input);
  if (!parsed.success) return remainderFailure("invalid");

  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const outcome = await reorderScheduleBatchRemainder(batchId, parsed.data.messageIds, now, db);
  if (outcome.outcome === "not-found") return remainderFailure("not-found");
  if (outcome.outcome === "conflict") return remainderFailure("conflict");

  await auditRemainder(
    "mail.schedule.batch_reorder",
    batchId,
    { total: outcome.totalCount, remaining: outcome.remainingCount },
    { moved: parsed.data.messageIds.length },
    options,
    db,
  );

  return {
    ok: true,
    state: outcome.state,
    intervalSeconds: outcome.intervalSeconds,
    remainingCount: outcome.remainingCount,
    nextSendAtUtc: outcome.nextSendAtUtc,
    lastSendAtUtc: outcome.lastSendAtUtc,
    removedCount: 0,
  };
}

/**
 * Removes one waiting message and deletes its private draft.
 *
 * Closing the gap (the default) re-times the remaining messages from the
 * earliest waiting instant; keeping the gap leaves their instants untouched.
 * A claimed message is a conflict, and removing the last waiting row completes
 * the batch unless a dispatcher claim is still in flight.
 */
export async function removeDripBatchMessage(
  batchId: string,
  input: unknown,
  options: BatchActionOptions = {},
): Promise<BatchMessageMutationResult> {
  const parsed = removeBatchMessageSchema.safeParse(input);
  if (!parsed.success) return remainderFailure("invalid");

  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const outcome = await removeScheduleBatchMessage(
    batchId,
    parsed.data.messageId,
    parsed.data.gap,
    now,
    db,
  );
  if (outcome.outcome === "not-found") return remainderFailure("not-found");
  if (outcome.outcome === "conflict") return remainderFailure("conflict");

  await auditRemainder(
    "mail.schedule.batch_remove",
    batchId,
    { total: outcome.totalCount, remaining: outcome.remainingCount },
    { removed: outcome.removedCount, gap: parsed.data.gap },
    options,
    db,
  );

  return {
    ok: true,
    state: outcome.state,
    intervalSeconds: outcome.intervalSeconds,
    remainingCount: outcome.remainingCount,
    nextSendAtUtc: outcome.nextSendAtUtc,
    lastSendAtUtc: outcome.lastSendAtUtc,
    removedCount: outcome.removedCount,
  };
}

/**
 * Loads the editable content of one waiting message.
 *
 * Only the owner and only a `scheduled` row with a private draft can be edited.
 * The response carries the draft version so the save is optimistic and a
 * concurrent change cannot silently overwrite newer content.
 */
export async function getDripBatchMessageContent(
  batchId: string,
  messageId: string,
  options: BatchActionOptions = {},
): Promise<BatchMessageContentResult> {
  const db = options.db ?? getDb();
  const outcome = await getScheduleBatchMessageContent(batchId, messageId, db);
  if (outcome.outcome === "not-found") return remainderFailure("not-found");
  if (outcome.outcome === "conflict") return remainderFailure("conflict");
  return {
    ok: true,
    state: outcome.state,
    totalCount: outcome.totalCount,
    message: outcome.message,
  };
}

/**
 * Updates the subject and body of one waiting message.
 *
 * The private draft and the queue row are locked and bumped in one transaction,
 * so the dispatcher always sees the version that belongs to the new content.
 * Recipient, alias, timing, position and idempotency key never change. A
 * version mismatch or a dispatcher claim is a stable conflict.
 */
export async function updateDripBatchMessageContent(
  batchId: string,
  messageId: string,
  input: unknown,
  options: BatchActionOptions = {},
): Promise<EditBatchMessageResult> {
  const parsed = updateBatchMessageContentSchema.safeParse(input);
  if (!parsed.success) return remainderFailure("invalid");
  if (hasHeaderControlChars(parsed.data.subject)) return remainderFailure("invalid");

  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const outcome = await updateScheduleBatchMessageContent(batchId, messageId, parsed.data, now, db);
  if (outcome.outcome === "not-found") return remainderFailure("not-found");
  if (outcome.outcome === "conflict") return remainderFailure("conflict");

  await auditRemainder(
    "mail.schedule.batch_message_edit",
    batchId,
    { total: outcome.totalCount, remaining: outcome.remainingCount },
    { edited: 1 },
    options,
    db,
  );

  return {
    ok: true,
    state: outcome.state,
    remainingCount: outcome.remainingCount,
    version: outcome.version,
  };
}

/**
 * Makes the earliest waiting message due now for the dispatcher.
 *
 * This never sends mail inside the request. Only the single head row moves;
 * the normal post-send re-pacing keeps the rest at least one interval behind it.
 * A paused batch keeps the row scheduled but the dispatcher will not claim it
 * until resume.
 */
export async function sendNextDripBatchMessage(
  batchId: string,
  options: BatchActionOptions = {},
): Promise<BatchRemainderResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const outcome = await sendNextScheduleBatchMessage(batchId, now, db);
  if (outcome.outcome === "not-found") return remainderFailure("not-found");
  if (outcome.outcome === "conflict") return remainderFailure("conflict");

  const remainingCount = await countBatchDeliveryRows(batchId, db);
  await auditRemainder(
    "mail.schedule.batch_send_next",
    batchId,
    { total: outcome.totalCount, remaining: remainingCount },
    {},
    options,
    db,
  );

  return {
    ok: true,
    state: outcome.state,
    intervalSeconds: outcome.intervalSeconds,
    remainingCount,
    nextSendAtUtc: outcome.nextSendAtUtc,
    lastSendAtUtc: outcome.lastSendAtUtc,
  };
}
