import "server-only";

import { and, eq, sql } from "drizzle-orm";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { accountSendQuota } from "@/lib/db/schema";
import {
  clampSendDailyCap,
  clampSendMinIntervalSeconds,
  sendQuotaDate,
} from "@/lib/mail/send-quota";

export type ReserveSendQuotaResult =
  | { ok: true; quotaDate: string; retryAt: Date }
  | { ok: false; error: "daily-limit" }
  | { ok: false; error: "too-soon"; retryAt: Date };

export interface SendQuotaReservation {
  accountId: string;
  quotaDate: string;
}

/**
 * Atomically reserves one send slot for an account in the current UTC day.
 *
 * The `(account_id, quota_date)` row is inserted on first use and then locked
 * with `FOR UPDATE`, so concurrent sends from overlapping requests or
 * dispatchers cannot both pass the cap or the pacing check. The clamped
 * `dailyCap` is written under that lock on every reservation, so changing the
 * owner setting applies to the current UTC day and every account immediately.
 * Lowering the cap below the day's `sent_count` still stores the tighter value
 * while rejecting this reservation.
 *
 * A successful reservation increments `sent_count` and moves
 * `next_allowed_send_at` forward by the configured minimum interval. `retryAt`
 * is the earliest instant another send may reserve. A `too-soon` result does
 * not consume a slot.
 */
export async function reserveSendQuota(
  accountId: string,
  now: Date,
  dailyCap: number,
  minIntervalSeconds: number,
  db: DbExecutor = getDb(),
): Promise<ReserveSendQuotaResult> {
  const quotaDate = sendQuotaDate(now);
  const cap = clampSendDailyCap(dailyCap);
  const intervalSeconds = clampSendMinIntervalSeconds(minIntervalSeconds);

  return withTransaction(db, async (tx) => {
    // Creating the row inside the transaction makes the first send of a day
    // race-free: a competing insert waits on the unique key, then reads the
    // committed row under its own lock.
    await tx
      .insert(accountSendQuota)
      .values({
        accountId,
        quotaDate,
        sentCount: 0,
        dailyCap: cap,
      })
      .onConflictDoNothing();

    const rows = await tx
      .select()
      .from(accountSendQuota)
      .where(
        and(eq(accountSendQuota.accountId, accountId), eq(accountSendQuota.quotaDate, quotaDate)),
      )
      .limit(1)
      .for("update");

    const row = rows[0];
    if (!row) {
      // The insert above either created the row or found an existing one. This
      // can only mean the row was deleted concurrently, which is not a state
      // the send pipeline can safely continue from.
      throw new Error("Send quota row disappeared during reservation");
    }

    // Adopt the current cap before the counter check. The row lock serializes
    // this with every other reservation, so a mid-day settings change applies
    // to the next send and the stored cap always reflects the latest owner
    // choice, even when the tighter limit rejects this reservation.
    await tx
      .update(accountSendQuota)
      .set({ dailyCap: cap })
      .where(
        and(eq(accountSendQuota.accountId, accountId), eq(accountSendQuota.quotaDate, quotaDate)),
      );

    if (row.sentCount >= cap) {
      return { ok: false, error: "daily-limit" } as const;
    }

    if (row.nextAllowedSendAt && row.nextAllowedSendAt.getTime() > now.getTime()) {
      return { ok: false, error: "too-soon", retryAt: row.nextAllowedSendAt } as const;
    }

    const retryAt = new Date(now.getTime() + intervalSeconds * 1_000);
    await tx
      .update(accountSendQuota)
      .set({
        sentCount: row.sentCount + 1,
        nextAllowedSendAt: retryAt,
      })
      .where(
        and(eq(accountSendQuota.accountId, accountId), eq(accountSendQuota.quotaDate, quotaDate)),
      );

    return { ok: true, quotaDate, retryAt } as const;
  });
}

/**
 * Refunds one reservation after a definitive non-delivery.
 *
 * `next_allowed_send_at` deliberately stays where it was: a refund restores
 * capacity, not pacing, so an immediate retry cannot hammer the provider. The
 * database check keeps the counter at or above zero even if a release is
 * repeated.
 */
export async function releaseSendQuota(
  accountId: string,
  quotaDate: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(accountSendQuota)
    .set({
      sentCount: sql`GREATEST(${accountSendQuota.sentCount} - 1, 0)`,
    })
    .where(
      and(eq(accountSendQuota.accountId, accountId), eq(accountSendQuota.quotaDate, quotaDate)),
    );
}

/** Read-only view of one account's sends so far in a UTC day. */
export interface SendQuotaUsage {
  quotaDate: string;
  sentCount: number;
  /** The cap stored on the day's row, or null before the first attempt. */
  dailyCap: number | null;
}

/**
 * Sent-count for one account on the UTC day of `now`, or zero before its first
 * send. Used by the dispatcher to tell an exhausted daily cap from a provider
 * rate-limit, and by the composer to show quota usage in the batch summary.
 *
 * `reserveSendQuota` writes the owner's current cap under its row lock before it
 * rejects a reservation, so `dailyCap` here is the authoritative cap for the day
 * at the moment the failure was observed.
 */
export async function getSendQuotaUsage(
  accountId: string,
  now: Date,
  db: DbExecutor = getDb(),
): Promise<SendQuotaUsage> {
  const quotaDate = sendQuotaDate(now);
  const rows = await db
    .select({ sentCount: accountSendQuota.sentCount, dailyCap: accountSendQuota.dailyCap })
    .from(accountSendQuota)
    .where(
      and(eq(accountSendQuota.accountId, accountId), eq(accountSendQuota.quotaDate, quotaDate)),
    )
    .limit(1);
  return {
    quotaDate,
    sentCount: rows[0]?.sentCount ?? 0,
    dailyCap: rows[0]?.dailyCap ?? null,
  };
}

/** True when the day's row proves no further send can reserve a slot today. */
export function isSendQuotaExhausted(usage: SendQuotaUsage): boolean {
  return usage.dailyCap !== null && usage.sentCount >= usage.dailyCap;
}

/** Every account's sent-count for one UTC day, keyed by account id. */
export async function listSendQuotaUsage(
  now: Date,
  db: DbExecutor = getDb(),
): Promise<Map<string, number>> {
  const rows = await db
    .select({ accountId: accountSendQuota.accountId, sentCount: accountSendQuota.sentCount })
    .from(accountSendQuota)
    .where(eq(accountSendQuota.quotaDate, sendQuotaDate(now)));
  return new Map(rows.map((row) => [row.accountId, row.sentCount]));
}
