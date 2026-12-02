import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { messages } from "@/lib/db/schema";
import { MAX_DRAFT_BODY_CHARS, MAX_DRAFT_SUBJECT_CHARS } from "@/lib/mail/compose";
import { buildForwardQuote, forwardSubject } from "@/lib/mail/forward";
import type { MailSyncProvider } from "@/lib/mail/sync";
import {
  createMailAccount,
  setMailAccountStatus,
} from "@/server/repositories/mail-accounts.repository";
import {
  claimOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import { getMessageBody, upsertMessageBody } from "@/server/repositories/message-bodies.repository";
import { createForwardDraft } from "@/server/services/mail-forward.service";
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
}

async function seedAccount(address: string): Promise<string> {
  const account = await createMailAccount(
    { providerType: "imap", address, displayName: "Owner Mailbox" },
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
      receivedAt: now,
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
      return Promise.reject(new Error("sync is not used in forward tests"));
    },
    fetchBody() {
      counter.calls += 1;
      return failure ? Promise.reject(failure) : Promise.resolve(body);
    },
  };
}

describe("forward subject", () => {
  it("adds Fwd: once and keeps an existing Fw/Fwd prefix", () => {
    expect(forwardSubject("Hello")).toBe("Fwd: Hello");
    expect(forwardSubject("  Hello  ")).toBe("Fwd: Hello");
    expect(forwardSubject("Fwd: Hello")).toBe("Fwd: Hello");
    expect(forwardSubject("Fw: Hello")).toBe("Fw: Hello");
    expect(forwardSubject("FWD:Hello")).toBe("FWD:Hello");
    expect(forwardSubject("Fwd: Fwd: Hello")).toBe("Fwd: Fwd: Hello");
    expect(forwardSubject("")).toBe("Fwd:");
    expect(forwardSubject(null)).toBe("Fwd:");
  });

  it("strips header control characters and caps the subject", () => {
    expect(forwardSubject("Line\nbreak")).toBe("Fwd: Line break");
    const long = forwardSubject("x".repeat(2_000));
    expect(long).toHaveLength(MAX_DRAFT_SUBJECT_CHARS);
    expect(long.startsWith("Fwd: ")).toBe(true);
  });
});

describe("forward quote", () => {
  const quoteInput = {
    from: { address: "ada@example.com", name: "Ada Lovelace" },
    to: [
      { address: "owner@example.com", name: null },
      { address: "grace@example.com", name: "Grace" },
    ],
    cc: [{ address: "cc@example.com", name: null }],
    subject: "Original subject",
    receivedAt: new Date("2026-03-10T09:30:00Z"),
    timeZone: "Asia/Karachi",
    locale: "en-GB",
    hourCycle: 24 as const,
    html: "<p>Hello</p>",
    text: "Hello",
  };

  it("prefixes an empty cursor paragraph and lists the forwarded headers", () => {
    const quote = buildForwardQuote(quoteInput);
    expect(quote.bodyHtml).toMatch(/^<p><\/p><p>---------- Forwarded message ----------<\/p>/u);
    expect(quote.bodyHtml).toContain("From: Ada Lovelace &lt;ada@example.com&gt;");
    expect(quote.bodyHtml).toContain("Date: 10 Mar 2026 at 14:30");
    expect(quote.bodyHtml).toContain("Subject: Original subject");
    expect(quote.bodyHtml).toContain("To: owner@example.com, Grace &lt;grace@example.com&gt;");
    expect(quote.bodyHtml).toContain("Cc: cc@example.com");
    expect(quote.bodyHtml).toContain("Hello");
    expect(quote.bodyText).toContain("---------- Forwarded message ----------");
    expect(quote.bodyText).toContain("From: Ada Lovelace <ada@example.com>");
    expect(quote.bodyText).toContain("Date: 10 Mar 2026 at 14:30");
    expect(quote.bodyText).toContain("To: owner@example.com, Grace <grace@example.com>");
    expect(quote.bodyText).toContain("Hello");
    expect(quote.bodyText).not.toContain("> Hello");
  });

  it("sanitises HTML and escapes header values", () => {
    const quote = buildForwardQuote({
      ...quoteInput,
      from: { address: "eve@example.com", name: "Eve <script>alert(1)</script>" },
      subject: "Hi <b>there</b>",
      html: '<p onclick="steal()">Hello<script>alert(1)</script></p><img src="x" onerror="steal()">',
      text: null,
    });
    expect(quote.bodyHtml).not.toContain("<script");
    expect(quote.bodyHtml).not.toContain("onclick");
    expect(quote.bodyHtml).not.toContain("onerror");
    expect(quote.bodyHtml).toContain("&lt;script&gt;");
    expect(quote.bodyHtml).toContain("Hi &lt;b&gt;there&lt;/b&gt;");
    expect(quote.bodyHtml).toContain("Hello");
  });

  it("escapes text-only bodies and preserves line breaks", () => {
    const quote = buildForwardQuote({
      ...quoteInput,
      html: null,
      text: "<b>One</b>\nTwo & three",
    });
    expect(quote.bodyHtml).toContain("&lt;b&gt;One&lt;/b&gt;<br>Two &amp; three");
    expect(quote.bodyText).toContain("<b>One</b>\nTwo & three");
  });

  it("falls back to a header-only forward when neither body exists", () => {
    const quote = buildForwardQuote({ ...quoteInput, html: null, text: null });
    expect(quote.bodyHtml.startsWith("<p></p><p>---------- Forwarded message")).toBe(true);
    expect(quote.bodyHtml).toContain("Subject: Original subject");
    expect(quote.bodyHtml).not.toContain("undefined");
    expect(quote.bodyText).toContain("---------- Forwarded message ----------");
    expect(quote.bodyText).not.toContain("undefined");
  });

  it("falls back to UTC and a safe locale when preferences are invalid", () => {
    const quote = buildForwardQuote({
      ...quoteInput,
      timeZone: "Not/AZone",
      locale: "not a locale",
    });
    expect(quote.bodyHtml).toContain("Date: 10 Mar 2026 at 09:30");
    expect(quote.bodyText).toContain("Date: 10 Mar 2026 at 09:30");
  });

  it("truncates oversized bodies on a safe boundary", () => {
    const quote = buildForwardQuote({
      ...quoteInput,
      html: `<p>${"x".repeat(MAX_DRAFT_BODY_CHARS + 50_000)}</p>`,
      text: "x".repeat(MAX_DRAFT_BODY_CHARS + 10),
    });
    expect(quote.bodyHtml.length).toBeLessThanOrEqual(MAX_DRAFT_BODY_CHARS);
    expect(quote.bodyHtml.startsWith("<p></p><p>---------- Forwarded message")).toBe(true);
    expect(quote.bodyText.length).toBeLessThanOrEqual(MAX_DRAFT_BODY_CHARS);
  });
});

