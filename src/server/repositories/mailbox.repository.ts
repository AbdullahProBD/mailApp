import "server-only";

import { and, desc, eq, inArray, type SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { folders, labels, mailAccounts, messageLabels, messages, threads } from "@/lib/db/schema";
import {
  MAILBOX_PAGE_SIZE,
  MAILBOX_VIEWS,
  MAX_MAILBOX_PAGE_SIZE,
  type MailboxView,
  type MailboxViewCount,
} from "@/lib/mail/mailbox";
import type { MailSearch } from "@/lib/mail/search";
import type { MailFolderKind } from "@/lib/mail/sync";
import { decodeMailboxCursor, encodeMailboxCursor } from "@/server/services/mailbox-cursor";

export interface MailboxThreadSummary {
  id: string;
  accountId: string;
  accountName: string;
  accountColor: string | null;
  subject: string | null;
  snippet: string | null;
  lastMessageAt: Date;
  messageCount: number;
  isRead: boolean;
  isStarred: boolean;
  latestSenderName: string | null;
  latestSenderAddress: string;
  hasAttachments: boolean;
  latestFolderKind: MailFolderKind | null;
}

export interface MailboxPage {
  items: MailboxThreadSummary[];
  nextCursor: string | null;
}

export interface MailboxFolderSummary {
  id: string;
  accountId: string;
  accountName: string;
  accountColor: string | null;
  name: string;
  kind: MailFolderKind;
  parentId: string | null;
  color: string | null;
  depth: number;
  unreadCount: number;
  totalCount: number;
}

export interface MailboxNavigation {
  views: MailboxViewCount[];
  folders: MailboxFolderSummary[];
}

const mailboxQuerySchema = z.object({
  accountId: z.uuid().optional(),
  folderId: z.uuid().optional(),
  view: z.enum(MAILBOX_VIEWS).default("inbox"),
  cursor: z.string().max(400).nullish(),
  limit: z.int().min(1).max(MAX_MAILBOX_PAGE_SIZE).default(MAILBOX_PAGE_SIZE),
});

export type MailboxQuery = z.input<typeof mailboxQuerySchema> & {
  /** Internal parsed search; the HTTP routes parse it separately. */
  search?: MailSearch;
};

function accountCondition(column: typeof threads.accountId, accountId: string | undefined): SQL[] {
  return accountId ? [eq(column, accountId)] : [];
}

function searchCondition(search: MailSearch): SQL {
  const clauses: SQL[] = [];
  if (search.terms.length > 0) {
    clauses.push(
      sql`${messages.searchVector} @@ plainto_tsquery('simple', ${search.terms.join(" ")})`,
    );
  }
  for (const value of search.from) {
    clauses.push(
      sql`(strpos(lower(${messages.fromAddress}), lower(${value})) > 0 OR strpos(lower(coalesce(${messages.fromName}, '')), lower(${value})) > 0)`,
    );
  }
  for (const value of search.subject) {
    clauses.push(sql`strpos(lower(coalesce(${messages.subject}, '')), lower(${value})) > 0`);
  }
  for (const value of search.to) {
    clauses.push(
      sql`EXISTS (
        SELECT 1 FROM jsonb_array_elements(${messages.toAddresses}) AS recipient
        WHERE strpos(lower(coalesce(recipient->>'address', '')), lower(${value})) > 0
          OR strpos(lower(coalesce(recipient->>'name', '')), lower(${value})) > 0
      )`,
    );
  }
  if (search.hasAttachment) clauses.push(sql`${messages.hasAttachments} = true`);
  if (search.isRead !== undefined) clauses.push(eq(messages.isRead, search.isRead));
  if (search.isStarred !== undefined) clauses.push(eq(messages.isStarred, search.isStarred));
  if (search.after) {
    clauses.push(sql`${messages.receivedAt} >= ${search.after.toISOString()}::timestamptz`);
  }
  if (search.before) {
    clauses.push(sql`${messages.receivedAt} < ${search.before.toISOString()}::timestamptz`);
  }
  for (const value of search.labels) {
    clauses.push(
      sql`EXISTS (
        SELECT 1 FROM ${messageLabels}
        INNER JOIN ${labels} ON ${labels.id} = ${messageLabels.labelId}
        WHERE ${messageLabels.messageId} = ${messages.id}
          AND strpos(lower(${labels.name}), lower(${value})) > 0
      )`,
    );
  }
  for (const value of search.accounts) {
    clauses.push(
      sql`EXISTS (
        SELECT 1 FROM ${mailAccounts}
        WHERE ${mailAccounts.id} = ${messages.accountId}
          AND (strpos(lower(${mailAccounts.address}), lower(${value})) > 0
            OR strpos(lower(${mailAccounts.displayName}), lower(${value})) > 0)
      )`,
    );
  }

  if (clauses.length === 0) return sql`true`;
  return sql`EXISTS (
    SELECT 1 FROM ${messages}
    WHERE ${messages.threadId} = ${threads.id}
      AND ${sql.join(clauses, sql` AND `)}
  )`;
}

/**
 * Lists one page of conversations, newest first.
 *
 * Pagination is keyset on `(last_message_at, id)` so a page never shifts when
 * new mail arrives. A conversation is only returned when it has at least one
 * message, and folder views match a message inside a folder of that kind.
 */
export async function listMailboxThreads(
  input: MailboxQuery,
  db: DbExecutor = getDb(),
): Promise<MailboxPage> {
  const query = mailboxQuerySchema.parse(input);
  const cursor = decodeMailboxCursor(query.cursor);
  const conditions: SQL[] = [
    sql`EXISTS (SELECT 1 FROM ${messages} WHERE ${messages.threadId} = ${threads.id})`,
  ];

  conditions.push(...accountCondition(threads.accountId, query.accountId));
  if (input.search) conditions.push(searchCondition(input.search));

  if (query.folderId) {
    conditions.push(
      sql`EXISTS (
        SELECT 1 FROM ${messages}
        WHERE ${messages.threadId} = ${threads.id}
          AND ${messages.folderId} = ${query.folderId}
      )`,
    );
  } else if (query.view !== "all" && query.view !== "starred") {
    conditions.push(
      sql`EXISTS (
        SELECT 1 FROM ${messages}
        INNER JOIN ${folders} ON ${folders.id} = ${messages.folderId}
        WHERE ${messages.threadId} = ${threads.id}
          AND ${folders.kind} = ${query.view}
      )`,
    );
  }

  if (query.view === "starred") {
    conditions.push(eq(threads.isStarred, true));
  }

  if (cursor) {
    conditions.push(
      sql`(${threads.lastMessageAt}, ${threads.id}) < (${cursor.lastMessageAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`,
    );
  }

  const rows = await db
    .select({
      id: threads.id,
      accountId: threads.accountId,
      accountName: mailAccounts.displayName,
      accountColor: mailAccounts.iconColor,
      subject: threads.subject,
      snippet: threads.snippet,
      lastMessageAt: threads.lastMessageAt,
      messageCount: threads.messageCount,
      isRead: threads.isRead,
      isStarred: threads.isStarred,
    })
    .from(threads)
    .innerJoin(mailAccounts, eq(threads.accountId, mailAccounts.id))
    .where(and(...conditions))
    .orderBy(desc(threads.lastMessageAt), desc(threads.id))
    .limit(query.limit + 1);

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;

  const latestByThread = new Map<
    string,
    { fromAddress: string; fromName: string | null; hasAttachments: boolean; kind: string | null }
  >();
  if (pageRows.length > 0) {
    const latestRows = await db
      .selectDistinctOn([messages.threadId], {
        threadId: messages.threadId,
        fromAddress: messages.fromAddress,
        fromName: messages.fromName,
        hasAttachments: messages.hasAttachments,
        kind: folders.kind,
      })
      .from(messages)
      .leftJoin(folders, eq(messages.folderId, folders.id))
      .where(
        inArray(
          messages.threadId,
          pageRows.map((row) => row.id),
        ),
      )
      .orderBy(messages.threadId, desc(messages.receivedAt), desc(messages.id));

    for (const row of latestRows) {
      if (!row.threadId) continue;
      latestByThread.set(row.threadId, {
        fromAddress: row.fromAddress,
        fromName: row.fromName,
        hasAttachments: row.hasAttachments,
        kind: row.kind,
      });
    }
  }

  const items: MailboxThreadSummary[] = pageRows.map((row) => {
    const latest = latestByThread.get(row.id);
    return {
      id: row.id,
      accountId: row.accountId,
      accountName: row.accountName,
      accountColor: row.accountColor,
      subject: row.subject,
      snippet: row.snippet,
      lastMessageAt: row.lastMessageAt,
      messageCount: row.messageCount,
      isRead: row.isRead,
      isStarred: row.isStarred,
      latestSenderName: latest?.fromName ?? null,
      latestSenderAddress: latest?.fromAddress ?? row.accountName,
      hasAttachments: latest?.hasAttachments ?? false,
      latestFolderKind: (latest?.kind as MailFolderKind | undefined) ?? null,
    };
  });

  const last = pageRows.at(-1);
  return {
    items,
    nextCursor: hasMore && last ? encodeMailboxCursor(new Date(last.lastMessageAt), last.id) : null,
  };
}

function folderDepth(folderId: string, byId: Map<string, { parentId: string | null }>): number {
  let depth = 0;
  let current = byId.get(folderId)?.parentId ?? null;
  const seen = new Set<string>([folderId]);
  // Corrupt or cyclic provider data must never make the nav hang.
  while (current && depth < 5 && !seen.has(current)) {
    seen.add(current);
    depth += 1;
    current = byId.get(current)?.parentId ?? null;
  }
  return depth;
}

/**
 * Builds the navigation rail: standard views with real unread/total counts plus
 * the provider's custom folders. Counts come from stored messages, not the
 * last IMAP STATUS snapshot, so they agree with the list after every sync.
 */
export async function listMailboxNavigation(
  accountId?: string,
  db: DbExecutor = getDb(),
): Promise<MailboxNavigation> {
  const kindCounts = new Map<string, { unread: number; total: number }>();
  const totals = new Map<MailboxView, { unread: number; total: number }>();

  const [kindRows, threadRows, folderRows] = await Promise.all([
    db
      .select({
        kind: folders.kind,
        unread: sql<number>`(count(distinct ${threads.id}) FILTER (WHERE NOT ${threads.isRead}))::int`,
        total: sql<number>`count(distinct ${threads.id})::int`,
      })
      .from(messages)
      .innerJoin(folders, eq(messages.folderId, folders.id))
      .innerJoin(threads, eq(messages.threadId, threads.id))
      .where(accountId ? eq(messages.accountId, accountId) : undefined)
      .groupBy(folders.kind),
    db
      .select({
        unread: sql<number>`(count(*) FILTER (WHERE NOT ${threads.isRead}))::int`,
        total: sql<number>`count(*)::int`,
        starred: sql<number>`(count(*) FILTER (WHERE ${threads.isStarred}))::int`,
      })
      .from(threads)
      .where(accountId ? eq(threads.accountId, accountId) : undefined),
    db
      .select({
        id: folders.id,
        accountId: folders.accountId,
        accountName: mailAccounts.displayName,
        accountColor: mailAccounts.iconColor,
        name: folders.name,
        kind: folders.kind,
        parentId: folders.parentId,
        color: folders.color,
        sortOrder: folders.sortOrder,
        accountSortOrder: mailAccounts.sortOrder,
      })
      .from(folders)
      .innerJoin(mailAccounts, eq(folders.accountId, mailAccounts.id))
      .where(
        and(eq(folders.kind, "custom"), accountId ? eq(folders.accountId, accountId) : undefined),
      )
      .orderBy(mailAccounts.sortOrder, folders.sortOrder, folders.name),
  ]);

  for (const row of kindRows) {
    kindCounts.set(row.kind, { unread: row.unread, total: row.total });
  }
  const threadTotals = threadRows[0] ?? { unread: 0, total: 0, starred: 0 };
  totals.set("all", { unread: threadTotals.unread, total: threadTotals.total });
  totals.set("starred", { unread: 0, total: threadTotals.starred });

  const folderIds = folderRows.map((row) => row.id);
  const folderCounts = new Map<string, { unread: number; total: number }>();
  if (folderIds.length > 0) {
    const countRows = await db
      .select({
        folderId: messages.folderId,
        unread: sql<number>`(count(distinct ${threads.id}) FILTER (WHERE NOT ${threads.isRead}))::int`,
        total: sql<number>`count(distinct ${threads.id})::int`,
      })
      .from(messages)
      .innerJoin(threads, eq(messages.threadId, threads.id))
      .where(
        and(
          inArray(messages.folderId, folderIds),
          accountId ? eq(messages.accountId, accountId) : undefined,
        ),
      )
      .groupBy(messages.folderId);
    for (const row of countRows) {
      if (!row.folderId) continue;
      folderCounts.set(row.folderId, { unread: row.unread, total: row.total });
    }
  }

  const byId = new Map(folderRows.map((row) => [row.id, { parentId: row.parentId }]));
  const foldersView: MailboxFolderSummary[] = folderRows.map((row) => {
    const counts = folderCounts.get(row.id);
    return {
      id: row.id,
      accountId: row.accountId,
      accountName: row.accountName,
      accountColor: row.accountColor,
      name: row.name,
      kind: row.kind as MailFolderKind,
      parentId: row.parentId,
      color: row.color,
      depth: folderDepth(row.id, byId),
      unreadCount: counts?.unread ?? 0,
      totalCount: counts?.total ?? 0,
    };
  });

  const views: MailboxViewCount[] = MAILBOX_VIEWS.map((view) => {
    if (view === "all" || view === "starred") {
      const counts = totals.get(view) ?? { unread: 0, total: 0 };
      return { view, unreadCount: counts.unread, totalCount: counts.total };
    }
    const counts = kindCounts.get(view) ?? { unread: 0, total: 0 };
    return { view, unreadCount: counts.unread, totalCount: counts.total };
  });

  return { views, folders: foldersView };
}
