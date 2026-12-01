import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { labels, messageLabels, messages } from "@/lib/db/schema";
import type { SyncMessage } from "@/lib/mail/sync";
import { describeMailSearch, isEmptyMailSearch, parseMailSearch } from "@/lib/mail/search";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { upsertSyncFolders, upsertSyncMessages } from "@/server/repositories/mail-sync.repository";
import { listMailboxThreads } from "@/server/repositories/mailbox.repository";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function syncMessage(
  id: string,
  from: { address: string; name: string | null },
  subject: string,
  snippet: string,
  overrides: Partial<SyncMessage> = {},
): SyncMessage {
  return {
    providerMessageId: id,
    folderProviderId: "INBOX",
    messageIdHeader: `<${id}@example.com>`,
    inReplyTo: null,
    references: [],
    from,
    to: [{ address: "owner@example.com", name: "Owner" }],
    cc: [],
    subject,
    snippet,
    receivedAt: new Date("2026-02-10T10:00:00Z"),
    sizeBytes: 500,
    isRead: true,
    isStarred: false,
    isFlagged: false,
    isDraft: false,
    hasAttachments: false,
    ...overrides,
  };
}

async function seedAccount(
  address: string,
  messages: SyncMessage[],
): Promise<{ accountId: string }> {
  const account = await createMailAccount(
    {
      providerType: "imap",
      address,
      displayName: address.split("@")[0] ?? address,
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
        unreadCount: messages.filter((message) => !message.isRead).length,
        totalCount: messages.length,
      },
    ],
    database.db,
  );
  await upsertSyncMessages(account.id, messages, folderIds, database.db);
  return { accountId: account.id };
}

