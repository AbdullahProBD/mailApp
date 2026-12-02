import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CryptoError, decryptBytes } from "@/lib/crypto";
import { setDatabaseForTesting } from "@/lib/db/client";
import { draftAttachments, drafts, mailAccounts } from "@/lib/db/schema";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_ATTACHMENT_BYTES,
  formatFileSize,
  normalizeAttachmentMimeType,
  sanitizeAttachmentFilename,
} from "@/lib/mail/attachments";
import type { DraftFields } from "@/lib/mail/compose";
import {
  createMailAccount,
  deleteMailAccount,
} from "@/server/repositories/mail-accounts.repository";
import {
  addDraftAttachment,
  deleteDraftAttachment,
  listDraftAttachmentMetadata,
} from "@/server/repositories/draft-attachments.repository";
import {
  createDraft,
  deleteDraft,
  getDraft,
  updateDraft,
} from "@/server/repositories/drafts.repository";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;

const emptyFields: DraftFields = {
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  bodyHtml: "",
  bodyText: "",
  fromAliasId: null,
};

beforeAll(async () => {
  database = await createTestDatabase();
  // Exercise the real transaction path: `withTransaction` recognizes the
  // injected database as the app database and serializes uploads.
  setDatabaseForTesting(database.db);
});

afterAll(async () => {
  setDatabaseForTesting(null);
  await database.close();
});

async function seedAccount(address: string): Promise<string> {
  const account = await createMailAccount(
    {
      providerType: "imap",
      address,
      displayName: address,
      credentials: { user: address, password: "secret" },
    },
    database.db,
  );
  return account.id;
}

