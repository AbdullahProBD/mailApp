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
  /**
   * Provider ids whose messages were permanently deleted or moved outside the
   * synced mailbox. A provider must only list an id here when it can no longer
   * observe that message; ids that are also re-fetched in `messages` are kept.
   */
  removedMessageIds?: string[];
  /**
   * Folders whose provider identity changed (for example a new IMAP
   * UIDVALIDITY). Every local message in these folders is deleted before the
   * batch is applied, because old ids can no longer be trusted.
   */
  resetFolderProviderIds?: string[];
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

/** Provider-neutral conversation actions. */
export const MAIL_ACTION_KINDS = [
  "read",
  "unread",
  "star",
  "unstar",
  "archive",
  "trash",
  "spam",
  "not-spam",
  "move",
] as const;

export type MailActionKind = (typeof MAIL_ACTION_KINDS)[number];

/** A folder the provider can move a message into. */
export interface MailActionDestination {
  providerId: string;
  name: string;
  kind: MailFolderKind;
}

export interface SyncActionTarget {
  providerMessageId: string;
  folderProviderId: string | null;
}

export type SyncMailAction =
  | { kind: "read" | "unread" | "star" | "unstar" }
  | {
      kind: "archive" | "trash" | "spam" | "not-spam" | "move";
      destination: MailActionDestination;
    };

export interface SyncActionOutcome {
  /** Some providers (Graph, IMAP) assign a new id after a move. */
  providerMessageId?: string;
}

export interface SyncMessageBody {
  html: string | null;
  text: string | null;
}

/**
 * One non-inline received attachment. Client-safe: the provider id is opaque
 * and never an address or credential.
 */
export interface SyncAttachment {
  providerAttachmentId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/** A previously enumerated attachment, used to fetch its bytes. */
export interface SyncAttachmentRef {
  providerAttachmentId: string;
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
  /**
   * Lists the non-inline attachments of one message (metadata only). Optional
   * because a provider may be able to sync headers only; the reader reports
   * that instead of inventing filenames or sizes.
   */
  fetchAttachments?(target: SyncBodyTarget): Promise<SyncAttachment[]>;
  /**
   * Fetches the bytes of one previously enumerated attachment. Providers must
   * enforce their own byte cap and never return a different attachment.
   */
  fetchAttachment?(target: SyncBodyTarget, attachment: SyncAttachmentRef): Promise<Buffer>;
  /**
   * Applies one read/star/archive/trash/spam/move action. Optional providers
   * expose a stable failure through SyncProviderError, never raw API text.
   */
  applyAction?(target: SyncActionTarget, action: SyncMailAction): Promise<SyncActionOutcome>;
  /**
   * Returns a standard folder the local cache has not seen yet, so the first
   * action after a fresh connect does not wait for another sync.
   */
  actionDestination?(kind: MailFolderKind): MailActionDestination | null;
}

export interface SyncResultSummary {
  folders: number;
  messages: number;
  /** Messages removed locally because the provider no longer has them. */
  removed: number;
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
