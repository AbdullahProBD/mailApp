import "server-only";

import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { folders, mailSyncState, messages, threads } from "@/lib/db/schema";
import { parseAuthenticationResults } from "@/lib/mail/authentication";
import type { SyncFolder, SyncMessage } from "@/lib/mail/sync";

export interface SyncStatus {
  accountId: string;
  cursor: Record<string, unknown>;
  leaseExpiresAt: Date | null;
  lastStartedAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  lastResult: Record<string, unknown>;
  consecutiveFailures: number;
  nextAttemptAt: Date | null;
}

function toStatus(row: typeof mailSyncState.$inferSelect): SyncStatus {
  return {
    accountId: row.accountId,
    cursor:
      row.cursor && typeof row.cursor === "object" && !Array.isArray(row.cursor)
        ? (row.cursor as Record<string, unknown>)
        : {},
    leaseExpiresAt: row.leaseExpiresAt ?? null,
    lastStartedAt: row.lastStartedAt ?? null,
    lastSuccessAt: row.lastSuccessAt ?? null,
    lastError: row.lastError ?? null,
    lastErrorAt: row.lastErrorAt ?? null,
    lastResult:
      row.lastResult && typeof row.lastResult === "object" && !Array.isArray(row.lastResult)
        ? (row.lastResult as Record<string, unknown>)
        : {},
    consecutiveFailures: row.consecutiveFailures,
    nextAttemptAt: row.nextAttemptAt ?? null,
  };
}

export async function getSyncStatus(
  accountId: string,
  db: DbExecutor = getDb(),
): Promise<SyncStatus | null> {
  const rows = await db
    .select()
    .from(mailSyncState)
    .where(eq(mailSyncState.accountId, accountId))
    .limit(1);
  const row = rows[0];
  return row ? toStatus(row) : null;
}

