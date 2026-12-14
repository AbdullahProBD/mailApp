import "server-only";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { getServerEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import type { AutoPauseReason } from "@/lib/mail/batches";
import type { MailSendErrorCode } from "@/lib/mail/send";
import { startOfNextSendQuotaDay } from "@/lib/mail/send-quota";
import { findSendReceipt } from "@/server/repositories/draft-send.repository";
import {
  completeScheduleBatchIfFinished,
  findScheduleBatchById,
  recordScheduleBatchSendFailure,
  recordScheduleBatchSendSuccess,
  repaceBatchRemainder,
  type BatchAutoPauseOutcome,
} from "@/server/repositories/schedule-batches.repository";
import {
  claimDueScheduledEmails,
  countDueScheduledEmails,
  deadLetterScheduledEmail,
  deferScheduledEmailToSendTime,
  holdOverdueScheduledEmails,
  markScheduledEmailFailed,
  markScheduledEmailSent,
  reclaimExpiredLeases,
  returnScheduledEmailToQueue,
  type ScheduledEmail,
  type ScheduledEmailState,
} from "@/server/repositories/scheduled-emails.repository";
import {
  getSendQuotaUsage,
  isSendQuotaExhausted,
} from "@/server/repositories/send-quota.repository";
import { safeCompleteScheduleBatchIfFinished } from "./batch-completion";
import { appendScheduleBatchActionAudit } from "./schedule-audit";
import { isSendPaused } from "./send-pause.service";
import { sendDraft, type SendDraftOptions, type SendDraftServiceResult } from "./send.service";

/** How many rows one dispatcher invocation tries before leaving the rest. */
export const DEFAULT_SCHEDULED_SEND_BATCH = 3;
/** Leaves headroom inside the route's 60-second limit. */
export const DEFAULT_SCHEDULED_SEND_BUDGET_MS = 30_000;
/** Kept in step with the send pipeline's draft claim lease. */
export const DEFAULT_SCHEDULED_SEND_LEASE_SECONDS = 120;
/** Matches the repository's dead-letter threshold. */
export const DEFAULT_SCHEDULED_SEND_MAX_ATTEMPTS = 5;
/** Fixed reason so a deleted draft never leaks a former address or subject. */
export const MISSING_DRAFT_REASON = "draft no longer exists";

/**
 * These failures may succeed on a later attempt. `rate-limited` is definitive
 * for an interactive send (the owner can try again), but a queued row should
 * wait out the provider's limit instead of being dead-lettered immediately.
 */
export const TRANSIENT_SEND_FAILURES = [
  "rate-limited",
  "provider-network",
  "provider-timeout",
  "send-failed",
  "send-in-progress",
  "send-unknown",
] as const satisfies readonly MailSendErrorCode[];

/** These prove the message can never be delivered as queued. */
export const DEFINITIVE_SEND_FAILURES = [
  "invalid",
  "not-found",
  "conflict",
  "recipients-required",
  "account-unavailable",
  "account-needs-reauth",
  "smtp-not-configured",
  "smtp-credentials-missing",
  "provider-auth",
  "provider-rejected",
] as const satisfies readonly MailSendErrorCode[];

const TRANSIENT: ReadonlySet<MailSendErrorCode> = new Set(TRANSIENT_SEND_FAILURES);

export type SendScheduledDraft = (
  draftId: string,
  input: { version: number; idempotencyKey: string },
  options: SendDraftOptions,
) => Promise<SendDraftServiceResult>;

export type RepaceAfterSend = (row: ScheduledEmail, now: Date, db: DbExecutor) => Promise<void>;

export interface RunScheduledSendOptions {
  /** Fixed clock for the queue operations. */
  now?: Date;
  /** Maximum rows claimed in this tick. */
  limit?: number;
  /** Stop claiming new rows once this much wall time has elapsed. */
  maxDurationMs?: number;
  /** How long a claimed row stays leased to this worker. */
  leaseSeconds?: number;
  /** Retry cap before a transient failure is dead-lettered. */
  maxAttempts?: number;
  /** Bound for expired-lease maintenance in the same tick. */
  reclaimLimit?: number;
  /** Hours late before a row is held for confirmation; defaults to env. */
  overdueHoldHours?: number;
  /** Database override used by tests; production uses the shared client. */
  db?: DbExecutor;
  /** Forwarded to the send pipeline (fetch/transport test seams). */
  sendOptions?: Omit<SendDraftOptions, "now" | "db">;
  /** Test seam: production always uses the real idempotent send service. */
  sendDraftImpl?: SendScheduledDraft;
  /** Test seam for exercising a failing re-pacing write after a send. */
  repaceAfterSendImpl?: RepaceAfterSend;
  /** Test seam for the wall-clock budget. Defaults to `Date.now`. */
  clock?: () => number;
}

export interface ScheduledSendSummary {
  /** True when the owner-wide emergency stop skipped this tick. */
  paused: boolean;
  /** Due rows observed at the start of the tick, capped at `limit`. */
  considered: number;
  /** Rows claimed and processed by this tick. */
  attempted: number;
  sent: number;
  /** Transient failures put back on the queue with backoff. */
  retried: number;
  /**
   * Rows moved to the next UTC day because the account's daily cap was reached.
   * Not a failure: the batch remainder continues on the fresh quota day.
   */
  deferred: number;
  /** Definitive failures and missing drafts, dead-lettered immediately. */
  failed: number;
  /**
   * Due rows left for the next tick because the budget or limit ran out, or
   * because a deferral re-anchored the remainder to the next day.
   */
  skipped: number;
  /** Rows held for owner confirmation because they were too far overdue. */
  held: number;
  durationMs: number;
  /** Fixed code when a batch paused itself during this tick, otherwise null. */
  autoPauseReason: AutoPauseReason | null;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(Math.trunc(value), minimum), maximum);
}

