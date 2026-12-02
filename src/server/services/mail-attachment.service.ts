import "server-only";

import { MAX_RECEIVED_ATTACHMENT_BYTES } from "@/lib/mail/attachments";
import type { MailSyncProvider, SyncAttachment } from "@/lib/mail/sync";
import { getDb, type DbExecutor } from "@/lib/db/client";
import { getMailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  getAttachmentBytes,
  getAttachmentForMessage,
  listAttachmentMetadata,
  upsertAttachmentBytes,
  upsertAttachmentMetadata,
  type ReceivedAttachment,
} from "@/server/repositories/attachments.repository";
import { getReaderMessage, type ReaderMessage } from "@/server/repositories/reader.repository";
import { mapProviderFailure } from "@/server/services/mail-provider-error.service";
import { createProviderForAccount } from "@/server/services/mail-sync/sync.service";

export type ReaderAttachmentErrorCode =
  "not-found" | "auth" | "unavailable" | "too-large" | "unsupported";

export class ReaderAttachmentError extends Error {
  constructor(
    message: string,
    readonly code: ReaderAttachmentErrorCode,
  ) {
    super(message);
    this.name = "ReaderAttachmentError";
  }
}

export type ReaderAttachmentView = ReceivedAttachment;

export interface ReaderAttachmentBytes {
  attachment: ReaderAttachmentView;
  bytes: Buffer;
}

export interface ReaderAttachmentOptions {
  now?: Date;
  db?: DbExecutor;
  provider?: MailSyncProvider;
  fetchImpl?: typeof fetch;
}

const CACHE_TTL_SECONDS = 60 * 60;

function mapProviderError(error: unknown): ReaderAttachmentError {
  if (error instanceof ReaderAttachmentError) return error;
  const mapped = mapProviderFailure(
    error,
    "The attachments could not be loaded from the mail server. Try again.",
  );
  return new ReaderAttachmentError(mapped.message, mapped.code);
}

async function providerForMessage(
  message: ReaderMessage,
  options: ReaderAttachmentOptions,
  db: DbExecutor,
): Promise<MailSyncProvider> {
  if (options.provider) return options.provider;
  const account = await getMailAccount(message.accountId, db);
  if (!account || account.providerType !== message.accountProviderType) {
    throw new ReaderAttachmentError("This message's account is no longer available.", "not-found");
  }
  return createProviderForAccount(account, {
    ...(options.now ? { now: options.now } : {}),
    db,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}

/**
 * Returns the attachment metadata for one received message. Cached metadata is
 * used first; otherwise the provider is asked once and the result is stored in
 * the existing `attachments` table. Bytes are never loaded here.
 */
export async function listReaderAttachments(
  messageId: string,
  options: ReaderAttachmentOptions = {},
): Promise<ReaderAttachmentView[]> {
  const db = options.db ?? getDb();
  const message = await getReaderMessage(messageId, db);
  if (!message) {
    throw new ReaderAttachmentError("This message no longer exists.", "not-found");
  }

  // The scan marker, not the row count, is the cache key: a provider may
  // legitimately report zero non-inline attachments (for example an image-only
  // newsletter with inline parts), and that result must not be re-fetched on
  // every open.
  if (message.attachmentsScannedAt !== null) {
    return listAttachmentMetadata(message.id, db);
  }

  const provider = await providerForMessage(message, options, db);
  if (!provider.fetchAttachments) {
    throw new ReaderAttachmentError("This account cannot list attachments.", "unsupported");
  }

  let entries: SyncAttachment[];
  try {
    entries = await provider.fetchAttachments({
      providerMessageId: message.providerMessageId,
      folderProviderId: message.folderProviderId,
    });
  } catch (error) {
    throw mapProviderError(error);
  }

  return upsertAttachmentMetadata(message.id, entries, db);
}

/**
 * Serves one attachment from the encrypted cache, or downloads it from the
 * provider, enforces the hard byte limit, encrypts it with row-bound AAD and
 * caches it for an hour.
 */
export async function getReaderAttachment(
  messageId: string,
  attachmentId: string,
  options: ReaderAttachmentOptions = {},
): Promise<ReaderAttachmentBytes> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const message = await getReaderMessage(messageId, db);
  if (!message) {
    throw new ReaderAttachmentError("This message no longer exists.", "not-found");
  }

  // Scoped by both ids: an attachment id from another message is not found.
  const stored = await getAttachmentForMessage(message.id, attachmentId, db);
  if (!stored) {
    throw new ReaderAttachmentError("This attachment no longer exists.", "not-found");
  }

  const cached = await getAttachmentBytes(stored.id, now, db);
  if (cached) {
    return { attachment: stored, bytes: cached };
  }

  if (stored.sizeBytes > MAX_RECEIVED_ATTACHMENT_BYTES) {
    throw new ReaderAttachmentError("This attachment is too large to download here.", "too-large");
  }

  const provider = await providerForMessage(message, options, db);
  if (!provider.fetchAttachment) {
    throw new ReaderAttachmentError("This account cannot download attachments.", "unsupported");
  }

  let bytes: Buffer;
  try {
    bytes = await provider.fetchAttachment(
      {
        providerMessageId: message.providerMessageId,
        folderProviderId: message.folderProviderId,
      },
      { providerAttachmentId: stored.providerAttachmentId },
    );
  } catch (error) {
    throw mapProviderError(error);
  }

  if (bytes.length > MAX_RECEIVED_ATTACHMENT_BYTES) {
    throw new ReaderAttachmentError("This attachment is too large to download here.", "too-large");
  }

  await upsertAttachmentBytes(stored.id, bytes, CACHE_TTL_SECONDS, now, db);

  return {
    attachment: { ...stored, sizeBytes: bytes.length },
    bytes,
  };
}
