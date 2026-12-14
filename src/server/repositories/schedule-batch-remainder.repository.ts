import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { drafts, scheduleBatches, scheduledEmails } from "@/lib/db/schema";
import { dateTimePartsInZone } from "@/lib/datetime/timezone";
import { ACTIVE_SCHEDULE_BATCH_STATES, type ScheduleBatchState } from "@/lib/mail/batches";
import type { BatchRemoveGap } from "@/lib/mail/batch";
import { recipientListSchema } from "@/lib/mail/compose";

/**
 * Remainder scheduling for one drip batch.
 *
 * Every mutation locks the batch row and the still-`scheduled` rows first, so a
 * dispatcher claim that wins the race excludes the row instead of having its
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

/** One waiting message in the owner-only per-message editor. */
export interface BatchRemainderMessage {
  id: string;
  position: number;
  sendAtUtc: Date;
  timeZone: string;
  /** Null when the private draft no longer exists; the row is still removable. */
  recipient: { address: string; name: string | null } | null;
  subject: string;
}

/** The editable content of one waiting batch message. */
export interface BatchRemainderMessageContent {
  id: string;
  sendAtUtc: Date;
  recipient: { address: string; name: string | null } | null;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  /** Draft version the editor must send back to save. */
  version: number;
}

export type BatchMessageContentOutcome =
  | {
      outcome: "found";
      state: ScheduleBatchState;
      totalCount: number;
      message: BatchRemainderMessageContent;
    }
  | BatchRemainderFailure;

export interface UpdateBatchMessageContentRecord {
  subject: string;
  bodyHtml: string;
  bodyText: string;
  version: number;
}

export type EditBatchMessageOutcome =
  | {
      outcome: "updated";
      state: ScheduleBatchState;
      totalCount: number;
      remainingCount: number;
      version: number;
    }
  | BatchRemainderFailure;

export interface BatchMessageMutationTiming {
  state: ScheduleBatchState;
  totalCount: number;
  intervalSeconds: number;
  remainingCount: number;
  /** Earliest still-`scheduled` instant, or null when only a claim remains. */
  nextSendAtUtc: Date | null;
  /** Latest still-`scheduled` instant, or null when only a claim remains. */
  lastSendAtUtc: Date | null;
}

export type BatchRemainderFailure =
  { outcome: "not-found" } | { outcome: "conflict"; state: ScheduleBatchState };

export type RetimeScheduleBatchOutcome =
  (BatchRemainderTiming & { outcome: "updated" }) | BatchRemainderFailure;

export type SendNextScheduleBatchOutcome =
  (BatchRemainderTiming & { outcome: "queued" }) | BatchRemainderFailure;

export type ListScheduleBatchMessagesOutcome =
  | {
      outcome: "listed";
      state: ScheduleBatchState;
      totalCount: number;
      intervalSeconds: number;
      messages: BatchRemainderMessage[];
    }
  | BatchRemainderFailure;

export type ReorderScheduleBatchOutcome =
  (BatchMessageMutationTiming & { outcome: "reordered" }) | BatchRemainderFailure;

export type RemoveScheduleBatchOutcome =
  | (BatchMessageMutationTiming & { outcome: "removed"; removedCount: number })
  | BatchRemainderFailure;

export type ResumeScheduleBatchOutcome =
  (BatchMessageMutationTiming & { outcome: "resumed" }) | BatchRemainderFailure;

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

interface RemainderAnchor {
  sendAtUtc: Date;
  localSendTime: Date;
  timeZone: string;
}

interface LockedRemainderRow {
  id: string;
  draftId: string | null;
  sendAtUtc: Date;
  localSendTime: Date;
  timeZone: string;
  batchPosition: number | null;
}

interface LockedBatch {
  id: string;
  state: string;
  totalCount: number;
  intervalSeconds: number;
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

/** Drivers differ on integer aggregate mapping; normalize before arithmetic. */
function toPosition(value: number | string | null | undefined, fallback: number): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
  }
  return fallback;
}

function earliestByInstant(rows: LockedRemainderRow[]): LockedRemainderRow {
  return rows.reduce((earliest, row) =>
    row.sendAtUtc.getTime() < earliest.sendAtUtc.getTime() ? row : earliest,
  );
}

