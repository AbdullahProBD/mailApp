import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { messageBodies, messages, threads } from "@/lib/db/schema";
import type { MailSyncProvider } from "@/lib/mail/sync";
import { SyncProviderError } from "@/lib/mail/sync";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { getMessageBody, upsertMessageBody } from "@/server/repositories/message-bodies.repository";
import {
  allowSenderImages,
  disallowSenderImages,
  listSenderImageAllowlist,
} from "@/server/repositories/reader.repository";
import {
  cleanupExpiredMessageBodies,
  getReaderBody,
  ReaderBodyError,
} from "@/server/services/mail-body.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-03T09:00:00Z");

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function provider(
  body: { html: string | null; text: string | null },
  counter: { calls: number },
  fail?: Error,
): MailSyncProvider {
  return {
    providerId: "test",
    sync() {
      return Promise.reject(new Error("sync is not used in reader tests"));
    },
    fetchBody() {
      counter.calls += 1;
      return fail ? Promise.reject(fail) : Promise.resolve(body);
    },
  };
}

async function seedMessage(address: string): Promise<{
  accountId: string;
  messageId: string;
}> {
  const account = await createMailAccount(
    { providerType: "imap", address, displayName: address },
    database.db,
  );
  const threadRows = await database.db
    .insert(threads)
    .values({
      accountId: account.id,
      providerThreadId: `thread-${address}`,
      subject: "Reader test",
      lastMessageAt: now,
      messageCount: 1,
    })
    .returning({ id: threads.id });
  const threadId = threadRows[0]?.id ?? "";
  const messageRows = await database.db
    .insert(messages)
    .values({
      accountId: account.id,
      threadId,
      providerMessageId: `message-${address}`,
      fromAddress: "sender@example.com",
      fromName: "Sender",
      toAddresses: [{ address, name: null }],
      subject: "Reader test",
      receivedAt: now,
      spfResult: "pass",
      dkimResult: "pass",
      dmarcResult: "pass",
    })
    .returning({ id: messages.id });
  return { accountId: account.id, messageId: messageRows[0]?.id ?? "" };
}

