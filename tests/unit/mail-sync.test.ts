import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { messages } from "@/lib/db/schema";
import { SyncProviderError, type MailSyncProvider, type SyncMessage } from "@/lib/mail/sync";
import { createMailAccount, getMailAccount } from "@/server/repositories/mail-accounts.repository";
import { getSyncStatus } from "@/server/repositories/mail-sync.repository";
import { syncMailAccount } from "@/server/services/mail-sync/sync.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function message(id: string): SyncMessage {
  return {
    providerMessageId: id,
    folderProviderId: "INBOX",
    messageIdHeader: `<${id}@example.com>`,
    inReplyTo: null,
    references: [],
    from: { address: "sender@example.com", name: "Sender" },
    to: [{ address: "owner@example.com", name: null }],
    cc: [],
    subject: "Synced message",
    snippet: "Body preview",
    receivedAt: new Date("2026-03-01T08:00:00Z"),
    sizeBytes: 500,
    isRead: false,
    isStarred: false,
    isFlagged: false,
    isDraft: false,
    hasAttachments: false,
  };
}

const folders = [
  {
    providerId: "INBOX",
    name: "Inbox",
    kind: "inbox" as const,
    parentProviderId: null,
    unreadCount: 1,
    totalCount: 1,
  },
];

describe("mail sync service", () => {
  it("runs a provider, writes headers and records success", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "service-sync@example.com",
        displayName: "Service sync",
        credentials: { user: "service-sync@example.com", password: "super-secret" },
      },
      database.db,
    );

    let calls = 0;
    const provider: MailSyncProvider = {
      providerId: "test",
      sync() {
        calls += 1;
        return Promise.resolve({
          folders,
          messages: [message("1")],
          cursor: { highestUid: 1 },
        });
      },
    };
    const now = new Date("2026-03-01T09:00:00Z");

    const first = await syncMailAccount(account.id, { provider, now, db: database.db });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.summary.messages).toBe(1);
    expect(first.summary.folders).toBe(1);
    expect(first.summary.removed).toBe(0);

    let rows = await database.db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.subject).toBe("Synced message");

    const status = await getSyncStatus(account.id, database.db);
    expect(status?.lastError).toBeNull();
    expect(status?.cursor).toEqual({ highestUid: 1 });

    // A repeat run is idempotent and does not duplicate the message.
    const second = await syncMailAccount(account.id, {
      provider,
      now: new Date(now.getTime() + 60_000),
      db: database.db,
    });
    expect(second.ok).toBe(true);
    rows = await database.db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it("records provider removals in the summary and the mailbox", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "service-removals@example.com",
        displayName: "Service removals",
        credentials: { user: "service-removals@example.com", password: "super-secret" },
      },
      database.db,
    );

    let run = 0;
    const provider: MailSyncProvider = {
      providerId: "test",
      sync() {
        run += 1;
        return Promise.resolve(
          run === 1
            ? {
                folders,
                messages: [message("r1"), message("r2")],
                cursor: { highestUid: 2 },
              }
            : {
                folders,
                messages: [],
                removedMessageIds: ["r1"],
                cursor: { highestUid: 2 },
              },
        );
      },
    };
    const now = new Date("2026-03-02T09:00:00Z");

    const first = await syncMailAccount(account.id, { provider, now, db: database.db });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.summary.messages).toBe(2);

    const second = await syncMailAccount(account.id, { provider, now, db: database.db });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.summary.removed).toBe(1);

    const rows = await database.db
      .select()
      .from(messages)
      .where(eq(messages.accountId, account.id));
    expect(rows.map((row) => row.providerMessageId)).toEqual(["r2"]);
  });

  it("clears a reset folder through the sync service", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "service-reset@example.com",
        displayName: "Service reset",
        credentials: { user: "service-reset@example.com", password: "super-secret" },
      },
      database.db,
    );

    let run = 0;
    const provider: MailSyncProvider = {
      providerId: "test",
      sync() {
        run += 1;
        return Promise.resolve(
          run === 1
            ? {
                folders,
                messages: [message("old")],
                cursor: { uidValidity: 1, highestUid: 1 },
              }
            : {
                folders,
                messages: [message("new")],
                resetFolderProviderIds: ["INBOX"],
                cursor: { uidValidity: 2, highestUid: 1 },
              },
        );
      },
    };
    const now = new Date("2026-03-03T09:00:00Z");

    await syncMailAccount(account.id, { provider, now, db: database.db });
    const second = await syncMailAccount(account.id, { provider, now, db: database.db });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.summary.removed).toBe(1);

    const rows = await database.db
      .select()
      .from(messages)
      .where(eq(messages.accountId, account.id));
    expect(rows.map((row) => row.providerMessageId)).toEqual(["new"]);
  });

  it("marks an OAuth account without stored tokens as needing reconnection", async () => {
    const account = await createMailAccount(
      {
        providerType: "gmail",
        address: "oauth-sync@example.com",
        displayName: "OAuth sync",
      },
      database.db,
    );

    const result = await syncMailAccount(account.id, { db: database.db });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("oauth");

    const refreshed = await getMailAccount(account.id, database.db);
    expect(refreshed?.status).toBe("needs_reauth");
  });

  it("maps a provider authentication failure to needs_reauth", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "auth-failure@example.com",
        displayName: "Auth failure",
        credentials: { user: "auth-failure@example.com", password: "super-secret" },
      },
      database.db,
    );

    const result = await syncMailAccount(account.id, {
      db: database.db,
      provider: {
        providerId: "test",
        sync() {
          return Promise.reject(new SyncProviderError("Reconnect this account.", "auth"));
        },
      },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("auth");

    const refreshed = await getMailAccount(account.id, database.db);
    expect(refreshed?.status).toBe("needs_reauth");
  });

  it("stores a friendly failure and marks the account for attention", async () => {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: "service-failure@example.com",
        displayName: "Service failure",
        credentials: { user: "service-failure@example.com", password: "super-secret" },
      },
      database.db,
    );

    const provider: MailSyncProvider = {
      providerId: "test",
      sync() {
        return Promise.reject(new Error("socket timeout"));
      },
    };

    const result = await syncMailAccount(account.id, { provider, db: database.db });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("timeout");

    const status = await getSyncStatus(account.id, database.db);
    expect(status?.lastError).toBe("The mail server took too long to respond. Please try again.");
    expect(status?.consecutiveFailures).toBe(1);
    expect(status?.leaseExpiresAt).toBeNull();
  });

  it("reports a missing account instead of creating sync state", async () => {
    const result = await syncMailAccount("00000000-0000-4000-8000-000000000000", {
      provider: {
        providerId: "test",
        sync() {
          return Promise.resolve({ folders: [], messages: [], cursor: {} });
        },
      },
      db: database.db,
    });
    expect(result).toEqual({
      ok: false,
      error: "account-not-found",
      message: "That account no longer exists.",
    });
  });
});
