import { randomUUID } from "node:crypto";

import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { drafts, mailAccounts, scheduleBatches, scheduledEmails } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields, listDrafts } from "@/server/repositories/drafts.repository";
import {
  enqueueScheduledEmail,
  findScheduledEmailById,
  listActiveScheduledEmails,
} from "@/server/repositories/scheduled-emails.repository";
import {
  cancelScheduledSend,
  rescheduleScheduledSend,
  sendScheduledSendNow,
} from "@/server/services/mail-send/scheduled-actions.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-03-10T10:00:00Z");
const LATER = new Date("2026-03-10T12:30:00Z");

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
});

beforeEach(async () => {
  await database.db.delete(scheduledEmails);
  await database.db.delete(drafts);
  await database.db.delete(mailAccounts);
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

async function seedAccount(
  address = `${randomUUID()}@example.com`,
  displayName = "Scheduled owner",
  iconColor: string | null = "#2563eb",
): Promise<string> {
  const account = await createMailAccount(
    {
      providerType: "imap",
      address,
      displayName,
      iconColor: iconColor ?? undefined,
      credentials: { user: address, password: "secret" },
    },
    database.db,
  );
  return account.id;
}

async function seedDraft(
  accountId: string,
  options: {
    subject?: string;
    to?: Array<{ address: string; name?: string | null }>;
    cc?: Array<{ address: string; name?: string | null }>;
    bcc?: Array<{ address: string; name?: string | null }>;
  } = {},
): Promise<string> {
  const created = await createDraftWithFields(
    {
      accountId,
      kind: "new",
      ...emptyFields,
      to: (options.to ?? [{ address: "ada@example.com", name: "Ada" }]).map((recipient) => ({
        address: recipient.address,
        name: recipient.name ?? null,
      })),
      cc: (options.cc ?? []).map((recipient) => ({
        address: recipient.address,
        name: recipient.name ?? null,
      })),
      bcc: (options.bcc ?? []).map((recipient) => ({
        address: recipient.address,
        name: recipient.name ?? null,
      })),
      subject: options.subject ?? "Scheduled draft",
      bodyHtml: "<p>Body that must never reach the list API.</p>",
      bodyText: "Body that must never reach the list API.",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

async function enqueue(
  accountId: string,
  draftId: string,
  sendAtUtc: Date = LATER,
): Promise<string> {
  const row = await enqueueScheduledEmail(
    {
      accountId,
      draftId,
      draftVersion: 1,
      draftPayload: {},
      sendAtUtc,
      timeZone: "Asia/Karachi",
      localSendTime: new Date("2026-03-10T17:30:00Z"),
      idempotencyKey: randomUUID(),
    },
    database.db,
  );
  return row.id;
}

async function setState(emailId: string, state: (typeof scheduledEmails.$inferInsert)["state"]) {
  await database.db.update(scheduledEmails).set({ state }).where(eq(scheduledEmails.id, emailId));
}

describe("listActiveScheduledEmails", () => {
  it("lists only scheduled and sending rows with joined draft and account data", async () => {
    const accountId = await seedAccount("scheduled@example.com", "Scheduler", "#16a34a");
    const scheduledDraft = await seedDraft(accountId, {
      subject: "Quarterly update",
      to: [{ address: "ada@example.com", name: "Ada" }, { address: "shared@example.com" }],
      cc: [{ address: "cc@example.com" }],
      bcc: [{ address: "bcc@example.com" }],
    });
    const sendingDraft = await seedDraft(accountId, { subject: "Sending now" });

    const scheduledId = await enqueue(accountId, scheduledDraft);
    const sendingId = await enqueue(accountId, sendingDraft, new Date("2026-03-10T13:30:00Z"));
    await setState(sendingId, "sending");

    for (const state of ["sent", "failed", "cancelled"] as const) {
      const draftId = await seedDraft(accountId, { subject: `Ignored ${state}` });
      const id = await enqueue(accountId, draftId);
      await setState(id, state);
    }

    const items = await listActiveScheduledEmails(database.db);

    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      id: scheduledId,
      state: "scheduled",
      draftId: scheduledDraft,
      sendAtUtc: LATER.toISOString(),
      timeZone: "Asia/Karachi",
      heldAt: null,
      subject: "Quarterly update",
      recipients: ["ada@example.com", "shared@example.com", "cc@example.com", "bcc@example.com"],
      accountName: "Scheduler",
      accountAddress: "scheduled@example.com",
      accountColor: "#16a34a",
    });
    expect(items[1]).toMatchObject({ id: sendingId, state: "sending", subject: "Sending now" });
    // The list contract is deliberately narrow: no body, attachments or payload.
    expect(JSON.stringify(items)).not.toContain("Body that must never reach");
  });

  it("orders by send time, then batch position, then id, and respects the limit", async () => {
    const accountId = await seedAccount();
    const laterDraft = await seedDraft(accountId, { subject: "Later" });
    const firstDraft = await seedDraft(accountId, { subject: "First position" });
    const secondDraft = await seedDraft(accountId, { subject: "Second position" });

    const laterId = await enqueue(accountId, laterDraft, new Date("2026-03-10T14:00:00Z"));
    const firstId = await enqueue(accountId, firstDraft, LATER);
    const secondId = await enqueue(accountId, secondDraft, LATER);

    const [batch] = await database.db
      .insert(scheduleBatches)
      .values({
        accountId,
        idempotencyKey: randomUUID(),
        startAtUtc: LATER,
        startTimeZone: "Asia/Karachi",
        startLocalTime: new Date("2026-03-10T17:30:00Z"),
        totalCount: 2,
      })
      .returning({ id: scheduleBatches.id });
    if (!batch) throw new Error("Batch seed failed");

    await database.db
      .update(scheduledEmails)
      .set({ batchId: batch.id, batchPosition: 1 })
      .where(eq(scheduledEmails.id, secondId));
    await database.db
      .update(scheduledEmails)
      .set({ batchId: batch.id, batchPosition: 0 })
      .where(eq(scheduledEmails.id, firstId));

    const items = await listActiveScheduledEmails(database.db);
    expect(items.map((item) => item.id)).toEqual([firstId, secondId, laterId]);

    const limited = await listActiveScheduledEmails(database.db, 2);
    expect(limited.map((item) => item.id)).toEqual([firstId, secondId]);
  });

  it("omits a row whose draft was discarded instead of inventing a subject", async () => {
    const accountId = await seedAccount();
    const keptDraft = await seedDraft(accountId, { subject: "Kept" });
    const discardedDraft = await seedDraft(accountId, { subject: "Discarded" });
    const keptId = await enqueue(accountId, keptDraft);
    const discardedId = await enqueue(accountId, discardedDraft);

    await database.db.delete(drafts).where(eq(drafts.id, discardedDraft));

    const detached = await findScheduledEmailById(discardedId, database.db);
    expect(detached?.draftId).toBeNull();

    const items = await listActiveScheduledEmails(database.db);
    expect(items.map((item) => item.id)).toEqual([keptId]);
  });

  it("returns an empty list when no active rows remain", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const id = await enqueue(accountId, draftId);
    await setState(id, "cancelled");

    expect(await listActiveScheduledEmails(database.db)).toEqual([]);
  });
});

describe("cancelScheduledSend", () => {
  it("cancels a scheduled row and makes its draft visible in Drafts again", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId, { subject: "Bring me back" });
    const id = await enqueue(accountId, draftId);

    expect((await listDrafts({}, database.db)).some((draft) => draft.id === draftId)).toBe(false);

    expect(await cancelScheduledSend(id, { db: database.db })).toEqual({ ok: true });

    const row = await findScheduledEmailById(id, database.db);
    expect(row?.state).toBe("cancelled");
    expect(row?.leaseExpiresAt).toBeNull();
    expect(await listActiveScheduledEmails(database.db)).toEqual([]);

    const draftsList = await listDrafts({}, database.db);
    expect(draftsList.some((draft) => draft.id === draftId)).toBe(true);
  });

  it("rejects a sending or already-terminal row as a conflict and a missing row as not-found", async () => {
    const accountId = await seedAccount();
    const sendingDraft = await seedDraft(accountId);
    const cancelledDraft = await seedDraft(accountId);
    const sendingId = await enqueue(accountId, sendingDraft);
    const cancelledId = await enqueue(accountId, cancelledDraft);
    await setState(sendingId, "sending");
    await setState(cancelledId, "cancelled");

    expect(await cancelScheduledSend(sendingId, { db: database.db })).toEqual({
      ok: false,
      error: "conflict",
      status: 409,
    });
    expect(await cancelScheduledSend(cancelledId, { db: database.db })).toEqual({
      ok: false,
      error: "conflict",
      status: 409,
    });
    expect(await cancelScheduledSend(randomUUID(), { db: database.db })).toEqual({
      ok: false,
      error: "not-found",
      status: 404,
    });
  });
});

