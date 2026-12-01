import "server-only";

import { formatDateTime, formatMailboxTimestamp } from "@/lib/datetime/format";
import type { MailboxPageView, MailboxThreadView } from "@/lib/mail/mailbox";
import type { OwnerProfile } from "@/server/repositories/owner-profile.repository";
import type { MailboxPage, MailboxThreadSummary } from "@/server/repositories/mailbox.repository";

function timestampLabel(value: Date, owner: OwnerProfile, now: Date): string {
  const options: Parameters<typeof formatMailboxTimestamp>[1] = {
    timeZone: owner.timezone,
    hourCycle: owner.hourCycle,
    now,
  };
  if (owner.locale) options.locale = owner.locale;
  return formatMailboxTimestamp(value, options);
}

function fullTimestampLabel(value: Date, owner: OwnerProfile): string {
  const options: Parameters<typeof formatDateTime>[1] = {
    timeZone: owner.timezone,
    hourCycle: owner.hourCycle,
    dateStyle: "medium",
  };
  if (owner.locale) options.locale = owner.locale;
  return formatDateTime(value, options);
}

/** Converts a repository row into the serialisable shape the browser renders. */
export function toMailboxThreadView(
  thread: MailboxThreadSummary,
  owner: OwnerProfile,
  now: Date = new Date(),
): MailboxThreadView {
  const subject = thread.subject?.trim();
  const snippet = thread.snippet?.trim();
  return {
    id: thread.id,
    accountId: thread.accountId,
    accountName: thread.accountName,
    accountColor: thread.accountColor,
    senderName: thread.latestSenderName,
    senderAddress: thread.latestSenderAddress,
    subject: subject && subject.length > 0 ? subject : "(no subject)",
    snippet: snippet && snippet.length > 0 ? snippet : null,
    receivedLabel: timestampLabel(thread.lastMessageAt, owner, now),
    receivedFullLabel: fullTimestampLabel(thread.lastMessageAt, owner),
    receivedIso: thread.lastMessageAt.toISOString(),
    messageCount: thread.messageCount,
    isRead: thread.isRead,
    isStarred: thread.isStarred,
    hasAttachments: thread.hasAttachments,
    folderKind: thread.latestFolderKind,
  };
}

export function toMailboxPageView(
  page: MailboxPage,
  owner: OwnerProfile,
  now: Date = new Date(),
): MailboxPageView {
  return {
    items: page.items.map((thread) => toMailboxThreadView(thread, owner, now)),
    nextCursor: page.nextCursor,
  };
}
