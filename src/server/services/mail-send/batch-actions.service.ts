import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { updateBatchSpacingSchema } from "@/lib/mail/batch";
import type { ScheduleBatchState } from "@/lib/mail/batches";
import { rescheduleScheduledEmailSchema, resolveScheduledSend } from "@/lib/mail/schedule";
import {
  countBatchDeliveryRows,
  retimeScheduleBatchRemainder,
  sendNextScheduleBatchMessage,
} from "@/server/repositories/schedule-batch-remainder.repository";
import {
  cancelScheduleBatchRemaining,
  findScheduleBatchById,
  getScheduleBatchStateCounts,
  pauseScheduleBatch,
  resumeScheduleBatch,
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
 * Resumes a paused batch by flipping only the batch state.
 *
 * Row times are untouched. If the paused window made the head overdue, the
 * normal dispatcher/re-pacing path sends one message and shifts the remainder;
 * resuming never fast-forwards or bursts.
 */
export async function resumeDripBatch(
  batchId: string,
  options: BatchActionOptions = {},
): Promise<BatchActionResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  if (!(await resumeScheduleBatch(batchId, now, db))) {
    return failure((await findScheduleBatchById(batchId, db)) ? "conflict" : "not-found");
  }

  const counts = await getScheduleBatchStateCounts(batchId, db);
  await auditTransition(
    "mail.schedule.batch_resume",
    batchId,
    { total: counts?.totalCount ?? 0, remaining: counts?.remainingCount ?? 0 },
    options,
    db,
  );
  return {
    ok: true,
    state: "scheduled",
    cancelledCount: 0,
    remainingCount: counts?.remainingCount ?? 0,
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
  | { ok: false; error: BatchRemainderError; status: number };

const REMAINDER_ERROR_STATUS: Record<BatchRemainderError, number> = {
  invalid: 422,
  "not-found": 404,
  conflict: 409,
};

function remainderFailure(error: BatchRemainderError): BatchRemainderResult {
  return { ok: false, error, status: REMAINDER_ERROR_STATUS[error] };
}

interface RemainderAuditExtra {
  intervalSeconds?: number;
  timeZone?: string;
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
