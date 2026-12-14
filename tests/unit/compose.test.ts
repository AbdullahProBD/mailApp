import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  MAX_DRAFT_RECIPIENTS,
  draftFieldsSchema,
  parseRecipient,
  parseRecipientList,
  splitRecipientText,
  type DraftFields,
} from "@/lib/mail/compose";
import { createAlias } from "@/server/repositories/mail-account-aliases.repository";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  claimOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import {
  createDraft,
  deleteDraft,
  getDraft,
  listDrafts,
  updateDraft,
} from "@/server/repositories/drafts.repository";
import { getComposeBootstrap } from "@/server/services/compose-bootstrap.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

const emptyFields: DraftFields = {
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  bodyHtml: "",
  bodyText: "",
  fromAliasId: null,
};

describe("composer recipient parsing", () => {
  it("parses bare, named and quoted addresses", () => {
    expect(parseRecipient("Owner@Example.com")).toEqual({
      address: "owner@example.com",
      name: null,
    });
    expect(parseRecipient("Ada Lovelace <ada@example.com>")).toEqual({
      address: "ada@example.com",
      name: "Ada Lovelace",
    });
    expect(parseRecipient('"Lovelace, Ada" <ada@example.com>')).toEqual({
      address: "ada@example.com",
      name: "Lovelace, Ada",
    });
  });

  it("keeps commas inside display names when splitting", () => {
    const parts = splitRecipientText('"Lovelace, Ada" <ada@example.com>, grace@example.com');
    expect(parts).toEqual(['"Lovelace, Ada" <ada@example.com>', "grace@example.com"]);
  });

  it("drops invalid fragments and de-duplicates case-insensitively", () => {
    const result = parseRecipientList(
      "a@example.com, A@example.com; not-an-address, Name <b@example.com>",
    );
    expect(result.recipients).toEqual([
      { address: "a@example.com", name: null },
      { address: "b@example.com", name: "Name" },
    ]);
    expect(result.invalid).toEqual(["not-an-address"]);
  });

  it("rejects an oversized recipient list", () => {
    const list = Array.from({ length: MAX_DRAFT_RECIPIENTS + 1 }, (_, index) => ({
      address: `person${String(index)}@example.com`,
      name: null,
    }));
    expect(draftFieldsSchema.safeParse({ ...emptyFields, to: list }).success).toBe(false);
  });

  it("does not normalise a value containing a line break into a valid address", () => {
    expect(parseRecipient("a@example.com\nBcc: evil@example.com")).toBeNull();
  });
});

describe("draft repository", () => {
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

  it("creates, updates and deletes a draft with optimistic versions", async () => {
    const accountId = await seedAccount("drafts@example.com");
    const created = await createDraft({ accountId, kind: "new" }, database.db);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.draft.version).toBe(1);
    expect(created.draft.subject).toBe("");

    const updated = await updateDraft(
      created.draft.id,
      {
        ...emptyFields,
        to: [{ address: "ada@example.com", name: "Ada" }],
        subject: "Hello",
        bodyHtml: "<p>Hello</p>",
        bodyText: "Hello",
        version: 1,
      },
      database.db,
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.draft.version).toBe(2);
    expect(updated.draft.to).toEqual([{ address: "ada@example.com", name: "Ada" }]);

    const stale = await updateDraft(
      created.draft.id,
      { ...emptyFields, subject: "Stale", version: 1 },
      database.db,
    );
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error).toBe("conflict");
    expect(stale.current?.version).toBe(2);
    expect(stale.current?.subject).toBe("Hello");

    expect(await deleteDraft(created.draft.id, database.db)).toBe(true);
    expect(await getDraft(created.draft.id, database.db)).toBeNull();
  });

  it("lists drafts with account and recipient summaries", async () => {
    const accountId = await seedAccount("list@example.com");
    const created = await createDraft({ accountId }, database.db);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await updateDraft(
      created.draft.id,
      {
        ...emptyFields,
        to: [{ address: "ada@example.com", name: null }],
        cc: [{ address: "grace@example.com", name: null }],
        subject: "Draft subject",
        version: 1,
      },
      database.db,
    );

    const drafts = await listDrafts({ accountId }, database.db);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      id: created.draft.id,
      accountAddress: "list@example.com",
      subject: "Draft subject",
      recipients: ["ada@example.com", "grace@example.com"],
    });
  });

  it("rejects an alias that belongs to another account", async () => {
    const first = await seedAccount("first@example.com");
    const second = await seedAccount("second@example.com");
    const alias = await createAlias(
      second,
      { address: "alias@example.com", displayName: null, isDefault: true },
      database.db,
    );
    expect(alias.ok).toBe(true);
    if (!alias.ok) return;

    const created = await createDraft(
      { accountId: first, fromAliasId: alias.alias.id },
      database.db,
    );
    expect(created).toEqual({ ok: false, error: "invalid-alias" });
  });

  it("builds a credential-free composer bootstrap", async () => {
    const bootstrap = await getComposeBootstrap(database.db);
    expect(bootstrap.accounts.length).toBeGreaterThan(0);
    expect(bootstrap.batchStepUpThreshold).toBe(50);
    for (const account of bootstrap.accounts) {
      expect(account).not.toHaveProperty("credentials");
      expect(account).not.toHaveProperty("oauthTokens");
      expect(account.aliases.every((alias) => !("createdAt" in alias))).toBe(true);
      expect(account.dailySendCap).toBe(500);
      expect(account.dailySentCount).toBe(0);
    }
    // Without an owner profile the composer falls back to safe defaults.
    expect(bootstrap).toMatchObject({ timeZone: "UTC", locale: "en-GB", hourCycle: 24 });
  });

  it("exposes the owner profile zone and clock without credentials", async () => {
    const owner = await claimOwnerProfile({ email: "owner@example.com" }, database.db);
    await updateOwnerProfile(
      owner.id,
      {
        timezone: "Asia/Karachi",
        locale: "en-GB",
        hourCycle: 12,
        dripIntervalSeconds: 45,
        sendPaused: true,
      },
      database.db,
    );

    const bootstrap = await getComposeBootstrap(database.db);
    expect(bootstrap).toMatchObject({
      timeZone: "Asia/Karachi",
      locale: "en-GB",
      hourCycle: 12,
      dripIntervalSeconds: 45,
      sendPaused: true,
    });
    expect(JSON.stringify(bootstrap)).not.toContain("accessToken");
    expect(JSON.stringify(bootstrap)).not.toContain("password");
  });
});
