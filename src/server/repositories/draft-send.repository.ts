import "server-only";

import { and, eq } from "drizzle-orm";

import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { draftSendClaims, drafts, sendReceipts } from "@/lib/db/schema";
import { logger } from "@/lib/logger";
import { deleteDraftIfVersion } from "./drafts.repository";

/** A request owns a send for this long before its outcome becomes unknown. */
export const DRAFT_SEND_CLAIM_LEASE_MS = 120_000;

export interface SendReceipt {
  draftId: string | null;
  messageId: string;
}

export type DraftSendClaim =
  | { ok: true; leaseExpiresAt: Date }
  | { ok: false; error: "send-in-progress" | "send-unknown" | "draft-missing" };

function claimFailure(
  claim: typeof draftSendClaims.$inferSelect,
  now: Date,
): { ok: false; error: "send-in-progress" | "send-unknown" } {
  // An expired lease is not proof that nothing was sent. Treat it like the
  // explicit unknown state rather than handing the draft to a new attempt.
  if (claim.state === "unknown" || claim.leaseExpiresAt.getTime() <= now.getTime()) {
    return { ok: false, error: "send-unknown" };
  }
  return { ok: false, error: "send-in-progress" };
}

export async function findSendReceipt(
  idempotencyKey: string,
  db: DbExecutor = getDb(),
): Promise<SendReceipt | null> {
  const rows = await db
    .select({ draftId: sendReceipts.draftId, messageId: sendReceipts.messageId })
    .from(sendReceipts)
    .where(eq(sendReceipts.idempotencyKey, idempotencyKey))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Takes the single send claim for a draft.
 *
 * The draft row is locked before reading the claim, so two concurrent requests
 * cannot both insert one. A live lease, an expired lease and an explicit
 * `unknown` state all keep the draft away from the caller; only a draft with no
 * claim at all starts a new send.
 */
export async function claimDraftSend(
  draftId: string,
  idempotencyKey: string,
  options: { now?: Date; db?: DbExecutor } = {},
): Promise<DraftSendClaim> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();

  return withTransaction(db, async (tx) => {
    // Locking the draft serializes claims even when the claim row does not
    // exist yet. A missing draft is reported as such; there is nothing to claim.
    const draft = await tx
      .select({ id: drafts.id })
      .from(drafts)
      .where(eq(drafts.id, draftId))
      .limit(1)
      .for("update");
    if (!draft[0]) return { ok: false, error: "draft-missing" };

    const existingRows = await tx
      .select()
      .from(draftSendClaims)
      .where(eq(draftSendClaims.draftId, draftId))
      .limit(1);
    const existing = existingRows[0];
    if (existing) {
      const result = claimFailure(existing, now);
      if (result.error === "send-unknown" && existing.state !== "unknown") {
        // Make the expired lease durable as an unknown outcome.
        await tx
          .update(draftSendClaims)
          .set({ state: "unknown", updatedAt: now })
          .where(
            and(
              eq(draftSendClaims.draftId, draftId),
              eq(draftSendClaims.idempotencyKey, existing.idempotencyKey),
            ),
          );
      }
      return result;
    }

    // A key is globally unique. Reusing one on another draft is a client
    // mistake; never take that draft's claim over.
    const keyRows = await tx
      .select()
      .from(draftSendClaims)
      .where(eq(draftSendClaims.idempotencyKey, idempotencyKey))
      .limit(1);
    const sameKey = keyRows[0];
    if (sameKey) {
      if (sameKey.state === "unknown" || sameKey.leaseExpiresAt.getTime() <= now.getTime()) {
        return { ok: false, error: "send-unknown" };
      }
      return { ok: false, error: "send-in-progress" };
    }

    const leaseExpiresAt = new Date(now.getTime() + DRAFT_SEND_CLAIM_LEASE_MS);
    const inserted = await tx
      .insert(draftSendClaims)
      .values({
        draftId,
        idempotencyKey,
        state: "sending",
        leaseExpiresAt,
      })
      .onConflictDoNothing()
      .returning({ leaseExpiresAt: draftSendClaims.leaseExpiresAt });
    const row = inserted[0];
    if (!row) return { ok: false, error: "send-in-progress" };
    return { ok: true, leaseExpiresAt: row.leaseExpiresAt };
  });
}

/** Releases a claim after a failure that proves nothing was delivered. */
export async function releaseDraftSendClaim(
  draftId: string,
  idempotencyKey: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .delete(draftSendClaims)
    .where(
      and(eq(draftSendClaims.draftId, draftId), eq(draftSendClaims.idempotencyKey, idempotencyKey)),
    );
}

/**
 * Keeps the claim for a failed attempt whose provider outcome is unknown.
 * The draft stays blocked until the owner checks Sent or a later release path
 * exists; it is never sent again automatically.
 */
export async function markDraftSendClaimUnknown(
  draftId: string,
  idempotencyKey: string,
  options: { now?: Date; db?: DbExecutor } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  await db
    .update(draftSendClaims)
    .set({ state: "unknown", updatedAt: now })
    .where(
      and(eq(draftSendClaims.draftId, draftId), eq(draftSendClaims.idempotencyKey, idempotencyKey)),
    );
}

export interface CompleteDraftSendInput {
  draftId: string;
  idempotencyKey: string;
  version: number;
  messageId: string;
}

/**
 * Records provider acceptance and deletes the draft in one transaction.
 *
 * A receipt is durable even when a newer autosave retains the draft. If a
 * receipt for the key already exists, the send is still treated as successful
 * and the existing message id is returned.
 */
export async function completeDraftSend(
  input: CompleteDraftSendInput,
  db: DbExecutor = getDb(),
): Promise<{ deleted: boolean; messageId: string }> {
  return withTransaction(db, async (tx) => {
    const inserted = await tx
      .insert(sendReceipts)
      .values({
        idempotencyKey: input.idempotencyKey,
        draftId: input.draftId,
        messageId: input.messageId,
      })
      .onConflictDoNothing()
      .returning({ messageId: sendReceipts.messageId });

    let messageId = inserted[0]?.messageId ?? input.messageId;
    if (!inserted[0]) {
      const existing = await tx
        .select({ messageId: sendReceipts.messageId })
        .from(sendReceipts)
        .where(eq(sendReceipts.idempotencyKey, input.idempotencyKey))
        .limit(1);
      messageId = existing[0]?.messageId ?? messageId;
    }

    const deleted = await deleteDraftIfVersion(input.draftId, input.version, tx);
    // Deleting the draft cascades the claim. A retained draft still releases it
    // so a later send intent can use the newer version.
    await tx
      .delete(draftSendClaims)
      .where(
        and(
          eq(draftSendClaims.draftId, input.draftId),
          eq(draftSendClaims.idempotencyKey, input.idempotencyKey),
        ),
      );
    return { deleted, messageId };
  });
}

/** Logs a claim cleanup failure without exposing draft content or addresses. */
export function warnClaimCleanupFailed(event: string): void {
  logger.warn({ event }, "Could not update the draft send claim");
}
