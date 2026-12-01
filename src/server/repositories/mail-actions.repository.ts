import "server-only";

import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { folders, mailAccounts, mailActionUndo, messages, threads } from "@/lib/db/schema";
import type { MailActionKind, MailActionDestination, MailFolderKind } from "@/lib/mail/sync";
import type { MailProviderType } from "@/server/repositories/mail-accounts.repository";

export interface ActionMessage {
  id: string;
  providerMessageId: string;
  folderId: string | null;
  folderProviderId: string | null;
  folderKind: MailFolderKind | null;
  isRead: boolean;
  isStarred: boolean;
}

export interface ActionThread {
  id: string;
  accountId: string;
  providerType: MailProviderType;
  messages: ActionMessage[];
}

export interface ActionFolder {
  id: string;
  providerFolderId: string;
  name: string;
  kind: MailFolderKind;
}

/** Loads the conversation plus the folder/provider ids each action needs. */
export async function getActionThread(
  threadId: string,
  db: DbExecutor = getDb(),
): Promise<ActionThread | null> {
  const threadRows = await db
    .select({
      id: threads.id,
      accountId: threads.accountId,
      providerType: mailAccounts.providerType,
    })
    .from(threads)
    .innerJoin(mailAccounts, eq(threads.accountId, mailAccounts.id))
    .where(eq(threads.id, threadId))
    .limit(1);
  const thread = threadRows[0];
  if (!thread) return null;

  const messageRows = await db
    .select({
      id: messages.id,
      providerMessageId: messages.providerMessageId,
      folderId: messages.folderId,
      folderProviderId: folders.providerFolderId,
      folderKind: folders.kind,
      isRead: messages.isRead,
      isStarred: messages.isStarred,
    })
    .from(messages)
    .leftJoin(folders, eq(messages.folderId, folders.id))
    .where(eq(messages.threadId, threadId))
    .orderBy(asc(messages.receivedAt), asc(messages.id));

  return {
    id: thread.id,
    accountId: thread.accountId,
    providerType: thread.providerType as MailProviderType,
    messages: messageRows.map((row) => ({
      ...row,
      folderKind: (row.folderKind as MailFolderKind | null) ?? null,
    })),
  };
}

function toActionFolder(row: {
  id: string;
  providerFolderId: string | null;
  name: string;
  kind: string;
}): ActionFolder | null {
  if (!row.providerFolderId) return null;
  return {
    id: row.id,
    providerFolderId: row.providerFolderId,
    name: row.name,
    kind: row.kind as MailFolderKind,
  };
}

export async function findActionFolder(
  accountId: string,
  kind: MailFolderKind,
  db: DbExecutor = getDb(),
): Promise<ActionFolder | null> {
  const rows = await db
    .select({
      id: folders.id,
      providerFolderId: folders.providerFolderId,
      name: folders.name,
      kind: folders.kind,
    })
    .from(folders)
    .where(and(eq(folders.accountId, accountId), eq(folders.kind, kind)))
    .limit(1);
  const row = rows[0];
  return row ? toActionFolder(row) : null;
}

export async function getActionFolder(
  accountId: string,
  folderId: string,
  db: DbExecutor = getDb(),
): Promise<ActionFolder | null> {
  const rows = await db
    .select({
      id: folders.id,
      providerFolderId: folders.providerFolderId,
      name: folders.name,
      kind: folders.kind,
    })
    .from(folders)
    .where(and(eq(folders.accountId, accountId), eq(folders.id, folderId)))
    .limit(1);
  const row = rows[0];
  return row ? toActionFolder(row) : null;
}

/**
 * Stores a standard folder the first time a provider action needs it. The next
 * sync upserts the same row, so nothing is duplicated.
 */
export async function ensureActionFolder(
  accountId: string,
  destination: MailActionDestination,
  db: DbExecutor = getDb(),
): Promise<ActionFolder> {
  await db
    .insert(folders)
    .values({
      accountId,
      providerFolderId: destination.providerId,
      name: destination.name,
      kind: destination.kind,
    })
    .onConflictDoUpdate({
      target: [folders.accountId, folders.providerFolderId],
      set: { name: destination.name, kind: destination.kind, updatedAt: new Date() },
    });

  const rows = await db
    .select({
      id: folders.id,
      providerFolderId: folders.providerFolderId,
      name: folders.name,
      kind: folders.kind,
    })
    .from(folders)
    .where(
      and(eq(folders.accountId, accountId), eq(folders.providerFolderId, destination.providerId)),
    )
    .limit(1);
  const row = rows[0];
  const folder = row ? toActionFolder(row) : null;
  if (!folder) throw new Error("Could not store the destination folder.");
  return folder;
}

export async function setMessageFlags(
  messageIds: readonly string[],
  flags: { isRead?: boolean; isStarred?: boolean },
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  if (messageIds.length === 0) return;
  await db
    .update(messages)
    .set({
      ...(flags.isRead === undefined ? {} : { isRead: flags.isRead }),
      ...(flags.isStarred === undefined
        ? {}
        : { isStarred: flags.isStarred, isFlagged: flags.isStarred }),
      updatedAt: now,
    })
    .where(inArray(messages.id, [...messageIds]));
}

