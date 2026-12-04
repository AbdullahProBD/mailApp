import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { messages } from "@/lib/db/schema";
import { MAX_DRAFT_BODY_CHARS, MAX_DRAFT_SUBJECT_CHARS } from "@/lib/mail/compose";
import {
  buildEditBody,
  deriveEditRecipients,
  editAliasId,
  editSubject,
  isOwnerSent,
} from "@/lib/mail/edit-as-new";
import { SyncProviderError, type MailSyncProvider } from "@/lib/mail/sync";
import { createAlias } from "@/server/repositories/mail-account-aliases.repository";
import {
  createMailAccount,
  setMailAccountStatus,
} from "@/server/repositories/mail-accounts.repository";
import { getMessageBody, upsertMessageBody } from "@/server/repositories/message-bodies.repository";
import {
  claimOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import { createEditDraft } from "@/server/services/mail-edit.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-10T12:00:00Z");

beforeAll(async () => {
  database = await createTestDatabase();
  const owner = await claimOwnerProfile({ email: "profile@example.com" }, database.db);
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
      return Promise.reject(new Error("sync is not used in edit-as-new tests"));
    },
    fetchBody() {
      counter.calls += 1;
      return failure ? Promise.reject(failure) : Promise.resolve(body);
    },
  };
}

describe("edit-as-new subject", () => {
  it("keeps the original subject without adding a prefix", () => {
    expect(editSubject("Quarterly update")).toBe("Quarterly update");
    expect(editSubject("Re: Quarterly update")).toBe("Re: Quarterly update");
    expect(editSubject("  Quarterly update  ")).toBe("Quarterly update");
    expect(editSubject("")).toBe("");
    expect(editSubject(null)).toBe("");
  });

  it("strips header control characters and caps the subject", () => {
    expect(editSubject("Line\nbreak\rSubject: injected")).toBe("Line break Subject: injected");
    expect(editSubject("x".repeat(2_000))).toHaveLength(MAX_DRAFT_SUBJECT_CHARS);
  });
});

describe("edit-as-new owner detection", () => {
  const owners = {
    accountAddress: "Owner@Example.com",
    aliases: [{ id: "alias-id", address: "Alias@Example.com" }],
    ownerEmail: "profile@example.com",
  };

  it("recognises the account address, aliases and profile email case-insensitively", () => {
    expect(isOwnerSent("owner@example.com", owners)).toBe(true);
    expect(isOwnerSent("ALIAS@example.com", owners)).toBe(true);
    expect(isOwnerSent("Profile@Example.com", owners)).toBe(true);
    expect(isOwnerSent("ada@example.com", owners)).toBe(false);
    expect(isOwnerSent("not-an-address", owners)).toBe(false);
  });

  it("returns the matching alias id only for an alias From", () => {
    expect(editAliasId("alias@example.com", owners.aliases)).toBe("alias-id");
    expect(editAliasId("owner@example.com", owners.aliases)).toBeNull();
    expect(editAliasId("not-an-address", owners.aliases)).toBeNull();
  });
});

