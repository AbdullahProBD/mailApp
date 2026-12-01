import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { mailActionUndo, messages, threads } from "@/lib/db/schema";
import {
  SyncProviderError,
  type MailSyncProvider,
  type SyncActionTarget,
  type SyncMailAction,
  type SyncMessage,
} from "@/lib/mail/sync";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { deleteExpiredActionUndos } from "@/server/repositories/mail-actions.repository";
import { upsertSyncFolders, upsertSyncMessages } from "@/server/repositories/mail-sync.repository";
import { listMailboxThreads } from "@/server/repositories/mailbox.repository";
import { applyMailAction, undoMailAction } from "@/server/services/mail-actions.service";
import {
  __test as gmailTest,
  createGmailProvider,
} from "@/server/services/mail-sync/gmail.provider";
import { createGraphProvider } from "@/server/services/mail-sync/graph.provider";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-04T10:00:00Z");

function requestBody(init?: RequestInit): unknown {
  if (typeof init?.body !== "string") return null;
  try {
    return JSON.parse(init.body) as unknown;
  } catch {
    return null;
  }
}

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function syncMessage(
  id: string,
  folder: string,
  overrides: Partial<SyncMessage> = {},
): SyncMessage {
  return {
    providerMessageId: id,
    folderProviderId: folder,
    messageIdHeader: `<${id}@example.com>`,
    inReplyTo: null,
    references: [],
    from: { address: "sender@example.com", name: "Sender" },
    to: [{ address: "owner@example.com", name: null }],
    cc: [],
    subject: `Message ${id}`,
    snippet: "Preview",
    receivedAt: new Date("2026-03-01T08:00:00Z"),
    sizeBytes: 400,
    isRead: false,
    isStarred: false,
    isFlagged: false,
    isDraft: false,
    hasAttachments: false,
    ...overrides,
  };
}

interface SeededThread {
  accountId: string;
  threadId: string;
  inboxId: string;
  archiveId: string;
}

async function seedThread(address: string, count = 1): Promise<SeededThread> {
  const account = await createMailAccount(
    {
      providerType: "imap",
      address,
      displayName: address,
      credentials: { user: address, password: "super-secret" },
    },
    database.db,
  );
  const folderIds = await upsertSyncFolders(
    account.id,
    [
      {
        providerId: "INBOX",
        name: "Inbox",
        kind: "inbox",
        parentProviderId: null,
        unreadCount: count,
        totalCount: count,
      },
      {
        providerId: "ARCHIVE",
        name: "Archive",
        kind: "archive",
        parentProviderId: null,
        unreadCount: 0,
        totalCount: 0,
      },
    ],
    database.db,
  );

  const root = `<${address}-root@example.com>`;
  const syncMessages = Array.from({ length: count }, (_, index) =>
    syncMessage(`${address}-${String(index + 1)}`, "INBOX", {
      messageIdHeader: root,
      references: [root],
      receivedAt: new Date(now.getTime() - index * 1000),
    }),
  );
  await upsertSyncMessages(account.id, syncMessages, folderIds, database.db);

  const threadRows = await database.db
    .select({ id: threads.id })
    .from(threads)
    .where(eq(threads.accountId, account.id));
  const inboxId = folderIds.get("INBOX");
  const archiveId = folderIds.get("ARCHIVE");
  if (!threadRows[0] || !inboxId || !archiveId) throw new Error("seed failed");

  return {
    accountId: account.id,
    threadId: threadRows[0].id,
    inboxId,
    archiveId,
  };
}

interface RecordedAction {
  target: SyncActionTarget;
  action: SyncMailAction;
}

function fakeProvider(
  calls: RecordedAction[],
  options: { failOnMessageId?: string; moveId?: string } = {},
): MailSyncProvider {
  return {
    providerId: "test",
    sync() {
      throw new Error("not used");
    },
    applyAction(target, action) {
      calls.push({ target, action });
      if (options.failOnMessageId && target.providerMessageId === options.failOnMessageId) {
        return Promise.reject(new SyncProviderError("The provider is unavailable.", "network"));
      }
      if (action.kind === "move" || action.kind === "archive") {
        return Promise.resolve({
          providerMessageId: `${target.providerMessageId}-moved`,
        });
      }
      return Promise.resolve({});
    },
  };
}