export async function listSyncStatuses(
  accountIds: readonly string[],
  db: DbExecutor = getDb(),
): Promise<Map<string, SyncStatus>> {
  if (accountIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(mailSyncState)
    .where(inArray(mailSyncState.accountId, [...accountIds]));
  return new Map(rows.map((row) => [row.accountId, toStatus(row)]));
}

/**
 * Claims a time-limited lease. The conditional update is atomic, so two
 * serverless invocations can never sync the same account at once.
 */
export async function claimSyncLease(
  accountId: string,
  leaseMs: number,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<boolean> {
  await db.insert(mailSyncState).values({ accountId }).onConflictDoNothing();

  const rows = await db
    .update(mailSyncState)
    .set({
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
      lastStartedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(mailSyncState.accountId, accountId),
        or(isNull(mailSyncState.leaseExpiresAt), lt(mailSyncState.leaseExpiresAt, now)),
      ),
    )
    .returning({ accountId: mailSyncState.accountId });
  return rows.length === 1;
}

export async function completeSyncSuccess(
  accountId: string,
  input: {
    cursor: Record<string, unknown>;
    result: Record<string, unknown>;
    now?: Date;
  },
  db: DbExecutor = getDb(),
): Promise<void> {
  const now = input.now ?? new Date();
  await db
    .update(mailSyncState)
    .set({
      cursor: input.cursor,
      lastResult: input.result,
      lastSuccessAt: now,
      lastError: null,
      lastErrorAt: null,
      consecutiveFailures: 0,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      updatedAt: now,
    })
    .where(eq(mailSyncState.accountId, accountId));
}

/** Records a failure and schedules exponential backoff, capped at one hour. */
export async function recordSyncFailure(
  accountId: string,
  error: string,
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<number> {
  const current = await getSyncStatus(accountId, db);
  const failures = Math.min((current?.consecutiveFailures ?? 0) + 1, 1000);
  const delayMinutes = Math.min(5 * 2 ** Math.min(failures - 1, 4), 60);
  await db
    .update(mailSyncState)
    .set({
      lastError: error.slice(0, 1000),
      lastErrorAt: now,
      consecutiveFailures: failures,
      nextAttemptAt: new Date(now.getTime() + delayMinutes * 60_000),
      leaseExpiresAt: null,
      updatedAt: now,
    })
    .where(eq(mailSyncState.accountId, accountId));
  return failures;
}

/** Upserts folder metadata and returns provider id → local id. */
export async function upsertSyncFolders(
  accountId: string,
  syncFolders: readonly SyncFolder[],
  db: DbExecutor = getDb(),
): Promise<Map<string, string>> {
  const idByProvider = new Map<string, string>();

  for (const folder of syncFolders) {
    const rows = await db
      .insert(folders)
      .values({
        accountId,
        providerFolderId: folder.providerId,
        name: folder.name,
        kind: folder.kind,
        unreadCount: folder.unreadCount,
        totalCount: folder.totalCount,
      })
      .onConflictDoUpdate({
        target: [folders.accountId, folders.providerFolderId],
        set: {
          name: folder.name,
          kind: folder.kind,
          unreadCount: folder.unreadCount,
          totalCount: folder.totalCount,
          updatedAt: new Date(),
        },
      })
      .returning({ id: folders.id });
    const row = rows[0];
    if (row) idByProvider.set(folder.providerId, row.id);
  }

  // Resolve parents after every folder exists.
  for (const folder of syncFolders) {
    if (!folder.parentProviderId) continue;
    const parentId = idByProvider.get(folder.parentProviderId);
    const folderId = idByProvider.get(folder.providerId);
    if (parentId && folderId) {
      await db
        .update(folders)
        .set({ parentId })
        .where(and(eq(folders.id, folderId), eq(folders.accountId, accountId)));
    }
  }

  return idByProvider;
}

function threadKey(message: SyncMessage): string {
  const root = message.references[0] ?? message.inReplyTo ?? message.messageIdHeader;
  return (root ?? message.providerMessageId).trim().slice(0, 900);
}

/**
 * Idempotent header upsert. Threads are grouped by the first reference (or
 * Message-ID fallback), then aggregates are recomputed for the whole account.
 */
export async function upsertSyncMessages(
  accountId: string,
  syncMessages: readonly SyncMessage[],
  folderIds: ReadonlyMap<string, string>,
  db: DbExecutor = getDb(),
): Promise<number> {
  const result = await persistSyncBatch(
    accountId,
    { messages: syncMessages, removedMessageIds: [] },
    folderIds,
    db,
  );
  return result.written;
}

export interface SyncBatchPersistence {
  messages: readonly SyncMessage[];
  /** Provider ids that must be deleted locally unless they are also in `messages`. */
  removedMessageIds: readonly string[];
  /** Provider folder ids whose local messages must be discarded first. */
  resetFolderProviderIds?: readonly string[];
}

export interface SyncPersistenceResult {
  written: number;
  removed: number;
}

const REMOVAL_CHUNK = 500;

/**
 * Applies one provider batch: tombstones first, then upserts, then thread
 * cleanup and aggregate refresh. A message that appears in both lists is kept,
 * because the provider's latest state is authoritative.
 */
export async function persistSyncBatch(
  accountId: string,
  batch: SyncBatchPersistence,
  folderIds: ReadonlyMap<string, string>,
  db: DbExecutor = getDb(),
): Promise<SyncPersistenceResult> {
  const upsertedIds = new Set(batch.messages.map((message) => message.providerMessageId));
  const removals = [
    ...new Set(
      batch.removedMessageIds
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id.length <= 900 && !upsertedIds.has(id)),
    ),
  ];
  const resetFolderIds = [
    ...new Set(
      (batch.resetFolderProviderIds ?? [])
        .map((providerId) => folderIds.get(providerId))
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (batch.messages.length === 0 && removals.length === 0 && resetFolderIds.length === 0) {
    return { written: 0, removed: 0 };
  }

  let removed = 0;
  if (resetFolderIds.length > 0) {
    const rows = await db
      .delete(messages)
      .where(and(eq(messages.accountId, accountId), inArray(messages.folderId, resetFolderIds)))
      .returning({ id: messages.id });
    removed += rows.length;
  }

  for (let start = 0; start < removals.length; start += REMOVAL_CHUNK) {
    const chunk = removals.slice(start, start + REMOVAL_CHUNK);
    const rows = await db
      .delete(messages)
      .where(and(eq(messages.accountId, accountId), inArray(messages.providerMessageId, chunk)))
      .returning({ id: messages.id });
    removed += rows.length;
  }

  if (batch.messages.length > 0) {
    const threadDefinitions = new Map<
      string,
      { subject: string | null; snippet: string | null; lastMessageAt: Date }
    >();
    for (const message of batch.messages) {
      const key = threadKey(message);
      const existing = threadDefinitions.get(key);
      if (!existing) {
        threadDefinitions.set(key, {
          subject: message.subject,
          snippet: message.snippet,
          lastMessageAt: message.receivedAt,
        });
      } else if (message.receivedAt > existing.lastMessageAt) {
        existing.subject = message.subject;
        existing.snippet = message.snippet;
        existing.lastMessageAt = message.receivedAt;
      }
    }

    const keys = [...threadDefinitions.keys()];
    await db
      .insert(threads)
      .values(
        keys.map((key) => {
          const definition = threadDefinitions.get(key);
          return {
            accountId,
            providerThreadId: key,
            subject: definition?.subject ?? null,
            snippet: definition?.snippet ?? null,
            lastMessageAt: definition?.lastMessageAt ?? new Date(),
          };
        }),
      )
      .onConflictDoNothing({ target: [threads.accountId, threads.providerThreadId] });

    const threadRows = await db
      .select({ id: threads.id, providerThreadId: threads.providerThreadId })
      .from(threads)
      .where(and(eq(threads.accountId, accountId), inArray(threads.providerThreadId, keys)));
    const threadIds = new Map(
      threadRows.map((row) => [row.providerThreadId ?? "", row.id] as const),
    );

    await db
      .insert(messages)
      .values(
        batch.messages.map((message) => {
          const authentication = parseAuthenticationResults(message.authenticationResults);
          return {
            accountId,
            threadId: threadIds.get(threadKey(message)) ?? null,
            folderId: folderIds.get(message.folderProviderId) ?? null,
            providerMessageId: message.providerMessageId,
            messageIdHeader: message.messageIdHeader,
            inReplyTo: message.inReplyTo,
            referencesHeader: message.references,
            fromAddress: message.from.address,
            fromName: message.from.name,
            toAddresses: message.to,
            ccAddresses: message.cc,
            bccAddresses: [],
            subject: message.subject,
            snippet: message.snippet,
            receivedAt: message.receivedAt,
            sizeBytes: message.sizeBytes,
            isRead: message.isRead,
            isStarred: message.isStarred,
            isFlagged: message.isFlagged,
            hasAttachments: message.hasAttachments,
            isDraft: message.isDraft,
            spfResult: authentication.spf,
            dkimResult: authentication.dkim,
            dmarcResult: authentication.dmarc,
            updatedAt: new Date(),
          };
        }),
      )
      .onConflictDoUpdate({
        target: [messages.accountId, messages.providerMessageId],
        set: {
          threadId: sql`excluded.thread_id`,
          folderId: sql`excluded.folder_id`,
          messageIdHeader: sql`excluded.message_id_header`,
          inReplyTo: sql`excluded.in_reply_to`,
          referencesHeader: sql`excluded.references_header`,
          fromAddress: sql`excluded.from_address`,
          fromName: sql`excluded.from_name`,
          toAddresses: sql`excluded.to_addresses`,
          ccAddresses: sql`excluded.cc_addresses`,
          subject: sql`excluded.subject`,
          snippet: sql`excluded.snippet`,
          receivedAt: sql`excluded.received_at`,
          sizeBytes: sql`excluded.size_bytes`,
          isRead: sql`excluded.is_read`,
          isStarred: sql`excluded.is_starred`,
          isFlagged: sql`excluded.is_flagged`,
          hasAttachments: sql`excluded.has_attachments`,
          isDraft: sql`excluded.is_draft`,
          spfResult: sql`excluded.spf_result`,
          dkimResult: sql`excluded.dkim_result`,
          dmarcResult: sql`excluded.dmarc_result`,
          updatedAt: new Date(),
        },
      });
  }

  // A thread whose last message was deleted must disappear from the mailbox.
  await db.execute(sql`
    DELETE FROM threads
    WHERE account_id = ${accountId}
      AND NOT EXISTS (
        SELECT 1 FROM messages WHERE messages.thread_id = threads.id
      )
  `);

  // Recompute aggregates for every remaining thread in the account so repeat
  // syncs are idempotent and read/star counts reflect the latest provider flags.
  await db.execute(sql`
    UPDATE threads
    SET
      message_count = counts.total,
      is_read = (counts.unread = 0),
      is_starred = (counts.starred > 0),
      last_message_at = COALESCE(counts.last_at, threads.last_message_at),
      subject = COALESCE(counts.latest_subject, threads.subject),
      snippet = COALESCE(counts.latest_snippet, threads.snippet)
    FROM (
      SELECT
        thread_id,
        count(*)::int AS total,
        count(*) FILTER (WHERE NOT is_read)::int AS unread,
        count(*) FILTER (WHERE is_starred)::int AS starred,
        max(received_at) AS last_at,
        (array_agg(subject ORDER BY received_at DESC))[1] AS latest_subject,
        (array_agg(snippet ORDER BY received_at DESC))[1] AS latest_snippet
      FROM messages
      WHERE account_id = ${accountId} AND thread_id IS NOT NULL
      GROUP BY thread_id
    ) AS counts
    WHERE threads.id = counts.thread_id AND threads.account_id = ${accountId}
  `);

  return { written: batch.messages.length, removed };
}
