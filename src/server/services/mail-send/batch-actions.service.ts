import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import type { ScheduleBatchState } from "@/lib/mail/batches";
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
