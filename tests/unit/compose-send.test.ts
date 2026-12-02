import { randomUUID } from "node:crypto";

import type { ImapFlow } from "imapflow";
import { eq } from "drizzle-orm";
import { simpleParser, type AddressObject } from "mailparser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { drafts, messages } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import { MailSendValidationError, replyHeaders } from "@/lib/mail/send";
import { createAlias } from "@/server/repositories/mail-account-aliases.repository";
import {
  createMailAccount,
  getMailAccount,
  setMailAccountStatus,
} from "@/server/repositories/mail-accounts.repository";
import { createDraft, getDraft, updateDraft } from "@/server/repositories/drafts.repository";
import { getReplySourceMessage } from "@/server/repositories/mail-send.repository";
import {
  buildOutboundMessage,
  generateMessageId,
  type BuildOutboundMessageInput,
} from "@/server/services/mail-send/message";
import { sendGmailRaw } from "@/server/services/mail-send/gmail.provider";
import {
  buildGraphSendPayload,
  sendGraphMessage,
} from "@/server/services/mail-send/graph.provider";
import { sendDraft } from "@/server/services/mail-send/send.service";
import type {
  SmtpTransportConfig,
  SmtpTransportFactory,
} from "@/server/services/mail-send/smtp.provider";
import type { ImapClientFactory } from "@/server/services/mail-sync/imap.provider";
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

