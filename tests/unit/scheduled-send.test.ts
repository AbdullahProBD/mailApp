import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { drafts, scheduledEmails, sendReceipts } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import type { MailSendErrorCode } from "@/lib/mail/send";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields, getDraft } from "@/server/repositories/drafts.repository";
import {
  claimDueScheduledEmails,
  enqueueScheduledEmail,
  listActiveScheduledEmails,
  markScheduledEmailSendNow,
  rescheduleScheduledEmail,
} from "@/server/repositories/scheduled-emails.repository";
import {
  DEFINITIVE_SEND_FAILURES,
  MISSING_DRAFT_REASON,
  TRANSIENT_SEND_FAILURES,
  runScheduledSendTick,
} from "@/server/services/mail-send/scheduled-send.service";
import { sendDraft } from "@/server/services/mail-send/send.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-05-04T09:00:00Z");
const MINUTE = 60_000;

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
});

beforeEach(async () => {
  // Each test starts with an empty queue, so a budget test's leftovers cannot
  // be claimed by the next test's tick.
  await database.db.delete(scheduledEmails);
});

afterAll(async () => {
  setDatabaseForTesting(null);
  await database.close();
});

const emptyFields: DraftFields = {
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  bodyHtml: "",
  bodyText: "",
  fromAliasId: null,
};