function failureOutcome(state: ScheduledEmailState): "retried" | "failed" {
  return state === "failed" ? "failed" : "retried";
}

interface ProcessedScheduledEmail {
  outcome: "sent" | "retried" | "failed" | "paused" | "deferred";
  /** Stable failure code for the batch failure/pause policy; never provider text. */
  errorCode?: string;
}

/**
 * Moves a row whose account is out of daily quota to the next UTC day.
 *
 * This is not a provider rate-limit, so it must not pause the batch or count
 * against the failure streak. The row moves to the fresh quota day and, when it
 * belongs to a batch, the whole waiting remainder is re-anchored there at the
 * stored spacing so the batch continues rather than bursting at midnight.
 */
async function deferAfterDailyCap(row: ScheduledEmail, now: Date, db: DbExecutor): Promise<void> {
  const nextDay = startOfNextSendQuotaDay(now);
  // The row move and the remainder re-anchor share one transaction so a failure
  // cannot leave the head deferred while the remainder stays on the old day.
  await withTransaction(db, async (transaction) => {
    await deferScheduledEmailToSendTime(row.id, nextDay, now, transaction);
    if (row.batchId === null || row.batchPosition === null) return;
    const batch = await findScheduleBatchById(row.batchId, transaction);
    if (!batch) return;
    await repaceBatchRemainder(
      batch.id,
      row.batchPosition,
      nextDay,
      batch.intervalSeconds,
      transaction,
    );
  });
}

/**
 * Shifts the unsent remainder after one batch message leaves.
 *
 * The batch interval is the pacing authority. A late tick therefore cannot
 * send two messages back-to-back: the first remaining row is at least one
 * interval after `now`, and every later row keeps its position offset. A batch
 * row that disappeared (for example after manual cleanup) is skipped; the
 * message that was already sent is not affected.
 */
async function repaceAfterBatchSend(row: ScheduledEmail, now: Date, db: DbExecutor): Promise<void> {
  if (row.batchId === null || row.batchPosition === null) return;
  const batch = await findScheduleBatchById(row.batchId, db);
  if (!batch) return;
  await repaceBatchRemainder(batch.id, row.batchPosition, now, batch.intervalSeconds, db);
  await completeScheduleBatchIfFinished(batch.id, db);
}

