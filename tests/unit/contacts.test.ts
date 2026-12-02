import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { messages } from "@/lib/db/schema";
import { createAlias } from "@/server/repositories/mail-account-aliases.repository";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  claimOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import { getContactSuggestions } from "@/server/services/contacts.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  const owner = await claimOwnerProfile({ email: "owner@example.com" }, database.db);
  await updateOwnerProfile(owner.id, {}, database.db);
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  // Each case seeds its own correspondence; owner accounts persist.
  await database.db.delete(messages);
});

interface SeedMessageOptions {
  fromAddress: string;
  fromName?: string | null;
  to?: { address: string; name: string | null }[];
  cc?: { address: string; name: string | null }[];
  at?: Date;
}

async function seedAccount(address: string): Promise<string> {
  const account = await createMailAccount(
    { providerType: "imap", address, displayName: "Owner Mailbox" },
    database.db,
  );
  return account.id;
}

async function seedMessage(accountId: string, options: SeedMessageOptions): Promise<void> {
  await database.db.insert(messages).values({
    accountId,
    providerMessageId: `provider-${randomUUID()}`,
    fromAddress: options.fromAddress,
    fromName: options.fromName ?? null,
    toAddresses: options.to ?? [],
    ccAddresses: options.cc ?? [],
    subject: "Subject",
    receivedAt: options.at ?? new Date("2026-03-10T12:00:00Z"),
  });
}

describe("contact suggestions", () => {
  it("derives senders and recipients, ranking frequent contacts first", async () => {
    const accountId = await seedAccount("ranking@example.com");
    const early = new Date("2026-01-01T10:00:00Z");
    const late = new Date("2026-03-01T10:00:00Z");

    await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Ada Lovelace",
      to: [{ address: "ranking@example.com", name: null }],
      at: early,
    });
    await seedMessage(accountId, {
      fromAddress: "grace@example.com",
      fromName: "Grace Hopper",
      to: [{ address: "ranking@example.com", name: null }],
      at: late,
    });
    await seedMessage(accountId, {
      fromAddress: "ranking@example.com",
      fromName: "Owner",
      to: [{ address: "ada@example.com", name: "Ada Lovelace" }],
      cc: [{ address: "cc@example.com", name: "Copy Person" }],
      at: early,
    });

    const contacts = await getContactSuggestions("", {
      db: database.db,
      limit: 8,
    });

    expect(contacts.map((contact) => contact.address)).toEqual([
      "ada@example.com",
      "grace@example.com",
      "cc@example.com",
    ]);
    expect(contacts[0]).toEqual({ address: "ada@example.com", name: "Ada Lovelace" });
    expect(contacts).not.toContainEqual(
      expect.objectContaining({ address: "ranking@example.com" }),
    );
  });

  it("matches addresses and names case-insensitively", async () => {
    const accountId = await seedAccount("matching@example.com");
    await seedMessage(accountId, {
      fromAddress: "Ada@Example.com",
      fromName: "Ada Lovelace",
      to: [{ address: "matching@example.com", name: null }],
    });
    await seedMessage(accountId, {
      fromAddress: "grace@example.com",
      fromName: "Grace Hopper",
      to: [{ address: "matching@example.com", name: null }],
    });

    const byName = await getContactSuggestions("LOVE", { db: database.db, limit: 8 });
    expect(byName).toEqual([{ address: "Ada@Example.com", name: "Ada Lovelace" }]);

    const byAddress = await getContactSuggestions("grace@", { db: database.db, limit: 8 });
    expect(byAddress).toEqual([{ address: "grace@example.com", name: "Grace Hopper" }]);

    const none = await getContactSuggestions("nobody", { db: database.db, limit: 8 });
    expect(none).toEqual([]);
  });

  it("excludes the account address, aliases and profile email", async () => {
    const accountId = await seedAccount("exclude@example.com");
    await createAlias(
      accountId,
      { address: "alias@example.com", displayName: "Alias", isDefault: false },
      database.db,
    );
    const at = new Date("2026-02-01T10:00:00Z");

    await seedMessage(accountId, {
      fromAddress: "exclude@example.com",
      fromName: "Owner",
      to: [{ address: "alias@example.com", name: null }],
      cc: [{ address: "owner@example.com", name: "Owner Profile" }],
      at,
    });
    await seedMessage(accountId, {
      fromAddress: "real@example.com",
      fromName: "Real Contact",
      to: [{ address: "exclude@example.com", name: null }],
      at,
    });

    const contacts = await getContactSuggestions("", { db: database.db, limit: 8 });
    expect(contacts).toEqual([{ address: "real@example.com", name: "Real Contact" }]);
  });

  it("respects the limit and keeps the newest display name for an address", async () => {
    const accountId = await seedAccount("limit@example.com");
    await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "Old Name",
      to: [{ address: "limit@example.com", name: null }],
      at: new Date("2026-01-01T10:00:00Z"),
    });
    await seedMessage(accountId, {
      fromAddress: "ada@example.com",
      fromName: "New Name",
      to: [{ address: "limit@example.com", name: null }],
      at: new Date("2026-03-01T10:00:00Z"),
    });
    for (const address of ["a@example.com", "b@example.com", "c@example.com"]) {
      await seedMessage(accountId, {
        fromAddress: address,
        fromName: address,
        to: [{ address: "limit@example.com", name: null }],
        at: new Date("2026-02-01T10:00:00Z"),
      });
    }

    const contacts = await getContactSuggestions("", { db: database.db, limit: 2 });
    expect(contacts).toHaveLength(2);
    expect(contacts[0]).toEqual({ address: "ada@example.com", name: "New Name" });
  });

  it("ignores malformed address JSON without failing the search", async () => {
    const accountId = await seedAccount("malformed@example.com");
    await database.db.insert(messages).values({
      accountId,
      providerMessageId: `provider-${randomUUID()}`,
      fromAddress: "good@example.com",
      toAddresses: [{ address: 42 }, "not-an-object", { name: "No Address" }],
      ccAddresses: [],
      receivedAt: new Date("2026-03-01T10:00:00Z"),
    });

    const contacts = await getContactSuggestions("", { db: database.db, limit: 8 });
    expect(contacts).toEqual([{ address: "good@example.com", name: null }]);
  });
});
