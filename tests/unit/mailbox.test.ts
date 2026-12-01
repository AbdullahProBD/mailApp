import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SyncMessage } from "@/lib/mail/sync";
import {
  createMailAccount,
  type MailAccount,
} from "@/server/repositories/mail-accounts.repository";
import {
  listMailboxNavigation,
  listMailboxThreads,
} from "@/server/repositories/mailbox.repository";
import { upsertSyncFolders, upsertSyncMessages } from "@/server/repositories/mail-sync.repository";
import type { OwnerProfile } from "@/server/repositories/owner-profile.repository";
import { MailboxCursorError } from "@/server/services/mailbox-cursor";
import { toMailboxThreadView } from "@/server/services/mailbox-view.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
let accountA: MailAccount;
let accountB: MailAccount;
let foldersA: Map<string, string>;
let foldersB: Map<string, string>;

function message(
  overrides: Partial<SyncMessage> & Pick<SyncMessage, "providerMessageId" | "folderProviderId">,
): SyncMessage {
  const base: SyncMessage = {
    providerMessageId: overrides.providerMessageId,
    folderProviderId: overrides.folderProviderId,
    messageIdHeader: `<${overrides.providerMessageId}@example.com>`,
    inReplyTo: null,
    references: [],
    from: { address: "sender@example.com", name: "Sender" },
    to: [{ address: "owner@example.com", name: null }],
    cc: [],
    subject: "Subject",
    snippet: "Snippet",
    receivedAt: new Date("2026-03-01T08:00:00Z"),
    sizeBytes: 1000,
    isRead: false,
    isStarred: false,
    isFlagged: false,
    isDraft: false,
    hasAttachments: false,
  };
  return { ...base, ...overrides };
}

beforeAll(async () => {
  database = await createTestDatabase();

  accountA = await createMailAccount(
    {
      providerType: "imap",
      address: "a@example.com",
      displayName: "Account A",
      iconColor: "#3b82f6",
    },
    database.db,
  );
  accountB = await createMailAccount(
    {
      providerType: "imap",
      address: "b@example.com",
      displayName: "Account B",
      iconColor: "#ef4444",
    },
    database.db,
  );

  foldersA = await upsertSyncFolders(
    accountA.id,
    [
      {
        providerId: "INBOX",
        name: "Inbox",
        kind: "inbox",
        parentProviderId: null,
        unreadCount: 0,
        totalCount: 0,
      },
      {
        providerId: "Sent",
        name: "Sent",
        kind: "sent",
        parentProviderId: null,
        unreadCount: 0,
        totalCount: 0,
      },
      {
        providerId: "Projects",
        name: "Projects",
        kind: "custom",
        parentProviderId: null,
        unreadCount: 0,
        totalCount: 0,
      },
      {
        providerId: "Projects/Archive",
        name: "Archive",
        kind: "custom",
        parentProviderId: "Projects",
        unreadCount: 0,
        totalCount: 0,
      },
    ],
    database.db,
  );
  foldersB = await upsertSyncFolders(
    accountB.id,
    [
      {
        providerId: "INBOX",
        name: "Inbox",
        kind: "inbox",
        parentProviderId: null,
        unreadCount: 0,
        totalCount: 0,
      },
    ],
    database.db,
  );

  await upsertSyncMessages(
    accountA.id,
    [
      message({
        providerMessageId: "a1",
        folderProviderId: "INBOX",
        messageIdHeader: "<a1@example.com>",
        from: { address: "alice@example.com", name: "Alice" },
        subject: "First conversation",
        snippet: "First body",
        receivedAt: new Date("2026-03-01T10:00:00Z"),
        isRead: true,
      }),
      message({
        providerMessageId: "a1-reply",
        folderProviderId: "INBOX",
        messageIdHeader: "<a1-reply@example.com>",
        inReplyTo: "<a1@example.com>",
        references: ["<a1@example.com>"],
        from: { address: "bob@example.com", name: "Bob" },
        subject: "Re: First conversation",
        snippet: "Latest reply",
        receivedAt: new Date("2026-03-01T12:00:00Z"),
        isRead: true,
      }),
      message({
        providerMessageId: "a2",
        folderProviderId: "INBOX",
        from: { address: "carol@example.com", name: "Carol" },
        subject: "Starred message",
        receivedAt: new Date("2026-03-01T11:00:00Z"),
        isStarred: true,
        hasAttachments: true,
      }),
      message({
        providerMessageId: "a3",
        folderProviderId: "Projects",
        from: { address: "dave@example.com", name: "Dave" },
        subject: "Project update",
        receivedAt: new Date("2026-03-01T09:00:00Z"),
      }),
      message({
        providerMessageId: "a4",
        folderProviderId: "Projects/Archive",
        from: { address: "erin@example.com", name: "Erin" },
        subject: "Archived project",
        receivedAt: new Date("2026-03-01T08:00:00Z"),
        isRead: true,
      }),
    ],
    foldersA,
    database.db,
  );

  await upsertSyncMessages(
    accountB.id,
    [
      message({
        providerMessageId: "b1",
        folderProviderId: "INBOX",
        from: { address: "frank@example.com", name: "Frank" },
        subject: "B newest",
        receivedAt: new Date("2026-03-01T13:00:00Z"),
      }),
    ],
    foldersB,
    database.db,
  );
});

afterAll(async () => {
  await database.close();
});