/**
 * Re-pacing is best effort. The message is already marked sent and its send
 * receipt is durable; a database error here must not turn a successful delivery
 * into a reported failure. The next tick resumes from the stored times, and the
 * per-account quota/pacing reservation remains the second safety net.
 */
async function safeRepaceAfterBatchSend(
  row: ScheduledEmail,
  now: Date,
  db: DbExecutor,
  repace: RepaceAfterSend,
): Promise<void> {
  try {
    await repace(row, now, db);
  } catch {
    logger.warn(
      { event: "mail.schedule.batch_repace_failed", batchId: row.batchId },
      "Could not re-pace drip batch after a send",
    );
  }
}

/**
 * Records a failed batch attempt and applies the automatic pause policy.
 *
 * Best effort: a database error while classifying the failure must not abort
 * the tick or lose the failure state that was already recorded on the row. The
 * caller stops claiming when the returned outcome is paused.
 */
async function safeRecordBatchFailure(
  row: ScheduledEmail,
  errorCode: string,
  now: Date,
  db: DbExecutor,
): Promise<BatchAutoPauseOutcome | null> {
  if (row.batchId === null) return null;
  try {
    const outcome = await recordScheduleBatchSendFailure(
      { batchId: row.batchId, accountId: row.accountId, errorCode, now },
      db,
    );
    if (outcome.paused && outcome.reason !== null) {
      logger.warn(
        {
          event: "mail.schedule.batch_auto_pause",
          batchId: row.batchId,
          reason: outcome.reason,
          consecutiveFailures: outcome.consecutiveFailures,
          pausedBatchCount: outcome.pausedBatches.length,
        },
        "Drip batch paused automatically",
      );
      for (const paused of outcome.pausedBatches) {
        await appendScheduleBatchActionAudit(
          {
            action: "mail.schedule.batch_auto_pause",
            actor: "dispatcher",
            batchId: paused.batchId,
            total: paused.totalCount,
            remaining: paused.remainingCount,
            pauseReason: outcome.reason,
          },
          db,
        );
      }
    }
    return outcome;
  } catch {
    logger.warn(
      { event: "mail.schedule.batch_auto_pause_failed", batchId: row.batchId },
      "Could not record the drip-batch failure",
    );
    return null;
  }
}

/** Clears the failure streak after a successful batch send. Best effort. */
async function safeRecordBatchSuccess(row: ScheduledEmail, db: DbExecutor): Promise<void> {
  if (row.batchId === null) return;
  try {
    await recordScheduleBatchSendSuccess(row.batchId, db);
  } catch {
    logger.warn(
      { event: "mail.schedule.batch_failure_reset_failed", batchId: row.batchId },
      "Could not reset the drip-batch failure streak",
    );
  }
}

/**
 * Sends one claimed row through the same idempotent pipeline as an immediate
 * send. The row's own lease is separate from the draft claim inside
 * `sendDraft`; together they make a reclaimed lease safe: a receipt short-
 * circuits a replay before the provider is contacted again.
 */