function latestByInstant(rows: LockedRemainderRow[]): LockedRemainderRow {
  return rows.reduce((latest, row) =>
    row.sendAtUtc.getTime() > latest.sendAtUtc.getTime() ? row : latest,
  );
}

/**
 * The next send keeps its instant while it is still ahead; an overdue head
 * re-anchors at `now`. Either way the first retimed row never lands in the past.
 */
function keepFirstAnchor(rows: LockedRemainderRow[], now: Date): RemainderAnchor {
  const earliest = earliestByInstant(rows);
  if (earliest.sendAtUtc.getTime() >= now.getTime()) {
    return {
      sendAtUtc: earliest.sendAtUtc,
      localSendTime: earliest.localSendTime,
      timeZone: earliest.timeZone,
    };
  }
  return {
    sendAtUtc: now,
    localSendTime: naiveLocalInZone(now, earliest.timeZone),
    timeZone: earliest.timeZone,
  };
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

async function lockScheduledRows(tx: DbExecutor, batchId: string): Promise<LockedRemainderRow[]> {
  return tx
    .select({
      id: scheduledEmails.id,
      draftId: scheduledEmails.draftId,
      sendAtUtc: scheduledEmails.sendAtUtc,
      localSendTime: scheduledEmails.localSendTime,
      timeZone: scheduledEmails.timeZone,
      batchPosition: scheduledEmails.batchPosition,
    })
    .from(scheduledEmails)
    .where(and(eq(scheduledEmails.batchId, batchId), eq(scheduledEmails.state, "scheduled")))
    .orderBy(
      asc(scheduledEmails.batchPosition),
      asc(scheduledEmails.sendAtUtc),
      asc(scheduledEmails.id),
    )
    .for("update");
}

async function countDeliveryRows(tx: DbExecutor, batchId: string): Promise<number> {
  const rows = await tx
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

/**
 * Rewrites the locked remainder to one exact timeline.
 *
 * The scheduled rows first release their positions, then receive a contiguous
 * tail after every sent/failed/cancelled row. That keeps the
 * `(batch_id, batch_position)` unique index satisfied during a permutation and
 * makes the dispatcher's position-offset re-pacing operate on the real order.
 * Historical rows are never touched.
 */
async function retimeLockedRemainder(
  tx: DbExecutor,
  batchId: string,
  rows: LockedRemainderRow[],
  intervalSeconds: number,
  anchor: RemainderAnchor,
  now: Date,
): Promise<Date> {
  const maxRows = await tx
    .select({
      maxAll: sql<number | string | null>`max(${scheduledEmails.batchPosition})`,
      maxNonScheduled: sql<
        number | string | null
      >`max(case when ${scheduledEmails.state} <> 'scheduled' then ${scheduledEmails.batchPosition} end)`,
    })
    .from(scheduledEmails)
    .where(eq(scheduledEmails.batchId, batchId));

  const maxAll = toPosition(maxRows[0]?.maxAll, -1);
  const tailStart = toPosition(maxRows[0]?.maxNonScheduled, -1) + 1;
  const finalMax = tailStart + rows.length - 1;

  // Park every scheduled row above every final slot first. A permutation would
  // otherwise collide with the `(batch_id, batch_position)` unique index while
  // the statement runs row by row. The check constraint forbids null here.
  const tempStart = Math.max(maxAll, finalMax) + 1;
  const tempValues = sql.join(
    rows.map((row, index) => sql`(${row.id}::uuid, ${tempStart + index}::int)`),
    sql`, `,
  );
  await tx.execute(sql`
    UPDATE scheduled_emails AS se
    SET batch_position = v.pos
    FROM (VALUES ${tempValues}) AS v(id, pos)
    WHERE se.id = v.id AND se.state = 'scheduled'
  `);

  const values = sql.join(
    rows.map((row, index) => sql`(${row.id}::uuid, ${index}::int)`),
    sql`, `,
  );

  // Raw `sql` templates bypass the column date encoder, and the driver refuses
  // a Date instance as a bind parameter. ISO strings with an explicit cast keep
  // the same instants without assuming a driver-specific encoder.
  await tx.execute(sql`
    UPDATE scheduled_emails AS se
    SET
      send_at_utc = ${anchor.sendAtUtc.toISOString()}::timestamptz
        + (v.idx * ${intervalSeconds}::int) * interval '1 second',
      local_send_time = ${naiveTimestamp(anchor.localSendTime)}::timestamp
        + (v.idx * ${intervalSeconds}::int) * interval '1 second',
      time_zone = ${anchor.timeZone},
      batch_position = ${tailStart}::int + v.idx,
      next_attempt_at = NULL,
      lease_expires_at = NULL,
      updated_at = ${now.toISOString()}::timestamptz
    FROM (VALUES ${values}) AS v(id, idx)
    WHERE se.id = v.id AND se.state = 'scheduled'
  `);

  return new Date(
    anchor.sendAtUtc.getTime() + Math.max(rows.length - 1, 0) * intervalSeconds * 1_000,
  );
}

/**
 * Owner-only list of the messages that can still be reordered or removed.
 *
 * This is the one batch endpoint that returns per-message metadata. It is
 * limited to the waiting rows and to the recipient and subject the owner needs
 * to identify a message; bodies, Cc/Bcc, draft ids and provider values stay out.
 */
export async function getScheduleBatchMessageContent(
  batchId: string,
  messageId: string,
  db: DbExecutor = getDb(),
): Promise<BatchMessageContentOutcome> {
  const batches = await db
    .select({ state: scheduleBatches.state, totalCount: scheduleBatches.totalCount })
    .from(scheduleBatches)
    .where(eq(scheduleBatches.id, batchId))
    .limit(1);
  const batch = batches[0];
  if (!batch) return { outcome: "not-found" };
  if (!isActiveState(batch.state)) return conflict(batch.state);

  const rows = await db
    .select({
      id: scheduledEmails.id,
      state: scheduledEmails.state,
      draftId: scheduledEmails.draftId,
      sendAtUtc: scheduledEmails.sendAtUtc,
      version: drafts.version,
      toAddresses: drafts.toAddresses,
      subject: drafts.subject,
      bodyHtml: drafts.bodyHtml,
      bodyText: drafts.bodyText,
    })
    .from(scheduledEmails)
    .leftJoin(drafts, eq(drafts.id, scheduledEmails.draftId))
    .where(and(eq(scheduledEmails.id, messageId), eq(scheduledEmails.batchId, batchId)))
    .limit(1);
  const row = rows[0];
  if (!row) return { outcome: "not-found" };
  if (row.state !== "scheduled" || row.draftId === null || row.version === null) {
    return conflict(batch.state);
  }

  const parsed = recipientListSchema.safeParse(row.toAddresses);
  const recipient = parsed.success ? parsed.data[0] : undefined;
  return {
    outcome: "found",
    state: batch.state as ScheduleBatchState,
    totalCount: batch.totalCount,
    message: {
      id: row.id,
      sendAtUtc: row.sendAtUtc,
      recipient: recipient ? { address: recipient.address, name: recipient.name } : null,
      subject: row.subject ?? "",
      bodyHtml: row.bodyHtml ?? "",
      bodyText: row.bodyText ?? "",
      version: row.version,
    },
  };
}

/**
 * Updates only the content of one waiting batch message. The scheduled row and
 * private draft are locked in one transaction; the draft version predicate and
 * current queue state make a concurrent autosave or dispatcher claim a stable
 * conflict. Recipient, alias, timing, position and idempotency key are intact.
 */
export async function updateScheduleBatchMessageContent(
  batchId: string,
  messageId: string,
  input: UpdateBatchMessageContentRecord,
  now: Date,
  db: DbExecutor = getDb(),
): Promise<EditBatchMessageOutcome> {
  return withTransaction(db, async (transaction) => {
    const locked = await lockBatch(batchId, transaction);
    if (!locked.ok) return locked.failure;

    const rows = await transaction
      .select({
        id: scheduledEmails.id,
        state: scheduledEmails.state,
        draftId: scheduledEmails.draftId,
        draftVersion: scheduledEmails.draftVersion,
        sendAtUtc: scheduledEmails.sendAtUtc,
        version: drafts.version,
        accountId: drafts.accountId,
      })
      .from(scheduledEmails)
      .leftJoin(drafts, eq(drafts.id, scheduledEmails.draftId))
      .where(and(eq(scheduledEmails.id, messageId), eq(scheduledEmails.batchId, batchId)))
      .limit(1)
      .for("update", { of: scheduledEmails });
    const row = rows[0];
    if (!row) return { outcome: "not-found" };
    if (
      row.state !== "scheduled" ||
      row.draftId === null ||
      row.version === null ||
      row.draftVersion === null ||
      row.accountId === null
    ) {
      return conflict(locked.batch.state);
    }
    if (row.version !== input.version || row.draftVersion !== input.version) {
      return conflict(locked.batch.state);
    }

    const updatedDraft = await transaction
      .update(drafts)
      .set({
        subject: input.subject,
        bodyHtml: input.bodyHtml,
        bodyText: input.bodyText,
        version: input.version + 1,
        updatedAt: now,
      })
      .where(and(eq(drafts.id, row.draftId), eq(drafts.version, input.version)))
      .returning({ version: drafts.version });
    const nextDraft = updatedDraft[0];
    if (!nextDraft) return conflict(locked.batch.state);

    const updatedQueue = await transaction
      .update(scheduledEmails)
      .set({ draftVersion: nextDraft.version, updatedAt: now })
      .where(and(eq(scheduledEmails.id, messageId), eq(scheduledEmails.state, "scheduled")))
      .returning({ id: scheduledEmails.id });
    if (updatedQueue.length !== 1) return conflict(locked.batch.state);

    return {
      outcome: "updated",
      state: locked.batch.state as ScheduleBatchState,
      totalCount: locked.batch.totalCount,
      remainingCount: await countDeliveryRows(transaction, batchId),
      version: nextDraft.version,
    };
  });
}

export async function listScheduleBatchMessages(
  batchId: string,
  db: DbExecutor = getDb(),
): Promise<ListScheduleBatchMessagesOutcome> {
  const batches = await db
    .select({
      state: scheduleBatches.state,
      totalCount: scheduleBatches.totalCount,
      intervalSeconds: scheduleBatches.intervalSeconds,
    })
    .from(scheduleBatches)
    .where(eq(scheduleBatches.id, batchId))
    .limit(1);

  const batch = batches[0];
  if (!batch) return { outcome: "not-found" };
  if (!isActiveState(batch.state)) return conflict(batch.state);

  const rows = await db
    .select({
      id: scheduledEmails.id,
      batchPosition: scheduledEmails.batchPosition,
      sendAtUtc: scheduledEmails.sendAtUtc,
      timeZone: scheduledEmails.timeZone,
      toAddresses: drafts.toAddresses,
      subject: drafts.subject,
    })
    .from(scheduledEmails)
    .leftJoin(drafts, eq(drafts.id, scheduledEmails.draftId))
    .where(and(eq(scheduledEmails.batchId, batchId), eq(scheduledEmails.state, "scheduled")))
    .orderBy(
      asc(scheduledEmails.batchPosition),
      asc(scheduledEmails.sendAtUtc),
      asc(scheduledEmails.id),
    );

  const messages = rows.map((row) => {
    const parsed = recipientListSchema.safeParse(row.toAddresses);
    const first = parsed.success ? parsed.data[0] : undefined;
    return {
      id: row.id,
      position: row.batchPosition ?? 0,
      sendAtUtc: row.sendAtUtc,
      timeZone: row.timeZone,
      recipient: first ? { address: first.address, name: first.name } : null,
      subject: row.subject ?? "",
    };
  });

  return {
    outcome: "listed",
    state: batch.state as ScheduleBatchState,
    totalCount: batch.totalCount,
    intervalSeconds: batch.intervalSeconds,
    messages,
  };
}

/**
 * Re-times every still-scheduled row to an exact spacing from one anchor.
 *
 * Positions never change identity, but the remaining rows are compacted into a
 * contiguous tail so a later re-pacing uses the real order. The bulk update
 * binds an ordered id/index list, which keeps the operation to one statement
 * even for the 500-message cap. `next_attempt_at` is cleared because the owner
 * explicitly chose a new schedule; the attempt counter and last error stay as
 * delivery history.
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

    const rows = await lockScheduledRows(transaction, batchId);
    if (rows.length === 0) return conflict(locked.batch.state);

    const base = input.anchor === "keep-first" ? keepFirstAnchor(rows, now) : input.anchor;
    const lastSendAtUtc = await retimeLockedRemainder(
      transaction,
      batchId,
      rows,
      intervalSeconds,
      base,
      now,
    );

    await transaction
      .update(scheduleBatches)
      .set({
        ...(input.intervalSeconds === null ? {} : { intervalSeconds }),
        updatedAt: now,
      })
      .where(eq(scheduleBatches.id, batchId));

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
 * Reorders the whole waiting remainder in one transaction.
 *
 * The request must name every currently `scheduled` row exactly once. If a
 * dispatcher claimed a row or another tab changed the set, the stale request is
 * a conflict and nothing moves. Times are recomputed from the earliest waiting
 * instant so the first message keeps its slot and the rest follow the new order.
 */
export async function reorderScheduleBatchRemainder(
  batchId: string,
  messageIds: string[],
  now: Date,
  db: DbExecutor,
): Promise<ReorderScheduleBatchOutcome> {
  return withTransaction(db, async (transaction) => {
    const locked = await lockBatch(batchId, transaction);
    if (!locked.ok) return locked.failure;

    const rows = await lockScheduledRows(transaction, batchId);
    if (rows.length === 0) return conflict(locked.batch.state);
    if (messageIds.length !== rows.length) return conflict(locked.batch.state);

    const byId = new Map(rows.map((row) => [row.id, row]));
    if (new Set(messageIds).size !== messageIds.length) return conflict(locked.batch.state);

    const desired: LockedRemainderRow[] = [];
    for (const id of messageIds) {
      const row = byId.get(id);
      if (!row) return conflict(locked.batch.state);
      desired.push(row);
    }

    const anchor = keepFirstAnchor(rows, now);
    const lastSendAtUtc = await retimeLockedRemainder(
      transaction,
      batchId,
      desired,
      locked.batch.intervalSeconds,
      anchor,
      now,
    );

    return {
      outcome: "reordered",
      state: locked.batch.state as ScheduleBatchState,
      totalCount: locked.batch.totalCount,
      intervalSeconds: locked.batch.intervalSeconds,
      remainingCount: await countDeliveryRows(transaction, batchId),
      nextSendAtUtc: anchor.sendAtUtc,
      lastSendAtUtc,
    };
  });
}

/**
 * Removes one waiting message and its private draft.
 *
 * Only a `scheduled` row can be removed; a claimed row is a conflict. Closing
 * the gap re-times the remaining rows from the earliest waiting instant at the
 * stored spacing, while keeping the gap leaves every remaining instant alone.
 * Historical rows keep their positions, so the scheduled rows are compacted to
 * a fresh tail when a gap closes. Removing the last waiting row completes the
 * batch unless a dispatcher claim is still in flight.
 */
export async function removeScheduleBatchMessage(
  batchId: string,
  messageId: string,
  gap: BatchRemoveGap,
  now: Date,
  db: DbExecutor,
): Promise<RemoveScheduleBatchOutcome> {
  return withTransaction(db, async (transaction) => {
    const locked = await lockBatch(batchId, transaction);
    if (!locked.ok) return locked.failure;

    const rows = await lockScheduledRows(transaction, batchId);
    const target = rows.find((row) => row.id === messageId);
    if (!target) {
      const existing = await transaction
        .select({ id: scheduledEmails.id })
        .from(scheduledEmails)
        .where(and(eq(scheduledEmails.id, messageId), eq(scheduledEmails.batchId, batchId)))
        .limit(1);
      return existing[0] ? conflict(locked.batch.state) : { outcome: "not-found" };
    }

    const cancelled = await transaction
      .update(scheduledEmails)
      .set({
        state: "cancelled",
        // Both choices keep the tombstone's position. Closing the gap is a
        // matter of re-timing the remaining rows, not deleting their slots;
        // keeping it leaves every other instant untouched.
        leaseExpiresAt: null,
        updatedAt: now,
      })
      .where(and(eq(scheduledEmails.id, messageId), eq(scheduledEmails.state, "scheduled")))
      .returning({ id: scheduledEmails.id });
    if (cancelled.length === 0) return conflict(locked.batch.state);

    if (target.draftId) {
      // Attachments and send claims cascade from the draft. A removed message
      // must not reappear as an editable draft.
      await transaction.delete(drafts).where(eq(drafts.id, target.draftId));
    }

    const remainingRows = rows.filter((row) => row.id !== messageId);
    let nextSendAtUtc: Date | null = null;
    let lastSendAtUtc: Date | null = null;
    if (remainingRows.length > 0) {
      if (gap === "close") {
        const anchor = keepFirstAnchor(remainingRows, now);
        lastSendAtUtc = await retimeLockedRemainder(
          transaction,
          batchId,
          remainingRows,
          locked.batch.intervalSeconds,
          anchor,
          now,
        );
        nextSendAtUtc = anchor.sendAtUtc;
      } else {
        nextSendAtUtc = earliestByInstant(remainingRows).sendAtUtc;
        lastSendAtUtc = latestByInstant(remainingRows).sendAtUtc;
      }
    }

    const remainingCount = await countDeliveryRows(transaction, batchId);
    let state = locked.batch.state as ScheduleBatchState;
    if (remainingCount === 0) {
      await transaction
        .update(scheduleBatches)
        .set({ state: "completed", updatedAt: now })
        .where(eq(scheduleBatches.id, batchId));
      state = "completed";
    }

    return {
      outcome: "removed",
      state,
      totalCount: locked.batch.totalCount,
      intervalSeconds: locked.batch.intervalSeconds,
      remainingCount,
      nextSendAtUtc,
      lastSendAtUtc,
      removedCount: 1,
    };
  });
}

/**
 * Resumes a paused batch and re-times the whole remainder from `now`.
 *
 * The requirement is explicit: a resumed batch never keeps the times that
 * elapsed during the pause. The first waiting message becomes due at the resume
 * instant and the rest follow at the stored spacing, in their current order.
 * A claimed `sending` row is not in the remainder and may finish independently;
 * the dispatcher's post-send re-pacing still pushes the rest later.
 */
export async function resumeScheduleBatchWithRetime(
  batchId: string,
  now: Date,
  db: DbExecutor,
): Promise<ResumeScheduleBatchOutcome> {
  return withTransaction(db, async (transaction) => {
    const locked = await lockBatch(batchId, transaction);
    if (!locked.ok) return locked.failure;
    if (locked.batch.state !== "paused") return conflict(locked.batch.state);

    const rows = await lockScheduledRows(transaction, batchId);
    let nextSendAtUtc: Date | null = null;
    let lastSendAtUtc: Date | null = null;
    if (rows.length > 0) {
      // The earliest row's zone is the batch's current remainder zone. Every
      // row was created, shifted or re-spaced as one batch-wide timeline.
      const earliest = earliestByInstant(rows);
      const anchor: RemainderAnchor = {
        sendAtUtc: now,
        localSendTime: naiveLocalInZone(now, earliest.timeZone),
        timeZone: earliest.timeZone,
      };
      lastSendAtUtc = await retimeLockedRemainder(
        transaction,
        batchId,
        rows,
        locked.batch.intervalSeconds,
        anchor,
        now,
      );
      nextSendAtUtc = now;
    }

    // A resume is a fresh owner intent: clear the automatic-pause reason and
    // the failure streak so the batch does not immediately pause again.
    await transaction
      .update(scheduleBatches)
      .set({ state: "scheduled", pauseReason: null, consecutiveFailures: 0, updatedAt: now })
      .where(eq(scheduleBatches.id, batchId));

    return {
      outcome: "resumed",
      state: "scheduled",
      totalCount: locked.batch.totalCount,
      intervalSeconds: locked.batch.intervalSeconds,
      remainingCount: await countDeliveryRows(transaction, batchId),
      nextSendAtUtc,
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
  return countDeliveryRows(db, batchId);
}