describe("edit-as-new recipient derivation", () => {
  const base = {
    accountAddress: "owner@example.com",
    aliases: [{ address: "alias@example.com" }],
    ownerEmail: "profile@example.com",
    from: { address: "owner@example.com", name: null },
  };

  it("keeps the To/Cc split and removes owners and duplicates case-insensitively", () => {
    const result = deriveEditRecipients({
      ...base,
      to: [
        { address: "OWNER@example.com", name: null },
        { address: "alias@example.com", name: null },
        { address: "profile@example.com", name: null },
        { address: "grace@example.com", name: "Grace" },
        { address: "GRACE@example.com", name: "Duplicate Grace" },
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
    expect(result.to).toEqual([
      { address: "grace@example.com", name: "Grace" },
      { address: "other-to@example.com", name: null },
    ]);
    expect(result.cc).toEqual([
      { address: "other-cc@example.com", name: null },
      { address: "ada@example.com", name: null },
    ]);
  });

  it("returns no recipients when every original recipient is the owner", () => {
    const result = deriveEditRecipients({
      ...base,
      to: [
        { address: "owner@example.com", name: null },
        { address: "alias@example.com", name: null },
      ],
      cc: [{ address: "profile@example.com", name: null }],
    });
    expect(result).toEqual({ to: [], cc: [] });
  });
});

describe("edit-as-new body", () => {
  it("sanitises the original HTML without adding a quote cursor or header", () => {
    const body = buildEditBody({
      html: '<p onclick="steal()">Hello</p><script>alert(1)</script><img src="x" onerror="steal()">',
      text: "Hello",
    });
    expect(body.bodyHtml).not.toContain("<script");
    expect(body.bodyHtml).not.toContain("onclick");
    expect(body.bodyHtml).not.toContain("onerror");
    expect(body.bodyHtml).not.toContain("<blockquote>");
    expect(body.bodyHtml).not.toContain("wrote:");
    expect(body.bodyHtml).not.toContain("Forwarded message");
    expect(body.bodyHtml).not.toMatch(/^<p><\/p>/u);
    expect(body.bodyHtml).toContain("Hello");
    expect(body.bodyText).toBe("Hello");
  });

  it("falls back to the text part when HTML is absent", () => {
    const body = buildEditBody({ html: null, text: "<b>One</b>\nTwo & three" });
    expect(body.bodyHtml).toContain("&lt;b&gt;One&lt;/b&gt;<br>Two &amp; three");
    expect(body.bodyText).toBe("<b>One</b>\nTwo & three");
  });

  it("derives plain text from HTML when the text part is absent", () => {
    const body = buildEditBody({ html: "<p>One</p><p>Two</p>", text: null });
    expect(body.bodyText).toContain("One");
    expect(body.bodyText).toContain("Two");
  });

  it("creates an empty body when neither part exists", () => {
    expect(buildEditBody({ html: null, text: null })).toEqual({ bodyHtml: "", bodyText: "" });
    expect(buildEditBody({ html: "   ", text: "  \n " })).toEqual({ bodyHtml: "", bodyText: "" });
  });

  it("caps both parts at the draft body limit", () => {
    const body = buildEditBody({
      html: `<p>${"x".repeat(MAX_DRAFT_BODY_CHARS + 50_000)}</p>`,
      text: "x".repeat(MAX_DRAFT_BODY_CHARS + 10),
    });
    expect(body.bodyHtml.length).toBeLessThanOrEqual(MAX_DRAFT_BODY_CHARS);
    expect(body.bodyText.length).toBeLessThanOrEqual(MAX_DRAFT_BODY_CHARS);
  });
});

describe("edit-as-new draft service", () => {
  it("creates an unthreaded new draft with the original To/Cc split and body", async () => {
    const accountId = await seedAccount("mailbox@example.com");
    const alias = await createAlias(
      accountId,
      { address: "alias@example.com", displayName: "Alias", isDefault: false },
      database.db,
    );
    if (!alias.ok) throw new Error("Alias seed failed");
    const messageId = await seedMessage(accountId, {
      fromAddress: "Mailbox@Example.com",
      fromName: "Owner",
      to: [
        { address: "mailbox@example.com", name: null },
        { address: "alias@example.com", name: null },
        { address: "grace@example.com", name: "Grace Hopper" },
        { address: "GRACE@example.com", name: "Duplicate Grace" },
        { address: "other-to@example.com", name: null },
      ],
      cc: [
        { address: "profile@example.com", name: null },
        { address: "grace@example.com", name: null },
        { address: "other-cc@example.com", name: null },
      ],
      subject: "Quarterly update",
    });
    const counter = { calls: 0 };

    const result = await createEditDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider(
        {
          html: '<p onclick="steal()">Please find the quarterly numbers attached.</p><script>alert(1)</script>',
          text: "Please find the quarterly numbers attached.",
        },
        counter,
      ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const draft = result.draft;
    expect(draft.accountId).toBe(accountId);
    expect(draft.kind).toBe("new");
    expect(draft.inReplyToMessageId).toBeNull();
    expect(draft.fromAliasId).toBeNull();
    expect(draft.version).toBe(1);
    expect(draft.to).toEqual([
      { address: "grace@example.com", name: "Grace Hopper" },
      { address: "other-to@example.com", name: null },
    ]);
    expect(draft.cc).toEqual([{ address: "other-cc@example.com", name: null }]);
    expect(draft.bcc).toEqual([]);
    expect(draft.attachments).toEqual([]);
    expect(draft.subject).toBe("Quarterly update");
    expect(draft.bodyHtml).not.toContain("<script");
    expect(draft.bodyHtml).not.toContain("onclick");
    expect(draft.bodyHtml).not.toContain("wrote:");
    expect(draft.bodyHtml).not.toContain("Forwarded message");
    expect(draft.bodyHtml).toContain("Please find the quarterly numbers attached.");
    expect(draft.bodyText).toBe("Please find the quarterly numbers attached.");
    expect(counter.calls).toBe(1);
  });

  it("sets fromAliasId when the original From is an account alias", async () => {
    const accountId = await seedAccount("alias-owner@example.com");
    const alias = await createAlias(
      accountId,
      { address: "alias-owner-alias@example.com", displayName: "Owner Alias", isDefault: true },
      database.db,
    );
    if (!alias.ok) throw new Error("Alias seed failed");
    const messageId = await seedMessage(accountId, {
      fromAddress: "ALIAS-OWNER-ALIAS@example.com",
      fromName: "Owner Alias",
      to: [{ address: "grace@example.com", name: "Grace Hopper" }],
      subject: "Alias message",
    });

    const result = await createEditDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider({ html: "<p>Alias body</p>", text: "Alias body" }, { calls: 0 }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.fromAliasId).toBe(alias.alias.id);
  });

  it("accepts the owner profile email as a sendable identity", async () => {
    const accountId = await seedAccount("profile-owner@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "Profile@Example.com",
      to: [{ address: "ada@example.com", name: "Ada" }],
      subject: "Profile message",
    });

    const result = await createEditDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider(
        { html: "<p>Profile body</p>", text: "Profile body" },
        { calls: 0 },
      ),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.fromAliasId).toBeNull();
    expect(result.draft.to).toEqual([{ address: "ada@example.com", name: "Ada" }]);
  });

  it("uses the encrypted body cache without calling the provider", async () => {
    const accountId = await seedAccount("edit-cache@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "edit-cache@example.com",
      to: [{ address: "ada@example.com", name: "Ada" }],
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

    const result = await createEditDraft(messageId, {
      db: database.db,
      now: new Date(),
      provider,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(counter.calls).toBe(0);
    expect(result.draft.bodyHtml).toContain("Cached body");
    expect(result.draft.bodyHtml).not.toContain("Never fetched");
  });

  it("fetches and caches a body once on a cache miss", async () => {
    const accountId = await seedAccount("edit-fetch@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "edit-fetch@example.com",
      to: [{ address: "ada@example.com", name: "Ada" }],
    });
    const counter = { calls: 0 };
    const provider = scriptedProvider(
      { html: "<p>Fetched body</p>", text: "Fetched body" },
      counter,
    );

    const first = await createEditDraft(messageId, {
      db: database.db,
      now: new Date(),
      provider,
    });
    const second = await createEditDraft(messageId, {
      db: database.db,
      now: new Date(),
      provider,
    });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(counter.calls).toBe(1);
    const cached = await getMessageBody(messageId, new Date(), database.db);
    expect(cached?.bodyHtml).toContain("Fetched body");
  });

  it("creates an empty draft when the message has no body", async () => {
    const accountId = await seedAccount("edit-empty@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "edit-empty@example.com",
      to: [{ address: "ada@example.com", name: "Ada" }],
    });

    const result = await createEditDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider({ html: null, text: null }, { calls: 0 }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.bodyHtml).toBe("");
    expect(result.draft.bodyText).toBe("");
  });

  it("fails safely for received mail, missing recipients, unknown ids and offline accounts", async () => {
    const accountId = await seedAccount("edit-failure@example.com");
    const receivedId = await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada",
      to: [{ address: "edit-failure@example.com", name: null }],
    });
    const received = await createEditDraft(receivedId, { db: database.db, now });
    expect(received).toEqual({ ok: false, error: "invalid", status: 422 });

    const noRecipientId = await seedMessage(accountId, {
      fromAddress: "edit-failure@example.com",
      to: [{ address: "edit-failure@example.com", name: null }],
      cc: [{ address: "profile@example.com", name: null }],
    });
    const noRecipient = await createEditDraft(noRecipientId, { db: database.db, now });
    expect(noRecipient).toEqual({ ok: false, error: "invalid", status: 422 });

    const unknown = await createEditDraft(randomUUID(), { db: database.db, now });
    expect(unknown).toEqual({ ok: false, error: "not-found", status: 404 });

    await setMailAccountStatus(accountId, "disconnected", database.db);
    const disconnected = await createEditDraft(noRecipientId, { db: database.db, now });
    expect(disconnected).toEqual({ ok: false, error: "account-unavailable", status: 409 });
  });

  it("degrades body failures to an empty draft without leaking provider text", async () => {
    const accountId = await seedAccount("edit-provider-error@example.com");
    const messageId = await seedMessage(accountId, {
      fromAddress: "edit-provider-error@example.com",
      to: [{ address: "ada@example.com", name: "Ada" }],
    });

    const unavailable = await createEditDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider(
        { html: null, text: null },
        { calls: 0 },
        new Error("provider secret token leaked"),
      ),
    });
    expect(unavailable.ok).toBe(true);
    if (!unavailable.ok) return;
    expect(unavailable.draft.bodyHtml).toBe("");
    expect(JSON.stringify(unavailable)).not.toContain("provider secret");

    const auth = await createEditDraft(messageId, {
      db: database.db,
      now,
      provider: scriptedProvider(
        { html: null, text: null },
        { calls: 0 },
        new SyncProviderError("Reconnect this account.", "auth"),
      ),
    });
    expect(auth.ok).toBe(true);
    if (!auth.ok) return;
    expect(auth.draft.bodyHtml).toBe("");
    expect(JSON.stringify(auth)).not.toContain("Reconnect this account.");
  });
});