async function seedAccount(): Promise<string> {
  const account = await createMailAccount(
    {
      providerType: "gmail",
      address: `${randomUUID()}@example.com`,
      displayName: "Queue owner",
      oauthTokens: {
        accessToken: "access-token",
        refreshToken: "refresh-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    },
    database.db,
  );
  return account.id;
}

async function seedDraft(accountId: string): Promise<string> {
  const created = await createDraftWithFields(
    {
      accountId,
      kind: "new",
      ...emptyFields,
      to: [{ address: "ada@example.com", name: "Ada" }],
      subject: "Scheduled hello",
      bodyHtml: "<p>Scheduled hello</p>",
      bodyText: "Scheduled hello",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

async function enqueueDue(
  accountId: string,
  draftId: string,
  key = randomUUID(),
  sendAt: Date = new Date(NOW.getTime() - MINUTE),
): Promise<{ id: string }> {
  return enqueueScheduledEmail(
    {
      accountId,
      draftId,
      draftVersion: 1,
      draftPayload: { subject: "Scheduled hello", to: "ada@example.com" },
      sendAtUtc: sendAt,
      timeZone: "Europe/London",
      localSendTime: sendAt,
      idempotencyKey: key,
    },
    database.db,
  );
}

async function readRow(id: string): Promise<typeof scheduledEmails.$inferSelect | undefined> {
  const rows = await database.db.select().from(scheduledEmails).where(eq(scheduledEmails.id, id));
  return rows[0];
}

function scriptedFetch(calls: { count: number }): typeof fetch {
  return () => {
    calls.count += 1;
    return Promise.resolve(
      new Response(JSON.stringify({ id: "gmail-message-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function failure(code: MailSendErrorCode) {
  return () => Promise.resolve({ ok: false as const, error: code, status: 500 });
}

describe("scheduled send tick", () => {
  it("claims a due row, sends the draft and marks it sent", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueueDue(accountId, draftId);
    const calls = { count: 0 };

    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 3,
      db: database.db,
      sendOptions: { fetchImpl: scriptedFetch(calls) },
    });

    expect(summary).toMatchObject({
      considered: 1,
      attempted: 1,
      sent: 1,
      retried: 0,
      failed: 0,
      skipped: 0,
    });
    expect(calls.count).toBe(1);

    const row = await readRow(queued.id);
    expect(row).toMatchObject({ state: "sent", lastError: null, leaseExpiresAt: null });
    expect(row?.sentAt).toBeInstanceOf(Date);
    expect(await getDraft(draftId, database.db)).toBeNull();
  });

  it("holds a row more than the threshold overdue until the owner confirms", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueueDue(
      accountId,
      draftId,
      randomUUID(),
      new Date(NOW.getTime() - 7 * 60 * MINUTE),
    );
    const calls = { count: 0 };

    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 3,
      overdueHoldHours: 6,
      db: database.db,
      sendOptions: { fetchImpl: scriptedFetch(calls) },
    });
    expect(summary).toMatchObject({ held: 1, considered: 0, attempted: 0, sent: 0 });
    expect(calls.count).toBe(0);

    const row = await readRow(queued.id);
    expect(row?.state).toBe("scheduled");
    expect(row?.heldAt?.getTime()).toBe(NOW.getTime());
    const [item] = await listActiveScheduledEmails(database.db);
    expect(item?.heldAt).toBe(NOW.toISOString());

    // A send-now confirmation clears the hold and makes the row due.
    expect(await markScheduledEmailSendNow(queued.id, NOW, database.db)).toBe(true);
    expect((await readRow(queued.id))?.heldAt).toBeNull();

    const confirmed = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      overdueHoldHours: 6,
      db: database.db,
      sendOptions: { fetchImpl: scriptedFetch(calls) },
    });
    expect(confirmed).toMatchObject({ held: 0, considered: 1, attempted: 1, sent: 1 });
    expect((await readRow(queued.id))?.state).toBe("sent");
  });

  it("sends exactly at the threshold and holds one second older", async () => {
    const accountId = await seedAccount();
    const exactDraft = await seedDraft(accountId);
    const olderDraft = await seedDraft(accountId);
    const exact = await enqueueDue(
      accountId,
      exactDraft,
      randomUUID(),
      new Date(NOW.getTime() - 6 * 60 * MINUTE),
    );
    const older = await enqueueDue(
      accountId,
      olderDraft,
      randomUUID(),
      new Date(NOW.getTime() - 6 * 60 * MINUTE - 1_000),
    );

    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 3,
      overdueHoldHours: 6,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<boundary@example.com>" }),
    });
    expect(summary).toMatchObject({ held: 1, considered: 1, attempted: 1, sent: 1 });
    expect((await readRow(exact.id))?.state).toBe("sent");
    expect((await readRow(older.id))?.state).toBe("scheduled");
    expect((await readRow(older.id))?.heldAt).not.toBeNull();
  });

  it("cannot claim an un-held row older than the threshold", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    await enqueueDue(accountId, draftId, randomUUID(), new Date(NOW.getTime() - 7 * 60 * MINUTE));

    const claimed = await claimDueScheduledEmails(
      1,
      NOW,
      120,
      database.db,
      new Date(NOW.getTime() - 6 * 60 * MINUTE),
    );
    expect(claimed).toEqual([]);
  });

  it("still sends an ordinary overdue row within the threshold", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    await enqueueDue(accountId, draftId, randomUUID(), new Date(NOW.getTime() - 2 * 60 * MINUTE));

    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 3,
      overdueHoldHours: 6,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<within@example.com>" }),
    });
    expect(summary).toMatchObject({ held: 0, considered: 1, attempted: 1, sent: 1 });
  });

  it("clears a hold when the owner reschedules the row", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueueDue(
      accountId,
      draftId,
      randomUUID(),
      new Date(NOW.getTime() - 7 * 60 * MINUTE),
    );
    await runScheduledSendTick({
      now: NOW,
      limit: 1,
      overdueHoldHours: 6,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<never@example.com>" }),
    });
    expect((await readRow(queued.id))?.heldAt).not.toBeNull();

    const next = new Date(NOW.getTime() + 60 * MINUTE);
    const updated = await rescheduleScheduledEmail(
      queued.id,
      { sendAtUtc: next, timeZone: "Europe/London", localSendTime: next },
      NOW,
      database.db,
    );
    expect(updated?.toISOString()).toBe(next.toISOString());
    const row = await readRow(queued.id);
    expect(row?.heldAt).toBeNull();
    expect(row?.sendAtUtc.toISOString()).toBe(next.toISOString());
  });

  it("puts a transient failure back with exponential backoff", async () => {
    for (const code of TRANSIENT_SEND_FAILURES) {
      const accountId = await seedAccount();
      const draftId = await seedDraft(accountId);
      const queued = await enqueueDue(accountId, draftId);

      const summary = await runScheduledSendTick({
        now: NOW,
        limit: 1,
        db: database.db,
        sendDraftImpl: failure(code),
      });

      expect(summary, code).toMatchObject({ attempted: 1, retried: 1, failed: 0 });
      const row = await readRow(queued.id);
      expect(row, code).toMatchObject({
        state: "scheduled",
        lastError: code,
        attempts: 1,
        leaseExpiresAt: null,
      });
      expect(row?.nextAttemptAt?.getTime(), code).toBe(NOW.getTime() + MINUTE);
      expect(row?.lastError, code).not.toContain("@");
      expect(row?.lastError, code).toBe(code);
    }
  });

  it("dead-letters a definitive failure without a retry", async () => {
    for (const code of DEFINITIVE_SEND_FAILURES) {
      const accountId = await seedAccount();
      const draftId = await seedDraft(accountId);
      const queued = await enqueueDue(accountId, draftId);

      const summary = await runScheduledSendTick({
        now: NOW,
        limit: 1,
        db: database.db,
        sendDraftImpl: failure(code),
      });

      expect(summary, code).toMatchObject({ attempted: 1, retried: 0, failed: 1 });
      expect(await readRow(queued.id), code).toMatchObject({
        state: "failed",
        lastError: code,
        nextAttemptAt: null,
        leaseExpiresAt: null,
      });
    }
  });

  it("dead-letters a row whose draft no longer exists", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueueDue(accountId, draftId);
    await database.db.delete(drafts).where(eq(drafts.id, draftId));

    let called = false;
    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendDraftImpl: () => {
        called = true;
        return Promise.resolve({ ok: true, messageId: "<never@example.com>" });
      },
    });

    expect(called).toBe(false);
    expect(summary).toMatchObject({ attempted: 1, sent: 0, failed: 1 });
    expect(await readRow(queued.id)).toMatchObject({
      state: "failed",
      lastError: MISSING_DRAFT_REASON,
      nextAttemptAt: null,
    });
    expect((await readRow(queued.id))?.lastError).not.toContain("ada@example.com");
  });

  it("uses a stable code for an unexpected throw after the claim", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueueDue(accountId, draftId);

    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendDraftImpl: () => {
        throw new Error("provider said ada@example.com");
      },
    });

    expect(summary).toMatchObject({ attempted: 1, retried: 1 });
    const row = await readRow(queued.id);
    expect(row).toMatchObject({ state: "scheduled", lastError: "send-failed" });
    expect(row?.lastError).not.toContain("ada@example.com");
  });

  it("does not process the same row from two concurrent ticks", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    await enqueueDue(accountId, draftId);

    const started = deferred();
    const release = deferred();
    let calls = 0;
    const sendDraftImpl = async () => {
      calls += 1;
      started.resolve();
      await release.promise;
      return { ok: true as const, messageId: "<once@example.com>" };
    };

    const first = runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendDraftImpl,
    });
    await started.promise;

    const second = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendDraftImpl,
    });
    expect(second).toMatchObject({ considered: 0, attempted: 0 });

    release.resolve();
    expect(await first).toMatchObject({ attempted: 1, sent: 1 });
    expect(calls).toBe(1);
  });

  it("reports due rows as skipped when the time budget is spent", async () => {
    const accountId = await seedAccount();
    for (let index = 0; index < 3; index += 1) {
      const draftId = await seedDraft(accountId);
      await enqueueDue(accountId, draftId, randomUUID(), new Date(NOW.getTime() - MINUTE + index));
    }

    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 3,
      maxDurationMs: 0,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<budget@example.com>" }),
    });

    expect(summary).toMatchObject({
      considered: 3,
      attempted: 1,
      sent: 1,
      skipped: 2,
    });
  });

  it("reclaims a lease and returns the receipt without a second provider call", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const queued = await enqueueDue(accountId, draftId, key);
    const calls = { count: 0 };
    const fetchImpl = scriptedFetch(calls);

    // The provider accepts the message and the receipt commits, but the worker
    // dies before the queue row can be marked sent.
    const first = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendDraftImpl: async (id, input, sendOptions) => {
        const result = await sendDraft(id, input, sendOptions);
        if (result.ok) throw new Error("worker died before markScheduledEmailSent");
        return result;
      },
      sendOptions: { fetchImpl },
    });
    expect(calls.count).toBe(1);
    expect(first).toMatchObject({ attempted: 1, retried: 1, sent: 0 });

    // Simulate the crashed worker's expired lease.
    await database.db
      .update(scheduledEmails)
      .set({
        state: "sending",
        leaseExpiresAt: new Date(NOW.getTime() - 1_000),
        nextAttemptAt: null,
      })
      .where(eq(scheduledEmails.id, queued.id));

    const second = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendOptions: { fetchImpl },
    });

    expect(second).toMatchObject({ considered: 1, attempted: 1, sent: 1, failed: 0 });
    expect(calls.count).toBe(1);
    expect(await readRow(queued.id)).toMatchObject({ state: "sent", lastError: null });
    const receipts = await database.db
      .select()
      .from(sendReceipts)
      .where(eq(sendReceipts.idempotencyKey, key));
    expect(receipts).toHaveLength(1);
  });
});