describe("sendScheduledSendNow", () => {
  it("moves only the due time, backoff and lease and leaves delivery to the dispatcher", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const id = await enqueue(accountId, draftId);
    await database.db
      .update(scheduledEmails)
      .set({
        nextAttemptAt: new Date("2026-03-10T11:00:00Z"),
        leaseExpiresAt: new Date("2026-03-10T10:02:00Z"),
      })
      .where(eq(scheduledEmails.id, id));

    expect(await sendScheduledSendNow(id, { now: NOW, db: database.db })).toEqual({ ok: true });

    const row = await findScheduledEmailById(id, database.db);
    expect(row?.state).toBe("scheduled");
    expect(row?.sendAtUtc).toEqual(NOW);
    expect(row?.nextAttemptAt).toBeNull();
    expect(row?.leaseExpiresAt).toBeNull();
    // The draft stays hidden because the row is still active for the dispatcher.
    expect((await listDrafts({}, database.db)).some((draft) => draft.id === draftId)).toBe(false);
  });

  it("rejects a sending row as conflict and a missing row as not-found", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const sendingId = await enqueue(accountId, draftId);
    await setState(sendingId, "sending");

    expect(await sendScheduledSendNow(sendingId, { now: NOW, db: database.db })).toEqual({
      ok: false,
      error: "conflict",
      status: 409,
    });
    expect(await sendScheduledSendNow(randomUUID(), { now: NOW, db: database.db })).toEqual({
      ok: false,
      error: "not-found",
      status: 404,
    });
  });
});

