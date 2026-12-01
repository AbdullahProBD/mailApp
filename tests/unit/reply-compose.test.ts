import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { messages } from "@/lib/db/schema";
import { MAX_DRAFT_BODY_CHARS, MAX_DRAFT_SUBJECT_CHARS } from "@/lib/mail/compose";
import { buildReplyQuote, replySubject, deriveReplyRecipients } from "@/lib/mail/reply";
import { SyncProviderError, type MailSyncProvider } from "@/lib/mail/sync";
import { createAlias } from "@/server/repositories/mail-account-aliases.repository";
import {
  createMailAccount,
  setMailAccountStatus,
} from "@/server/repositories/mail-accounts.repository";
import {
  claimOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import { getMessageBody, upsertMessageBody } from "@/server/repositories/message-bodies.repository";
import { createReplyDraft } from "@/server/services/mail-reply.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-10T12:00:00Z");

beforeAll(async () => {
  database = await createTestDatabase();
  const owner = await claimOwnerProfile({ email: "owner@example.com" }, database.db);
  await updateOwnerProfile(
    owner.id,
    { timezone: "Asia/Karachi", locale: "en-GB", hourCycle: 24 },
    database.db,
  );
});

afterAll(async () => {
  await database.close();
});

interface SeedMessageOptions {
  fromAddress: string;
  fromName?: string | null;
  to?: { address: string; name: string | null }[];
  cc?: { address: string; name: string | null }[];
  subject?: string | null;
  receivedAt?: Date;
}

async function seedAccount(address: string, displayName = "Owner Mailbox"): Promise<string> {
  const account = await createMailAccount(
    { providerType: "imap", address, displayName },
    database.db,
  );
  return account.id;
}

async function seedMessage(accountId: string, options: SeedMessageOptions): Promise<string> {
  const rows = await database.db
    .insert(messages)
    .values({
      accountId,
      providerMessageId: `provider-${randomUUID()}`,
      messageIdHeader: `<${randomUUID()}@example.com>`,
      fromAddress: options.fromAddress,
      fromName: options.fromName ?? null,
      toAddresses: options.to ?? [],
      ccAddresses: options.cc ?? [],
      subject: options.subject ?? "Original subject",
      receivedAt: options.receivedAt ?? now,
    })
    .returning({ id: messages.id });
  const id = rows[0]?.id;
  if (!id) throw new Error("Message insert did not return a row");
  return id;
}

function scriptedProvider(
  body: { html: string | null; text: string | null },
  counter: { calls: number },
  failure?: Error,
): MailSyncProvider {
  return {
    providerId: "test",
    sync() {
      return Promise.reject(new Error("sync is not used in reply tests"));
    },
    fetchBody() {
      counter.calls += 1;
      return failure ? Promise.reject(failure) : Promise.resolve(body);
    },
  };
}

describe("reply subject", () => {
  it("adds Re: once across case and whitespace variants", () => {
    expect(replySubject("Hello")).toBe("Re: Hello");
    expect(replySubject("  Hello  ")).toBe("Re: Hello");
    expect(replySubject("Re: Hello")).toBe("Re: Hello");
    expect(replySubject("re:Hello")).toBe("re:Hello");
    expect(replySubject(" RE :\tHello ")).toBe("RE : Hello");
    expect(replySubject("Re: Re: Hello")).toBe("Re: Re: Hello");
    expect(replySubject("")).toBe("Re:");
    expect(replySubject(null)).toBe("Re:");
  });

  it("strips header control characters and caps the subject", () => {
    expect(replySubject("Line\nbreak")).toBe("Re: Line break");
    const long = replySubject("x".repeat(2_000));
    expect(long.length).toBe(MAX_DRAFT_SUBJECT_CHARS);
    expect(long.startsWith("Re: ")).toBe(true);
    expect(replySubject(`Re: ${"x".repeat(2_000)}`)).toHaveLength(MAX_DRAFT_SUBJECT_CHARS);
  });
});

