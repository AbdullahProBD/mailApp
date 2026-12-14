import "server-only";

import { and, asc, eq, gte, inArray, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { drafts, mailAccounts, scheduleBatches, scheduledEmails } from "@/lib/db/schema";
import { recipientListSchema } from "@/lib/mail/compose";
import type { ActiveScheduledState, ScheduledSendItem } from "@/lib/mail/scheduled";

export const SCHEDULED_EMAIL_STATES = [
  "scheduled",
  "sending",
  "sent",
  "failed",
  "cancelled",
] as const;
export type ScheduledEmailState = (typeof SCHEDULED_EMAIL_STATES)[number];

export interface ScheduledEmail {
  id: string;
  accountId: string;
  batchId: string | null;
  batchPosition: number | null;
  draftId: string | null;
  draftVersion: number | null;
  draftPayload: Record<string, unknown>;
  sendAtUtc: Date;
  timeZone: string;
  localSendTime: Date;
  state: ScheduledEmailState;
  attempts: number;
  lastError: string | null;
  idempotencyKey: string;
  leaseExpiresAt: Date | null;
  nextAttemptAt: Date | null;
  /** Set when the row is too overdue to send without owner confirmation. */
  heldAt: Date | null;
  sentAt: Date | null;
}

const enqueueSchema = z
  .object({
    accountId: z.uuid(),
    batchId: z.uuid().nullable().optional(),
    batchPosition: z.int().min(0).nullable().optional(),
    draftId: z.uuid(),
    draftVersion: z.int().min(1),
    draftPayload: z.record(z.string(), z.unknown()),
    sendAtUtc: z.date(),
    timeZone: z.string().min(1).max(64),
    localSendTime: z.date(),
    idempotencyKey: z.string().min(8).max(200),
  })
  .refine(
    (value) =>
      (value.batchId === null || value.batchId === undefined) ===
      (value.batchPosition === null || value.batchPosition === undefined),
    { error: "batchId and batchPosition must be provided together" },
  );

export type EnqueueScheduledEmailInput = z.input<typeof enqueueSchema>;

function toScheduledEmail(row: typeof scheduledEmails.$inferSelect): ScheduledEmail {
  return {
    id: row.id,
    accountId: row.accountId,
    batchId: row.batchId ?? null,
    batchPosition: row.batchPosition ?? null,
    draftId: row.draftId ?? null,
    draftVersion: row.draftVersion ?? null,
    draftPayload: row.draftPayload as Record<string, unknown>,
    sendAtUtc: row.sendAtUtc,
    timeZone: row.timeZone,
    localSendTime: row.localSendTime,
    state: row.state as ScheduledEmailState,
    attempts: row.attempts,
    lastError: row.lastError ?? null,
    idempotencyKey: row.idempotencyKey,
    leaseExpiresAt: row.leaseExpiresAt ?? null,
    nextAttemptAt: row.nextAttemptAt ?? null,
    heldAt: row.heldAt ?? null,
    sentAt: row.sentAt ?? null,
  };
}

/**
 * Adds a message to the send queue. The unique idempotency key makes retries
 * from the client safe: a repeated request does not create a second send.
 */
export async function enqueueScheduledEmail(
  input: EnqueueScheduledEmailInput,
  db: DbExecutor = getDb(),
): Promise<ScheduledEmail> {
  const email = enqueueSchema.parse(input);

  const rows = await db
    .insert(scheduledEmails)
    .values({
      accountId: email.accountId,
      batchId: email.batchId ?? null,
      batchPosition: email.batchPosition ?? null,
      draftId: email.draftId,
      draftVersion: email.draftVersion,
      draftPayload: email.draftPayload,
      sendAtUtc: email.sendAtUtc,
      timeZone: email.timeZone,
      localSendTime: email.localSendTime,
      idempotencyKey: email.idempotencyKey,
    })
    .onConflictDoNothing({ target: scheduledEmails.idempotencyKey })
    .returning();

  const inserted = rows[0];
  if (inserted) {
    return toScheduledEmail(inserted);
  }

  const existing = await db
    .select()
    .from(scheduledEmails)
    .where(eq(scheduledEmails.idempotencyKey, email.idempotencyKey))
    .limit(1);

  const row = existing[0];
  if (!row) {
    throw new Error("Scheduled email insert did not return a row");
  }
  return toScheduledEmail(row);
}

/**
 * Finds the queue row for an idempotency key, if one exists.
 *
 * Creation checks this before validating the draft so a retry of a request
 * whose response was lost returns the original schedule even if the draft has
 * been autosaved since.
 */
export async function findScheduledEmailByIdempotencyKey(
  idempotencyKey: string,
  db: DbExecutor = getDb(),
): Promise<ScheduledEmail | null> {
  const rows = await db
    .select()
    .from(scheduledEmails)
    .where(eq(scheduledEmails.idempotencyKey, idempotencyKey))
    .limit(1);
  const row = rows[0];
  return row ? toScheduledEmail(row) : null;
}

/** The active queue row for a draft, if it is already scheduled or sending. */
export async function findActiveScheduledEmailForDraft(
  draftId: string,
  db: DbExecutor = getDb(),
): Promise<ScheduledEmail | null> {
  const rows = await db
    .select()
    .from(scheduledEmails)
    .where(
      and(
        eq(scheduledEmails.draftId, draftId),
        inArray(scheduledEmails.state, ["scheduled", "sending"]),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row ? toScheduledEmail(row) : null;
}

export async function listScheduledEmails(
  accountId: string,
  db: DbExecutor = getDb(),
): Promise<ScheduledEmail[]> {
  const rows = await db
    .select()
    .from(scheduledEmails)
    .where(eq(scheduledEmails.accountId, accountId))
    .orderBy(asc(scheduledEmails.sendAtUtc));
  return rows.map(toScheduledEmail);
}

/** All To/Cc/Bcc addresses for one draft row, deduplicated in order. */
function draftRecipientAddresses(row: {
  toAddresses: unknown;
  ccAddresses: unknown;
  bccAddresses: unknown;
}): string[] {
  const to = recipientListSchema.parse(row.toAddresses);
  const cc = recipientListSchema.parse(row.ccAddresses);
  const bcc = recipientListSchema.parse(row.bccAddresses);
  return [...new Set([...to, ...cc, ...bcc].map((recipient) => recipient.address))];
}

/**
 * Active rows for the owner's `/scheduled` page.
 *
 * A missing draft is omitted, not invented: the queue row can outlive its draft
 * (`ON DELETE SET NULL`), and there is nothing safe to show to the owner. The
 * dispatcher handles that case as a dead letter. Every account belongs to the
 * single owner, so rows are scoped by authentication at the route boundary.
 */
export async function listActiveScheduledEmails(
  db: DbExecutor = getDb(),
  limit = 100,
): Promise<ScheduledSendItem[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const rows = await db
    .select({
      id: scheduledEmails.id,
      state: scheduledEmails.state,
      draftId: drafts.id,
      sendAtUtc: scheduledEmails.sendAtUtc,
      timeZone: scheduledEmails.timeZone,
      heldAt: scheduledEmails.heldAt,
      subject: drafts.subject,
      toAddresses: drafts.toAddresses,
      ccAddresses: drafts.ccAddresses,
      bccAddresses: drafts.bccAddresses,
      accountName: mailAccounts.displayName,
      accountAddress: mailAccounts.address,
      accountColor: mailAccounts.iconColor,
    })
    .from(scheduledEmails)
    .innerJoin(drafts, eq(drafts.id, scheduledEmails.draftId))
    .innerJoin(mailAccounts, eq(mailAccounts.id, scheduledEmails.accountId))
    .where(inArray(scheduledEmails.state, ["scheduled", "sending"]))
    .orderBy(
      asc(scheduledEmails.sendAtUtc),
      asc(scheduledEmails.batchPosition),
      asc(scheduledEmails.id),
    )
    .limit(safeLimit);

  return rows.map((row) => ({
    id: row.id,
    state: (row.state === "sending" ? "sending" : "scheduled") satisfies ActiveScheduledState,
    draftId: row.draftId,
    sendAtUtc: row.sendAtUtc.toISOString(),
    timeZone: row.timeZone,
    heldAt: row.heldAt?.toISOString() ?? null,
    subject: row.subject ?? "",
    recipients: draftRecipientAddresses(row),
    accountName: row.accountName,
    accountAddress: row.accountAddress,
    accountColor: row.accountColor ?? null,
  }));
}

/** Loads a queue row by id, used to distinguish not-found from conflict. */
export async function findScheduledEmailById(
  emailId: string,
  db: DbExecutor = getDb(),
): Promise<ScheduledEmail | null> {
  const rows = await db
    .select()
    .from(scheduledEmails)
    .where(eq(scheduledEmails.id, emailId))
    .limit(1);
  const row = rows[0];
  return row ? toScheduledEmail(row) : null;
}

/**
 * Makes a scheduled row due immediately without sending it in the request.
 *
 * The dispatcher still owns delivery; this only moves the due time and clears
 * any backoff and worker lease. Only a `scheduled` row may move, so a concurrent
 * send cannot be accelerated after it was claimed.
 */
export async function markScheduledEmailSendNow(
  emailId: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(scheduledEmails)
    .set({
      sendAtUtc: now,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      // Confirming a held row is an explicit send-now intent.
      heldAt: null,
      updatedAt: now,
    })
    .where(and(eq(scheduledEmails.id, emailId), eq(scheduledEmails.state, "scheduled")))
    .returning({ id: scheduledEmails.id });
  return rows.length === 1;
}

/**
 * Moves a scheduled row to a new wall-clock instant without sending it.
 *
 * Only a `scheduled` row may move, so a concurrent claim wins as `conflict`
 * instead of having its lease or attempt counter rewritten. The reschedule is a
 * fresh intent: `send_at_utc`, `time_zone` and `local_send_time` are replaced,
 * backoff and lease are cleared, and the attempt/error budget restarts at zero.
 * The idempotency key and draft reference are deliberately untouched.
 *
 * Returns the updated instant, or null when the row is missing or not
 * reschedulable.
 */
export async function rescheduleScheduledEmail(
  emailId: string,
  input: { sendAtUtc: Date; timeZone: string; localSendTime: Date },
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<Date | null> {
  const rows = await db
    .update(scheduledEmails)
    .set({
      sendAtUtc: input.sendAtUtc,
      timeZone: input.timeZone,
      localSendTime: input.localSendTime,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      // A fresh wall-clock choice also confirms a held row.
      heldAt: null,
      attempts: 0,
      lastError: null,
      updatedAt: now,
    })
    .where(and(eq(scheduledEmails.id, emailId), eq(scheduledEmails.state, "scheduled")))
    .returning({ sendAtUtc: scheduledEmails.sendAtUtc });
  return rows[0]?.sendAtUtc ?? null;
}

/**
 * Rows in a paused or cancelled batch are invisible to the dispatcher.
 *
 * The correlated `NOT EXISTS` is null-safe: a standalone row has no batch and
 * is included. A paused batch keeps its rows' stored times untouched; a resume
 * only flips the batch state, and the existing late-send re-pacing prevents the
 * first overdue row from being followed by a burst.
 */
function batchIsNotPausedOrCancelled(db: DbExecutor) {
  return notExists(
    db
      .select({ id: scheduleBatches.id })
      .from(scheduleBatches)
      .where(
        and(
          eq(scheduleBatches.id, scheduledEmails.batchId),
          inArray(scheduleBatches.state, ["paused", "cancelled"]),
        ),
      ),
  );
}

/**
 * Counts how many rows are due, capped at `limit`.
 *
 * The dispatcher uses this for the `considered` and `skipped` counts without
 * claiming rows it will not process before its time budget runs out.
 */
export async function countDueScheduledEmails(
  now: Date = new Date(),
  limit = 100,
  db: DbExecutor = getDb(),
  /** Rows older than this are never counted as sendable, held marker or not. */
  holdBefore: Date | null = null,
): Promise<number> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const due = await db
    .select({ id: scheduledEmails.id })
    .from(scheduledEmails)
    .where(
      and(
        eq(scheduledEmails.state, "scheduled"),
        isNull(scheduledEmails.heldAt),
        lte(scheduledEmails.sendAtUtc, now),
        holdBefore === null ? undefined : gte(scheduledEmails.sendAtUtc, holdBefore),
        or(isNull(scheduledEmails.nextAttemptAt), lte(scheduledEmails.nextAttemptAt, now)),
        batchIsNotPausedOrCancelled(db),
      ),
    )
    .orderBy(asc(scheduledEmails.sendAtUtc))
    .limit(safeLimit);
  return due.length;
}

/**
 * Holds rows that are too far past their send instant for an automatic send.
 *
 * The owner confirms with send-now, reschedules or cancels. A held row stays
 * `scheduled` for history and counts, but the claim and due queries ignore it
 * until `held_at` is cleared. Rows in a paused or cancelled batch are skipped;
 * their batch control owns them. `FOR UPDATE SKIP LOCKED` keeps overlapping
 * dispatchers from holding the same row twice.
 */
export async function holdOverdueScheduledEmails(
  now: Date,
  holdBefore: Date,
  limit = 100,
  db: DbExecutor = getDb(),
): Promise<number> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
  return withTransaction(db, async (transaction) => {
    const overdue = await transaction
      .select({ id: scheduledEmails.id })
      .from(scheduledEmails)
      .where(
        and(
          eq(scheduledEmails.state, "scheduled"),
          isNull(scheduledEmails.heldAt),
          lt(scheduledEmails.sendAtUtc, holdBefore),
          batchIsNotPausedOrCancelled(transaction),
        ),
      )
      .orderBy(asc(scheduledEmails.sendAtUtc))
      .limit(safeLimit)
      .for("update", { skipLocked: true });

    if (overdue.length === 0) return 0;
    const held = await transaction
      .update(scheduledEmails)
      .set({ heldAt: now, updatedAt: now })
      .where(
        inArray(
          scheduledEmails.id,
          overdue.map((row) => row.id),
        ),
      )
      .returning({ id: scheduledEmails.id });
    return held.length;
  });
}

/**
 * Claims due rows for one dispatcher tick.
 *
 * `FOR UPDATE SKIP LOCKED` lets several dispatchers run concurrently without
 * sending the same message twice: each row is visible to exactly one claimer.
 * The lease timestamp lets a crashed worker's row be reclaimed after timeout.
 * `next_attempt_at` honours the exponential backoff written by a failure.
 */
export async function claimDueScheduledEmails(
  limit = 10,
  now: Date = new Date(),
  leaseSeconds = 120,
  db: DbExecutor = getDb(),
  /** Rows older than this are never claimed, even if the hold pass missed them. */
  holdBefore: Date | null = null,
): Promise<ScheduledEmail[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000);

  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: scheduledEmails.id })
      .from(scheduledEmails)
      .where(
        and(
          eq(scheduledEmails.state, "scheduled"),
          isNull(scheduledEmails.heldAt),
          lte(scheduledEmails.sendAtUtc, now),
          holdBefore === null ? undefined : gte(scheduledEmails.sendAtUtc, holdBefore),
          or(isNull(scheduledEmails.nextAttemptAt), lte(scheduledEmails.nextAttemptAt, now)),
          batchIsNotPausedOrCancelled(tx),
        ),
      )
      .orderBy(asc(scheduledEmails.sendAtUtc))
      .limit(safeLimit)
      .for("update", { skipLocked: true });

    if (due.length === 0) {
      return [];
    }

    const ids = due.map((row) => row.id);
    const claimed = await tx
      .update(scheduledEmails)
      .set({
        state: "sending",
        attempts: sql`${scheduledEmails.attempts} + 1`,
        leaseExpiresAt,
        lastError: null,
      })
      .where(inArray(scheduledEmails.id, ids))
      .returning();

    return claimed.map(toScheduledEmail);
  });
}

