/**
 * Client-safe mailbox types. The reading surface is thread-based: a row is one
 * conversation, ordered by its newest message. No server imports belong here.
 */
import type { MailFolderKind } from "./sync";

export const MAILBOX_VIEWS = [
  "all",
  "inbox",
  "starred",
  "sent",
  "drafts",
  "archive",
  "spam",
  "trash",
] as const;

export type MailboxView = (typeof MAILBOX_VIEWS)[number];

export const MAILBOX_VIEW_LABELS: Readonly<Record<MailboxView, string>> = {
  all: "All mail",
  inbox: "Inbox",
  starred: "Starred",
  sent: "Sent",
  drafts: "Drafts",
  archive: "Archive",
  spam: "Spam",
  trash: "Trash",
};

export const MAILBOX_PAGE_SIZE = 30;
export const MAX_MAILBOX_PAGE_SIZE = 100;

/** One row in the mailbox list, already formatted for display. */
export interface MailboxThreadView {
  id: string;
  accountId: string;
  accountName: string;
  accountColor: string | null;
  senderName: string | null;
  senderAddress: string;
  subject: string;
  snippet: string | null;
  /** Human label in the owner's zone, e.g. "14:05" or "18 Nov 2026". */
  receivedLabel: string;
  /** Full date and time without seconds, for tooltips and assistive text. */
  receivedFullLabel: string;
  /** Machine-readable instant; the exact server time is never rounded. */
  receivedIso: string;
  messageCount: number;
  isRead: boolean;
  isStarred: boolean;
  hasAttachments: boolean;
  folderKind: MailFolderKind | null;
}

/** A synced provider folder shown under the standard views. */
export interface MailboxFolderView {
  id: string;
  accountId: string;
  accountName: string;
  accountColor: string | null;
  name: string;
  kind: MailFolderKind;
  parentId: string | null;
  color: string | null;
  /** Nesting depth derived from `parentId`, capped against corrupt trees. */
  depth: number;
  unreadCount: number;
  totalCount: number;
}

export interface MailboxViewCount {
  view: MailboxView;
  unreadCount: number;
  totalCount: number;
}

export interface MailboxNavigationView {
  views: MailboxViewCount[];
  folders: MailboxFolderView[];
}

export interface MailboxPageView {
  items: MailboxThreadView[];
  nextCursor: string | null;
}