export async function setMessageLocation(
  messageId: string,
  input: { folderId: string; providerMessageId?: string },
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .update(messages)
    .set({
      folderId: input.folderId,
      ...(input.providerMessageId ? { providerMessageId: input.providerMessageId } : {}),
      updatedAt: now,
    })
    .where(eq(messages.id, messageId));
}

/** Rebuilds the thread row after local actions change read/star/folder state. */
export async function recomputeThreadAggregates(
  threadIds: readonly string[],
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<void> {
  if (threadIds.length === 0) return;
  const rows = await db
    .select({
      threadId: messages.threadId,
      isRead: messages.isRead,
      isStarred: messages.isStarred,
      receivedAt: messages.receivedAt,
      subject: messages.subject,
      snippet: messages.snippet,
    })
    .from(messages)
    .where(inArray(messages.threadId, [...threadIds]));

  const byThread = new Map<
    string,
    {
      total: number;
      unread: number;
      starred: number;
      lastAt: Date | null;
      subject: string | null;
      snippet: string | null;
      latestAt: Date;
    }
  >();
  for (const row of rows) {
    if (!row.threadId) continue;
    const current = byThread.get(row.threadId) ?? {
      total: 0,
      unread: 0,
      starred: 0,
      lastAt: null,
      subject: null,
      snippet: null,
      latestAt: new Date(0),
    };
    current.total += 1;
    if (!row.isRead) current.unread += 1;
    if (row.isStarred) current.starred += 1;
    if (!current.lastAt || row.receivedAt > current.lastAt) current.lastAt = row.receivedAt;
    if (row.receivedAt >= current.latestAt) {
      current.latestAt = row.receivedAt;
      current.subject = row.subject;
      current.snippet = row.snippet;
    }
    byThread.set(row.threadId, current);
  }

  for (const threadId of threadIds) {
    const aggregate = byThread.get(threadId);
    await db
      .update(threads)
      .set({
        messageCount: aggregate?.total ?? 0,
        isRead: (aggregate?.unread ?? 0) === 0,
        isStarred: (aggregate?.starred ?? 0) > 0,
        ...(aggregate?.lastAt ? { lastMessageAt: aggregate.lastAt } : {}),
        ...(aggregate?.subject !== undefined ? { subject: aggregate.subject } : {}),
        ...(aggregate?.snippet !== undefined ? { snippet: aggregate.snippet } : {}),
        updatedAt: now,
      })
      .where(eq(threads.id, threadId));
  }
}

export const MAX_UNDO_RECORDS = 500;

const undoStateSchema = z.object({
  scopeAccountId: z.uuid().nullable(),
  messages: z
    .array(
      z.object({
        id: z.uuid(),
        /** Provider id after the action, used to reverse a provider-side move. */
        providerMessageId: z.string().min(1).max(1000),
        folderId: z.uuid().nullable(),
        isRead: z.boolean(),
        isStarred: z.boolean(),
      }),
    )
    .min(1)
    .max(1000),
});

export type UndoState = z.infer<typeof undoStateSchema>;

export interface ActionUndoRecord {
  id: string;
  threadId: string;
  kind: MailActionKind;
  state: UndoState;
  expiresAt: Date;
}

export async function createActionUndo(
  input: {
    threadId: string;
    kind: MailActionKind;
    state: UndoState;
    expiresAt: Date;
  },
  db: DbExecutor = getDb(),
): Promise<string> {
  const rows = await db
    .insert(mailActionUndo)
    .values({
      threadId: input.threadId,
      kind: input.kind,
      state: undoStateSchema.parse(input.state),
      expiresAt: input.expiresAt,
    })
    .returning({ id: mailActionUndo.id });
  const row = rows[0];
  if (!row) throw new Error("Could not store the undo record.");
  return row.id;
}

export async function getActionUndo(
  undoId: string,
  db: DbExecutor = getDb(),
): Promise<ActionUndoRecord | null> {
  const rows = await db
    .select({
      id: mailActionUndo.id,
      threadId: mailActionUndo.threadId,
      kind: mailActionUndo.kind,
      state: mailActionUndo.state,
      expiresAt: mailActionUndo.expiresAt,
    })
    .from(mailActionUndo)
    .where(eq(mailActionUndo.id, undoId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const parsed = undoStateSchema.safeParse(row.state);
  if (!parsed.success) return null;
  return {
    id: row.id,
    threadId: row.threadId,
    kind: row.kind as MailActionKind,
    state: parsed.data,
    expiresAt: row.expiresAt,
  };
}

export async function deleteActionUndo(undoId: string, db: DbExecutor = getDb()): Promise<void> {
  await db.delete(mailActionUndo).where(eq(mailActionUndo.id, undoId));
}

/** Removes expired undo records in bounded batches; called by the scheduler. */
export async function deleteExpiredActionUndos(
  now: Date = new Date(),
  db: DbExecutor = getDb(),
): Promise<number> {
  const expired = db
    .select({ id: mailActionUndo.id })
    .from(mailActionUndo)
    .where(lt(mailActionUndo.expiresAt, now))
    .limit(MAX_UNDO_RECORDS);
  const rows = await db
    .delete(mailActionUndo)
    .where(inArray(mailActionUndo.id, expired))
    .returning({ id: mailActionUndo.id });
  return rows.length;
}