async function processScheduledEmail(
  row: ScheduledEmail,
  options: {
    now: Date;
    db: DbExecutor;
    maxAttempts: number;
    sendDraftImpl: SendScheduledDraft;
    sendOptions: Omit<SendDraftOptions, "now" | "db">;
    repaceAfterSendImpl: RepaceAfterSend;
  },
): Promise<ProcessedScheduledEmail> {
  if (!row.draftId) {
    // A successful send deletes the draft, which nulls `draft_id` through the
    // FK. If the worker died before marking this row sent, the receipt for the
    // row's key proves the message already left. Anything else is a discarded
    // draft and must not send stale content.
    const receipt = await findSendReceipt(row.idempotencyKey, options.db);
    if (receipt) {
      await markScheduledEmailSent(row.id, options.now, options.db);
      await safeRepaceAfterBatchSend(row, options.now, options.db, options.repaceAfterSendImpl);
      return { outcome: "sent" };
    }
    await deadLetterScheduledEmail(row.id, MISSING_DRAFT_REASON, options.now, options.db);
    return { outcome: "failed", errorCode: MISSING_DRAFT_REASON };
  }
  if (row.draftVersion === null || row.draftVersion < 1) {
    await deadLetterScheduledEmail(row.id, "invalid", options.now, options.db);
    return { outcome: "failed", errorCode: "invalid" };
  }

  let result: SendDraftServiceResult;
  try {
    result = await options.sendDraftImpl(
      row.draftId,
      { version: row.draftVersion, idempotencyKey: row.idempotencyKey },
      { now: options.now, db: options.db, ...options.sendOptions },
    );
  } catch {
    // An unexpected throw is ambiguous by definition. Reuse the catch-all code
    // and let the normal backoff decide when (or whether) to try again.
    const updated = await markScheduledEmailFailed(
      row.id,
      "send-failed",
      options.maxAttempts,
      options.now,
      options.db,
    );
    return { outcome: failureOutcome(updated.state), errorCode: "send-failed" };
  }

  if (result.ok) {
    await markScheduledEmailSent(row.id, options.now, options.db);
    await safeRepaceAfterBatchSend(row, options.now, options.db, options.repaceAfterSendImpl);
    return { outcome: "sent" };
  }

  // Only stable codes are stored. Provider responses, addresses and
  // attachment content never reach `last_error`.
  const code = result.error;
  if (code === "send-paused") {
    // The owner paused after this tick's pre-check but before the send pipeline
    // ran. Return the row untouched instead of consuming a retry or creating a
    // backoff that would delay it after resume.
    await returnScheduledEmailToQueue(row.id, options.now, options.db);
    return { outcome: "paused" };
  }
  if (code === "rate-limited") {
    // `rate-limited` covers both provider throttling and the account's daily
    // cap. An exhausted day is not a failure: defer the row and the batch
    // remainder to the next UTC quota day instead of pausing the batch.
    let exhausted = false;
    try {
      exhausted = isSendQuotaExhausted(
        await getSendQuotaUsage(row.accountId, options.now, options.db),
      );
    } catch {
      exhausted = false;
    }
    if (exhausted) {
      await deferAfterDailyCap(row, options.now, options.db);
      return { outcome: "deferred" };
    }
  }
  if (TRANSIENT.has(code)) {
    const updated = await markScheduledEmailFailed(
      row.id,
      code,
      options.maxAttempts,
      options.now,
      options.db,
    );
    return { outcome: failureOutcome(updated.state), errorCode: code };
  }

  await deadLetterScheduledEmail(row.id, code, options.now, options.db);
  return { outcome: "failed", errorCode: code };
}

/**
 * One scheduled-send dispatcher tick.
 *
 * The tick is deliberately conservative: it reclaims a bounded number of
 * expired leases, claims at most one row at a time, and stops before claiming
 * another row once the time budget is spent. A row that is claimed but not
 * processed therefore cannot sit leased until its expiry. `sendDraft` supplies
 * the second safety net with the draft-level claim and idempotency receipt.
 */