/**
 * Reclaims rows whose worker died before finishing (lease expired).
 *
 * The number of rows handled in one tick is bounded so a large backlog cannot
 * turn maintenance into an unbounded table rewrite.
 */
export async function reclaimExpiredLeases(
  now: Date = new Date(),
  db: DbExecutor = getDb(),
  limit = 100,
): Promise<number> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
  const expired = await db
    .select({ id: scheduledEmails.id })
    .from(scheduledEmails)
    .where(and(eq(scheduledEmails.state, "sending"), lte(scheduledEmails.leaseExpiresAt, now)))
    .orderBy(asc(scheduledEmails.leaseExpiresAt))
    .limit(safeLimit);

  if (expired.length === 0) return 0;

  const rows = await db
    .update(scheduledEmails)
    .set({ state: "scheduled", leaseExpiresAt: null, nextAttemptAt: now })
    .where(
      and(
        inArray(
          scheduledEmails.id,
          expired.map((row) => row.id),
        ),
        eq(scheduledEmails.state, "sending"),
        lte(scheduledEmails.leaseExpiresAt, now),
      ),
    )
    .returning({ id: scheduledEmails.id });
  return rows.length;
}

/**
 * Returns a claimed row to the queue without spending an attempt.
 *
 * The dispatcher uses this when the owner-wide pause is enabled between the
 * tick's pre-check and `sendDraft`. The claim incremented `attempts`; this
 * reverses exactly that increment, clears the lease and leaves the send time,
 * retry timestamp and idempotency key untouched so the next tick after a resume
 * can deliver it normally.
 */
