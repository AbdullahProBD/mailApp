import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { draftAttachments } from "@/lib/db/schema";
import { setDatabaseForTesting } from "@/lib/db/client";
import {
  MAX_GRAPH_JSON_BYTES,
  buildGraphSendPayload,
} from "@/server/services/mail-send/graph.provider";
import { MailSendValidationError } from "@/lib/mail/send";
import type { DraftFields } from "@/lib/mail/compose";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { addDraftAttachment } from "@/server/repositories/draft-attachments.repository";
import {
  createDraftWithFields,
  getDraft,
  updateDraft,
} from "@/server/repositories/drafts.repository";
import {
  buildOutboundMessage,
  type BuildOutboundMessageInput,
} from "@/server/services/mail-send/message";
import { sendDraft } from "@/server/services/mail-send/send.service";
import type { SmtpTransportFactory } from "@/server/services/mail-send/smtp.provider";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-10T12:00:00Z");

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
  setDatabaseForTesting(database.db);
});

afterAll(async () => {
  setDatabaseForTesting(null);
  await database.close();
});

async function seedAccount(
  providerType: "gmail" | "microsoft" | "imap",
  address: string,
): Promise<string> {
  const account = await createMailAccount(
    {
      providerType,
      address,
      displayName: "MailApp Owner",
      ...(providerType === "imap"
        ? {
            credentials: {
              user: address,
              password: "super-secret",
              imap: { host: "imap.example.com", port: 993, secure: true },
              smtp: { host: "smtp.example.com", port: 465, secure: true },
            },
          }
        : {
            oauthTokens: {
              accessToken: `access-${address}`,
              refreshToken: "refresh-token",
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          }),
    },
    database.db,
  );
  return account.id;
}

async function seedDraft(accountId: string): Promise<string> {
  const created = await createDraftWithFields(
    {
      accountId,
      kind: "new",
      ...emptyFields,
      to: [{ address: "ada@example.com", name: "Ada" }],
      subject: "Hello",
      bodyHtml: "<p>Hello</p>",
      bodyText: "Hello",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

async function addAttachment(draftId: string, filename = "notes.txt", content = "attachment ✓") {
  const result = await addDraftAttachment(
    {
      draftId,
      filename,
      mimeType: "text/plain",
      content: Buffer.from(content, "utf8"),
    },
    database.db,
  );
  if (!result.ok) throw new Error(`Attachment seed failed: ${result.error}`);
  return result.attachment;
}

async function attachmentCount(draftId: string): Promise<number> {
  return (
    await database.db.select().from(draftAttachments).where(eq(draftAttachments.draftId, draftId))
  ).length;
}

function scriptedFetch(
  status: number,
  payload: unknown = {},
  emptyBody = false,
): { fetchImpl: typeof fetch; bodies: string[] } {
  const bodies: string[] = [];
  const fetchImpl: typeof fetch = (_input, init) => {
    bodies.push(typeof init?.body === "string" ? init.body : "");
    return Promise.resolve(
      new Response(emptyBody ? null : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { fetchImpl, bodies };
}

function buildInput(overrides: Partial<BuildOutboundMessageInput> = {}): BuildOutboundMessageInput {
  return {
    from: { address: "sender@example.com", name: "MailApp Owner" },
    to: [{ address: "ada@example.com", name: "Ada" }],
    cc: [],
    bcc: [],
    subject: "Hello",
    bodyHtml: "<p>Hello</p>",
    bodyText: "Hello",
    inReplyTo: null,
    references: [],
    now,
    ...overrides,
  };
}

describe("draft attachment delivery", () => {
  it("adds attachments to the Gmail raw MIME and deletes them with the draft", async () => {
    const accountId = await seedAccount("gmail", "gmail-attach@example.com");
    const draftId = await seedDraft(accountId);
    await addAttachment(draftId);
    const { fetchImpl, bodies } = scriptedFetch(200, { id: "gmail-id" });

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result.ok).toBe(true);
    expect(bodies).toHaveLength(1);
    const parsed = await simpleParser(
      Buffer.from(String((JSON.parse(bodies[0] ?? "{}") as { raw?: string }).raw), "base64url"),
    );
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      filename: "notes.txt",
      contentType: "text/plain",
    });
    expect(parsed.attachments[0]?.content.toString("utf8")).toBe("attachment ✓");
    expect(await getDraft(draftId, database.db)).toBeNull();
    expect(await attachmentCount(draftId)).toBe(0);
  });

  it("adds attachments to the SMTP message", async () => {
    const accountId = await seedAccount("imap", "smtp-attach@example.com");
    const draftId = await seedDraft(accountId);
    await addAttachment(draftId, "report.txt", "smtp payload");

    let sent: Buffer | undefined;
    const transportFactory: SmtpTransportFactory = () => ({
      sendMail(input) {
        sent = input.raw;
        return Promise.resolve();
      },
      close() {},
    });

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      {
        db: database.db,
        now,
        smtpTransportFactory: transportFactory,
        imapClientFactory: () => {
          throw new Error("Sent append is not part of this test");
        },
      },
    );

    expect(result.ok).toBe(true);
    const parsed = await simpleParser(sent ?? Buffer.alloc(0));
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe("report.txt");
    expect(parsed.attachments[0]?.content.toString("utf8")).toBe("smtp payload");
    expect(await getDraft(draftId, database.db)).toBeNull();
  });

  it("maps attachments to the Microsoft Graph JSON payload", async () => {
    const accountId = await seedAccount("microsoft", "graph-attach@example.com");
    const draftId = await seedDraft(accountId);
    await addAttachment(draftId, "graph.txt", "graph payload");
    const { fetchImpl, bodies } = scriptedFetch(202, {}, true);

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result.ok).toBe(true);
    const payload = JSON.parse(bodies[0] ?? "{}") as {
      message?: { attachments?: Record<string, unknown>[] };
    };
    expect(payload.message?.attachments).toEqual([
      {
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: "graph.txt",
        contentType: "text/plain",
        contentBytes: Buffer.from("graph payload").toString("base64"),
      },
    ]);
    expect(await getDraft(draftId, database.db)).toBeNull();
  });

  it("measures the Graph payload in UTF-8 bytes, not UTF-16 code units", async () => {
    // ~3.07M ASCII base64 characters plus 60k two-byte characters: the JSON
    // string is under 3 MiB in UTF-16 code units but over it in UTF-8 bytes.
    const message = await buildOutboundMessage(
      buildInput({
        bodyHtml: `<p>${"é".repeat(60_000)}</p>`,
        bodyText: "body",
        attachments: [
          {
            filename: "bytes.bin",
            mimeType: "application/octet-stream",
            content: Buffer.alloc(2_300_000, 65),
          },
        ],
      }),
    );

    expect(() => buildGraphSendPayload(message)).toThrow(MailSendValidationError);
  });

  it("rejects a Graph payload that would exceed the JSON request limit", async () => {
    const message = await buildOutboundMessage(
      buildInput({
        attachments: [
          {
            filename: "huge.bin",
            mimeType: "application/octet-stream",
            content: Buffer.alloc(MAX_GRAPH_JSON_BYTES, 7),
          },
        ],
      }),
    );

    expect(() => buildGraphSendPayload(message)).toThrow(MailSendValidationError);
  });

  it("fails safely when stored ciphertext cannot be decrypted and keeps the draft", async () => {
    const accountId = await seedAccount("gmail", "gmail-tamper@example.com");
    const draftId = await seedDraft(accountId);
    const attachment = await addAttachment(draftId);
    await database.db
      .update(draftAttachments)
      .set({ contentEncrypted: "aesgcm.v1.not-valid.not-valid" })
      .where(eq(draftAttachments.id, attachment.id));

    const { fetchImpl, bodies } = scriptedFetch(200, { id: "unexpected" });
    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "invalid", status: 422 });
    expect(bodies).toHaveLength(0);
    expect(await getDraft(draftId, database.db)).not.toBeNull();
    expect(await attachmentCount(draftId)).toBe(1);
  });

  it("keeps attachments when a newer draft version is retained", async () => {
    const accountId = await seedAccount("gmail", "gmail-retain@example.com");
    const draftId = await seedDraft(accountId);
    await addAttachment(draftId);

    let edited = false;
    const fetchImpl: typeof fetch = async () => {
      if (!edited) {
        edited = true;
        const result = await updateDraft(
          draftId,
          {
            ...emptyFields,
            to: [{ address: "ada@example.com", name: "Ada" }],
            subject: "Newer edit",
            bodyHtml: "<p>Newer edit</p>",
            bodyText: "Newer edit",
            version: 1,
          },
          database.db,
        );
        if (!result.ok) throw new Error("Could not edit the draft during send");
      }
      return new Response(JSON.stringify({ id: "gmail-retain-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toMatchObject({ ok: true, draftRetained: true });
    const retained = await getDraft(draftId, database.db);
    expect(retained?.subject).toBe("Newer edit");
    expect(retained?.attachments).toHaveLength(1);
    expect(await attachmentCount(draftId)).toBe(1);
  });
});
