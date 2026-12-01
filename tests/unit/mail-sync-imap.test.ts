import type { ImapFlow } from "imapflow";
import { describe, expect, it } from "vitest";

import { createImapProvider } from "@/server/services/mail-sync/imap.provider";

class FakeImapClient {
  mailbox: unknown = false;
  openOptions: Record<string, unknown> | undefined;
  readonly fetched: number[] = [];
  readonly searched: Record<string, unknown>[] = [];
  uidValidity = 100n;
  highestModseq: bigint | undefined = 900n;
  uidNext = 5;
  initialUids: number[] = [1, 2];
  newUids: number[] = [];
  backfillUids: number[] = [];
  qresyncFlags: number[] = [];
  qresyncExpunged: number[] = [];
  flagsByUid = new Map<number, string[]>();

  private listeners = new Map<string, ((payload: never) => void)[]>();

  on(event: string, handler: (payload: never) => void): this {
    const current = this.listeners.get(event) ?? [];
    current.push(handler);
    this.listeners.set(event, current);
    return this;
  }

  private emit(event: string, payload: unknown): void {
    for (const handler of this.listeners.get(event) ?? []) {
      (handler as (value: unknown) => void)(payload);
    }
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  logout(): Promise<void> {
    return Promise.resolve();
  }

  list(): Promise<unknown[]> {
    return Promise.resolve([
      {
        path: "INBOX",
        name: "INBOX",
        specialUse: "\\Inbox",
        parentPath: null,
        status: { messages: 10, unseen: 1 },
      },
    ]);
  }

  mailboxOpen(_path: string, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.openOptions = options;
    const mailbox = {
      path: "INBOX",
      uidValidity: this.uidValidity,
      uidNext: this.uidNext,
      highestModseq: this.highestModseq,
      exists: 10,
    };
    this.mailbox = mailbox;
    for (const uid of this.qresyncFlags) {
      this.emit("flags", { uid, flags: new Set(this.flagsByUid.get(uid) ?? ["\\Seen"]), seq: 1 });
    }
    for (const uid of this.qresyncExpunged) {
      this.emit("expunge", { uid, vanished: true, seq: 1 });
    }
    return Promise.resolve(mailbox);
  }

  search(query: Record<string, unknown>): Promise<number[]> {
    this.searched.push(query);
    if ("since" in query) return Promise.resolve(this.initialUids);
    if (typeof query.uid === "string" && query.uid.startsWith("1:")) {
      return Promise.resolve(this.backfillUids);
    }
    return Promise.resolve(this.newUids);
  }

  *fetch(range: string): Generator<Record<string, unknown>> {
    const uids = range
      .split(",")
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isSafeInteger(value));
    for (const uid of uids) {
      this.fetched.push(uid);
      const flags = this.flagsByUid.get(uid) ?? ["\\Seen"];
      yield {
        uid,
        envelope: {
          from: [{ address: "sender@example.com", name: "Sender" }],
          to: [{ address: "owner@example.com", name: "Owner" }],
          subject: `Message ${String(uid)}`,
          messageId: `<m${String(uid)}@example.com>`,
          inReplyTo: null,
          date: new Date("2026-03-01T10:00:00Z"),
        },
        flags: new Set(flags),
        internalDate: new Date("2026-03-01T10:00:00Z"),
        size: 1024,
        bodyStructure: { childNodes: [] },
        headers: Buffer.from("Authentication-Results: mx; spf=pass\r\n"),
      };
    }
  }
}

function providerFor(client: FakeImapClient) {
  return createImapProvider(
    {
      address: "imap@example.com",
      providerType: "imap",
      credentials: {
        user: "imap@example.com",
        password: "super-secret",
        imap: { host: "imap.example.com", port: 993, secure: true },
      },
    },
    { clientFactory: () => client as unknown as ImapFlow },
  );
}

const now = new Date("2026-03-02T12:00:00Z");

describe("IMAP reconciliation", () => {
  it("stores UIDVALIDITY and HIGHESTMODSEQ on the first sync", async () => {
    const client = new FakeImapClient();
    const batch = await providerFor(client).sync({ cursor: {}, now, limit: 10 });

    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["1", "2"]);
    expect(batch.removedMessageIds).toBeUndefined();
    expect(batch.resetFolderProviderIds).toBeUndefined();
    expect(batch.cursor).toMatchObject({
      highestUid: 2,
      uidValidity: 100,
      highestModseq: "900",
    });
    expect(client.openOptions).toBeUndefined();
  });

  it("applies QRESYNC flag changes and expunges in one run", async () => {
    const client = new FakeImapClient();
    client.highestModseq = 1000n;
    client.newUids = [3];
    client.qresyncFlags = [1];
    client.qresyncExpunged = [2];
    client.flagsByUid.set(1, ["\\Seen", "\\Flagged"]);

    const batch = await providerFor(client).sync({
      cursor: { highestUid: 2, uidValidity: 100, highestModseq: "900" },
      now,
      limit: 10,
    });

    expect(client.openOptions).toEqual({ changedSince: "900", uidValidity: 100 });
    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["1", "3"]);
    expect(batch.messages[0]).toMatchObject({ isRead: true, isStarred: true });
    expect(batch.removedMessageIds).toEqual(["2"]);
    expect(batch.resetFolderProviderIds).toBeUndefined();
    expect(batch.cursor).toMatchObject({
      highestUid: 3,
      uidValidity: 100,
      highestModseq: "1000",
    });
  });

  it("resets a folder when UIDVALIDITY changes", async () => {
    const client = new FakeImapClient();
    client.uidValidity = 200n;
    client.initialUids = [4];
    client.qresyncFlags = [1];
    client.qresyncExpunged = [2];

    const batch = await providerFor(client).sync({
      cursor: {
        highestUid: 3,
        uidValidity: 100,
        highestModseq: "900",
        pendingFlagUids: [1],
        pendingRemovedUids: [2],
      },
      now,
      limit: 10,
    });

    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["4"]);
    expect(batch.removedMessageIds).toBeUndefined();
    expect(batch.resetFolderProviderIds).toEqual(["INBOX"]);
    expect(batch.cursor).toMatchObject({
      highestUid: 4,
      uidValidity: 200,
      highestModseq: "900",
    });
    expect(batch.cursor.pendingFlagUids).toBeUndefined();
    expect(batch.cursor.pendingRemovedUids).toBeUndefined();
  });

  it("keeps flag-change UIDs that do not fit in one run", async () => {
    const client = new FakeImapClient();
    client.flagsByUid.set(1, ["\\Seen"]);
    client.flagsByUid.set(2, ["\\Seen"]);

    const batch = await providerFor(client).sync({
      cursor: {
        highestUid: 2,
        uidValidity: 100,
        highestModseq: "900",
        pendingFlagUids: [1, 2],
      },
      now,
      limit: 1,
    });

    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["1"]);
    expect(batch.cursor.pendingFlagUids).toEqual([2]);
  });

  it("does not request QRESYNC when the server exposes no modseq", async () => {
    const client = new FakeImapClient();
    client.highestModseq = undefined;
    client.newUids = [3];

    const batch = await providerFor(client).sync({
      cursor: { highestUid: 2, uidValidity: 100 },
      now,
      limit: 10,
    });

    expect(client.openOptions).toBeUndefined();
    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["3"]);
    expect(batch.cursor.highestModseq).toBeUndefined();
  });
});