describe("mailbox thread pages", () => {
  it("orders by newest message and paginates without duplicates", async () => {
    const first = await listMailboxThreads({ view: "inbox", limit: 2 }, database.db);
    expect(first.items.map((item) => item.subject)).toEqual(["B newest", "Re: First conversation"]);
    expect(first.nextCursor).not.toBeNull();

    const conversation = first.items[1];
    expect(conversation?.messageCount).toBe(2);
    expect(conversation?.latestSenderAddress).toBe("bob@example.com");
    expect(conversation?.latestSenderName).toBe("Bob");
    expect(conversation?.snippet).toBe("Latest reply");
    expect(conversation?.accountColor).toBe("#3b82f6");
    expect(conversation?.latestFolderKind).toBe("inbox");

    const second = await listMailboxThreads(
      { view: "inbox", limit: 2, cursor: first.nextCursor },
      database.db,
    );
    expect(second.items.map((item) => item.subject)).toEqual(["Starred message"]);
    expect(second.nextCursor).toBeNull();

    const ids = new Set([...first.items, ...second.items].map((item) => item.id));
    expect(ids.size).toBe(3);
  });

  it("filters by account, star, custom folder and nested folder", async () => {
    const accountOnly = await listMailboxThreads(
      { view: "all", accountId: accountB.id },
      database.db,
    );
    expect(accountOnly.items.map((item) => item.subject)).toEqual(["B newest"]);

    const starred = await listMailboxThreads({ view: "starred" }, database.db);
    expect(starred.items.map((item) => item.subject)).toEqual(["Starred message"]);
    expect(starred.items[0]?.isStarred).toBe(true);

    const projects = await listMailboxThreads(
      { view: "all", folderId: foldersA.get("Projects") ?? "" },
      database.db,
    );
    expect(projects.items.map((item) => item.subject)).toEqual(["Project update"]);

    const nested = await listMailboxThreads(
      { view: "all", folderId: foldersA.get("Projects/Archive") ?? "" },
      database.db,
    );
    expect(nested.items.map((item) => item.subject)).toEqual(["Archived project"]);
  });

  it("rejects a malformed cursor instead of restarting the page", async () => {
    await expect(
      listMailboxThreads({ view: "inbox", cursor: "not-a-valid-cursor" }, database.db),
    ).rejects.toBeInstanceOf(MailboxCursorError);
  });

  it("lists all conversations, including custom folders", async () => {
    const all = await listMailboxThreads({ view: "all" }, database.db);
    expect(all.items.map((item) => item.subject)).toEqual([
      "B newest",
      "Re: First conversation",
      "Starred message",
      "Project update",
      "Archived project",
    ]);
    expect(all.nextCursor).toBeNull();
  });
});

describe("mailbox rows", () => {
  it("formats a full tooltip timestamp without seconds", () => {
    const owner = { timezone: "UTC", locale: "en-GB", hourCycle: 24 } as OwnerProfile;
    const view = toMailboxThreadView(
      {
        id: "8e7f0c36-8f7f-4f50-9c0a-6f1a6a0b7c11",
        accountId: "7a2a4f67-7d1f-4f40-a2c2-6b1f5a9c8d22",
        accountName: "Work",
        accountColor: "#3b82f6",
        subject: "Hello",
        snippet: null,
        lastMessageAt: new Date("2026-03-01T14:05:30Z"),
        messageCount: 1,
        isRead: false,
        isStarred: false,
        latestSenderName: "Sender",
        latestSenderAddress: "sender@example.com",
        hasAttachments: false,
        latestFolderKind: "inbox",
      },
      owner,
      new Date("2026-03-01T20:00:00Z"),
    );

    expect(view.receivedLabel).toBe("14:05");
    expect(view.receivedFullLabel).toBe("1 Mar 2026, 14:05");
    expect(view.receivedFullLabel).not.toMatch(/\d{2}:\d{2}:\d{2}/u);
  });
});

describe("mailbox navigation", () => {
  it("counts standard views and custom folders across accounts", async () => {
    const navigation = await listMailboxNavigation(undefined, database.db);
    const views = new Map(navigation.views.map((view) => [view.view, view]));

    expect(views.get("all")).toMatchObject({ totalCount: 5, unreadCount: 3 });
    expect(views.get("inbox")).toMatchObject({ totalCount: 3, unreadCount: 2 });
    expect(views.get("starred")).toMatchObject({ totalCount: 1 });
    expect(views.get("sent")).toMatchObject({ totalCount: 0, unreadCount: 0 });

    const projects = navigation.folders.find((folder) => folder.id === foldersA.get("Projects"));
    expect(projects).toMatchObject({
      name: "Projects",
      depth: 0,
      totalCount: 1,
      unreadCount: 1,
      accountName: "Account A",
    });

    const archive = navigation.folders.find(
      (folder) => folder.id === foldersA.get("Projects/Archive"),
    );
    expect(archive).toMatchObject({ name: "Archive", depth: 1, totalCount: 1, unreadCount: 0 });
  });

  it("narrows counts to one account", async () => {
    const navigation = await listMailboxNavigation(accountA.id, database.db);
    const views = new Map(navigation.views.map((view) => [view.view, view]));
    expect(views.get("all")).toMatchObject({ totalCount: 4, unreadCount: 2 });
    expect(views.get("inbox")).toMatchObject({ totalCount: 2, unreadCount: 1 });
    expect(navigation.folders).toHaveLength(2);
    expect(navigation.folders.every((folder) => folder.accountId === accountA.id)).toBe(true);
  });
});
