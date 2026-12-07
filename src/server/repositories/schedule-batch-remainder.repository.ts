import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { withTransaction, type DbExecutor } from "@/lib/db/client";
import { scheduleBatches, scheduledEmails } from "@/lib/db/schema";
import { dateTimePartsInZone } from "@/lib/datetime/timezone";
import { ACTIVE_SCHEDULE_BATCH_STATES, type ScheduleBatchState } from "@/lib/mail/batches";

/**
 * Remainder scheduling for one drip batch.
 *
 * Every operation locks the batch row and the still-`scheduled` rows first, so
 * a dispatcher claim that wins the race excludes the row instead of having its
 * lease rewritten. Sent, failed, cancelled and already-claimed rows are never
 * moved: only the not-yet-started remainder changes.
 */

export interface BatchRemainderTiming {
  state: ScheduleBatchState;
  totalCount: number;
  intervalSeconds: number;
  nextSendAtUtc: Date;
  lastSendAtUtc: Date;
}

export type BatchRemainderFailure =
  { outcome: "not-found" } | { outcome: "conflict"; state: ScheduleBatchState };

export type RetimeScheduleBatchOutcome =
  (BatchRemainderTiming & { outcome: "updated" }) | BatchRemainderFailure;

export type SendNextScheduleBatchOutcome =
  (BatchRemainderTiming & { outcome: "queued" }) | BatchRemainderFailure;

export interface RetimeScheduleBatchInput {
  /** `null` keeps the stored interval, used by "shift remainder". */
  intervalSeconds: number | null;
  /**
   * `keep-first` preserves the earliest waiting instant when it is still ahead
   * and re-anchors at `now` when it is overdue, so no retimed row lands in the
   * past. An explicit anchor is used by "shift remainder" and is already
   * resolved and bounds-checked by the service.
   */
  anchor: { sendAtUtc: Date; localSendTime: Date; timeZone: string } | "keep-first";
}

function isActiveState(value: string): boolean {
  return (ACTIVE_SCHEDULE_BATCH_STATES as readonly string[]).includes(value);
}

/** A naively formatted timestamp string, safe to bind as `::timestamp`. */
function naiveTimestamp(value: Date): string {
  return value.toISOString().replace("T", " ").replace("Z", "");
}

/** The wall-clock reading of an instant in a zone, as a naive UTC Date. */
function naiveLocalInZone(instant: Date, timeZone: string): Date {
  const parts = dateTimePartsInZone(instant, timeZone);
  return new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second ?? 0,
      instant.getMilliseconds(),
    ),
  );
}

function conflict(state: string): BatchRemainderFailure {
  return { outcome: "conflict", state: state as ScheduleBatchState };
}

interface LockedBatch {
  id: string;
  state: string;
  totalCount: number;
  intervalSeconds: number;
}

async function lockBatch(
  batchId: string,
  tx: DbExecutor,
): Promise<{ ok: true; batch: LockedBatch } | { ok: false; failure: BatchRemainderFailure }> {
  const rows = await tx
    .select({
      id: scheduleBatches.id,
      state: scheduleBatches.state,
      totalCount: scheduleBatches.totalCount,
      intervalSeconds: scheduleBatches.intervalSeconds,
    })
    .from(scheduleBatches)
    .where(eq(scheduleBatches.id, batchId))
    .limit(1)
    .for("update");

  const batch = rows[0];
  if (!batch) return { ok: false, failure: { outcome: "not-found" } };
  if (!isActiveState(batch.state)) return { ok: false, failure: conflict(batch.state) };
  return { ok: true, batch };
}

/**
 * Re-times every still-scheduled row to an exact spacing from one anchor.
 *
 * Positions never change, so the `(batch_id, batch_position)` unique index is
 * untouched. The bulk update binds an ordered id/index list, which keeps the
 * operation to one statement even for the 500-message cap. `next_attempt_at`
 * is cleared because the owner explicitly chose a new schedule; the attempt
 * counter and last error stay as delivery history.
 */
