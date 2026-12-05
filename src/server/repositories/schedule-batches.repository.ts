import "server-only";

import { and, eq, gt, inArray, sql } from "drizzle-orm";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { scheduleBatches, scheduledEmails } from "@/lib/db/schema";

export const ACTIVE_SCHEDULE_BATCH_STATES = ["scheduled", "running", "paused"] as const;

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
      .set({ state: "completed" })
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
  const target = sql`${now}::timestamptz + ((${scheduledEmails.batchPosition} - ${safePosition}) * ${safeInterval}) * interval '1 second'`;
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