describe("reader body service", () => {
  it("fetches, sanitises and caches a body", async () => {
    const { messageId } = await seedMessage("reader-cache@example.com");
    const counter = { calls: 0 };
    const body = await getReaderBody(messageId, {
      db: database.db,
      now,
      provider: provider(
        {
          html: '<p>Hello from the reader.</p><script>alert(1)</script><img src="https://tracker.example/p.gif" alt="Tracker">',
          text: null,
        },
        counter,
      ),
    });

    expect(counter.calls).toBe(1);
    expect(body.document).toContain("Hello from the reader.");
    expect(body.document).toContain("img-src https://mail.example.com data:");
    expect(body.document).not.toContain("<script");
    expect(body.document).not.toContain("tracker.example");
    expect(body.imageCount).toBe(1);
    expect(body.allowImages).toBe(false);
    expect(body.assessment.risk).toBe("pass");

    const cachedRows = await database.db
      .select()
      .from(messageBodies)
      .where(eq(messageBodies.messageId, messageId));
    expect(cachedRows).toHaveLength(1);
    expect(cachedRows[0]?.bodyHtmlEncrypted).toMatch(/^aesgcm\./);
    expect(cachedRows[0]?.bodyHtmlEncrypted).not.toContain("Hello from the reader");

    const decrypted = await getMessageBody(messageId, now, database.db);
    expect(decrypted?.bodyHtml).toContain("Hello from the reader.");

    // A second read uses the encrypted cache even if the provider now fails.
    const cached = await getReaderBody(messageId, {
      db: database.db,
      now,
      provider: provider({ html: null, text: null }, counter, new Error("should not fetch")),
    });
    expect(counter.calls).toBe(1);
    expect(cached.document).toContain("Hello from the reader.");
  });

  it("does not auto-load images for a dangerous sender even when remembered", async () => {
    const { messageId } = await seedMessage("reader-danger@example.com");
    await database.db
      .update(messages)
      .set({ spfResult: "fail", dkimResult: "fail", dmarcResult: "fail" })
      .where(eq(messages.id, messageId));
    await allowSenderImages("sender@example.com", database.db);

    const providerStub = provider(
      {
        html: '<p>Danger</p><img src="https://images.example/photo.png" alt="Photo">',
        text: null,
      },
      { calls: 0 },
    );
    const blocked = await getReaderBody(messageId, {
      db: database.db,
      now,
      provider: providerStub,
    });
    expect(blocked.assessment.risk).toBe("danger");
    expect(blocked.senderAllowed).toBe(true);
    expect(blocked.allowImages).toBe(false);

    const once = await getReaderBody(messageId, {
      db: database.db,
      now,
      provider: providerStub,
      allowImagesOnce: true,
    });
    expect(once.allowImages).toBe(true);
    await disallowSenderImages("sender@example.com", database.db);
  });

  it("loads images once or remembers the sender", async () => {
    const { messageId } = await seedMessage("reader-images@example.com");
    const counter = { calls: 0 };
    const body = provider(
      {
        html: '<p>Picture</p><img src="https://images.example/photo.png" alt="Photo">',
        text: null,
      },
      counter,
    );

    const once = await getReaderBody(messageId, {
      db: database.db,
      now,
      provider: body,
      allowImagesOnce: true,
    });
    expect(once.allowImages).toBe(true);
    expect(once.document).toContain("/api/mail/images?t=");

    await allowSenderImages("sender@example.com", database.db);
    const remembered = await getReaderBody(messageId, {
      db: database.db,
      now,
      provider: body,
    });
    expect(remembered.senderAllowed).toBe(true);
    expect(remembered.allowImages).toBe(true);

    await disallowSenderImages("sender@example.com", database.db);
    const blockedAgain = await getReaderBody(messageId, {
      db: database.db,
      now,
      provider: body,
    });
    expect(blockedAgain.senderAllowed).toBe(false);
    expect(blockedAgain.allowImages).toBe(false);
  });

  it("lists allowed senders in normalized address order", async () => {
    await allowSenderImages("ZZ-Images@Example.COM", database.db);
    await allowSenderImages("aa-images@example.com", database.db);

    const senders = await listSenderImageAllowlist(database.db);
    const aa = senders.indexOf("aa-images@example.com");
    const zz = senders.indexOf("zz-images@example.com");
    expect(aa).toBeGreaterThanOrEqual(0);
    expect(zz).toBeGreaterThan(aa);
    expect(senders).toEqual([...senders].sort());
    expect(senders).not.toContain("ZZ-Images@Example.COM");

    await disallowSenderImages("zz-images@example.com", database.db);
    await disallowSenderImages("aa-images@example.com", database.db);
  });

  it("maps a provider authentication failure to a safe error", async () => {
    const { messageId } = await seedMessage("reader-auth@example.com");
    await expect(
      getReaderBody(messageId, {
        db: database.db,
        now,
        provider: provider(
          { html: null, text: null },
          { calls: 0 },
          new SyncProviderError("Reconnect this account.", "auth"),
        ),
      }),
    ).rejects.toMatchObject({
      name: "ReaderBodyError",
      code: "auth",
      message: "Reconnect this account.",
    });
  });

  it("reports a missing message without creating a cache row", async () => {
    await expect(
      getReaderBody("00000000-0000-4000-8000-000000000000", { db: database.db }),
    ).rejects.toBeInstanceOf(ReaderBodyError);
  });
});

describe("message body cache", () => {
  it("expires cached bodies and deletes them", async () => {
    const { messageId } = await seedMessage("reader-expiry@example.com");
    await upsertMessageBody({ messageId, bodyText: "Expiring text", ttlSeconds: 60 }, database.db);

    const fresh = await getMessageBody(messageId, new Date(), database.db);
    expect(fresh?.bodyText).toBe("Expiring text");

    const expiredAt = new Date(Date.now() + 61_000);
    expect(await getMessageBody(messageId, expiredAt, database.db)).toBeNull();
    expect(await cleanupExpiredMessageBodies(expiredAt, database.db)).toBeGreaterThanOrEqual(1);
    expect(await getMessageBody(messageId, new Date(), database.db)).toBeNull();
  });
});
