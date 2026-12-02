import { describe, expect, it } from "vitest";

import type { OwnerProfile } from "@/server/repositories/owner-profile.repository";
import type { ReaderMessage, ReaderThread } from "@/server/repositories/reader.repository";
import { toReaderThreadView } from "@/server/services/reader-view.service";

const owner = {
  timezone: "Europe/London",
  locale: "en-GB",
  hourCycle: 24,
} as OwnerProfile;

const thread = {
  id: "4f0d3f08-4b0b-4f5a-9d0b-9d1a8c4f7d21",
  accountId: "06f8a4c1-0a1b-4c85-a0a8-5b9f9c8d7e61",
  accountName: "Work",
  accountAddress: "owner@example.com",
  accountColor: "#3b82f6",
  subject: "  ",
  snippet: null,
  lastMessageAt: new Date("2026-03-29T10:30:00Z"),
  messageCount: 2,
  isRead: false,
  isStarred: true,
  isMuted: false,
} satisfies ReaderThread;

function message(
  id: string,
  receivedAt: string,
  overrides: Partial<ReaderMessage> = {},
): ReaderMessage {
  return {
    id,
    threadId: thread.id,
    accountId: thread.accountId,
    accountAddress: thread.accountAddress,
    accountProviderType: "imap",
    providerMessageId: id,
    folderProviderId: "INBOX",
    fromAddress: "sender@example.com",
    fromName: null,
    to: [{ address: "owner@example.com", name: "Owner" }],
    cc: [],
    subject: "Re: Hello",
    receivedAt: new Date(receivedAt),
    sizeBytes: 10,
    hasAttachments: false,
    attachmentsScannedAt: null,
    isPhishing: false,
    spfResult: "pass",
    dkimResult: "pass",
    dmarcResult: "pass",
    ...overrides,
  };
}

describe("reader view", () => {
  it("keeps conversation order, marks the newest message and falls back for blanks", () => {
    const view = toReaderThreadView(
      thread,
      [
        message("first", "2026-03-29T09:30:00Z"),
        message("second", "2026-03-29T10:30:00Z", {
          fromAddress: "alice@example.com",
          fromName: "  ",
          cc: [{ address: "bob@example.com", name: "Bob" }],
          hasAttachments: true,
        }),
      ],
      owner,
    );

    expect(view.subject).toBe("(no subject)");
    expect(view.messageCount).toBe(2);
    expect(view.messages.map((entry) => entry.isLatest)).toEqual([false, true]);
    expect(view.messages[1]?.senderName).toBe("alice@example.com");
    expect(view.messages[1]?.ccLabel).toBe("Bob");
    expect(view.messages[1]?.hasAttachments).toBe(true);
    expect(view.messages[1]?.receivedLabel).toBe("29 Mar 2026, 11:30");
    expect(view.messages[1]?.receivedLabel).not.toMatch(/\d{2}:\d{2}:\d{2}/u);
  });
});
