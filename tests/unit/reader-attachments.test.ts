import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MAX_ATTACHMENT_FILENAME_CHARS,
  MAX_RECEIVED_ATTACHMENT_BYTES,
  FALLBACK_ATTACHMENT_FILENAME,
  attachmentContentDisposition,
  formatFileSize,
  sanitizeReceivedAttachmentFilename,
} from "@/lib/mail/attachments";
import { attachments, messages, threads } from "@/lib/db/schema";
import { SyncProviderError, type MailSyncProvider, type SyncAttachment } from "@/lib/mail/sync";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  deleteExpiredAttachmentBodies,
  getAttachmentBytes,
  listAttachmentMetadata,
  upsertAttachmentMetadata,
} from "@/server/repositories/attachments.repository";
import { getReaderMessage } from "@/server/repositories/reader.repository";
import {
  getReaderAttachment,
  listReaderAttachments,
  ReaderAttachmentError,
} from "@/server/services/mail-attachment.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-05T09:00:00Z");

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

async function seedMessage(address: string): Promise<{ messageId: string }> {
  const account = await createMailAccount(
    { providerType: "imap", address, displayName: address },
    database.db,
  );
  const threadRows = await database.db
    .insert(threads)
    .values({
      accountId: account.id,
      providerThreadId: `attachment-${address}`,
      subject: "Attachment test",
      lastMessageAt: now,
      messageCount: 1,
    })
    .returning({ id: threads.id });
  const messageRows = await database.db
    .insert(messages)
    .values({
      accountId: account.id,
      threadId: threadRows[0]?.id ?? "",
      providerMessageId: `message-${address}`,
      fromAddress: "sender@example.com",
      fromName: "Sender",
      toAddresses: [{ address, name: null }],
      subject: "Attachment test",
      receivedAt: now,
      hasAttachments: true,
    })
    .returning({ id: messages.id });
  return { messageId: messageRows[0]?.id ?? "" };
}

interface ProviderCalls {
  list: number;
  bytes: number;
}

interface AttachmentProviderOptions {
  entries?: SyncAttachment[];
  bytes?: Buffer;
  listError?: Error;
  bytesError?: Error;
}

function attachmentProvider(
  calls: ProviderCalls,
  options: AttachmentProviderOptions = {},
): MailSyncProvider {
  return {
    providerId: "test",
    sync() {
      return Promise.reject(new Error("sync is not used in attachment tests"));
    },
    fetchAttachments() {
      calls.list += 1;
      if (options.listError) return Promise.reject(options.listError);
      return Promise.resolve(options.entries ?? []);
    },
    fetchAttachment() {
      calls.bytes += 1;
      if (options.bytesError) return Promise.reject(options.bytesError);
      return Promise.resolve(options.bytes ?? Buffer.from("attachment bytes"));
    },
  };
}

const metadataEntries: SyncAttachment[] = [
  {
    providerAttachmentId: "provider-2",
    filename: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
  },
  {
    providerAttachmentId: "provider-1",
    filename: "../../etc/passwd",
    mimeType: "text/plain",
    sizeBytes: 5,
  },
  {
    providerAttachmentId: "provider-3",
    filename: "bad\nname.txt",
    mimeType: "",
    sizeBytes: 0,
  },
  {
    providerAttachmentId: "provider-4",
    filename: "gigantic.bin",
    mimeType: "application/octet-stream",
    sizeBytes: Number.MAX_SAFE_INTEGER,
  },
];

