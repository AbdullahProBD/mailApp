import "server-only";

import { and, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import {
  ACTIVE_SCHEDULE_BATCH_STATES,
  batchAutoPauseReason,
  isAccountAuthError,
  isAutoPauseReason,
  type AutoPauseReason,
  type BatchProgressItem,
  type ScheduleBatchState,
} from "@/lib/mail/batches";
import { drafts, mailAccounts, scheduleBatches, scheduledEmails } from "@/lib/db/schema";

export { ACTIVE_SCHEDULE_BATCH_STATES };

export interface ScheduleBatchStateCounts {
  totalCount: number;
  sentCount: number;
  failedCount: number;
  cancelledCount: number;
  /** Still `scheduled` or already claimed as `sending`. */
  remainingCount: number;
}

export interface ScheduleBatch {
  id: string;
  accountId: string;
  idempotencyKey: string;
  startAtUtc: Date;
  startTimeZone: string;
  startLocalTime: Date;
  intervalSeconds: number;
  totalCount: number;
  state: string;
  consecutiveFailures: number;
  pauseReason: AutoPauseReason | null;
  createdAt: Date;
  updatedAt: Date;
}

function toScheduleBatch(row: typeof scheduleBatches.$inferSelect): ScheduleBatch {
  return {
    id: row.id,
    accountId: row.accountId,
    idempotencyKey: row.idempotencyKey,
    startAtUtc: row.startAtUtc,
    startTimeZone: row.startTimeZone,
    startLocalTime: row.startLocalTime,
    intervalSeconds: row.intervalSeconds,
    totalCount: row.totalCount,
    state: row.state,
    consecutiveFailures: row.consecutiveFailures,
    pauseReason:
      row.pauseReason !== null && isAutoPauseReason(row.pauseReason) ? row.pauseReason : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function findScheduleBatchById(
  batchId: string,
  db: DbExecutor = getDb(),
): Promise<ScheduleBatch | null> {
  const rows = await db
    .select()
    .from(scheduleBatches)
    .where(eq(scheduleBatches.id, batchId))
    .limit(1);
  const row = rows[0];
  return row ? toScheduleBatch(row) : null;
}

export async function findScheduleBatchByIdempotencyKey(
  idempotencyKey: string,
  db: DbExecutor = getDb(),
): Promise<ScheduleBatch | null> {
  const rows = await db
    .select()
    .from(scheduleBatches)
    .where(eq(scheduleBatches.idempotencyKey, idempotencyKey))
    .limit(1);
  const row = rows[0];
  return row ? toScheduleBatch(row) : null;
}

/**
 * Inserts one batch, or returns the batch that already owns the key.
 *
 * `ON CONFLICT DO NOTHING` plus the follow-up select make a concurrent retry
 * safe: the loser does not fan out a second set of recipient drafts and queue
 * rows. The returned `created` flag lets the caller avoid auditing a replay as
 * a new batch.
 */
export async function insertScheduleBatch(
  input: {
    accountId: string;
    idempotencyKey: string;
    startAtUtc: Date;
    startTimeZone: string;
    startLocalTime: Date;
    intervalSeconds: number;
    totalCount: number;
  },
  db: DbExecutor = getDb(),
): Promise<{ batch: ScheduleBatch; created: boolean }> {
  const rows = await db
    .insert(scheduleBatches)
    .values({
      accountId: input.accountId,
      idempotencyKey: input.idempotencyKey,
      startAtUtc: input.startAtUtc,
      startTimeZone: input.startTimeZone,
      startLocalTime: input.startLocalTime,
      intervalSeconds: input.intervalSeconds,
      totalCount: input.totalCount,
    })
    .onConflictDoNothing({ target: scheduleBatches.idempotencyKey })
    .returning();

  const inserted = rows[0];
  if (inserted) return { batch: toScheduleBatch(inserted), created: true };

  const existing = await findScheduleBatchByIdempotencyKey(input.idempotencyKey, db);
  if (!existing) throw new Error("Schedule batch insert did not return a row");
  return { batch: existing, created: false };
}

/** Number of batches that still own pending work, used against the hard cap. */
export async function countActiveScheduleBatches(db: DbExecutor = getDb()): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(scheduleBatches)
    .where(inArray(scheduleBatches.state, ACTIVE_SCHEDULE_BATCH_STATES));
  return rows[0]?.count ?? 0;
}

interface StateCountBuckets {
  sent: number;
  failed: number;
  cancelled: number;
  remaining: number;
}

/** Groups one batch's queue rows by state, folding `sending` into remaining. */
async function countBatchStates(batchId: string, db: DbExecutor): Promise<StateCountBuckets> {
  const rows = await db
    .select({ state: scheduledEmails.state, count: sql<number>`count(*)::int` })
    .from(scheduledEmails)
    .where(eq(scheduledEmails.batchId, batchId))
    .groupBy(scheduledEmails.state);

  const buckets: StateCountBuckets = { sent: 0, failed: 0, cancelled: 0, remaining: 0 };
  for (const row of rows) {
    if (row.state === "sent") buckets.sent = row.count;
    else if (row.state === "failed") buckets.failed = row.count;
    else if (row.state === "cancelled") buckets.cancelled = row.count;
    else if (row.state === "scheduled" || row.state === "sending") {
      buckets.remaining += row.count;
    }
  }
  return buckets;
}

/**
 * `GET /api/mail/batches` rows, newest first and capped at 100.
 *
 * Counts are derived from `scheduled_emails` grouped by state. No recipient,
 * subject, body, draft id or provider value crosses this boundary. Every mail
 * account belongs to the authenticated owner, so route authentication is the
 * owner scope.
 */
export async function listScheduleBatchSummaries(
  db: DbExecutor = getDb(),
  limit = 100,
): Promise<BatchProgressItem[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const batches = await db
    .select({
      id: scheduleBatches.id,
      state: scheduleBatches.state,
      startAtUtc: scheduleBatches.startAtUtc,
      intervalSeconds: scheduleBatches.intervalSeconds,
      totalCount: scheduleBatches.totalCount,
      pauseReason: scheduleBatches.pauseReason,
      accountName: mailAccounts.displayName,
      accountColor: mailAccounts.iconColor,
    })
    .from(scheduleBatches)
    .innerJoin(mailAccounts, eq(mailAccounts.id, scheduleBatches.accountId))
    .orderBy(desc(scheduleBatches.createdAt), desc(scheduleBatches.id))
    .limit(safeLimit);

  if (batches.length === 0) return [];

  const countRows = await db
    .select({
      batchId: scheduledEmails.batchId,
      state: scheduledEmails.state,
      count: sql<number>`count(*)::int`,
    })
    .from(scheduledEmails)
    .where(
      inArray(
        scheduledEmails.batchId,
        batches.map((batch) => batch.id),
      ),
    )
    .groupBy(scheduledEmails.batchId, scheduledEmails.state);

  const countsByBatch = new Map<string, StateCountBuckets>();
  for (const row of countRows) {
    if (!row.batchId) continue;
    const buckets = countsByBatch.get(row.batchId) ?? {
      sent: 0,
      failed: 0,
      cancelled: 0,
      remaining: 0,
    };
    if (row.state === "sent") buckets.sent += row.count;
    else if (row.state === "failed") buckets.failed += row.count;
    else if (row.state === "cancelled") buckets.cancelled += row.count;
    else if (row.state === "scheduled" || row.state === "sending") {
      buckets.remaining += row.count;
    }
    countsByBatch.set(row.batchId, buckets);
  }

  // The earliest waiting row is the honest "next message" after a spacing
  // change, a shift or re-pacing. Claimed `sending` rows are excluded because
  // their instant has already arrived and may be in flight.
  const nextRows = await db
    .select({
      batchId: scheduledEmails.batchId,
      // `min()` loses the column's Date mapping in some drivers (PGlite
      // returns a timestamp string), so normalize below rather than assume.
      nextSendAtUtc: sql<Date | string>`min(${scheduledEmails.sendAtUtc})`,
    })
    .from(scheduledEmails)
    .where(
      and(
        inArray(
          scheduledEmails.batchId,
          batches.map((batch) => batch.id),
        ),
        eq(scheduledEmails.state, "scheduled"),
      ),
    )
    .groupBy(scheduledEmails.batchId);

  const nextByBatch = new Map<string, Date>();
  for (const row of nextRows) {
    if (!row.batchId) continue;
    const instant =
      row.nextSendAtUtc instanceof Date ? row.nextSendAtUtc : new Date(row.nextSendAtUtc);
    if (!Number.isNaN(instant.getTime())) nextByBatch.set(row.batchId, instant);
  }

  return batches.map((batch) => {
    const counts = countsByBatch.get(batch.id) ?? {
      sent: 0,
      failed: 0,
      cancelled: 0,
      remaining: 0,
    };
    return {
      id: batch.id,
      state: batch.state as ScheduleBatchState,
      accountName: batch.accountName,
      accountColor: batch.accountColor ?? null,
      startAtUtc: batch.startAtUtc.toISOString(),
      intervalSeconds: batch.intervalSeconds,
      totalCount: batch.totalCount,
      sentCount: counts.sent,
      failedCount: counts.failed,
      cancelledCount: counts.cancelled,
      remainingCount: counts.remaining,
      nextSendAtUtc: nextByBatch.get(batch.id)?.toISOString() ?? null,
      pauseReason:
        batch.pauseReason !== null && isAutoPauseReason(batch.pauseReason)
          ? batch.pauseReason
          : null,
    };
  });
}

/** Current counters for one batch, used by action audit metadata. */
export async function getScheduleBatchStateCounts(
  batchId: string,
  db: DbExecutor = getDb(),
): Promise<ScheduleBatchStateCounts | null> {
  const rows = await db
    .select({ totalCount: scheduleBatches.totalCount })
    .from(scheduleBatches)
    .where(eq(scheduleBatches.id, batchId))
    .limit(1);
  const batch = rows[0];
  if (!batch) return null;
  const counts = await countBatchStates(batchId, db);
  return {
    totalCount: batch.totalCount,
    sentCount: counts.sent,
    failedCount: counts.failed,
    cancelledCount: counts.cancelled,
    remainingCount: counts.remaining,
  };
}

/**
 * Pauses only a batch that is still waiting or running.
 *
 * The predicate is the guard: a concurrent completion or cancellation turns
 * this into a stable conflict instead of overwriting a terminal state. A row
 * already claimed by the dispatcher is not recalled; it is the one in-flight
 * message that may still finish after the pause.
 */
export async function pauseScheduleBatch(
  batchId: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(scheduleBatches)
    .set({ state: "paused", pauseReason: null, updatedAt: now })
    .where(
      and(
        eq(scheduleBatches.id, batchId),
        inArray(scheduleBatches.state, ["scheduled", "running"]),
      ),
    )
    .returning({ id: scheduleBatches.id });
  return rows.length === 1;
}

/** Resets the failure streak after a successful batch send. */
export async function recordScheduleBatchSendSuccess(
  batchId: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(scheduleBatches)
    .set({ consecutiveFailures: 0 })
    .where(
      and(
        eq(scheduleBatches.id, batchId),
        inArray(scheduleBatches.state, ["scheduled", "running"]),
      ),
    );
}

export interface BatchAutoPauseOutcome {
  /** True only when at least one active batch actually moved to `paused`. */
  paused: boolean;
  reason: AutoPauseReason | null;
  consecutiveFailures: number;
  totalCount: number;
  remainingCount: number;
  /** Every batch this failure paused, with the counts for its audit entry. */
  pausedBatches: { batchId: string; totalCount: number; remainingCount: number }[];
}

/**
 * Records one failed batch send attempt and pauses the batch when the failure
 * streak, a provider rate-limit or an account authentication error demands it.
 *
 * The counter is incremented atomically, so concurrent dispatchers cannot both
 * miss the threshold. An authentication error pauses every active batch for the
 * account in the same transaction; the caller only ever sees a fixed reason.
 */
export async function recordScheduleBatchSendFailure(
  input: { batchId: string; accountId: string; errorCode: string; now: Date },
  db: DbExecutor = getDb(),
): Promise<BatchAutoPauseOutcome> {
  return withTransaction(db, async (transaction) => {
    const rows = await transaction
      .update(scheduleBatches)
      .set({
        consecutiveFailures: sql`${scheduleBatches.consecutiveFailures} + 1`,
        updatedAt: input.now,
      })
      .where(eq(scheduleBatches.id, input.batchId))
      .returning({
        state: scheduleBatches.state,
        consecutiveFailures: scheduleBatches.consecutiveFailures,
        totalCount: scheduleBatches.totalCount,
      });
    const row = rows[0];
    if (!row) {
      return {
        paused: false,
        reason: null,
        consecutiveFailures: 0,
        totalCount: 0,
        remainingCount: 0,
        pausedBatches: [],
      };
    }

    const reason = batchAutoPauseReason(input.errorCode, row.consecutiveFailures);
    const pausedBatches: BatchAutoPauseOutcome["pausedBatches"] = [];
    if (reason !== null) {
      const pausedCurrent = await transaction
        .update(scheduleBatches)
        .set({ state: "paused", pauseReason: reason, updatedAt: input.now })
        .where(
          and(
            eq(scheduleBatches.id, input.batchId),
            inArray(scheduleBatches.state, ACTIVE_SCHEDULE_BATCH_STATES),
          ),
        )
        .returning({ id: scheduleBatches.id });
      if (pausedCurrent.length > 0) {
        const counts = await getScheduleBatchStateCounts(input.batchId, transaction);
        pausedBatches.push({
          batchId: input.batchId,
          totalCount: row.totalCount,
          remainingCount: counts?.remainingCount ?? 0,
        });
      }

      if (reason === "account-needs-reauth" && isAccountAuthError(input.errorCode)) {
        // Serialize account-wide pauses so two overlapping dispatchers cannot
        // deadlock each other while pausing different batches of one account.
        await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.accountId}))`);
        const others = await transaction
          .update(scheduleBatches)
          .set({ state: "paused", pauseReason: reason, updatedAt: input.now })
          .where(
            and(
              eq(scheduleBatches.accountId, input.accountId),
              inArray(scheduleBatches.state, ACTIVE_SCHEDULE_BATCH_STATES),
              ne(scheduleBatches.id, input.batchId),
            ),
          )
          .returning({ id: scheduleBatches.id, totalCount: scheduleBatches.totalCount });
        for (const other of others) {
          const counts = await getScheduleBatchStateCounts(other.id, transaction);
          pausedBatches.push({
            batchId: other.id,
            totalCount: other.totalCount,
            remainingCount: counts?.remainingCount ?? 0,
          });
        }
      }
    }

    const counts = await getScheduleBatchStateCounts(input.batchId, transaction);
    return {
      paused: pausedBatches.length > 0,
      reason,
      consecutiveFailures: row.consecutiveFailures,
      totalCount: row.totalCount,
      remainingCount: counts?.remainingCount ?? 0,
      pausedBatches,
    };
  });
}

export type CancelScheduleBatchOutcome =
  | {
      outcome: "cancelled";
      totalCount: number;
      cancelledCount: number;
      remainingCount: number;
    }
  | { outcome: "not-found" }
  | { outcome: "conflict"; state: ScheduleBatchState };

/**
 * Cancels every not-yet-claimed row in one transaction and removes its private
 * drafts so a cancelled batch cannot flood Drafts.
 *
 * The batch row is locked first and re-checked against the active states. Then
 * each `scheduled` row is locked with `FOR UPDATE`. A dispatcher that claimed a
 * row concurrently has already moved it to `sending`; after the lock wait the
 * row no longer matches and is left to finish. Sent and failed rows are never
 * touched. Deleting a draft sets the cancelled row's `draft_id` to null through
 * the existing foreign key.
 */
export async function cancelScheduleBatchRemaining(
  batchId: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<CancelScheduleBatchOutcome> {
  return withTransaction(db, async (transaction) => {
    const batchRows = await transaction
      .select({
        id: scheduleBatches.id,
        state: scheduleBatches.state,
        totalCount: scheduleBatches.totalCount,
      })
      .from(scheduleBatches)
      .where(eq(scheduleBatches.id, batchId))
      .limit(1)
      .for("update");
    const batch = batchRows[0];
    if (!batch) return { outcome: "not-found" };
    if (!(ACTIVE_SCHEDULE_BATCH_STATES as readonly string[]).includes(batch.state)) {
      return { outcome: "conflict", state: batch.state as ScheduleBatchState };
    }

    const remaining = await transaction
      .select({ id: scheduledEmails.id, draftId: scheduledEmails.draftId })
      .from(scheduledEmails)
      .where(and(eq(scheduledEmails.batchId, batchId), eq(scheduledEmails.state, "scheduled")))
      .for("update");

    if (remaining.length > 0) {
      const ids = remaining.map((row) => row.id);
      await transaction
        .update(scheduledEmails)
        .set({ state: "cancelled", leaseExpiresAt: null, updatedAt: now })
        .where(and(inArray(scheduledEmails.id, ids), eq(scheduledEmails.state, "scheduled")));

      const draftIds = remaining
        .map((row) => row.draftId)
        .filter((draftId): draftId is string => draftId !== null);
      if (draftIds.length > 0) {
        // Attachments and send claims cascade from the draft. Removing the
        // private copy is the point: a cancelled message must not reappear as
        // an editable draft.
        await transaction.delete(drafts).where(inArray(drafts.id, draftIds));
      }
    }

    await transaction
      .update(scheduleBatches)
      .set({ state: "cancelled", updatedAt: now })
      .where(eq(scheduleBatches.id, batchId));

    // A concurrent claim may still be `sending`; it is the only work left.
    const stillRemaining = await transaction
      .select({ count: sql<number>`count(*)::int` })
      .from(scheduledEmails)
      .where(
        and(
          eq(scheduledEmails.batchId, batchId),
          inArray(scheduledEmails.state, ["scheduled", "sending"]),
        ),
      );

    return {
      outcome: "cancelled",
      totalCount: batch.totalCount,
      cancelledCount: remaining.length,
      remainingCount: stillRemaining[0]?.count ?? 0,
    };
  });
}

/**
 * Marks an active batch `completed` once it owns no scheduled or claimed rows.
 *
 * This keeps the active-batch cap meaningful after a batch drains instead of
 * counting finished work forever. The batch row is locked first so a concurrent
 * dispatcher cannot claim a row between the count and the state change.
 */
export async function completeScheduleBatchIfFinished(
  batchId: string,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  return withTransaction(db, async (transaction) => {
    const active = await transaction
      .select({ id: scheduleBatches.id })
      .from(scheduleBatches)
      .where(
        and(
          eq(scheduleBatches.id, batchId),
          inArray(scheduleBatches.state, ACTIVE_SCHEDULE_BATCH_STATES),
        ),
      )
      .limit(1)
      .for("update");
    if (!active[0]) return false;

    const remaining = await transaction
      .select({ count: sql<number>`count(*)::int` })
      .from(scheduledEmails)
      .where(
        and(
          eq(scheduledEmails.batchId, batchId),
          inArray(scheduledEmails.state, ["scheduled", "sending"]),
        ),
      );
    if ((remaining[0]?.count ?? 0) > 0) return false;

    await transaction
      .update(scheduleBatches)
      .set({ state: "completed", pauseReason: null })
      .where(eq(scheduleBatches.id, batchId));
    return true;
  });
}

/** Queued or currently claimed rows across every account. */
export async function countPendingScheduledEmails(db: DbExecutor = getDb()): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(scheduledEmails)
    .where(inArray(scheduledEmails.state, ["scheduled", "sending"]));
  return rows[0]?.count ?? 0;
}

/**
 * Re-paces the unsent remainder of a batch after one message leaves late.
 *
 * Every remaining `scheduled` row at a position after `sentPosition` gets
 * `send_at_utc` raised to at least `now + (position - sentPosition) * interval`.
 * `GREATEST` makes the operation monotonic: a row that is already later keeps
 * its time. The naive local wall clock is advanced by the same elapsed delta so
 * the stored display value stays in step with the instant.
 *
 * Sent, cancelled, failed and currently `sending` rows are outside the
 * predicate and are never rewritten. The operation is idempotent: running it
 * twice with the same `now` leaves every row at or after the first target.
 */
export async function repaceBatchRemainder(
  batchId: string,
  sentPosition: number,
  now: Date,
  intervalSeconds: number,
  db: DbExecutor = getDb(),
): Promise<number> {
  const safePosition = Math.max(Math.trunc(sentPosition), 0);
  const safeInterval = Math.min(Math.max(Math.trunc(intervalSeconds), 5), 3600);
  // The raw template has no date encoder; bind the instant as an ISO string.
  const target = sql`${now.toISOString()}::timestamptz + ((${scheduledEmails.batchPosition} - ${safePosition}) * ${safeInterval}) * interval '1 second'`;
  const nextSendAt = sql`GREATEST(${scheduledEmails.sendAtUtc}, ${target})`;

  const rows = await db
    .update(scheduledEmails)
    .set({
      sendAtUtc: nextSendAt,
      localSendTime: sql`${scheduledEmails.localSendTime} + (${nextSendAt} - ${scheduledEmails.sendAtUtc})`,
      updatedAt: now,
    })
    .where(
      and(
        eq(scheduledEmails.batchId, batchId),
        eq(scheduledEmails.state, "scheduled"),
        gt(scheduledEmails.batchPosition, safePosition),
        sql`${target} > ${scheduledEmails.sendAtUtc}`,
      ),
    )
    .returning({ id: scheduledEmails.id });

  return rows.length;
}