describe("reply recipient derivation", () => {
  const base = {
    accountAddress: "owner@example.com",
    aliases: [{ address: "alias@example.com", displayName: "Alias" }],
    ownerEmail: "profile@example.com",
    to: [] as { address: string; name: string | null }[],
    cc: [] as { address: string; name: string | null }[],
  };

  it("targets the original sender for a normal reply", () => {
    const result = deriveReplyRecipients({
      ...base,
      mode: "reply",
      from: { address: "Ada@Example.com", name: "Ada" },
    });
    expect(result).toEqual({
      to: [{ address: "ada@example.com", name: "Ada" }],
      cc: [],
    });
  });

  it("targets the original To when the owner sent the message", () => {
    const result = deriveReplyRecipients({
      ...base,
      mode: "reply",
      from: { address: "Owner@Example.com", name: "Owner" },
      to: [
        { address: "alias@example.com", name: null },
        { address: "profile@example.com", name: null },
        { address: "grace@example.com", name: "Grace" },
        { address: "second@example.com", name: "Second" },
      ],
    });
    expect(result.to).toEqual([{ address: "grace@example.com", name: "Grace" }]);
  });

  it("keeps the To/Cc split and removes owners and duplicates case-insensitively", () => {
    const result = deriveReplyRecipients({
      ...base,
      mode: "reply-all",
      from: { address: "ada@example.com", name: "Ada" },
      to: [
        { address: "OWNER@example.com", name: null },
        { address: "Alias@Example.com", name: null },
        { address: "Profile@Example.com", name: null },
        { address: "grace@example.com", name: "Grace" },
        { address: "ADA@example.com", name: "Duplicate Ada" },
        { address: "other-to@example.com", name: null },
      ],
      cc: [
        { address: "owner@example.com", name: null },
        { address: "alias@example.com", name: null },
        { address: "Grace@Example.com", name: "Duplicate Grace" },
        { address: "other-cc@example.com", name: null },
        { address: "ada@example.com", name: null },
      ],
    });
    expect(result.to.map((recipient) => recipient.address)).toEqual([
      "ada@example.com",
      "grace@example.com",
      "other-to@example.com",
    ]);
    expect(result.cc.map((recipient) => recipient.address)).toEqual(["other-cc@example.com"]);
  });

  it("returns no recipient when every address belongs to the owner", () => {
    const result = deriveReplyRecipients({
      ...base,
      mode: "reply",
      from: { address: "owner@example.com", name: null },
      to: [
        { address: "alias@example.com", name: null },
        { address: "profile@example.com", name: null },
      ],
    });
    expect(result).toEqual({ to: [], cc: [] });
  });
});

describe("reply quote", () => {
  const quoteInput = {
    sender: { address: "ada@example.com", name: "Ada Lovelace" },
    subject: "Original subject",
    receivedAt: new Date("2026-03-10T09:30:00Z"),
    timeZone: "Asia/Karachi",
    locale: "en-GB",
    hourCycle: 24 as const,
    html: "<p>Hello</p>",
    text: "Hello",
  };

  it("prefixes the cursor paragraph and uses the owner's zone", () => {
    const quote = buildReplyQuote(quoteInput);
    expect(quote.bodyHtml).toMatch(/^<p><\/p><blockquote>/u);
    expect(quote.bodyHtml).toContain("On 10 Mar 2026 at 14:30");
    expect(quote.bodyHtml).toContain("Ada Lovelace &lt;ada@example.com&gt; wrote:");
    expect(quote.bodyText).toContain(
      "On 10 Mar 2026 at 14:30, Ada Lovelace <ada@example.com> wrote:",
    );
    expect(quote.bodyText).toContain("> Hello");
  });

  it("sanitises HTML and escapes sender names", () => {
    const quote = buildReplyQuote({
      ...quoteInput,
      sender: { address: "eve@example.com", name: "Eve <script>alert(1)</script>" },
      html: '<p onclick="steal()">Hello<script>alert(1)</script></p><img src="x" onerror="steal()">',
      text: null,
    });
    expect(quote.bodyHtml).not.toContain("<script");
    expect(quote.bodyHtml).not.toContain("onclick");
    expect(quote.bodyHtml).not.toContain("onerror");
    expect(quote.bodyHtml).toContain("Hello");
    expect(quote.bodyHtml).toContain("&lt;script&gt;");
  });

  it("escapes text-only bodies and preserves line breaks", () => {
    const quote = buildReplyQuote({
      ...quoteInput,
      html: null,
      text: "<b>One</b>\nTwo & three",
    });
    expect(quote.bodyHtml).toContain("&lt;b&gt;One&lt;/b&gt;<br>Two &amp; three");
    expect(quote.bodyText).toContain("> <b>One</b>");
    expect(quote.bodyText).toContain("> Two & three");
  });

  it("falls back to a header-only quote when neither body exists", () => {
    const quote = buildReplyQuote({ ...quoteInput, html: null, text: null });
    expect(quote.bodyHtml).toMatch(/^<p><\/p><blockquote>.*wrote:<\/p><\/blockquote>$/u);
    expect(quote.bodyHtml).not.toContain("undefined");
    expect(quote.bodyText).toContain("wrote:");
    expect(quote.bodyText).toContain("Subject: Original subject");
  });

  it("falls back to UTC and a safe locale when preferences are invalid", () => {
    const quote = buildReplyQuote({
      ...quoteInput,
      receivedAt: new Date("2026-03-10T09:30:00Z"),
      timeZone: "Not/AZone",
      locale: "not a locale",
    });
    expect(quote.bodyHtml).toContain("On 10 Mar 2026 at 09:30");
    expect(quote.bodyText).toContain("On 10 Mar 2026 at 09:30");
  });

  it("truncates oversized bodies on a safe boundary", () => {
    const html = `<p>${"x".repeat(MAX_DRAFT_BODY_CHARS + 50_000)}</p>`;
    const quote = buildReplyQuote({
      ...quoteInput,
      html,
      text: "x".repeat(MAX_DRAFT_BODY_CHARS + 10),
    });
    expect(quote.bodyHtml.length).toBeLessThanOrEqual(MAX_DRAFT_BODY_CHARS);
    expect(quote.bodyHtml.startsWith("<p></p><blockquote>")).toBe(true);
    expect(quote.bodyHtml.endsWith("</blockquote>")).toBe(true);
    expect(quote.bodyText.length).toBeLessThanOrEqual(MAX_DRAFT_BODY_CHARS);
  });
});