describe("rescheduleScheduledSend", () => {
  it("updates the wall clock and resets the retry budget without changing row identity", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId, { subject: "Move me" });
    const id = await enqueue(accountId, draftId);
    const before = await findScheduledEmailById(id, database.db);
    if (!before) throw new Error("Scheduled row disappeared");

    await database.db
      .update(scheduledEmails)
      .set({
        attempts: 3,
        lastError: "provider-network",
        nextAttemptAt: new Date("2026-03-10T11:01:00Z"),
        leaseExpiresAt: new Date("2026-03-10T10:02:00Z"),
      })
      .where(eq(scheduledEmails.id, id));

    expect(
      await rescheduleScheduledSend(
        id,
        { timeZone: "Asia/Karachi", localDate: "2026-03-11", localTime: "09:15" },
        { now: NOW, db: database.db },
      ),
    ).toEqual({ ok: true, sendAtUtc: new Date("2026-03-11T04:15:00.000Z") });

    const row = await findScheduledEmailById(id, database.db);
    expect(row).toMatchObject({
      id,
      state: "scheduled",
      sendAtUtc: new Date("2026-03-11T04:15:00.000Z"),
      timeZone: "Asia/Karachi",
      localSendTime: new Date("2026-03-11T09:15:00.000Z"),
      attempts: 0,
      lastError: null,
      nextAttemptAt: null,
      leaseExpiresAt: null,
      idempotencyKey: before.idempotencyKey,
      draftId,
      draftVersion: before.draftVersion,
    });

    // Rescheduling updates the existing intent, never creates a second row.
    const rows = await database.db
      .select({ id: scheduledEmails.id })
      .from(scheduledEmails)
      .where(eq(scheduledEmails.draftId, draftId));
    expect(rows).toHaveLength(1);

    // The draft stays hidden while the row is active.
    expect((await listDrafts({}, database.db)).some((draft) => draft.id === draftId)).toBe(false);

    const [item] = await listActiveScheduledEmails(database.db);
    expect(item).toMatchObject({
      id,
      state: "scheduled",
      sendAtUtc: "2026-03-11T04:15:00.000Z",
      timeZone: "Asia/Karachi",
      subject: "Move me",
    });
  });

  it("rejects sending and terminal rows as conflicts and a missing row as not-found", async () => {
    const accountId = await seedAccount();
    for (const state of ["sending", "sent", "failed", "cancelled"] as const) {
      const draftId = await seedDraft(accountId, { subject: `Cannot move ${state}` });
      const id = await enqueue(accountId, draftId);
      await setState(id, state);

      expect(
        await rescheduleScheduledSend(
          id,
          { timeZone: "UTC", localDate: "2026-03-11", localTime: "09:15" },
          { now: NOW, db: database.db },
        ),
      ).toEqual({ ok: false, error: "conflict", status: 409 });

      // A refused move must not rewrite the claimed or terminal row.
      expect((await findScheduledEmailById(id, database.db))?.state).toBe(state);
    }

    expect(
      await rescheduleScheduledSend(
        randomUUID(),
        { timeZone: "UTC", localDate: "2026-03-11", localTime: "09:15" },
        { now: NOW, db: database.db },
      ),
    ).toEqual({ ok: false, error: "not-found", status: 404 });
  });

  it("rejects bad bodies, invalid zones/dates and out-of-bounds instants without touching the row", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const id = await enqueue(accountId, draftId);
    await database.db
      .update(scheduledEmails)
      .set({ attempts: 2, lastError: "provider-network" })
      .where(eq(scheduledEmails.id, id));

    for (const input of [
      {},
      { timeZone: "UTC", localDate: "2026-03-11", localTime: "09:15", extra: true },
      { timeZone: "", localDate: "2026-03-11", localTime: "09:15" },
      { timeZone: "Not/AZone", localDate: "2026-03-11", localTime: "09:15" },
      { timeZone: "UTC", localDate: "2026-02-30", localTime: "09:15" },
      { timeZone: "UTC", localDate: "2025-02-29", localTime: "09:15" },
      { timeZone: "UTC", localDate: "2026-03-11", localTime: "9:15" },
      { timeZone: "UTC", localDate: "2026-03-11", localTime: "09:60" },
      // One hour in the past and exactly now are both too soon.
      { timeZone: "UTC", localDate: "2026-03-10", localTime: "09:00" },
      { timeZone: "UTC", localDate: "2026-03-10", localTime: "10:00" },
      // More than 366 days ahead.
      { timeZone: "UTC", localDate: "2027-03-12", localTime: "09:15" },
    ]) {
      expect(
        await rescheduleScheduledSend(id, input, { now: NOW, db: database.db }),
        JSON.stringify(input),
      ).toEqual({ ok: false, error: "invalid", status: 422 });
    }

    const row = await findScheduledEmailById(id, database.db);
    expect(row?.sendAtUtc).toEqual(LATER);
    expect(row?.attempts).toBe(2);
    expect(row?.lastError).toBe("provider-network");
  });

  it("resolves a fall-back overlap to the earlier occurrence and a spring-forward gap forward", async () => {
    const accountId = await seedAccount();

    const overlapDraft = await seedDraft(accountId, { subject: "Overlap" });
    const overlapId = await enqueue(accountId, overlapDraft);
    const overlap = await rescheduleScheduledSend(
      overlapId,
      { timeZone: "America/New_York", localDate: "2026-11-01", localTime: "01:30" },
      { now: new Date("2026-10-31T12:00:00Z"), db: database.db },
    );
    expect(overlap).toEqual({
      ok: true,
      sendAtUtc: new Date("2026-11-01T05:30:00.000Z"),
    });

    const gapDraft = await seedDraft(accountId, { subject: "Gap" });
    const gapId = await enqueue(accountId, gapDraft);
    const gap = await rescheduleScheduledSend(
      gapId,
      { timeZone: "America/New_York", localDate: "2026-03-08", localTime: "02:30" },
      { now: new Date("2026-03-01T12:00:00Z"), db: database.db },
    );
    expect(gap).toEqual({
      ok: true,
      sendAtUtc: new Date("2026-03-08T07:30:00.000Z"),
    });

    const row = await findScheduledEmailById(gapId, database.db);
    // The stored naive wall clock stays what the owner chose; the dispatcher
    // uses the resolved instant above.
    expect(row?.localSendTime).toEqual(new Date("2026-03-08T02:30:00.000Z"));
  });
});

describe("scheduled list ordering query", () => {
  it("keeps the full second-precision instant used by the dispatcher", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const precise = new Date("2026-03-10T12:30:47Z");
    await enqueue(accountId, draftId, precise);

    const [row] = await database.db
      .select({ sendAtUtc: scheduledEmails.sendAtUtc })
      .from(scheduledEmails)
      .orderBy(asc(scheduledEmails.sendAtUtc));
    expect(row?.sendAtUtc.toISOString()).toBe("2026-03-10T12:30:47.000Z");

    const [item] = await listActiveScheduledEmails(database.db);
    expect(item?.sendAtUtc).toBe("2026-03-10T12:30:47.000Z");
  });
});