export async function retimeScheduleBatchRemainder(
  batchId: string,
  input: RetimeScheduleBatchInput,
  now: Date,
  db: DbExecutor,
): Promise<RetimeScheduleBatchOutcome> {
  return withTransaction(db, async (transaction) => {
    const locked = await lockBatch(batchId, transaction);
    if (!locked.ok) return locked.failure;

    const intervalSeconds =
      input.intervalSeconds === null
        ? locked.batch.intervalSeconds
        : Math.min(Math.max(Math.trunc(input.intervalSeconds), 5), 3600);

    const rows = await transaction
      .select({
        id: scheduledEmails.id,
        sendAtUtc: scheduledEmails.sendAtUtc,
        localSendTime: scheduledEmails.localSendTime,
        timeZone: scheduledEmails.timeZone,
      })
      .from(scheduledEmails)
      .where(and(eq(scheduledEmails.batchId, batchId), eq(scheduledEmails.state, "scheduled")))
      .orderBy(asc(scheduledEmails.batchPosition), asc(scheduledEmails.id))
      .for("update");

    const first = rows[0];
    if (!first) return conflict(locked.batch.state);

    const base =
      input.anchor === "keep-first"
        ? first.sendAtUtc.getTime() >= now.getTime()
          ? {
              sendAtUtc: first.sendAtUtc,
              localSendTime: first.localSendTime,
              timeZone: first.timeZone,
            }
          : {
              sendAtUtc: now,
              localSendTime: naiveLocalInZone(now, first.timeZone),
              timeZone: first.timeZone,
            }
        : input.anchor;

    // The VALUES list carries the locked order, so `idx` is the position in the
    // remainder, not the stored batch position. The two are the same unless a
    // dispatcher claimed an earlier row after this transaction began.
    const values = sql.join(
      rows.map((row, index) => sql`(${row.id}::uuid, ${index}::int)`),
      sql`, `,
    );

    // Raw `sql` templates bypass the column date encoder, and the driver
    // refuses a Date instance as a bind parameter. ISO strings with an explicit
    // cast keep the same instants without assuming a driver-specific encoder.
    await transaction.execute(sql`
      UPDATE scheduled_emails AS se
      SET
        send_at_utc = ${base.sendAtUtc.toISOString()}::timestamptz
          + (v.idx * ${intervalSeconds}::int) * interval '1 second',
        local_send_time = ${naiveTimestamp(base.localSendTime)}::timestamp
          + (v.idx * ${intervalSeconds}::int) * interval '1 second',
        time_zone = ${base.timeZone},
        next_attempt_at = NULL,
        lease_expires_at = NULL,
        updated_at = ${now.toISOString()}::timestamptz
      FROM (VALUES ${values}) AS v(id, idx)
      WHERE se.id = v.id AND se.state = 'scheduled'
    `);

    await transaction
      .update(scheduleBatches)
      .set({
        ...(input.intervalSeconds === null ? {} : { intervalSeconds }),
        updatedAt: now,
      })
      .where(eq(scheduleBatches.id, batchId));

    const lastSendAtUtc = new Date(
      base.sendAtUtc.getTime() + Math.max(rows.length - 1, 0) * intervalSeconds * 1_000,
    );

    return {
      outcome: "updated",
      state: locked.batch.state as ScheduleBatchState,
      totalCount: locked.batch.totalCount,
      intervalSeconds,
      nextSendAtUtc: base.sendAtUtc,
      lastSendAtUtc,
    };
  });
}

/**
 * Makes the earliest waiting message due now without sending it.
 *
 * Only the single head row moves; the dispatcher still owns delivery. A
 * successful send re-paces the rest at the batch interval, so forcing the head
 * cannot turn the remainder into a burst. Backoff and a stale lease are cleared
 * because this is an explicit owner "send next" intent.
 */
export async function sendNextScheduleBatchMessage(
  batchId: string,
  now: Date,
  db: DbExecutor,
): Promise<SendNextScheduleBatchOutcome> {
  return withTransaction(db, async (transaction) => {
    const locked = await lockBatch(batchId, transaction);
    if (!locked.ok) return locked.failure;

    const rows = await transaction
      .select({
        id: scheduledEmails.id,
        sendAtUtc: scheduledEmails.sendAtUtc,
        timeZone: scheduledEmails.timeZone,
      })
      .from(scheduledEmails)
      .where(and(eq(scheduledEmails.batchId, batchId), eq(scheduledEmails.state, "scheduled")))
      .orderBy(asc(scheduledEmails.sendAtUtc), asc(scheduledEmails.id))
      .for("update");

    const first = rows[0];
    if (!first) return conflict(locked.batch.state);

    // The row's naive local timeline must follow its UTC instant, otherwise a
    // later spacing change would anchor from a stale wall clock.
    await transaction
      .update(scheduledEmails)
      .set({
        sendAtUtc: now,
        localSendTime: naiveLocalInZone(now, first.timeZone),
        nextAttemptAt: null,
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(and(eq(scheduledEmails.id, first.id), eq(scheduledEmails.state, "scheduled")));

    // The earliest row moved to `now`; every other row is untouched. A
    // single-row batch therefore reports `now`, not the instant it just left.
    const tail = rows[rows.length - 1];
    const lastSendAtUtc =
      tail && tail.id !== first.id && tail.sendAtUtc.getTime() > now.getTime()
        ? tail.sendAtUtc
        : now;

    return {
      outcome: "queued",
      state: locked.batch.state as ScheduleBatchState,
      totalCount: locked.batch.totalCount,
      intervalSeconds: locked.batch.intervalSeconds,
      nextSendAtUtc: now,
      lastSendAtUtc,
    };
  });
}

/**
 * Counts the rows that still own delivery work, used by the action response so
 * the page can show the same remaining value as the list endpoint.
 */
export async function countBatchDeliveryRows(batchId: string, db: DbExecutor): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(scheduledEmails)
    .where(
      and(
        eq(scheduledEmails.batchId, batchId),
        inArray(scheduledEmails.state, ["scheduled", "sending"]),
      ),
    );
  return rows[0]?.count ?? 0;
}