function buildInput(overrides: Partial<BuildOutboundMessageInput> = {}): BuildOutboundMessageInput {
  return {
    from: { address: "sender@example.com", name: "MailApp Owner" },
    to: [{ address: "ada@example.com", name: "Ada Lovelace" }],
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

async function parseRaw(raw: Buffer) {
  return simpleParser(raw);
}

function firstAddress(value: AddressObject | AddressObject[] | undefined) {
  const object = Array.isArray(value) ? value[0] : value;
  return object?.value[0];
}

function bodyJson(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
  return JSON.parse(init.body) as Record<string, unknown>;
}

function scriptedFetch(
  status: number,
  payload: unknown = {},
  emptyBody = false,
): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit | undefined }[] } {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    return Promise.resolve(
      new Response(emptyBody ? null : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { fetchImpl, calls };
}

async function seedAccount(
  providerType: "gmail" | "microsoft" | "imap",
  address: string,
  options: { credentials?: Record<string, unknown>; oauthTokens?: Record<string, unknown> } = {},
) {
  const credentials =
    options.credentials ??
    (providerType === "imap"
      ? {
          user: address,
          password: "super-secret",
          imap: { host: "imap.example.com", port: 993, secure: true },
          smtp: { host: "smtp.example.com", port: 465, secure: true },
        }
      : undefined);
  const oauthTokens =
    options.oauthTokens ??
    (providerType === "imap"
      ? undefined
      : {
          accessToken: `access-${address}`,
          refreshToken: "refresh-token",
          expiresAt: "2099-01-01T00:00:00.000Z",
        });

  return createMailAccount(
    {
      providerType,
      address,
      displayName: "MailApp Owner",
      ...(credentials ? { credentials } : {}),
      ...(oauthTokens ? { oauthTokens } : {}),
    },
    database.db,
  );
}

async function seedDraft(
  accountId: string,
  fields: Partial<DraftFields> = {},
  options: { inReplyToMessageId?: string } = {},
) {
  const created = await createDraft(
    {
      accountId,
      kind: options.inReplyToMessageId ? "reply" : "new",
      ...(options.inReplyToMessageId ? { inReplyToMessageId: options.inReplyToMessageId } : {}),
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);

  const updated = await updateDraft(
    created.draft.id,
    {
      ...emptyFields,
      to: [{ address: "ada@example.com", name: "Ada" }],
      subject: "Hello",
      bodyHtml: "<p>Hello</p>",
      bodyText: "Hello",
      ...fields,
      version: created.draft.version,
    },
    database.db,
  );
  if (!updated.ok) throw new Error(`Draft update failed: ${updated.error}`);
  return updated.draft;
}

describe("outbound message builder", () => {
  it("builds RFC 5322 headers, multipart alternatives and an envelope-only Bcc", async () => {
    const message = await buildOutboundMessage(
      buildInput({
        from: { address: "sender@example.com", name: "Tést Sender" },
        to: [{ address: "ada@example.com", name: "Ada Lovelace" }],
        cc: [{ address: "grace@example.com", name: "Grace Hopper" }],
        bcc: [{ address: "hidden@example.com", name: "Hidden Recipient" }],
        subject: "Hello ✓ world",
        bodyHtml: "<p>Hello <strong>HTML</strong></p>",
        bodyText: "Hello text",
      }),
    );

    const parsed = await parseRaw(message.raw);
    expect(firstAddress(parsed.from)).toMatchObject({
      address: "sender@example.com",
      name: "Tést Sender",
    });
    expect(firstAddress(parsed.to)).toMatchObject({
      address: "ada@example.com",
      name: "Ada Lovelace",
    });
    expect(firstAddress(parsed.cc)).toMatchObject({
      address: "grace@example.com",
      name: "Grace Hopper",
    });
    expect(parsed.subject).toBe("Hello ✓ world");
    expect(message.raw.toString("utf8")).toMatch(/^Subject: =\?UTF-8\?Q\?/mu);
    expect(message.raw.toString("utf8")).toMatch(/^From: =\?UTF-8\?Q\?/mu);
    expect(parsed.date?.toISOString()).toBe(now.toISOString());
    expect(parsed.messageId).toBe(message.messageId);
    expect(message.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/u);
    expect(parsed.headers.get("mime-version")).toBe("1.0");

    const rawText = message.raw.toString("utf8");
    expect(parsed.headers.get("bcc")).toBeUndefined();
    expect(parsed.bcc).toBeUndefined();
    expect(rawText).not.toContain("hidden@example.com");
    expect(message.envelope.to).toEqual([
      "ada@example.com",
      "grace@example.com",
      "hidden@example.com",
    ]);

    expect(parsed.text).toContain("Hello text");
    expect(parsed.html).toContain("<strong>HTML</strong>");
    expect(message.raw.toString("utf8")).toContain("Content-Type: multipart/alternative");
  });

  it("generates a unique Message-ID from the sender's domain", async () => {
    const first = await buildOutboundMessage(buildInput());
    const second = await buildOutboundMessage(buildInput());
    expect(first.messageId).not.toBe(second.messageId);
    expect(first.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/u);
    expect(generateMessageId("owner@mail.example.org")).toMatch(
      /^<[0-9a-f-]+@mail\.example\.org>$/u,
    );
  });

  it("sets In-Reply-To and References without duplicating the parent id", async () => {
    const message = await buildOutboundMessage(
      buildInput({
        inReplyTo: "<parent@example.com>",
        references: ["<root@example.com>", "<parent@example.com>", "<root@example.com>"],
      }),
    );

    expect(message.inReplyTo).toBe("<parent@example.com>");
    expect(message.references).toEqual(["<root@example.com>", "<parent@example.com>"]);
    const parsed = await parseRaw(message.raw);
    expect(parsed.inReplyTo).toBe("<parent@example.com>");
    expect(parsed.references).toEqual(["<root@example.com>", "<parent@example.com>"]);

    expect(
      replyHeaders({
        messageIdHeader: "<parent@example.com>",
        referencesHeader: ["<root@example.com>"],
      }),
    ).toEqual({
      inReplyTo: "<parent@example.com>",
      references: ["<root@example.com>", "<parent@example.com>"],
    });
  });

  it("rejects CRLF injection in display names, addresses and the subject", async () => {
    await expect(
      buildOutboundMessage(
        buildInput({
          to: [{ address: "ada@example.com", name: "Ada\r\nBcc: evil@example.com" }],
        }),
      ),
    ).rejects.toBeInstanceOf(MailSendValidationError);

    await expect(
      buildOutboundMessage(
        buildInput({
          to: [{ address: "ada@example.com\r\nBcc: evil@example.com", name: null }],
        }),
      ),
    ).rejects.toBeInstanceOf(MailSendValidationError);

    await expect(
      buildOutboundMessage(buildInput({ subject: "Hello\r\nBcc: evil@example.com" })),
    ).rejects.toBeInstanceOf(MailSendValidationError);

    await expect(
      buildOutboundMessage(buildInput({ subject: "Hello\u0000world" })),
    ).rejects.toBeInstanceOf(MailSendValidationError);

    await expect(
      buildOutboundMessage(buildInput({ to: [{ address: "not-an-address", name: null }] })),
    ).rejects.toBeInstanceOf(MailSendValidationError);
  });

  it("strips scripts, event handlers and unsafe links from the HTML part", async () => {
    const message = await buildOutboundMessage(
      buildInput({
        bodyHtml:
          '<p onclick="alert(1)">Hello<script>alert(2)</script> <a href="javascript:alert(3)">bad</a> <img src="https://example.com/p.png" onerror="alert(4)"></p>',
        bodyText: "",
      }),
    );

    expect(message.html).not.toBeNull();
    const html = message.html ?? "";
    expect(html).not.toMatch(/script|onclick|onerror|javascript:/iu);
    expect(html).toContain("Hello");
    expect(html).toContain('src="https://example.com/p.png"');
    expect(message.text.trim().length).toBeGreaterThan(0);
    expect((await parseRaw(message.raw)).text).toContain("Hello");
  });

  it("keeps a non-empty text part when only HTML is present", async () => {
    const message = await buildOutboundMessage(
      buildInput({ bodyHtml: "<p>Only <em>HTML</em></p>", bodyText: "   " }),
    );
    expect(message.text.trim()).toBe("Only HTML");
    const parsed = await parseRaw(message.raw);
    expect(parsed.text?.trim()).toBe("Only HTML");
    expect(message.raw.toString("utf8")).toContain("Content-Type: multipart/alternative");
  });
});

describe("provider send adapters", () => {
  it("sends Gmail a base64url RFC 5322 raw body", async () => {
    const message = await buildOutboundMessage(buildInput());
    const { fetchImpl, calls } = scriptedFetch(200, { id: "gmail-message-id" });

    await sendGmailRaw("gmail-access-token", message.raw, { fetchImpl });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect(call?.init?.method).toBe("POST");
    expect(call?.init?.headers).toMatchObject({
      authorization: "Bearer gmail-access-token",
      "content-type": "application/json",
    });

    const payload = bodyJson(call?.init);
    expect(payload.raw).toBe(message.raw.toString("base64url"));
    expect(String(payload.raw)).not.toMatch(/[+/=]/u);

    const decoded = await parseRaw(Buffer.from(String(payload.raw), "base64url"));
    expect(decoded.subject).toBe("Hello");
    expect(firstAddress(decoded.to)?.address).toBe("ada@example.com");
  });

  it("builds and sends the Microsoft Graph JSON shape", async () => {
    const message = await buildOutboundMessage(
      buildInput({
        cc: [{ address: "grace@example.com", name: null }],
        bcc: [{ address: "hidden@example.com", name: null }],
        bodyHtml: "<p>Hello <b>HTML</b></p>",
        inReplyTo: "<parent@example.com>",
        references: ["<root@example.com>", "<parent@example.com>"],
      }),
    );

    const payload = buildGraphSendPayload(message);
    expect(payload).toMatchObject({
      saveToSentItems: true,
      message: {
        subject: "Hello",
        body: { contentType: "HTML", content: message.html },
        from: { emailAddress: { address: "sender@example.com", name: "MailApp Owner" } },
        toRecipients: [{ emailAddress: { address: "ada@example.com", name: "Ada Lovelace" } }],
        ccRecipients: [{ emailAddress: { address: "grace@example.com" } }],
        bccRecipients: [{ emailAddress: { address: "hidden@example.com" } }],
        internetMessageHeaders: [
          { name: "In-Reply-To", value: "<parent@example.com>" },
          { name: "References", value: "<root@example.com> <parent@example.com>" },
        ],
      },
    });

    const { fetchImpl, calls } = scriptedFetch(202, {}, true);
    await sendGraphMessage("graph-access-token", message, { fetchImpl });
    expect(calls[0]?.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(calls[0]?.init?.headers).toMatchObject({
      authorization: "Bearer graph-access-token",
      "content-type": "application/json",
    });
    expect(bodyJson(calls[0]?.init)).toMatchObject({
      saveToSentItems: true,
      message: { subject: "Hello" },
    });
  });

  it("uses a plain-text Graph body when a message has no HTML", async () => {
    const message = await buildOutboundMessage(
      buildInput({ bodyHtml: "", bodyText: "Plain text body" }),
    );
    expect(buildGraphSendPayload({ ...message, html: null })).toMatchObject({
      message: { body: { contentType: "Text", content: "Plain text body" } },
    });
  });
});

describe("send draft service", () => {
  it("sends through Gmail, deletes the draft and returns the generated Message-ID", async () => {
    const account = await seedAccount("gmail", "gmail-send@example.com");
    const draft = await seedDraft(account.id, {
      bcc: [{ address: "hidden@example.com", name: null }],
    });
    const { fetchImpl, calls } = scriptedFetch(200, { id: "gmail-id" });

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/u);
    expect(await getDraft(draft.id, database.db)).toBeNull();
    expect(calls).toHaveLength(1);

    const decoded = await parseRaw(Buffer.from(String(bodyJson(calls[0]?.init).raw), "base64url"));
    expect(decoded.headers.get("bcc")).toBeUndefined();
    expect(firstAddress(decoded.to)?.address).toBe("ada@example.com");
  });

  it("retains a newer draft version edited while the send is in flight", async () => {
    const account = await seedAccount("gmail", "gmail-race@example.com");
    const draft = await seedDraft(account.id);
    let edited = false;
    const fetchImpl: typeof fetch = async () => {
      if (!edited) {
        edited = true;
        const result = await updateDraft(
          draft.id,
          {
            ...emptyFields,
            to: draft.to,
            subject: "Newer edit",
            bodyHtml: "<p>Newer edit</p>",
            bodyText: "Newer edit",
            version: draft.version,
          },
          database.db,
        );
        if (!result.ok) throw new Error("Could not edit the draft during send");
      }
      return new Response(JSON.stringify({ id: "gmail-race-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toMatchObject({ ok: true, draftRetained: true });
    const retained = await getDraft(draft.id, database.db);
    expect(retained?.subject).toBe("Newer edit");
    expect(retained?.version).toBe(draft.version + 1);
  });

  it("sends from the selected send-as alias", async () => {
    const account = await seedAccount("gmail", "gmail-alias@example.com");
    const alias = await createAlias(
      account.id,
      { address: "alias@example.com", displayName: "Alias Sender", isDefault: true },
      database.db,
    );
    if (!alias.ok) throw new Error(`Alias seed failed: ${alias.error}`);
    const draft = await seedDraft(account.id, { fromAliasId: alias.alias.id });
    const { fetchImpl, calls } = scriptedFetch(200, { id: "gmail-alias-id" });

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result.ok).toBe(true);
    const decoded = await parseRaw(Buffer.from(String(bodyJson(calls[0]?.init).raw), "base64url"));
    expect(firstAddress(decoded.from)).toMatchObject({
      address: "alias@example.com",
      name: "Alias Sender",
    });
  });

  it("sends through Microsoft Graph and deletes the draft", async () => {
    const account = await seedAccount("microsoft", "graph-send@example.com");
    const draft = await seedDraft(account.id);
    const { fetchImpl, calls } = scriptedFetch(202, {}, true);

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result.ok).toBe(true);
    expect(await getDraft(draft.id, database.db)).toBeNull();
    expect(calls[0]?.url).toBe("https://graph.microsoft.com/v1.0/me/sendMail");
    expect(bodyJson(calls[0]?.init)).toMatchObject({
      saveToSentItems: true,
      message: {
        body: { contentType: "HTML" },
        toRecipients: [{ emailAddress: { address: "ada@example.com" } }],
      },
    });
  });

  it("sends through SMTP for an IMAP account and appends a Sent copy", async () => {
    const account = await seedAccount("imap", "smtp-send@example.com");
    const draft = await seedDraft(account.id, {
      bcc: [{ address: "hidden@example.com", name: null }],
    });

    let config: SmtpTransportConfig | undefined;
    let sent: { envelope: { from: string; to: string[] }; raw: Buffer } | undefined;
    let closed = false;
    const transportFactory: SmtpTransportFactory = (value) => {
      config = value;
      return {
        sendMail(input) {
          sent = input;
          return Promise.resolve();
        },
        close() {
          closed = true;
        },
      };
    };

    const appended: { path: string; raw: Buffer; flags: string[] | undefined }[] = [];
    const imapServers: { host: string; port: number; secure: boolean }[] = [];
    const imapClientFactory: ImapClientFactory = (server) => {
      imapServers.push(server);
      return {
        connect: () => Promise.resolve(),
        list: () =>
          Promise.resolve([
            { path: "INBOX", name: "INBOX", specialUse: "\\Inbox" },
            { path: "Sent", name: "Sent", specialUse: "\\Sent" },
          ]),
        append: (path: string, raw: Buffer, flags?: string[]) => {
          appended.push({ path, raw, flags });
          return Promise.resolve(true);
        },
        logout: () => Promise.resolve(),
      } as unknown as ImapFlow;
    };

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, smtpTransportFactory: transportFactory, imapClientFactory },
    );

    expect(result.ok).toBe(true);
    expect(await getDraft(draft.id, database.db)).toBeNull();
    expect(config).toMatchObject({
      host: "smtp.example.com",
      port: 465,
      secure: true,
      user: "smtp-send@example.com",
    });
    expect(closed).toBe(true);
    expect(sent?.envelope).toEqual({
      from: "smtp-send@example.com",
      to: ["ada@example.com", "hidden@example.com"],
    });
    const parsed = await parseRaw(sent?.raw ?? Buffer.alloc(0));
    expect(parsed.subject).toBe("Hello");
    expect(parsed.headers.get("bcc")).toBeUndefined();

    expect(imapServers[0]).toEqual({ host: "imap.example.com", port: 993, secure: true });
    expect(appended).toHaveLength(1);
    expect(appended[0]?.path).toBe("Sent");
    expect(appended[0]?.flags).toEqual(["\\Seen"]);
    expect(appended[0]?.raw).toEqual(sent?.raw);
  });

  it("uses the parent message headers for a reply", async () => {
    const account = await seedAccount("imap", "reply-send@example.com");
    const parentRows = await database.db
      .insert(messages)
      .values({
        accountId: account.id,
        providerMessageId: "parent-provider-id",
        messageIdHeader: "<parent@example.com>",
        referencesHeader: ["<root@example.com>"],
        fromAddress: "sender@example.com",
        fromName: "Parent Sender",
        subject: "Parent subject",
        receivedAt: now,
      })
      .returning({ id: messages.id });
    const parentId = parentRows[0]?.id;
    if (!parentId) throw new Error("Parent message was not created");

    const replySource = await getReplySourceMessage(parentId, database.db);
    expect(replySource).toMatchObject({
      messageIdHeader: "<parent@example.com>",
      referencesHeader: ["<root@example.com>"],
      subject: "Parent subject",
      fromAddress: "sender@example.com",
    });

    const draft = await seedDraft(account.id, {}, { inReplyToMessageId: parentId });
    let sent: Buffer | undefined;
    const transportFactory: SmtpTransportFactory = () => ({
      sendMail(input) {
        sent = input.raw;
        return Promise.resolve();
      },
      close() {},
    });

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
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
    const parsed = await parseRaw(sent ?? Buffer.alloc(0));
    expect(parsed.inReplyTo).toBe("<parent@example.com>");
    expect(parsed.references).toEqual(["<root@example.com>", "<parent@example.com>"]);
  });

  it("keeps the draft and marks the account needs_reauth when Gmail rejects auth", async () => {
    const account = await seedAccount("gmail", "gmail-auth-fail@example.com");
    const draft = await seedDraft(account.id);
    const { fetchImpl } = scriptedFetch(401, { error: "invalid_token" });

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "provider-auth", status: 502 });
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
    expect((await getMailAccount(account.id, database.db))?.status).toBe("needs_reauth");
  });

  it("preserves the draft when the provider rejects a message", async () => {
    const account = await seedAccount("gmail", "gmail-reject@example.com");
    const draft = await seedDraft(account.id);
    const { fetchImpl } = scriptedFetch(400, { error: "invalid_recipient" });

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "provider-rejected", status: 422 });
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
    expect((await getMailAccount(account.id, database.db))?.status).toBe("active");
  });

  it("rejects a stale draft version before contacting the provider", async () => {
    const account = await seedAccount("gmail", "gmail-stale@example.com");
    const draft = await seedDraft(account.id);
    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const result = await sendDraft(
      draft.id,
      { version: draft.version - 1, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "conflict", status: 409 });
    expect(called).toBe(false);
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
  });

  it("rejects a draft with no recipients", async () => {
    const account = await seedAccount("gmail", "gmail-no-recipient@example.com");
    const draft = await seedDraft(account.id, { to: [], cc: [], bcc: [] });

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now },
    );

    expect(result).toEqual({ ok: false, error: "recipients-required", status: 422 });
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
  });

  it("rejects a needs_reauth account without attempting delivery", async () => {
    const account = await seedAccount("gmail", "gmail-needs-reauth@example.com");
    await setMailAccountStatus(account.id, "needs_reauth", database.db);
    const draft = await seedDraft(account.id);
    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "account-needs-reauth", status: 409 });
    expect(called).toBe(false);
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
  });

  it("rejects a disconnected account without attempting delivery", async () => {
    const account = await seedAccount("gmail", "gmail-disconnected@example.com");
    await setMailAccountStatus(account.id, "disconnected", database.db);
    const draft = await seedDraft(account.id);
    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "account-unavailable", status: 409 });
    expect(called).toBe(false);
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
  });

  it("fails clearly when an IMAP account has no SMTP server", async () => {
    const account = await seedAccount("imap", "imap-no-smtp@example.com", {
      credentials: {
        user: "imap-no-smtp@example.com",
        password: "super-secret",
        imap: { host: "imap.example.com", port: 993, secure: true },
      },
    });
    const draft = await seedDraft(account.id);
    let called = false;
    const transportFactory: SmtpTransportFactory = () => {
      called = true;
      return { sendMail: () => Promise.resolve(), close: () => undefined };
    };

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now, smtpTransportFactory: transportFactory },
    );

    expect(result).toEqual({ ok: false, error: "smtp-not-configured", status: 422 });
    expect(called).toBe(false);
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
  });

  it("fails clearly when SMTP credentials are missing", async () => {
    const account = await seedAccount("imap", "imap-no-password@example.com", {
      credentials: {
        user: "imap-no-password@example.com",
        imap: { host: "imap.example.com", port: 993, secure: true },
        smtp: { host: "smtp.example.com", port: 465, secure: true },
      },
    });
    const draft = await seedDraft(account.id);

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now },
    );

    expect(result).toEqual({ ok: false, error: "smtp-credentials-missing", status: 422 });
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
  });

  it("rejects a draft whose stored address became malformed", async () => {
    const account = await seedAccount("gmail", "gmail-malformed@example.com");
    const draft = await seedDraft(account.id);
    await database.db
      .update(drafts)
      .set({ toAddresses: [{ address: "ada@example.com\r\nBcc: evil@example.com", name: null }] })
      .where(eq(drafts.id, draft.id));

    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now },
    );

    expect(result).toEqual({ ok: false, error: "invalid", status: 422 });
    const rows = await database.db.select().from(drafts).where(eq(drafts.id, draft.id));
    expect(rows).toHaveLength(1);
  });

  it("keeps failures safe: only a stable error code and HTTP status", async () => {
    const account = await seedAccount("gmail", "gmail-safe-error@example.com");
    const draft = await seedDraft(account.id, {
      subject: "Hello\r\nBcc: evil@example.com",
    });
    const result = await sendDraft(
      draft.id,
      { version: draft.version, idempotencyKey: randomUUID() },
      { db: database.db, now },
    );

    expect(result).toEqual({ ok: false, error: "invalid", status: 422 });
    expect(JSON.stringify(result)).not.toContain("@");
    expect(await getDraft(draft.id, database.db)).not.toBeNull();
  });
});
