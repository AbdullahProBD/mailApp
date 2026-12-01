/**
 * Provider-neutral mail sync contract. Client-safe: no server imports.
 *
 * Providers fetch headers only; bodies and attachments are loaded lazily in
 * Phase 6's reader work. Cursors are opaque JSON owned by each provider.
 */

export const INITIAL_SYNC_DAYS = 30;
export const MAX_SYNC_MESSAGES_PER_RUN = 500;
/** Largest HTML or text body accepted from a provider (characters). */
export const MAX_BODY_CHARS = 5_000_000;

export type MailFolderKind = "inbox" | "sent" | "drafts" | "archive" | "spam" | "trash" | "custom";

export interface SyncFolder {
  providerId: string;
  name: string;
  kind: MailFolderKind;
  parentProviderId: string | null;
  unreadCount: number;
  totalCount: number;
}

export interface SyncAddress {
  address: string;
  name: string | null;
}

export interface SyncMessage {
  providerMessageId: string;
  folderProviderId: string;
  messageIdHeader: string | null;
  /** Provider-added Authentication-Results header, when the provider exposes it. */
  authenticationResults?: string | null;
  inReplyTo: string | null;
  references: string[];
  from: SyncAddress;
  to: SyncAddress[];
  cc: SyncAddress[];
  subject: string | null;
  snippet: string | null;
  receivedAt: Date;
  sizeBytes: number | null;
  isRead: boolean;
  isStarred: boolean;
  isFlagged: boolean;
  isDraft: boolean;
  hasAttachments: boolean;
}

export interface SyncBatch {
  folders: SyncFolder[];
  messages: SyncMessage[];
  cursor: Record<string, unknown>;
}

export interface SyncInput {
  cursor: Record<string, unknown>;
  now: Date;
  limit: number;
}

export interface SyncBodyTarget {
  providerMessageId: string;
  /** Provider folder path/label/id, when the reader knows it. */
  folderProviderId: string | null;
}

export interface SyncMessageBody {
  html: string | null;
  text: string | null;
}

export interface MailSyncProvider {
  /** Stable provider id used in errors, never an address or credential. */
  readonly providerId: string;
  sync(input: SyncInput): Promise<SyncBatch>;
  /**
   * Fetches one full body on demand. Optional because a provider may be able to
   * sync headers only; the reader reports that instead of inventing content.
   */
  fetchBody?(target: SyncBodyTarget): Promise<SyncMessageBody>;
}

export interface SyncResultSummary {
  folders: number;
  messages: number;
  durationMs: number;
}

export type SyncProviderErrorCode = "auth" | "network" | "timeout" | "unknown";

/**
 * A provider failure that already carries a safe, user-facing message.
 *
 * Providers never surface raw API text, request URLs or credentials; the sync
 * service only needs the stable code to choose the account status and backoff.
 */
export class SyncProviderError extends Error {
  constructor(
    message: string,
    readonly code: SyncProviderErrorCode,
    readonly status?: number,
  ) {
    super(message);
    this.name = "SyncProviderError";
  }
}