export async function returnScheduledEmailToQueue(
  emailId: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(scheduledEmails)
    .set({
      state: "scheduled",
      attempts: sql`GREATEST(${scheduledEmails.attempts} - 1, 0)`,
      leaseExpiresAt: null,
      updatedAt: now,
    })
    .where(and(eq(scheduledEmails.id, emailId), eq(scheduledEmails.state, "sending")));
}

/**
 * Defers a claimed row to a later instant without spending a retry.
 *
 * The dispatcher uses this when the account's per-day quota is exhausted: the
 * row is not a failure, so the claim's attempt increment is reversed, any
 * backoff is cleared and the row is moved to the next UTC day. Moving
 * `send_at_utc` (not just `next_attempt_at`) keeps the row out of the overdue
 * hold pass, which only looks at the stored send instant. The naive local wall
 * clock advances by the same delta so the display value stays in step.
 */
export async function deferScheduledEmailToSendTime(
  emailId: string,
  until: Date,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(scheduledEmails)
    .set({
      state: "scheduled",
      sendAtUtc: until,
      localSendTime: sql`${scheduledEmails.localSendTime} + (${until.toISOString()}::timestamptz - ${scheduledEmails.sendAtUtc})`,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      attempts: sql`GREATEST(${scheduledEmails.attempts} - 1, 0)`,
      lastError: null,
      updatedAt: now,
    })
    .where(and(eq(scheduledEmails.id, emailId), eq(scheduledEmails.state, "sending")));
}