describe("reply draft service", () => {
  it("creates a populated reply draft with kind, parent, version 1 and quote", async () => {
    const accountId = await seedAccount("mailbox@example.com");
    await createAlias(
      accountId,
      { address: "alias@example.com", displayName: "Alias", isDefault: false },
      database.db,
    );
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada Lovelace",
      to: [
        { address: "mailbox@example.com", name: null },
        { address: "alias@example.com", name: null },
      ],
      subject: "Original subject",
    });
    const counter = { calls: 0 };

    const result = await createReplyDraft(
      messageId,
      { mode: "reply" },
      {
        db: database.db,
        now,
        provider: scriptedProvider(
          { html: "<p>Hello from Ada</p>", text: "Hello from Ada" },
          counter,
        ),
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const draft = result.draft;
    expect(draft.accountId).toBe(accountId);
    expect(draft.kind).toBe("reply");
    expect(draft.inReplyToMessageId).toBe(messageId);
    expect(draft.fromAliasId).toBeNull();
    expect(draft.version).toBe(1);
    expect(draft.to).toEqual([{ address: "ada@example.com", name: "Ada Lovelace" }]);
    expect(draft.cc).toEqual([]);
    expect(draft.bcc).toEqual([]);
    expect(draft.subject).toBe("Re: Original subject");
    expect(draft.bodyHtml).toContain("On 10 Mar 2026 at 17:00");
    expect(draft.bodyHtml).toContain("Hello from Ada");
    expect(draft.bodyText).toContain("> Hello from Ada");
    expect(counter.calls).toBe(1);
  });

  it("targets the original To when an alias sent the message", async () => {
    const accountId = await seedAccount("alias-target@example.com");
    await createAlias(
      accountId,
      { address: "alias@example.com", displayName: "Alias", isDefault: true },
      database.db,
    );
    const messageId = await seedMessage(accountId, {
      fromAddress: "alias@example.com",
      fromName: "Owner Alias",
      to: [
        { address: "alias-target@example.com", name: null },
        { address: "grace@example.com", name: "Grace Hopper" },
      ],
    });
    const counter = { calls: 0 };

    const result = await createReplyDraft(
      messageId,
      { mode: "reply" },
      {
        db: database.db,
        now,
        provider: scriptedProvider({ html: null, text: "Hi" }, counter),
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.to).toEqual([{ address: "grace@example.com", name: "Grace Hopper" }]);
  });

  it("uses the encrypted body cache without calling the provider", async () => {
    const accountId = await seedAccount("cache@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      to: [{ address: "cache@example.com", name: null }],
    });
    await upsertMessageBody(
      { messageId, bodyHtml: "<p>Cached body</p>", bodyText: "Cached body" },
      database.db,
    );
    const counter = { calls: 0 };
    const provider = scriptedProvider(
      { html: "<p>Never fetched</p>", text: "Never fetched" },
      counter,
    );

    const result = await createReplyDraft(
      messageId,
      { mode: "reply" },
      { db: database.db, now: new Date(), provider },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(counter.calls).toBe(0);
    expect(result.draft.bodyHtml).toContain("Cached body");
    expect(result.draft.bodyHtml).not.toContain("Never fetched");
  });

  it("fetches and caches a body once on a cache miss", async () => {
    const accountId = await seedAccount("fetch@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      to: [{ address: "fetch@example.com", name: null }],
    });
    const counter = { calls: 0 };
    const provider = scriptedProvider({ html: "<p>Fetched body</p>", text: "Fetched" }, counter);

    const first = await createReplyDraft(
      messageId,
      { mode: "reply" },
      { db: database.db, now: new Date(), provider },
    );
    const second = await createReplyDraft(
      messageId,
      { mode: "reply-all" },
      { db: database.db, now: new Date(), provider },
    );

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(counter.calls).toBe(1);
    const cached = await getMessageBody(messageId, new Date(), database.db);
    expect(cached?.bodyHtml).toContain("Fetched body");
  });

  it("still creates a header-only draft when the message has no body", async () => {
    const accountId = await seedAccount("header@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      to: [{ address: "header@example.com", name: null }],
    });
    const counter = { calls: 0 };

    const result = await createReplyDraft(
      messageId,
      { mode: "reply" },
      {
        db: database.db,
        now,
        provider: scriptedProvider({ html: null, text: null }, counter),
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.bodyHtml).toContain("<blockquote>");
    expect(result.draft.bodyHtml).toContain("wrote:");
    expect(result.draft.bodyText).toContain("wrote:");
  });

  it("fails safely for unknown ids, disconnected accounts and missing recipients", async () => {
    const unknown = await createReplyDraft(randomUUID(), { mode: "reply" }, { db: database.db });
    expect(unknown).toEqual({ ok: false, error: "not-found", status: 404 });

    const accountId = await seedAccount("offline@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      to: [{ address: "offline@example.com", name: null }],
    });
    await setMailAccountStatus(accountId, "disconnected", database.db);
    const disconnected = await createReplyDraft(
      messageId,
      { mode: "reply" },
      { db: database.db, now },
    );
    expect(disconnected).toEqual({ ok: false, error: "account-unavailable", status: 409 });

    const ownId = await seedAccount("self@example.com");
    const ownMessageId = await seedMessage(ownId, {
      fromAddress: "self@example.com",
      fromName: "Owner",
      to: [{ address: "self@example.com", name: null }],
    });
    const noRecipient = await createReplyDraft(
      ownMessageId,
      { mode: "reply" },
      { db: database.db, now },
    );
    expect(noRecipient).toEqual({ ok: false, error: "invalid", status: 422 });
  });

  it("degrades to a header-only quote when the provider body cannot be loaded", async () => {
    const accountId = await seedAccount("provider-error@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      to: [{ address: "provider-error@example.com", name: null }],
    });

    const unavailable = await createReplyDraft(
      messageId,
      { mode: "reply" },
      {
        db: database.db,
        now,
        provider: scriptedProvider(
          { html: null, text: null },
          { calls: 0 },
          new Error("provider secret token leaked"),
        ),
      },
    );
    expect(unavailable.ok).toBe(true);
    if (!unavailable.ok) return;
    expect(unavailable.draft.bodyHtml).toContain("<blockquote>");
    expect(unavailable.draft.bodyHtml).toContain("wrote:");
    expect(JSON.stringify(unavailable)).not.toContain("provider secret");

    const auth = await createReplyDraft(
      messageId,
      { mode: "reply" },
      {
        db: database.db,
        now,
        provider: scriptedProvider(
          { html: null, text: null },
          { calls: 0 },
          new SyncProviderError("Reconnect this account.", "auth"),
        ),
      },
    );
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    expect(auth.draft.bodyHtml).toContain("wrote:");
    expect(auth.draft.bodyHtml).not.toContain("Reconnect this account.");
  });

  it("reports an unsupported provider as a header-only reply, not a failure", async () => {
    const accountId = await seedAccount("unsupported@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      to: [{ address: "unsupported@example.com", name: null }],
    });
    const provider: MailSyncProvider = {
      providerId: "headers-only",
      sync() {
        return Promise.reject(new Error("sync is not used in reply tests"));
      },
    };

    const result = await createReplyDraft(
      messageId,
      { mode: "reply" },
      { db: database.db, now, provider },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.bodyHtml).toContain("<blockquote>");
    expect(result.draft.bodyHtml).toContain("wrote:");
  });
});
