import "server-only";

import { formatDateTime } from "@/lib/datetime/format";
import type { ReaderMessageView, ReaderThreadView } from "@/lib/mail/reader";
import type { OwnerProfile } from "@/server/repositories/owner-profile.repository";
import type {
  ReaderAddress,
  ReaderMessage,
  ReaderThread,
} from "@/server/repositories/reader.repository";

function joinAddresses(addresses: readonly ReaderAddress[], max = 4): string | null {
  if (addresses.length === 0) return null;
  const shown = addresses.slice(0, max).map((entry) => entry.name ?? entry.address);
  if (addresses.length > max) shown.push(`+${String(addresses.length - max)} more`);
  return shown.join(", ");
}

function timestampLabel(value: Date, owner: OwnerProfile): string {
  const options: Parameters<typeof formatDateTime>[1] = {
    timeZone: owner.timezone,
    hourCycle: owner.hourCycle,
    dateStyle: "medium",
  };
  if (owner.locale) options.locale = owner.locale;
  return formatDateTime(value, options);
}

function displaySubject(value: string | null): string {
  const subject = value?.trim();
  return subject && subject.length > 0 ? subject : "(no subject)";
}

function toMessageView(
  message: ReaderMessage,
  owner: OwnerProfile,
  isLatest: boolean,
): ReaderMessageView {
  const name = message.fromName?.trim();
  return {
    id: message.id,
    senderName: name && name.length > 0 ? name : message.fromAddress,
    senderAddress: message.fromAddress,
    toLabel: joinAddresses(message.to),
    ccLabel: joinAddresses(message.cc),
    subject: displaySubject(message.subject),
    receivedLabel: timestampLabel(message.receivedAt, owner),
    receivedIso: message.receivedAt.toISOString(),
    isLatest,
    hasAttachments: message.hasAttachments,
  };
}

/** Converts repository rows into the serialisable shape the reader renders. */
export function toReaderThreadView(
  thread: ReaderThread,
  messages: readonly ReaderMessage[],
  owner: OwnerProfile,
): ReaderThreadView {
  return {
    id: thread.id,
    subject: displaySubject(thread.subject),
    accountName: thread.accountName,
    accountAddress: thread.accountAddress,
    accountColor: thread.accountColor,
    messageCount: messages.length,
    isStarred: thread.isStarred,
    messages: messages.map((message, index) =>
      toMessageView(message, owner, index === messages.length - 1),
    ),
  };
}