describe("mail actions", () => {
  it("marks a conversation read and undoes it", async () => {
    const seeded = await seedThread("actions-read@example.com");
    const calls: RecordedAction[] = [];
    const provider = fakeProvider(calls);

    const result = await applyMailAction(
      seeded.threadId,
      { kind: "read", scopeAccountId: null },
      { db: database.db, provider, now },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls.map((call) => call.action.kind)).toEqual(["read"]);

    const rows = await database.db
      .select({ isRead: messages.isRead })
      .from(messages)
      .where(eq(messages.accountId, seeded.accountId));
    expect(rows.every((row) => row.isRead)).toBe(true);
    const thread = await database.db
      .select({ isRead: threads.isRead })
      .from(threads)
      .where(eq(threads.id, seeded.threadId));
    expect(thread[0]?.isRead).toBe(true);

    const undone = await undoMailAction(result.undoId, { db: database.db, provider, now });
    expect(undone.ok).toBe(true);
    expect(calls.map((call) => call.action.kind)).toEqual(["read", "unread"]);

    const restored = await database.db
      .select({ isRead: messages.isRead })
      .from(messages)
      .where(eq(messages.accountId, seeded.accountId));
    expect(restored.every((row) => !row.isRead)).toBe(true);
  });

  it("archives every message, moves the conversation and restores it on undo", async () => {
    const seeded = await seedThread("actions-archive@example.com", 2);
    const calls: RecordedAction[] = [];
    const provider = fakeProvider(calls);

    const before = await listMailboxThreads({ view: "inbox" }, database.db);
    expect(before.items.some((thread) => thread.id === seeded.threadId)).toBe(true);

    const result = await applyMailAction(
      seeded.threadId,
      { kind: "archive", scopeAccountId: null },
      { db: database.db, provider, now },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.action.kind === "archive")).toBe(true);

    const inbox = await listMailboxThreads({ view: "inbox" }, database.db);
    expect(inbox.items.some((thread) => thread.id === seeded.threadId)).toBe(false);
    const archive = await listMailboxThreads({ view: "archive" }, database.db);
    expect(archive.items.some((thread) => thread.id === seeded.threadId)).toBe(true);

    const movedRows = await database.db
      .select({ providerMessageId: messages.providerMessageId, folderId: messages.folderId })
      .from(messages)
      .where(eq(messages.accountId, seeded.accountId));
    expect(movedRows.every((row) => row.folderId === seeded.archiveId)).toBe(true);
    expect(movedRows.every((row) => row.providerMessageId.endsWith("-moved"))).toBe(true);

    const undone = await undoMailAction(result.undoId, { db: database.db, provider, now });
    expect(undone.ok).toBe(true);
    if (!undone.ok) return;
    const undoMoves = calls.slice(2);
    expect(undoMoves).toHaveLength(2);
    expect(undoMoves.every((call) => call.action.kind === "move")).toBe(true);

    const restoredInbox = await listMailboxThreads({ view: "inbox" }, database.db);
    expect(restoredInbox.items.some((thread) => thread.id === seeded.threadId)).toBe(true);
    const restoredRows = await database.db
      .select({ providerMessageId: messages.providerMessageId, folderId: messages.folderId })
      .from(messages)
      .where(eq(messages.accountId, seeded.accountId));
    expect(restoredRows.every((row) => row.folderId === seeded.inboxId)).toBe(true);
    expect(restoredRows.every((row) => row.providerMessageId.endsWith("-moved-moved"))).toBe(true);
  });

  it("rolls back provider changes and leaves the database untouched on failure", async () => {
    const seeded = await seedThread("actions-failure@example.com", 2);
    const calls: RecordedAction[] = [];
    const provider = fakeProvider(calls, {
      failOnMessageId: "actions-failure@example.com-1",
    });

    const result = await applyMailAction(
      seeded.threadId,
      { kind: "read", scopeAccountId: null },
      { db: database.db, provider, now },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("provider");

    // The first message was changed, the second was retried once, then the
    // successful change was reversed.
    expect(calls.map((call) => call.action.kind)).toEqual(["read", "read", "read", "unread"]);
    const rows = await database.db
      .select({ isRead: messages.isRead })
      .from(messages)
      .where(eq(messages.accountId, seeded.accountId));
    expect(rows.every((row) => !row.isRead)).toBe(true);

    const undos = await database.db
      .select({ id: mailActionUndo.id })
      .from(mailActionUndo)
      .where(eq(mailActionUndo.threadId, seeded.threadId));
    expect(undos).toHaveLength(0);
  });

  it("deletes expired undo records in a bounded batch", async () => {
    const seeded = await seedThread("actions-expiry@example.com");
    const provider = fakeProvider([]);
    const result = await applyMailAction(
      seeded.threadId,
      { kind: "star", scopeAccountId: null },
      { db: database.db, provider, now },
    );
    expect(result.ok).toBe(true);

    const future = new Date(now.getTime() + 31 * 60_000);
    expect(await deleteExpiredActionUndos(future, database.db)).toBeGreaterThanOrEqual(1);
    const rows = await database.db
      .select({ id: mailActionUndo.id })
      .from(mailActionUndo)
      .where(eq(mailActionUndo.threadId, seeded.threadId));
    expect(rows).toHaveLength(0);

    const expiredUndo = await undoMailAction((result as { undoId: string }).undoId, {
      db: database.db,
      provider,
      now: future,
    });
    expect(expiredUndo.ok).toBe(false);
    if (expiredUndo.ok) return;
    expect(expiredUndo.code).toBe("not-found");
  });

  it("maps Gmail actions to label changes", () => {
    expect(gmailTest.gmailLabelChanges({ kind: "read" })).toEqual({
      addLabelIds: [],
      removeLabelIds: ["UNREAD"],
    });
    expect(
      gmailTest.gmailLabelChanges({
        kind: "archive",
        destination: { providerId: "ALL", name: "All Mail", kind: "archive" },
      }),
    ).toEqual({
      addLabelIds: [],
      removeLabelIds: ["INBOX", "SPAM", "TRASH"],
    });
    expect(
      gmailTest.gmailLabelChanges({
        kind: "move",
        destination: { providerId: "Label_7", name: "Work", kind: "custom" },
      }),
    ).toEqual({ addLabelIds: ["Label_7"], removeLabelIds: ["INBOX", "SPAM", "TRASH"] });

    expect(gmailTest.foldersFromLabels([{ id: "ALL", name: "All Mail", type: "system" }])).toEqual([
      {
        providerId: "ALL",
        name: "All Mail",
        kind: "archive",
        parentProviderId: null,
        unreadCount: 0,
        totalCount: 0,
      },
    ]);
    const archived = gmailTest.mapMessage(
      {
        id: "archived-message",
        labelIds: [],
        payload: { headers: [{ name: "From", value: "sender@example.com" }] },
      },
      new Map([["ALL", "ALL"]]),
    );
    expect(archived?.folderProviderId).toBe("ALL");
  });

  it("sends Gmail modify requests and Graph move requests", async () => {
    const gmailCalls: Array<{ url: string; body: unknown }> = [];
    const gmail = createGmailProvider(
      { address: "gmail-actions@example.com", accessToken: "token" },
      {
        fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => {
          gmailCalls.push({
            url: input instanceof Request ? input.url : String(input),
            body: requestBody(init),
          });
          return Promise.resolve(new Response("{}", { status: 200 }));
        },
      },
    );
    await gmail.applyAction?.(
      { providerMessageId: "18c", folderProviderId: "INBOX" },
      { kind: "star" },
    );
    expect(gmailCalls[0]?.url).toContain("/messages/18c/modify");
    expect(gmailCalls[0]?.body).toEqual({ addLabelIds: ["STARRED"], removeLabelIds: [] });

    const graphCalls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
    const graph = createGraphProvider(
      { address: "graph-actions@example.com", accessToken: "token" },
      {
        fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => {
          graphCalls.push({
            url: input instanceof Request ? input.url : String(input),
            method: init?.method,
            body: requestBody(init),
          });
          return Promise.resolve(
            new Response(JSON.stringify({ id: "graph-moved" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        },
      },
    );
    const moved = await graph.applyAction?.(
      { providerMessageId: "graph-1", folderProviderId: "inbox" },
      {
        kind: "archive",
        destination: { providerId: "archive", name: "Archive", kind: "archive" },
      },
    );
    expect(graphCalls[0]?.url).toContain("/me/messages/graph-1/move");
    expect(graphCalls[0]?.method).toBe("POST");
    expect(graphCalls[0]?.body).toEqual({ destinationId: "archive" });
    expect(moved).toEqual({ providerMessageId: "graph-moved" });
  });

  it("refuses an action for a missing conversation", async () => {
    const result = await applyMailAction(
      "00000000-0000-4000-8000-000000000000",
      { kind: "read", scopeAccountId: null },
      { db: database.db, provider: fakeProvider([]), now },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("not-found");
  });

  it("keeps a thread starred when a star is undone", async () => {
    const seeded = await seedThread("actions-star@example.com");
    const provider = fakeProvider([]);
    const starred = await applyMailAction(
      seeded.threadId,
      { kind: "star", scopeAccountId: null },
      { db: database.db, provider, now },
    );
    expect(starred.ok).toBe(true);
    if (!starred.ok) return;

    const rows = await database.db
      .select({ isStarred: messages.isStarred })
      .from(messages)
      .where(eq(messages.accountId, seeded.accountId));
    expect(rows.every((row) => row.isStarred)).toBe(true);

    const undone = await undoMailAction(starred.undoId, { db: database.db, provider, now });
    expect(undone.ok).toBe(true);
    const restored = await database.db
      .select({ isStarred: messages.isStarred })
      .from(messages)
      .where(eq(messages.accountId, seeded.accountId));
    expect(restored.every((row) => !row.isStarred)).toBe(true);
  });
});