describe("reader attachment metadata", () => {
  it("maps provider metadata safely, in a deterministic order, and caches it", async () => {
    const { messageId } = await seedMessage("attachment-list@example.com");
    const calls: ProviderCalls = { list: 0, bytes: 0 };
    const provider = attachmentProvider(calls, { entries: metadataEntries });

    const first = await listReaderAttachments(messageId, {
      db: database.db,
      now,
      provider,
    });

    expect(first.map((entry) => entry.filename)).toEqual([
      FALLBACK_ATTACHMENT_FILENAME,
      "gigantic.bin",
      "passwd",
      "report.pdf",
    ]);
    expect(first.find((entry) => entry.filename === "report.pdf")).toMatchObject({
      mimeType: "application/pdf",
      sizeBytes: 12,
    });
    expect(first.find((entry) => entry.filename === "gigantic.bin")?.sizeBytes).toBe(
      MAX_RECEIVED_ATTACHMENT_BYTES + 1,
    );
    expect(first.find((entry) => entry.filename === FALLBACK_ATTACHMENT_FILENAME)).toMatchObject({
      mimeType: "application/octet-stream",
      sizeBytes: 0,
    });
    expect(calls.list).toBe(1);

    // A cached metadata row is returned without contacting the provider, even
    // when the provider would now fail.
    const cached = await listReaderAttachments(messageId, {
      db: database.db,
      now,
      provider: attachmentProvider(calls, { listError: new Error("should not fetch") }),
    });
    expect(cached).toEqual(first);
    expect(calls.list).toBe(1);
  });

  it("caches a scan that found no attachments", async () => {
    const { messageId } = await seedMessage("attachment-empty@example.com");
    const calls: ProviderCalls = { list: 0, bytes: 0 };
    const provider = attachmentProvider(calls, { entries: [] });

    expect(await listReaderAttachments(messageId, { db: database.db, now, provider })).toEqual([]);
    expect(calls.list).toBe(1);

    // A second open is served by the scan marker, not by a row count, so an
    // empty result is not re-enumerated from the provider.
    const cached = await listReaderAttachments(messageId, {
      db: database.db,
      now,
      provider: attachmentProvider(calls, { listError: new Error("should not fetch") }),
    });
    expect(cached).toEqual([]);
    expect(calls.list).toBe(1);

    const message = await getReaderMessage(messageId, database.db);
    expect(message?.attachmentsScannedAt).toBeInstanceOf(Date);
  });

  it("reports a missing message and a provider that cannot enumerate", async () => {
    await expect(
      listReaderAttachments("00000000-0000-4000-8000-000000000000", { db: database.db }),
    ).rejects.toMatchObject({ name: "ReaderAttachmentError", code: "not-found" });

    const { messageId } = await seedMessage("attachment-unsupported@example.com");
    const provider: MailSyncProvider = {
      providerId: "test",
      sync() {
        return Promise.reject(new Error("not used"));
      },
    };
    await expect(
      listReaderAttachments(messageId, { db: database.db, now, provider }),
    ).rejects.toMatchObject({ name: "ReaderAttachmentError", code: "unsupported" });
  });

  it("maps provider failures to stable codes without provider text", async () => {
    const { messageId } = await seedMessage("attachment-errors@example.com");

    await expect(
      listReaderAttachments(messageId, {
        db: database.db,
        now,
        provider: attachmentProvider(
          { list: 0, bytes: 0 },
          { listError: new SyncProviderError("Reconnect this account.", "auth") },
        ),
      }),
    ).rejects.toMatchObject({ code: "auth", message: "Reconnect this account." });

    await expect(
      listReaderAttachments(messageId, {
        db: database.db,
        now,
        provider: attachmentProvider(
          { list: 0, bytes: 0 },
          { listError: new SyncProviderError("The server is unavailable.", "network") },
        ),
      }),
    ).rejects.toMatchObject({ code: "unavailable" });

    // A failed enumeration must not claim the message was scanned.
    const message = await getReaderMessage(messageId, database.db);
    expect(message?.attachmentsScannedAt).toBeNull();
  });
});