describe("mail search grammar", () => {
  it("parses free text and documented operators", () => {
    const search = parseMailSearch(
      'quarterly review from:Avery subject:"design review" has:attachment is:unread after:2026-02-01 before:2026-03-01 label:work account:owner@example.com',
    );
    expect(search.terms).toEqual(["quarterly", "review"]);
    expect(search.from).toEqual(["Avery"]);
    expect(search.subject).toEqual(["design review"]);
    expect(search.hasAttachment).toBe(true);
    expect(search.isRead).toBe(false);
    expect(search.before?.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(search.after?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(search.labels).toEqual(["work"]);
    expect(search.accounts).toEqual(["owner@example.com"]);
    expect(search.warnings).toEqual([]);
    expect(isEmptyMailSearch(search)).toBe(false);
    expect(describeMailSearch(search)).toBe("“quarterly review”");
  });

  it("keeps unknown operators as plain text", () => {
    const search = parseMailSearch("foo:bar normal");
    expect(search.terms).toEqual(["foo:bar", "normal"]);
    expect(search.from).toEqual([]);
  });

  it("warns about invalid values without dropping valid terms", () => {
    const search = parseMailSearch(
      "hello has:image is:important before:not-a-date after:2026-02-01",
    );
    expect(search.terms).toEqual(["hello"]);
    expect(search.after?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(search.warnings).toHaveLength(3);
    expect(search.warnings.join(" ")).toContain("has:image");
    expect(search.warnings.join(" ")).toContain("is:important");
    expect(search.warnings.join(" ")).toContain("before:not-a-date");
  });

  it("recognises an empty query and a filter-only query", () => {
    expect(isEmptyMailSearch(parseMailSearch("   "))).toBe(true);
    const filterOnly = parseMailSearch("is:starred has:attachment");
    expect(isEmptyMailSearch(filterOnly)).toBe(false);
    expect(describeMailSearch(filterOnly)).toContain("starred");
  });
});

async function seedSearchData(): Promise<{
  firstAccountId: string;
  secondAccountId: string;
}> {
  const first = await seedAccount("first@example.com", [
    syncMessage(
      "first-1",
      { address: "avery@example.com", name: "Avery Longsender" },
      "Quarterly planning notes",
      "The roadmap and hiring plan",
      {
        isRead: false,
        isStarred: true,
        hasAttachments: true,
        receivedAt: new Date("2026-02-20T10:00:00Z"),
      },
    ),
    syncMessage(
      "first-2",
      { address: "bookshop@example.com", name: "Bookshop" },
      "Your receipt",
      "Order 2041",
      { receivedAt: new Date("2026-02-15T10:00:00Z") },
    ),
  ]);
  const second = await seedAccount("second@example.com", [
    syncMessage(
      "second-1",
      { address: "mina@example.com", name: "Mina Park" },
      "Design review: reader typography",
      "The type scale and line height",
      { receivedAt: new Date("2026-01-10T10:00:00Z") },
    ),
  ]);

  const labelRows = await database.db
    .insert(labels)
    .values({ accountId: first.accountId, name: "Work", color: "#2563eb" })
    .returning({ id: labels.id });
  const workLabelId = labelRows[0]?.id;
  if (!workLabelId) throw new Error("label seed failed");
  const messageRows = await database.db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.providerMessageId, "first-2"));
  const receipt = messageRows[0];
  if (!receipt) throw new Error("message seed failed");
  await database.db.insert(messageLabels).values({ messageId: receipt.id, labelId: workLabelId });
  await database.db.insert(labels).values({
    accountId: second.accountId,
    name: "Design",
  });

  return {
    firstAccountId: first.accountId,
    secondAccountId: second.accountId,
  };
}

describe("mail search repository", () => {
  let data: Awaited<ReturnType<typeof seedSearchData>>;

  beforeAll(async () => {
    data = await seedSearchData();
  });

  async function search(query: string, extra: { accountId?: string; limit?: number } = {}) {
    return listMailboxThreads(
      {
        view: "all",
        search: parseMailSearch(query),
        ...(extra.accountId ? { accountId: extra.accountId } : {}),
        ...(extra.limit ? { limit: extra.limit } : {}),
      },
      database.db,
    );
  }

  it("finds free text in the subject, snippet and sender fields", async () => {
    expect((await search("quarterly")).items).toHaveLength(1);
    expect((await search("roadmap")).items).toHaveLength(1);
    expect((await search("avery")).items).toHaveLength(1);
    expect((await search("typography")).items).toHaveLength(1);
    expect((await search("nothing-matches")).items).toHaveLength(0);
  });

  it("matches from, to and subject operators", async () => {
    expect((await search("from:bookshop")).items).toHaveLength(1);
    expect((await search("from:Avery")).items).toHaveLength(1);
    expect((await search("to:owner@example.com")).items).toHaveLength(3);
    expect((await search("subject:design")).items).toHaveLength(1);
    expect((await search('subject:"planning notes"')).items).toHaveLength(1);
  });

  it("matches flags, attachments, dates and labels", async () => {
    expect((await search("is:unread")).items).toHaveLength(1);
    expect((await search("is:starred")).items).toHaveLength(1);
    expect((await search("has:attachment")).items).toHaveLength(1);
    expect((await search("after:2026-02-01")).items).toHaveLength(2);
    expect((await search("before:2026-02-01")).items).toHaveLength(1);
    expect((await search("label:work")).items).toHaveLength(1);
  });

  it("scopes by account and combines operators", async () => {
    const first = await search("", { accountId: data.firstAccountId });
    expect(first.items).toHaveLength(2);
    const second = await search("", { accountId: data.secondAccountId });
    expect(second.items).toHaveLength(1);
    expect((await search("account:first@example.com")).items).toHaveLength(2);
    expect((await search("from:bookshop is:unread")).items).toHaveLength(0);
    expect((await search("from:bookshop has:attachment")).items).toHaveLength(0);
  });

  it("paginates search results with a cursor", async () => {
    const first = await search("", { limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const next = await listMailboxThreads(
      {
        view: "all",
        search: parseMailSearch(""),
        limit: 1,
        cursor: first.nextCursor,
      },
      database.db,
    );
    expect(next.items).toHaveLength(1);
    expect(next.items[0]?.id).not.toBe(first.items[0]?.id);
  });
});
