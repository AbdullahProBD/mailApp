import "server-only";

import { randomUUID } from "node:crypto";

import { and, asc, eq, sql } from "drizzle-orm";

import { encryptBytes } from "@/lib/crypto";
import { getDb, withTransaction, type DbExecutor } from "@/lib/db/client";
import { draftAttachments, drafts } from "@/lib/db/schema";
import {
  attachmentLimitError,
  normalizeAttachmentMimeType,
  sanitizeAttachmentFilename,
  type AttachmentErrorCode,
  type DraftAttachment,
} from "@/lib/mail/attachments";

/**
 * Draft attachments are encrypted at rest. This repository is the only writer:
 * routes pass plaintext bytes in, callers that need bytes for delivery read the
 * ciphertext and decrypt inside the send service.
 */
export interface DraftAttachmentCiphertext extends DraftAttachment {
  contentEncrypted: string;
}

function toMetadata(row: typeof draftAttachments.$inferSelect): DraftAttachment {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
  };
}

/** Deterministic order so the composer and tests see the same list. */
function metadataQuery(draftId: string, db: DbExecutor) {
  return db
    .select()
    .from(draftAttachments)
    .where(eq(draftAttachments.draftId, draftId))
    .orderBy(asc(draftAttachments.createdAt), asc(draftAttachments.id));
}

export async function listDraftAttachmentMetadata(
  draftId: string,
  db: DbExecutor = getDb(),
): Promise<DraftAttachment[]> {
  const rows = await metadataQuery(draftId, db);
  return rows.map(toMetadata);
}

/** Ciphertext rows for the send service; never exposed to a route or client. */
export async function listDraftAttachmentCiphertexts(
  draftId: string,
  db: DbExecutor = getDb(),
): Promise<DraftAttachmentCiphertext[]> {
  const rows = await metadataQuery(draftId, db);
  return rows.map((row) => ({ ...toMetadata(row), contentEncrypted: row.contentEncrypted }));
}

export type AddDraftAttachmentResult =
  { ok: true; attachment: DraftAttachment } | { ok: false; error: AttachmentErrorCode };

export interface AddDraftAttachmentInput {
  draftId: string;
  filename: string;
  mimeType: string | null;
  content: Buffer;
}

/**
 * Encrypts and stores one attachment after checking the draft-level limits.
 * The route also checks the declared and actual sizes before buffering; this
 * repeat check protects direct callers and keeps the invariant next to storage.
 */
export async function addDraftAttachment(
  input: AddDraftAttachmentInput,
  db: DbExecutor = getDb(),
): Promise<AddDraftAttachmentResult> {
  // Serialize uploads per draft: the row lock makes the count/total check and
  // insert atomic, so two concurrent uploads cannot both pass the cap. When the
  // caller already owns a transaction, `withTransaction` reuses it.
  return withTransaction(db, async (tx) => {
    const draftRows = await tx
      .select({ id: drafts.id })
      .from(drafts)
      .where(eq(drafts.id, input.draftId))
      .limit(1)
      .for("update");
    if (!draftRows[0]) return { ok: false, error: "not-found" };

    const filename = sanitizeAttachmentFilename(input.filename);
    if (!filename) return { ok: false, error: "invalid" };
    if (input.content.length === 0) return { ok: false, error: "invalid" };

    const statsRows = await tx
      .select({
        count: sql<number>`count(*)::int`,
        totalBytes: sql<number>`coalesce(sum(${draftAttachments.sizeBytes}), 0)::int`,
      })
      .from(draftAttachments)
      .where(eq(draftAttachments.draftId, input.draftId));
    const stats = statsRows[0] ?? { count: 0, totalBytes: 0 };

    const limit = attachmentLimitError([input.content.length], stats);
    if (limit) return { ok: false, error: limit };

    const id = randomUUID();
    const contentEncrypted = encryptBytes(input.content, {
      table: "draft_attachments",
      rowId: id,
    });

    const rows = await tx
      .insert(draftAttachments)
      .values({
        id,
        draftId: input.draftId,
        filename,
        mimeType: normalizeAttachmentMimeType(input.mimeType),
        sizeBytes: input.content.length,
        contentEncrypted,
      })
      .returning();

    const row = rows[0];
    if (!row) throw new Error("Draft attachment insert did not return a row");
    return { ok: true, attachment: toMetadata(row) };
  });
}

/** Removes one file that belongs to the given draft. */
export async function deleteDraftAttachment(
  draftId: string,
  attachmentId: string,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const rows = await db
    .delete(draftAttachments)
    .where(and(eq(draftAttachments.draftId, draftId), eq(draftAttachments.id, attachmentId)))
    .returning({ id: draftAttachments.id });
  return rows.length > 0;
}