export async function runScheduledSendTick(
  options: RunScheduledSendOptions = {},
): Promise<ScheduledSendSummary> {
  const now = options.now ?? new Date();
  const limit = clamp(options.limit ?? DEFAULT_SCHEDULED_SEND_BATCH, 1, 50);
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_SCHEDULED_SEND_BUDGET_MS;
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_SCHEDULED_SEND_LEASE_SECONDS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_SCHEDULED_SEND_MAX_ATTEMPTS;
  const reclaimLimit = options.reclaimLimit ?? 100;
  const db = options.db ?? getDb();
  const clock = options.clock ?? Date.now;
  const sendDraftImpl = options.sendDraftImpl ?? sendDraft;
  const sendOptions = options.sendOptions ?? {};
  const repaceAfterSendImpl = options.repaceAfterSendImpl ?? repaceAfterBatchSend;
  const startedAt = clock();

  // Read the emergency stop before any maintenance or claim. A paused tick has
  // no side effects: expired leases stay leased and due rows stay scheduled
  // with their times, attempts and errors untouched.
  if (await isSendPaused(db)) {
    return {
      paused: true,
      considered: 0,
      attempted: 0,
      sent: 0,
      retried: 0,
      deferred: 0,
      failed: 0,
      skipped: 0,
      held: 0,
      durationMs: clock() - startedAt,
      autoPauseReason: null,
    };
  }

  await reclaimExpiredLeases(now, db, reclaimLimit);

  // A row hours past its instant is held for the owner instead of being sent
  // silently. Holding is best effort: a failure must not stop the tick.
  let held = 0;
  let overdueHoldHours = options.overdueHoldHours ?? 6;
  if (options.overdueHoldHours === undefined) {
    try {
      overdueHoldHours = getServerEnv().SCHEDULED_OVERDUE_HOLD_HOURS;
    } catch {
      overdueHoldHours = 6;
    }
  }
  // The threshold is also passed to count/claim, so a hold pass that was
  // bounded by the maintenance limit or failed can never leak an old row into
  // the send phase.
  const holdBefore = new Date(now.getTime() - overdueHoldHours * 3_600_000);
  try {
    held = await holdOverdueScheduledEmails(now, holdBefore, reclaimLimit, db);
    if (held > 0) {
      logger.info(
        { event: "mail.schedule.overdue_held", count: held },
        "Held overdue scheduled rows for confirmation",
      );
    }
  } catch {
    logger.warn(
      { event: "mail.schedule.overdue_hold_failed" },
      "Could not hold overdue scheduled rows",
    );
  }

  const considered = await countDueScheduledEmails(now, limit, db, holdBefore);

  let paused = false;
  let attempted = 0;
  let sent = 0;
  let retried = 0;
  let deferred = 0;
  let failed = 0;
  let autoPauseReason: AutoPauseReason | null = null;

  for (let index = 0; index < limit; index += 1) {
    // The first row is always attempted, matching the sync tick: a zero budget
    // still makes forward progress, and everything else is reported as skipped.
    if (attempted > 0 && clock() - startedAt >= maxDurationMs) break;

    const [row] = await claimDueScheduledEmails(1, now, leaseSeconds, db, holdBefore);
    if (!row) break;
    attempted += 1;

    try {
      const outcome = await processScheduledEmail(row, {
        now,
        db,
        maxAttempts,
        sendDraftImpl,
        sendOptions,
        repaceAfterSendImpl,
      });

      if (outcome.outcome === "sent") {
        sent += 1;
        await safeRecordBatchSuccess(row, db);
      } else if (outcome.outcome === "deferred") {
        // The account hit its daily cap. The row and its batch remainder moved
        // to the next UTC day; this is not a failure and does not pause a batch.
        deferred += 1;
      } else if (outcome.outcome === "retried") {
        retried += 1;
        const autoPause = await safeRecordBatchFailure(
          row,
          outcome.errorCode ?? "send-failed",
          now,
          db,
        );
        if (autoPause?.paused) {
          paused = true;
          autoPauseReason = autoPause.reason;
          break;
        }
      } else if (outcome.outcome === "paused") {
        // The pause was enabled mid-tick. Stop claiming; the returned row is
        // already back in `scheduled` for the next tick after resume.
        paused = true;
        break;
      } else {
        failed += 1;
        // A definitive failure, an exhausted retry budget or a missing draft
        // can be the last row in a batch. Complete a drained batch before the
        // failure is classified, so a drained batch is not reported or audited
        // as an automatic pause.
        await safeCompleteScheduleBatchIfFinished(row.batchId, db);
        const autoPause = await safeRecordBatchFailure(
          row,
          outcome.errorCode ?? "send-failed",
          now,
          db,
        );
        if (autoPause?.paused) {
          paused = true;
          autoPauseReason = autoPause.reason;
          break;
        }
      }
    } catch {
      // A database failure while recording the outcome must not abort the tick.
      // Leaving the row leased is safe: it is reclaimed after the lease expires
      // and the send pipeline's receipt prevents a duplicate delivery.
      failed += 1;
    }
  }

  return {
    paused,
    considered,
    attempted,
    sent,
    retried,
    deferred,
    failed,
    skipped: Math.max(considered - attempted, 0),
    held,
    durationMs: clock() - startedAt,
    autoPauseReason,
  };
}