describe("reader attachment bytes", () => {
  it("encrypts a download, serves a cache hit and never stores plaintext", async () => {
    const { messageId } = await seedMessage("attachment-bytes@example.com");
    const calls: ProviderCalls = { list: 0, bytes: 0 };
    const plaintext = Buffer.from("confidential attachment payload");
    const provider = attachmentProvider(calls, { bytes: plaintext });

    const meta = await upsertAttachmentMetadata(messageId, metadataEntries, database.db);
    const report = meta.find((entry) => entry.filename === "report.pdf");
    if (!report) throw new Error("report metadata was not stored");

    const downloaded = await getReaderAttachment(messageId, report.id, {
      db: database.db,
      now,
      provider,
    });
    expect(downloaded.bytes.equals(plaintext)).toBe(true);
    expect(downloaded.attachment.sizeBytes).toBe(plaintext.length);
    expect(calls.bytes).toBe(1);

    const rows = await database.db.select().from(attachments).where(eq(attachments.id, report.id));
    expect(rows[0]?.contentEncrypted).toMatch(/^aesgcm\./);
    expect(rows[0]?.contentEncrypted).not.toContain("confidential");
    expect(rows[0]?.expiresAt?.getTime()).toBeGreaterThan(now.getTime());

    // The second read decrypts the stored copy and does not call the provider.
    const cached = await getReaderAttachment(messageId, report.id, {
      db: database.db,
      now,
      provider: attachmentProvider(calls, { bytesError: new Error("should not fetch") }),
    });
    expect(cached.bytes.equals(plaintext)).toBe(true);
    expect(calls.bytes).toBe(1);
  });

  it("expires the byte cache after the TTL and clears it in cleanup", async () => {
    const { messageId } = await seedMessage("attachment-expiry@example.com");
    const calls: ProviderCalls = { list: 0, bytes: 0 };
    const provider = attachmentProvider(calls, { bytes: Buffer.from("short lived") });
    const [entry] = await upsertAttachmentMetadata(
      messageId,
      [
        {
          providerAttachmentId: "expiring",
          filename: "expiring.txt",
          mimeType: "text/plain",
          sizeBytes: 11,
        },
      ],
      database.db,
    );
    if (!entry) throw new Error("attachment metadata was not stored");

    await getReaderAttachment(messageId, entry.id, { db: database.db, now, provider });
    expect(await getAttachmentBytes(entry.id, now, database.db)).not.toBeNull();

    const later = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    expect(await getAttachmentBytes(entry.id, later, database.db)).toBeNull();
    expect(await deleteExpiredAttachmentBodies(later, database.db)).toBeGreaterThanOrEqual(1);

    const cleared = await database.db
      .select()
      .from(attachments)
      .where(eq(attachments.id, entry.id));
    expect(cleared[0]?.contentEncrypted).toBeNull();
    expect(cleared[0]?.expiresAt).toBeNull();
    // Metadata survives cleanup, so the reader does not need the provider again.
    expect(await listAttachmentMetadata(messageId, database.db)).toHaveLength(1);

    await getReaderAttachment(messageId, entry.id, {
      db: database.db,
      now: later,
      provider,
    });
    expect(calls.bytes).toBe(2);
  });

  it("rejects a declared oversized attachment before calling the provider", async () => {
    const { messageId } = await seedMessage("attachment-declared-large@example.com");
    const calls: ProviderCalls = { list: 0, bytes: 0 };
    const [entry] = await upsertAttachmentMetadata(
      messageId,
      [
        {
          providerAttachmentId: "huge",
          filename: "huge.zip",
          mimeType: "application/zip",
          sizeBytes: MAX_RECEIVED_ATTACHMENT_BYTES + 1,
        },
      ],
      database.db,
    );
    if (!entry) throw new Error("attachment metadata was not stored");

    await expect(
      getReaderAttachment(messageId, entry.id, {
        db: database.db,
        now,
        provider: attachmentProvider(calls),
      }),
    ).rejects.toMatchObject({ name: "ReaderAttachmentError", code: "too-large" });
    expect(calls.bytes).toBe(0);
  });

  it("rejects actual bytes over the hard limit", async () => {
    const { messageId } = await seedMessage("attachment-actual-large@example.com");
    const calls: ProviderCalls = { list: 0, bytes: 0 };
    const [entry] = await upsertAttachmentMetadata(
      messageId,
      [
        {
          providerAttachmentId: "sneaky",
          filename: "sneaky.bin",
          mimeType: "application/octet-stream",
          sizeBytes: 1,
        },
      ],
      database.db,
    );
    if (!entry) throw new Error("attachment metadata was not stored");

    await expect(
      getReaderAttachment(messageId, entry.id, {
        db: database.db,
        now,
        provider: attachmentProvider(calls, {
          bytes: Buffer.alloc(MAX_RECEIVED_ATTACHMENT_BYTES + 1),
        }),
      }),
    ).rejects.toMatchObject({ code: "too-large" });
  });

  it("scopes a download to its message", async () => {
    const first = await seedMessage("attachment-owner-a@example.com");
    const second = await seedMessage("attachment-owner-b@example.com");
    const [entry] = await upsertAttachmentMetadata(
      first.messageId,
      [
        {
          providerAttachmentId: "owned",
          filename: "owned.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        },
      ],
      database.db,
    );
    if (!entry) throw new Error("attachment metadata was not stored");

    const calls: ProviderCalls = { list: 0, bytes: 0 };
    await expect(
      getReaderAttachment(second.messageId, entry.id, {
        db: database.db,
        now,
        provider: attachmentProvider(calls),
      }),
    ).rejects.toMatchObject({ code: "not-found" });
    expect(calls.bytes).toBe(0);
  });

  it("treats a tampered cache entry as a miss", async () => {
    const { messageId } = await seedMessage("attachment-tamper@example.com");
    const calls: ProviderCalls = { list: 0, bytes: 0 };
    const [entry] = await upsertAttachmentMetadata(
      messageId,
      [
        {
          providerAttachmentId: "tampered",
          filename: "tampered.txt",
          mimeType: "text/plain",
          sizeBytes: 6,
        },
      ],
      database.db,
    );
    if (!entry) throw new Error("attachment metadata was not stored");

    await database.db
      .update(attachments)
      .set({
        contentEncrypted: "aesgcm.v1.invalid.invalid",
        cachedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      })
      .where(eq(attachments.id, entry.id));

    const downloaded = await getReaderAttachment(messageId, entry.id, {
      db: database.db,
      now,
      provider: attachmentProvider(calls, { bytes: Buffer.from("fresh!") }),
    });
    expect(downloaded.bytes.toString("utf8")).toBe("fresh!");
    expect(calls.bytes).toBe(1);
  });
});

describe("received attachment naming", () => {
  it("falls back for unsafe names and keeps ordinary Unicode names", () => {
    expect(sanitizeReceivedAttachmentFilename("report.pdf")).toBe("report.pdf");
    expect(sanitizeReceivedAttachmentFilename("résumé.pdf")).toBe("résumé.pdf");
    expect(sanitizeReceivedAttachmentFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeReceivedAttachmentFilename("line\nbreak.txt")).toBe(
      FALLBACK_ATTACHMENT_FILENAME,
    );
    expect(sanitizeReceivedAttachmentFilename("..")).toBe(FALLBACK_ATTACHMENT_FILENAME);
    expect(sanitizeReceivedAttachmentFilename("")).toBe(FALLBACK_ATTACHMENT_FILENAME);
    expect(sanitizeReceivedAttachmentFilename("a".repeat(MAX_ATTACHMENT_FILENAME_CHARS + 1))).toBe(
      FALLBACK_ATTACHMENT_FILENAME,
    );
  });

  it("builds a safe forced-download header with ASCII and RFC 5987 names", () => {
    const header = attachmentContentDisposition('résumé "draft".pdf');
    expect(header.startsWith("attachment; ")).toBe(true);
    expect(header).toContain('filename="resume _draft_.pdf"');
    expect(header).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%22draft%22.pdf");
    expect(header).not.toContain("\r");
    expect(header).not.toContain("\n");

    const traversal = attachmentContentDisposition("../../etc/passwd");
    expect(traversal).toContain('filename="passwd"');
    expect(traversal).not.toContain("..");
  });

  it("formats human-readable sizes", () => {
    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(1024)).toBe("1 KB");
    expect(formatFileSize(48_213)).toBe("47.1 KB");
  });
});

describe("reader attachment error class", () => {
  it("carries a stable code", () => {
    const error = new ReaderAttachmentError("nope", "too-large");
    expect(error).toMatchObject({ name: "ReaderAttachmentError", code: "too-large" });
  });
});
