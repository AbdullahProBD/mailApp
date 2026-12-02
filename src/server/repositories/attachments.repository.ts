import "server-only";

import { and, asc, eq, gt, isNotNull, lt } from "drizzle-orm";

import { decryptBytes, encryptBytes } from "@/lib/crypto";
import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { attachments, messages } from "@/lib/db/schema";
import {
  MAX_RECEIVED_ATTACHMENT_BYTES,
  normalizeAttachmentMimeType,
  sanitizeReceivedAttachmentFilename,
} from "@/lib/mail/attachments";
import type { SyncAttachment } from "@/lib/mail/sync";

/** The only attachment fields that may reach the browser. */
export interface ReceivedAttachment {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface StoredAttachment extends ReceivedAttachment {
  messageId: string;
  providerAttachmentId: string;
}

function toMetadata(row: typeof attachments.$inferSelect): ReceivedAttachment {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
  };
}

/**
 * Keeps an oversized declaration distinguishable without overflowing the
 * integer column when a provider reports a multi-gigabyte file.
 */
function storedSize(sizeBytes: number): number {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return 0;
  const rounded = Math.floor(sizeBytes);
  return rounded > MAX_RECEIVED_ATTACHMENT_BYTES ? MAX_RECEIVED_ATTACHMENT_BYTES + 1 : rounded;
}

/** Deterministic order so the reader and tests see the same list. */
function metadataQuery(messageId: string, db: DbExecutor) {
  return db
    .select()
    .from(attachments)
    .where(eq(attachments.messageId, messageId))
    .orderBy(asc(attachments.filename), asc(attachments.id));
}

export async function listAttachmentMetadata(
  messageId: string,
  db: DbExecutor = getDb(),
): Promise<ReceivedAttachment[]> {
  const rows = await metadataQuery(messageId, db);
  return rows.map(toMetadata);
}

/**
 * Upserts the non-inline attachment metadata enumerated from a provider and
 * marks the message as scanned, including when the provider returned no files.
 * The metadata writes and the marker commit together, so a partial insert can
 * never leave rows without a cache marker. Existing byte caches are left
 * untouched, so opening a message again never discards a file inside its TTL.
 */
export async function upsertAttachmentMetadata(
  messageId: string,
  entries: readonly SyncAttachment[],
  db: DbExecutor = getDb(),
): Promise<ReceivedAttachment[]> {
  return withTransaction(db, async (tx) => {
    const now = new Date();
    for (const entry of entries) {
      const providerAttachmentId = entry.providerAttachmentId.trim();
      if (providerAttachmentId.length === 0) continue;
      const filename = sanitizeReceivedAttachmentFilename(entry.filename);
      const sizeBytes = storedSize(entry.sizeBytes);

      await tx
        .insert(attachments)
        .values({
          messageId,
          providerAttachmentId,
          filename,
          mimeType: normalizeAttachmentMimeType(entry.mimeType),
          sizeBytes,
          isInline: false,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [attachments.messageId, attachments.providerAttachmentId],
          set: {
            filename,
            mimeType: normalizeAttachmentMimeType(entry.mimeType),
            sizeBytes,
            updatedAt: now,
          },
        });
    }

    await tx
      .update(messages)
      .set({ attachmentsScannedAt: now, updatedAt: now })
      .where(eq(messages.id, messageId));

    return listAttachmentMetadata(messageId, tx);
  });
}

/** Resolves one attachment only when it belongs to the given message. */
export async function getAttachmentForMessage(
  messageId: string,
  attachmentId: string,
  db: DbExecutor = getDb(),
): Promise<StoredAttachment | null> {
  const rows = await db
    .select()
    .from(attachments)
    .where(and(eq(attachments.messageId, messageId), eq(attachments.id, attachmentId)))
    .limit(1);

  const row = rows[0];
  if (!row || !row.providerAttachmentId) return null;
  return {
    ...toMetadata(row),
    messageId: row.messageId,
    providerAttachmentId: row.providerAttachmentId,
  };
}

/** Returns decrypted bytes only while the cache row is inside its TTL. */
export async function getAttachmentBytes(
  attachmentId: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<Buffer | null> {
  const rows = await db
    .select({
      id: attachments.id,
      contentEncrypted: attachments.contentEncrypted,
    })
    .from(attachments)
    .where(
      and(
        eq(attachments.id, attachmentId),
        isNotNull(attachments.contentEncrypted),
        gt(attachments.expiresAt, now),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row?.contentEncrypted) return null;

  try {
    return decryptBytes(row.contentEncrypted, { table: "attachments", rowId: row.id });
  } catch {
    // A tampered or rotated-away envelope is a cache miss: fetch and overwrite
    // rather than failing the owner's download.
    return null;
  }
}

/**
 * Encrypts provider bytes with row-bound AAD and a TTL. The stored size is
 * corrected to the real byte length so the metadata agrees with what a download
 * returns.
 */
export async function upsertAttachmentBytes(
  attachmentId: string,
  bytes: Buffer,
  ttlSeconds: number,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const contentEncrypted = encryptBytes(bytes, { table: "attachments", rowId: attachmentId });

  const rows = await db
    .update(attachments)
    .set({
      contentEncrypted,
      cachedAt: now,
      expiresAt,
      sizeBytes: bytes.length,
      updatedAt: now,
    })
    .where(eq(attachments.id, attachmentId))
    .returning({ id: attachments.id });

  return rows.length > 0;
}

/**
 * Clears expired ciphertext but keeps the metadata row, so the reader does not
 * have to enumerate the provider again on the next open.
 */
export async function deleteExpiredAttachmentBodies(
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<number> {
  const rows = await db
    .update(attachments)
    .set({ contentEncrypted: null, cachedAt: null, expiresAt: null })
    .where(and(isNotNull(attachments.contentEncrypted), lt(attachments.expiresAt, now)))
    .returning({ id: attachments.id });
  return rows.length;
}