describe("forward draft service", () => {
  it("creates an unaddressed forward draft without threading headers", async () => {
    const accountId = await seedAccount("forward@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada Lovelace",
      to: [{ address: "forward@example.com", name: null }],
      subject: "Original subject",
    });
    const counter = { calls: 0 };

    const result = await createForwardDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider(
        { html: "<p>Hello from Ada</p>", text: "Hello from Ada" },
        counter,
      ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const draft = result.draft;
    expect(draft.accountId).toBe(accountId);
    expect(draft.kind).toBe("forward");
    expect(draft.inReplyToMessageId).toBeNull();
    expect(draft.fromAliasId).toBeNull();
    expect(draft.version).toBe(1);
    expect(draft.to).toEqual([]);
    expect(draft.cc).toEqual([]);
    expect(draft.bcc).toEqual([]);
    expect(draft.subject).toBe("Fwd: Original subject");
    expect(draft.bodyHtml).toContain("From: Ada Lovelace &lt;ada@example.com&gt;");
    expect(draft.bodyHtml).toContain("Hello from Ada");
    expect(draft.bodyText).toContain("---------- Forwarded message ----------");
    expect(counter.calls).toBe(1);
  });

  it("keeps an existing forward prefix", async () => {
    const accountId = await seedAccount("prefix@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      subject: "Fw: Already forwarded",
    });

    const result = await createForwardDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider({ html: "<p>Body</p>", text: "Body" }, { calls: 0 }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.subject).toBe("Fw: Already forwarded");
  });

  it("uses the encrypted body cache without calling the provider", async () => {
    const accountId = await seedAccount("forward-cache@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
    });
    await upsertMessageBody(
      { messageId, bodyHtml: "<p>Cached body</p>", bodyText: "Cached body" },
      database.db,
    );
    const counter = { calls: 0 };

    const result = await createForwardDraft(messageId, {
      db: database.db,
      now: new Date(),
      provider: scriptedProvider({ html: "<p>Never fetched</p>", text: "Never" }, counter),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(counter.calls).toBe(0);
    expect(result.draft.bodyHtml).toContain("Cached body");
    expect(result.draft.bodyHtml).not.toContain("Never fetched");
    const cached = await getMessageBody(messageId, new Date(), database.db);
    expect(cached?.bodyHtml).toContain("Cached body");
  });

  it("fails safely for unknown ids and disconnected accounts", async () => {
    const unknown = await createForwardDraft(randomUUID(), { db: database.db });
    expect(unknown).toEqual({ ok: false, error: "not-found", status: 404 });

    const accountId = await seedAccount("forward-offline@example.com");
    const messageId = await seedMessage(accountId, { fromAddress: "ada@example.com" });
    await setMailAccountStatus(accountId, "disconnected", database.db);
    const disconnected = await createForwardDraft(messageId, { db: database.db, now });
    expect(disconnected).toEqual({ ok: false, error: "account-unavailable", status: 409 });
  });

  it("degrades to a header-only forward when the provider body cannot be loaded", async () => {
    const accountId = await seedAccount("forward-error@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
    });

    const result = await createForwardDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider(
        { html: null, text: null },
        { calls: 0 },
        new Error("provider secret token leaked"),
      ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.bodyHtml).toContain("---------- Forwarded message ----------");
    expect(result.draft.bodyHtml).not.toContain("provider secret");
    expect(JSON.stringify(result)).not.toContain("provider secret");
  });

  it("creates a header-only forward for an unsupported provider", async () => {
    const accountId = await seedAccount("forward-unsupported@example.com");
    const messageId = await seedMessage(accountId, { fromAddress: "ada@example.com" });
    const provider: MailSyncProvider = {
      providerId: "headers-only",
      sync() {
        return Promise.reject(new Error("sync is not used in forward tests"));
      },
    };

    const result = await createForwardDraft(messageId, { db: database.db, now, provider });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.bodyHtml).toContain("---------- Forwarded message ----------");
  });
});