async function seedDraft(accountId: string): Promise<string> {
  const created = await createDraft({ accountId, kind: "new" }, database.db);
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

async function attachmentRows(draftId: string) {
  return database.db.select().from(draftAttachments).where(eq(draftAttachments.draftId, draftId));
}

describe("draft attachment storage", () => {
  it("encrypts bytes at rest and round-trips them", async () => {
    const accountId = await seedAccount("attach@example.com");
    const draftId = await seedDraft(accountId);
    const content = Buffer.from("hello attachment \u0000 binary ✓", "utf8");

    const result = await addDraftAttachment(
      { draftId, filename: "notes.txt", mimeType: "text/plain", content },
      database.db,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.attachment).toMatchObject({
      filename: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: content.length,
    });

    const rows = await attachmentRows(draftId);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("Attachment row missing");
    expect(row.contentEncrypted.startsWith("aesgcm.")).toBe(true);
    expect(row.contentEncrypted).not.toContain("hello attachment");

    const decrypted = decryptBytes(row.contentEncrypted, {
      table: "draft_attachments",
      rowId: row.id,
    });
    expect(decrypted.equals(content)).toBe(true);

    const draft = await getDraft(draftId, database.db);
    expect(draft?.attachments).toEqual([result.attachment]);
  });

  it("rejects empty files and unsafe filenames", async () => {
    const accountId = await seedAccount("unsafe@example.com");
    const draftId = await seedDraft(accountId);

    const empty = await addDraftAttachment(
      { draftId, filename: "empty.txt", mimeType: "text/plain", content: Buffer.alloc(0) },
      database.db,
    );
    expect(empty).toEqual({ ok: false, error: "invalid" });

    for (const filename of [
      "",
      "   ",
      "../escape.txt",
      "dir/file.txt",
      "dir\\file.txt",
      "..",
      "bad\u0000name.txt",
      "bad\nname.txt",
      `${"a".repeat(200)}.txt`,
    ]) {
      const result = await addDraftAttachment(
        { draftId, filename, mimeType: "text/plain", content: Buffer.from("x") },
        database.db,
      );
      expect(result, filename).toEqual({ ok: false, error: "invalid" });
    }

    expect(await attachmentRows(draftId)).toHaveLength(0);
  });

  it("rejects a file above the per-file limit", async () => {
    const accountId = await seedAccount("large@example.com");
    const draftId = await seedDraft(accountId);

    const result = await addDraftAttachment(
      {
        draftId,
        filename: "large.bin",
        mimeType: "application/octet-stream",
        content: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
      },
      database.db,
    );
    expect(result).toEqual({ ok: false, error: "too-large" });
  });

  it("enforces the per-draft file count", async () => {
    const accountId = await seedAccount("count@example.com");
    const draftId = await seedDraft(accountId);

    await database.db.insert(draftAttachments).values(
      Array.from({ length: MAX_DRAFT_ATTACHMENTS }, (_, index) => ({
        draftId,
        filename: `seed-${String(index)}.txt`,
        mimeType: "text/plain",
        sizeBytes: 1,
        contentEncrypted: "ciphertext",
      })),
    );

    const result = await addDraftAttachment(
      { draftId, filename: "last.txt", mimeType: "text/plain", content: Buffer.from("x") },
      database.db,
    );
    expect(result).toEqual({ ok: false, error: "too-many" });
  });

  it("enforces the per-draft total size", async () => {
    const accountId = await seedAccount("total@example.com");
    const draftId = await seedDraft(accountId);

    await database.db.insert(draftAttachments).values({
      draftId,
      filename: "already-there.bin",
      mimeType: "application/octet-stream",
      sizeBytes: MAX_DRAFT_ATTACHMENT_BYTES,
      contentEncrypted: "ciphertext",
    });

    const result = await addDraftAttachment(
      { draftId, filename: "one-more.txt", mimeType: "text/plain", content: Buffer.from("x") },
      database.db,
    );
    expect(result).toEqual({ ok: false, error: "too-large" });
  });

  it("keeps metadata in a deterministic order", async () => {
    const accountId = await seedAccount("order@example.com");
    const draftId = await seedDraft(accountId);

    await database.db.insert(draftAttachments).values([
      {
        id: "00000000-0000-4000-8000-000000000003",
        draftId,
        filename: "third.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        contentEncrypted: "ciphertext",
        createdAt: new Date("2026-03-10T12:00:02Z"),
        updatedAt: new Date("2026-03-10T12:00:02Z"),
      },
      {
        id: "00000000-0000-4000-8000-000000000001",
        draftId,
        filename: "first.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        contentEncrypted: "ciphertext",
        createdAt: new Date("2026-03-10T12:00:00Z"),
        updatedAt: new Date("2026-03-10T12:00:00Z"),
      },
      {
        id: "00000000-0000-4000-8000-000000000002",
        draftId,
        filename: "second.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        contentEncrypted: "ciphertext",
        createdAt: new Date("2026-03-10T12:00:01Z"),
        updatedAt: new Date("2026-03-10T12:00:01Z"),
      },
    ]);

    const metadata = await listDraftAttachmentMetadata(draftId, database.db);
    expect(metadata.map((attachment) => attachment.filename)).toEqual([
      "first.txt",
      "second.txt",
      "third.txt",
    ]);
  });

  it("keeps attachments through an autosave and loads them on reopen", async () => {
    const accountId = await seedAccount("autosave@example.com");
    const draftId = await seedDraft(accountId);
    const added = await addDraftAttachment(
      { draftId, filename: "keep.txt", mimeType: "text/plain", content: Buffer.from("keep") },
      database.db,
    );
    if (!added.ok) throw new Error("Attachment seed failed");

    const updated = await updateDraft(
      draftId,
      { ...emptyFields, subject: "Edited", version: 1 },
      database.db,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.draft.attachments).toEqual([added.attachment]);

    const reopened = await getDraft(draftId, database.db);
    expect(reopened?.attachments).toEqual([added.attachment]);
    expect(reopened?.subject).toBe("Edited");
  });

  it("removes only the matching attachment", async () => {
    const accountId = await seedAccount("remove@example.com");
    const firstDraft = await seedDraft(accountId);
    const secondDraft = await seedDraft(accountId);
    const first = await addDraftAttachment(
      {
        draftId: firstDraft,
        filename: "first.txt",
        mimeType: "text/plain",
        content: Buffer.from("a"),
      },
      database.db,
    );
    const second = await addDraftAttachment(
      {
        draftId: secondDraft,
        filename: "second.txt",
        mimeType: "text/plain",
        content: Buffer.from("b"),
      },
      database.db,
    );
    if (!first.ok || !second.ok) throw new Error("Attachment seed failed");

    expect(await deleteDraftAttachment(secondDraft, first.attachment.id, database.db)).toBe(false);
    expect(await attachmentRows(firstDraft)).toHaveLength(1);

    expect(await deleteDraftAttachment(firstDraft, first.attachment.id, database.db)).toBe(true);
    expect(await attachmentRows(firstDraft)).toHaveLength(0);
    expect(await attachmentRows(secondDraft)).toHaveLength(1);
  });

  it("returns not-found instead of an FK error for a deleted or missing draft", async () => {
    const accountId = await seedAccount("missing-draft@example.com");
    const draftId = await seedDraft(accountId);
    expect(await deleteDraft(draftId, database.db)).toBe(true);

    const deleted = await addDraftAttachment(
      { draftId, filename: "late.txt", mimeType: "text/plain", content: Buffer.from("x") },
      database.db,
    );
    expect(deleted).toEqual({ ok: false, error: "not-found" });

    const missing = await addDraftAttachment(
      {
        draftId: "00000000-0000-4000-8000-000000000099",
        filename: "missing.txt",
        mimeType: "text/plain",
        content: Buffer.from("x"),
      },
      database.db,
    );
    expect(missing).toEqual({ ok: false, error: "not-found" });
  });

  it("cascades attachments when a draft or account is deleted", async () => {
    const accountId = await seedAccount("cascade@example.com");
    const draftId = await seedDraft(accountId);
    const added = await addDraftAttachment(
      { draftId, filename: "cascade.txt", mimeType: "text/plain", content: Buffer.from("x") },
      database.db,
    );
    if (!added.ok) throw new Error("Attachment seed failed");

    expect(await deleteDraft(draftId, database.db)).toBe(true);
    expect(await attachmentRows(draftId)).toHaveLength(0);

    const secondDraft = await seedDraft(accountId);
    await addDraftAttachment(
      {
        draftId: secondDraft,
        filename: "account-cascade.txt",
        mimeType: "text/plain",
        content: Buffer.from("x"),
      },
      database.db,
    );
    await deleteMailAccount(accountId, database.db);

    expect(await database.db.select().from(drafts).where(eq(drafts.id, secondDraft))).toHaveLength(
      0,
    );
    expect(await attachmentRows(secondDraft)).toHaveLength(0);
    expect(
      await database.db.select().from(mailAccounts).where(eq(mailAccounts.id, accountId)),
    ).toHaveLength(0);
  });

  it("rejects tampered ciphertext instead of returning bytes", async () => {
    const accountId = await seedAccount("tamper@example.com");
    const draftId = await seedDraft(accountId);
    const added = await addDraftAttachment(
      { draftId, filename: "secret.txt", mimeType: "text/plain", content: Buffer.from("secret") },
      database.db,
    );
    if (!added.ok) throw new Error("Attachment seed failed");

    const rows = await attachmentRows(draftId);
    const row = rows[0];
    if (!row) throw new Error("Attachment row missing");
    const parts = row.contentEncrypted.split(".");
    const body = Buffer.from(parts[3] ?? "", "base64url");
    body[0] = (body[0] ?? 0) ^ 0xff;
    parts[3] = body.toString("base64url");
    const tampered = parts.join(".");

    expect(() => decryptBytes(tampered, { table: "draft_attachments", rowId: row.id })).toThrow(
      CryptoError,
    );
  });
});

describe("attachment helpers", () => {
  it("sanitizes ordinary filenames and rejects unsafe ones", () => {
    expect(sanitizeAttachmentFilename("  report final.pdf  ")).toBe("report final.pdf");
    expect(sanitizeAttachmentFilename("résumé ✓.docx")).toBe("résumé ✓.docx");
    expect(sanitizeAttachmentFilename(".hidden")).toBe(".hidden");
    expect(sanitizeAttachmentFilename("two..dots.txt")).toBeNull();
    expect(sanitizeAttachmentFilename("a/b.txt")).toBeNull();
  });

  it("normalizes declared MIME types and formats sizes", () => {
    expect(normalizeAttachmentMimeType("IMAGE/PNG")).toBe("image/png");
    expect(normalizeAttachmentMimeType("text/plain; charset=utf-8")).toBe(
      "application/octet-stream",
    );
    expect(normalizeAttachmentMimeType("")).toBe("application/octet-stream");
    expect(formatFileSize(5)).toBe("5 B");
    expect(formatFileSize(1024)).toBe("1 KB");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(MAX_ATTACHMENT_BYTES)).toBe("10 MB");
  });
});