export async function markScheduledEmailSent(
  emailId: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(scheduledEmails)
    .set({ state: "sent", sentAt: now, leaseExpiresAt: null, lastError: null })
    .where(eq(scheduledEmails.id, emailId));
}

/**
 * Records a failure. Retries use exponential backoff; after `maxAttempts` the
 * row is dead-lettered as `failed` so it is visible instead of retrying forever.
 */
export async function markScheduledEmailFailed(
  emailId: string,
  errorMessage: string,
  maxAttempts = 5,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<{ state: ScheduledEmailState; nextAttemptAt: Date | null }> {
  const rows = await db
    .select({ attempts: scheduledEmails.attempts })
    .from(scheduledEmails)
    .where(eq(scheduledEmails.id, emailId))
    .limit(1);

  const attempts = rows[0]?.attempts ?? 0;
  const exhausted = attempts >= maxAttempts;
  const delaySeconds = Math.min(60 * 2 ** Math.max(attempts - 1, 0), 60 * 60);
  const nextAttemptAt = exhausted ? null : new Date(now.getTime() + delaySeconds * 1000);

  await db
    .update(scheduledEmails)
    .set({
      state: exhausted ? "failed" : "scheduled",
      lastError: errorMessage.slice(0, 2000),
      leaseExpiresAt: null,
      nextAttemptAt,
    })
    .where(eq(scheduledEmails.id, emailId));

  return { state: exhausted ? "failed" : "scheduled", nextAttemptAt };
}

/**
 * Moves a row straight to `failed` without scheduling another attempt. Used
 * for definitive failures and for a row whose draft no longer exists.
 */
export async function deadLetterScheduledEmail(
  emailId: string,
  reason: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(scheduledEmails)
    .set({
      state: "failed",
      lastError: reason.slice(0, 2000),
      leaseExpiresAt: null,
      nextAttemptAt: null,
      updatedAt: now,
    })
    .where(eq(scheduledEmails.id, emailId));
}

export async function cancelScheduledEmail(
  emailId: string,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const rows = await db
    .update(scheduledEmails)
    .set({ state: "cancelled", leaseExpiresAt: null })
    .where(and(eq(scheduledEmails.id, emailId), eq(scheduledEmails.state, "scheduled")))
    .returning({ id: scheduledEmails.id });
  return rows.length === 1;
}
