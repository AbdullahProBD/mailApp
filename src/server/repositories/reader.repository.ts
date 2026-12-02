import "server-only";

import { asc, eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { folders, mailAccounts, messages, senderImageAllowlist, threads } from "@/lib/db/schema";
import type { MailProviderType } from "@/server/repositories/mail-accounts.repository";

export interface ReaderAddress {
  address: string;
  name: string | null;
}

const addressListSchema = z
  .array(
    z.object({
      address: z.string(),
      name: z.string().nullable().optional(),
    }),
  )
  .catch([]);

function addresses(value: unknown): ReaderAddress[] {
  return addressListSchema.parse(value).map((entry) => ({
    address: entry.address,
    name: entry.name ?? null,
  }));
}

export interface ReaderThread {
  id: string;
  accountId: string;
  accountName: string;
  accountAddress: string;
  accountColor: string | null;
  subject: string | null;
  snippet: string | null;
  lastMessageAt: Date;
  messageCount: number;
  isRead: boolean;
  isStarred: boolean;
  isMuted: boolean;
}

export interface ReaderMessage {
  id: string;
  threadId: string | null;
  accountId: string;
  accountAddress: string;
  accountProviderType: MailProviderType;
  providerMessageId: string;
  folderProviderId: string | null;
  fromAddress: string;
  fromName: string | null;
  to: ReaderAddress[];
  cc: ReaderAddress[];
  subject: string | null;
  receivedAt: Date;
  sizeBytes: number | null;
  hasAttachments: boolean;
  /** Null until the provider has enumerated attachments, including none. */
  attachmentsScannedAt: Date | null;
  isPhishing: boolean;
  spfResult: string | null;
  dkimResult: string | null;
  dmarcResult: string | null;
}

const readerMessageSelection = {
  id: messages.id,
  threadId: messages.threadId,
  accountId: messages.accountId,
  accountAddress: mailAccounts.address,
  accountProviderType: mailAccounts.providerType,
  providerMessageId: messages.providerMessageId,
  folderProviderId: folders.providerFolderId,
  fromAddress: messages.fromAddress,
  fromName: messages.fromName,
  toAddresses: messages.toAddresses,
  ccAddresses: messages.ccAddresses,
  subject: messages.subject,
  receivedAt: messages.receivedAt,
  sizeBytes: messages.sizeBytes,
  hasAttachments: messages.hasAttachments,
  attachmentsScannedAt: messages.attachmentsScannedAt,
  isPhishing: messages.isPhishing,
  spfResult: messages.spfResult,
  dkimResult: messages.dkimResult,
  dmarcResult: messages.dmarcResult,
};

function toReaderMessage(row: {
  id: string;
  threadId: string | null;
  accountId: string;
  accountAddress: string;
  accountProviderType: string;
  providerMessageId: string;
  folderProviderId: string | null;
  fromAddress: string;
  fromName: string | null;
  toAddresses: unknown;
  ccAddresses: unknown;
  subject: string | null;
  receivedAt: Date;
  sizeBytes: number | null;
  hasAttachments: boolean;
  /** Null until the provider has enumerated attachments, including none. */
  attachmentsScannedAt: Date | null;
  isPhishing: boolean;
  spfResult: string | null;
  dkimResult: string | null;
  dmarcResult: string | null;
}): ReaderMessage {
  return {
    id: row.id,
    threadId: row.threadId,
    accountId: row.accountId,
    accountAddress: row.accountAddress,
    accountProviderType: row.accountProviderType as MailProviderType,
    providerMessageId: row.providerMessageId,
    folderProviderId: row.folderProviderId,
    fromAddress: row.fromAddress,
    fromName: row.fromName,
    to: addresses(row.toAddresses),
    cc: addresses(row.ccAddresses),
    subject: row.subject,
    receivedAt: row.receivedAt,
    sizeBytes: row.sizeBytes,
    hasAttachments: row.hasAttachments,
    attachmentsScannedAt: row.attachmentsScannedAt,
    isPhishing: row.isPhishing,
    spfResult: row.spfResult,
    dkimResult: row.dkimResult,
    dmarcResult: row.dmarcResult,
  };
}

export async function getReaderThread(
  threadId: string,
  db: DbExecutor = getDb(),
): Promise<ReaderThread | null> {
  const rows = await db
    .select({
      id: threads.id,
      accountId: threads.accountId,
      accountName: mailAccounts.displayName,
      accountAddress: mailAccounts.address,
      accountColor: mailAccounts.iconColor,
      subject: threads.subject,
      snippet: threads.snippet,
      lastMessageAt: threads.lastMessageAt,
      messageCount: threads.messageCount,
      isRead: threads.isRead,
      isStarred: threads.isStarred,
      isMuted: threads.isMuted,
    })
    .from(threads)
    .innerJoin(mailAccounts, eq(threads.accountId, mailAccounts.id))
    .where(eq(threads.id, threadId))
    .limit(1);

  return rows[0] ?? null;
}

/** Oldest first, which is how a conversation reads. */
export async function listReaderMessages(
  threadId: string,
  db: DbExecutor = getDb(),
): Promise<ReaderMessage[]> {
  const rows = await db
    .select(readerMessageSelection)
    .from(messages)
    .innerJoin(mailAccounts, eq(messages.accountId, mailAccounts.id))
    .leftJoin(folders, eq(messages.folderId, folders.id))
    .where(eq(messages.threadId, threadId))
    .orderBy(asc(messages.receivedAt), asc(messages.id));

  return rows.map(toReaderMessage);
}

export async function getReaderMessage(
  messageId: string,
  db: DbExecutor = getDb(),
): Promise<ReaderMessage | null> {
  const rows = await db
    .select(readerMessageSelection)
    .from(messages)
    .innerJoin(mailAccounts, eq(messages.accountId, mailAccounts.id))
    .leftJoin(folders, eq(messages.folderId, folders.id))
    .where(eq(messages.id, messageId))
    .limit(1);

  const row = rows[0];
  return row ? toReaderMessage(row) : null;
}

function normalizeSender(address: string): string {
  return address.trim().toLowerCase().slice(0, 320);
}

export async function isSenderImageAllowed(
  address: string,
  db: DbExecutor = getDb(),
): Promise<boolean> {
  const rows = await db
    .select({ address: senderImageAllowlist.address })
    .from(senderImageAllowlist)
    .where(eq(senderImageAllowlist.address, normalizeSender(address)))
    .limit(1);
  return rows.length > 0;
}

/** Every sender whose remote images load automatically, sorted for display. */
export async function listSenderImageAllowlist(db: DbExecutor = getDb()): Promise<string[]> {
  const rows = await db
    .select({ address: senderImageAllowlist.address })
    .from(senderImageAllowlist)
    .orderBy(asc(senderImageAllowlist.address));
  return rows.map((row) => row.address);
}

export async function allowSenderImages(address: string, db: DbExecutor = getDb()): Promise<void> {
  await db
    .insert(senderImageAllowlist)
    .values({ address: normalizeSender(address) })
    .onConflictDoNothing();
}

export async function disallowSenderImages(
  address: string,
  db: DbExecutor = getDb(),
): Promise<void> {
  await db
    .delete(senderImageAllowlist)
    .where(eq(senderImageAllowlist.address, normalizeSender(address)));
}
