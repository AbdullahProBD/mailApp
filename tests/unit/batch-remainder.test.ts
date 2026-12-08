import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import {
  drafts,
  mailAccounts,
  ownerProfile,
  scheduleBatches,
  scheduledEmails,
} from "@/lib/db/schema";
import { resetServerEnvForTesting } from "@/lib/env";
import type { CreateDripBatchInput, UpdateBatchSpacingInput } from "@/lib/mail/batch";
import type { DraftFields } from "@/lib/mail/compose";
import { listAuditEntries } from "@/server/repositories/audit-log.repository";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields } from "@/server/repositories/drafts.repository";
import {
  findScheduleBatchById,
  listScheduleBatchSummaries,
} from "@/server/repositories/schedule-batches.repository";
import {
  changeDripBatchSpacing,
  getDripBatchMessageContent,
  listDripBatchMessages,
  pauseDripBatch,
  removeDripBatchMessage,
  reorderDripBatchMessages,
  resumeDripBatch,
  sendNextDripBatchMessage,
  shiftDripBatchRemainder,
  updateDripBatchMessageContent,
} from "@/server/services/mail-send/batch-actions.service";
import { createDripBatch } from "@/server/services/mail-send/batch.service";
import { runScheduledSendTick } from "@/server/services/mail-send/scheduled-send.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-03-10T10:00:00Z");
const BATCH_START = new Date("2026-03-10T15:00:00Z");
const ZONE = "Asia/Karachi";

let database: TestDatabase;
let accountId: string;
let batchDraftId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
  await database.db.insert(ownerProfile).values({ email: "owner@example.com" });
});

beforeEach(async () => {
  await database.db.delete(scheduledEmails);
  await database.db.delete(scheduleBatches);
  await database.db.delete(drafts);
  await database.db.delete(mailAccounts);
  await database.db
    .update(ownerProfile)
    .set({ maxBatchSize: 500, sendPaused: false })
    .where(eq(ownerProfile.email, "owner@example.com"));
  resetServerEnvForTesting();

  const account = await createMailAccount(
    {
      providerType: "imap",
      address: `${randomUUID()}@example.com`,
      displayName: "Remainder owner",
      iconColor: "#16a34a",
      credentials: { user: "batch", password: "secret" },
    },
    database.db,
  );
  accountId = account.id;

  const emptyFields: DraftFields = {
    to: [],
    cc: [],
    bcc: [],
    subject: "",
    bodyHtml: "",
    bodyText: "",
    fromAliasId: null,
  };
  const draft = await createDraftWithFields(
    {
      accountId,
      kind: "new",
      ...emptyFields,
      subject: "Remainder template",
      bodyHtml: "<p>Remainder template</p>",
      bodyText: "Remainder template",
    },
    database.db,
  );
  if (!draft.ok) throw new Error(`Draft seed failed: ${draft.error}`);
  batchDraftId = draft.draft.id;
});

afterAll(async () => {
  setDatabaseForTesting(null);
  await database.close();
});

function body(count: number, overrides: Partial<CreateDripBatchInput> = {}): CreateDripBatchInput {
  return {
    draftId: batchDraftId,
    version: 1,
    idempotencyKey: randomUUID(),
    timeZone: ZONE,
    localDate: "2026-03-10",
    localTime: "20:00",
    intervalSeconds: 20,
    recipients: Array.from({ length: count }, (_, index) => ({
      address: `remainder-${String(index)}@example.com`,
      name: `Recipient ${String(index)}`,
    })),
    ...overrides,
  };
}

async function createBatch(
  count: number,
  overrides: Partial<CreateDripBatchInput> = {},
  now: Date = NOW,
): Promise<string> {
  const result = await createDripBatch(body(count, overrides), {
    now,
    db: database.db,
  });
  if (!result.ok) throw new Error(`Batch creation failed: ${result.error}`);
  return result.batchId;
}

async function rowsFor(batchId: string) {
  return database.db
    .select()
    .from(scheduledEmails)
    .where(eq(scheduledEmails.batchId, batchId))
    .orderBy(scheduledEmails.batchPosition);
}

function utcTimes(rows: { sendAtUtc: Date }[]): string[] {
  return rows.map((row) => row.sendAtUtc.toISOString());
}

function localTimes(rows: { localSendTime: Date }[]): string[] {
  return rows.map((row) => row.localSendTime.toISOString());
}

describe("drip batch spacing changes", () => {
  it("keeps a future head, retimes the rest at the new spacing and clears backoff", async () => {
    const batchId = await createBatch(5);
    const before = await rowsFor(batchId);
    const [sent, second] = before;
    if (!sent || !second) throw new Error("Batch rows are missing");

    await database.db
      .update(scheduledEmails)
      .set({
        state: "sent",
        sentAt: new Date("2026-03-10T15:00:00Z"),
      })
      .where(eq(scheduledEmails.id, sent.id));
    await database.db
      .update(scheduledEmails)
      .set({ attempts: 2, nextAttemptAt: new Date("2026-03-10T15:10:00Z") })
      .where(eq(scheduledEmails.id, second.id));

    const result = await changeDripBatchSpacing(
      batchId,
      { intervalSeconds: 60 } satisfies UpdateBatchSpacingInput,
      { now: new Date("2026-03-10T15:00:10Z"), db: database.db, actor: "owner" },
    );

    expect(result).toMatchObject({
      ok: true,
      state: "scheduled",
      intervalSeconds: 60,
      remainingCount: 4,
    });
    if (!result.ok) throw new Error("Spacing change failed");
    expect(result.nextSendAtUtc.toISOString()).toBe("2026-03-10T15:00:20.000Z");
    expect(result.lastSendAtUtc.toISOString()).toBe("2026-03-10T15:03:20.000Z");

    expect((await findScheduleBatchById(batchId, database.db))?.intervalSeconds).toBe(60);

    const after = await rowsFor(batchId);
    expect(after.map((row) => row.state)).toEqual([
      "sent",
      "scheduled",
      "scheduled",
      "scheduled",
      "scheduled",
    ]);
    // The sent row is immutable, including its original instant.
    expect(after[0]?.sendAtUtc.toISOString()).toBe("2026-03-10T15:00:00.000Z");
    expect(utcTimes(after.slice(1))).toEqual([
      "2026-03-10T15:00:20.000Z",
      "2026-03-10T15:01:20.000Z",
      "2026-03-10T15:02:20.000Z",
      "2026-03-10T15:03:20.000Z",
    ]);
    expect(localTimes(after.slice(1))).toEqual([
      "2026-03-10T20:00:20.000Z",
      "2026-03-10T20:01:20.000Z",
      "2026-03-10T20:02:20.000Z",
      "2026-03-10T20:03:20.000Z",
    ]);

    // The owner's explicit schedule overrides a stale retry backoff, but the
    // attempt history is kept rather than silently reset.
    expect(after[1]?.nextAttemptAt).toBeNull();
    expect(after[1]?.attempts).toBe(2);

    // Positions stay unique and ordered.
    expect(after.map((row) => row.batchPosition)).toEqual([0, 1, 2, 3, 4]);
  });

  it("re-anchors an overdue remainder at now instead of re-sending in the past", async () => {
    const batchId = await createBatch(3);
    const now = new Date("2026-03-10T15:01:00Z");

    const result = await changeDripBatchSpacing(
      batchId,
      { intervalSeconds: 30 },
      { now, db: database.db },
    );
    expect(result).toMatchObject({ ok: true, intervalSeconds: 30, remainingCount: 3 });
    if (!result.ok) throw new Error("Spacing change failed");
    expect(result.nextSendAtUtc.toISOString()).toBe(now.toISOString());

    const after = await rowsFor(batchId);
    expect(utcTimes(after)).toEqual([
      "2026-03-10T15:01:00.000Z",
      "2026-03-10T15:01:30.000Z",
      "2026-03-10T15:02:00.000Z",
    ]);
    // 15:01 UTC is 20:01 in Asia/Karachi.
    expect(localTimes(after)).toEqual([
      "2026-03-10T20:01:00.000Z",
      "2026-03-10T20:01:30.000Z",
      "2026-03-10T20:02:00.000Z",
    ]);
    for (const row of after) {
      expect(row.sendAtUtc.getTime()).toBeGreaterThanOrEqual(now.getTime());
    }
  });

  it("rejects malformed spacing, terminal batches and empty remainders", async () => {
    const batchId = await createBatch(2);

    expect(
      await changeDripBatchSpacing(batchId, { intervalSeconds: 4 }, { db: database.db }),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });
    expect(
      await changeDripBatchSpacing(batchId, { intervalSeconds: 3601 }, { db: database.db }),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });
    expect(
      await changeDripBatchSpacing(batchId, { intervalSeconds: 20.5 }, { db: database.db }),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });
    expect(
      await changeDripBatchSpacing(
        batchId,
        { intervalSeconds: 60, extra: true },
        { db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });

    await database.db
      .update(scheduleBatches)
      .set({ state: "completed" })
      .where(eq(scheduleBatches.id, batchId));
    expect(
      await changeDripBatchSpacing(batchId, { intervalSeconds: 60 }, { db: database.db }),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });

    expect(
      await changeDripBatchSpacing(randomUUID(), { intervalSeconds: 60 }, { db: database.db }),
    ).toMatchObject({ ok: false, error: "not-found", status: 404 });

    const activeId = await createBatch(1);
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending", leaseExpiresAt: new Date("2026-03-10T10:10:00Z") })
      .where(eq(scheduledEmails.batchId, activeId));
    expect(
      await changeDripBatchSpacing(activeId, { intervalSeconds: 60 }, { db: database.db }),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });

    // Every rejected request leaves the stored spacing untouched.
    expect((await findScheduleBatchById(batchId, database.db))?.intervalSeconds).toBe(20);
  });

  it("serializes concurrent spacing changes into one consistent schedule", async () => {
    const batchId = await createBatch(4);
    const now = new Date("2026-03-10T14:00:00Z");

    const [first, second] = await Promise.all([
      changeDripBatchSpacing(batchId, { intervalSeconds: 30 }, { now, db: database.db }),
      changeDripBatchSpacing(batchId, { intervalSeconds: 90 }, { now, db: database.db }),
    ]);
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true });

    const stored = await findScheduleBatchById(batchId, database.db);
    if (!stored) throw new Error("Batch disappeared");
    const after = await rowsFor(batchId);
    for (let index = 1; index < after.length; index += 1) {
      const previous = after[index - 1];
      const current = after[index];
      if (!previous || !current) continue;
      expect(current.sendAtUtc.getTime() - previous.sendAtUtc.getTime()).toBe(
        stored.intervalSeconds * 1_000,
      );
    }
    expect([30, 90]).toContain(stored.intervalSeconds);
  });
});

describe("drip batch remainder shifts", () => {
  it("moves every scheduled row to a new wall clock and keeps the spacing", async () => {
    const batchId = await createBatch(4);
    const before = await rowsFor(batchId);
    const sent = before[0];
    if (!sent) throw new Error("Batch is empty");
    await database.db
      .update(scheduledEmails)
      .set({ state: "sent", sentAt: new Date("2026-03-10T15:00:00Z") })
      .where(eq(scheduledEmails.id, sent.id));

    const result = await shiftDripBatchRemainder(
      batchId,
      { timeZone: ZONE, localDate: "2026-03-11", localTime: "09:00" },
      { now: new Date("2026-03-10T12:00:00Z"), db: database.db, actor: "owner" },
    );
    expect(result).toMatchObject({ ok: true, intervalSeconds: 20, remainingCount: 3 });
    if (!result.ok) throw new Error("Shift failed");
    // 09:00 Asia/Karachi is 04:00 UTC.
    expect(result.nextSendAtUtc.toISOString()).toBe("2026-03-11T04:00:00.000Z");
    expect(result.lastSendAtUtc.toISOString()).toBe("2026-03-11T04:00:40.000Z");

    const after = await rowsFor(batchId);
    expect(after[0]?.sendAtUtc.toISOString()).toBe("2026-03-10T15:00:00.000Z");
    expect(utcTimes(after.slice(1))).toEqual([
      "2026-03-11T04:00:00.000Z",
      "2026-03-11T04:00:20.000Z",
      "2026-03-11T04:00:40.000Z",
    ]);
    expect(localTimes(after.slice(1))).toEqual([
      "2026-03-11T09:00:00.000Z",
      "2026-03-11T09:00:20.000Z",
      "2026-03-11T09:00:40.000Z",
    ]);
    // The stored interval is unchanged by a shift.
    expect((await findScheduleBatchById(batchId, database.db))?.intervalSeconds).toBe(20);
  });

  it("keeps exact elapsed spacing across a DST spring-forward", async () => {
    const batchId = await createBatch(
      3,
      {
        timeZone: "America/New_York",
        localDate: "2026-03-07",
        localTime: "09:00",
        intervalSeconds: 3600,
      },
      new Date("2026-03-07T10:00:00Z"),
    );

    const result = await shiftDripBatchRemainder(
      batchId,
      { timeZone: "America/New_York", localDate: "2026-03-08", localTime: "09:00" },
      { now: new Date("2026-03-07T15:00:00Z"), db: database.db },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("Shift failed");
    // 09:00 EST on 7 March is 14:00 UTC; 09:00 EDT on 8 March is 13:00 UTC.
    expect(result.nextSendAtUtc.toISOString()).toBe("2026-03-08T13:00:00.000Z");

    const after = await rowsFor(batchId);
    // UTC spacing stays exactly one hour across the DST change.
    expect(utcTimes(after)).toEqual([
      "2026-03-08T13:00:00.000Z",
      "2026-03-08T14:00:00.000Z",
      "2026-03-08T15:00:00.000Z",
    ]);
  });

  it("stores the newly chosen zone with the moved remainder", async () => {
    const batchId = await createBatch(2);
    const before = await rowsFor(batchId);
    expect(before.map((row) => row.timeZone)).toEqual([ZONE, ZONE]);

    const result = await shiftDripBatchRemainder(
      batchId,
      { timeZone: "Europe/London", localDate: "2026-03-12", localTime: "09:00" },
      { now: new Date("2026-03-10T12:00:00Z"), db: database.db },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("Shift failed");
    expect(result.nextSendAtUtc.toISOString()).toBe("2026-03-12T09:00:00.000Z");

    const after = await rowsFor(batchId);
    expect(after.map((row) => row.timeZone)).toEqual(["Europe/London", "Europe/London"]);
    expect(localTimes(after)).toEqual(["2026-03-12T09:00:00.000Z", "2026-03-12T09:00:20.000Z"]);
    // The batch's historical start zone is not rewritten by a remainder move.
    expect((await findScheduleBatchById(batchId, database.db))?.startTimeZone).toBe(ZONE);
  });

  it("rejects past, distant, malformed and unknown-zone shifts without moving rows", async () => {
    const batchId = await createBatch(2);
    const before = await rowsFor(batchId);
    const now = new Date("2026-03-10T12:00:00Z");

    const cases: unknown[] = [
      { timeZone: ZONE, localDate: "2026-03-10", localTime: "16:00" }, // 11:00Z, past
      { timeZone: ZONE, localDate: "2027-04-01", localTime: "09:00" }, // beyond 366 days
      { timeZone: "Mars/Olympus", localDate: "2026-03-11", localTime: "09:00" },
      { timeZone: ZONE, localDate: "2026-02-30", localTime: "09:00" },
      { timeZone: ZONE, localDate: "2026-03-11", localTime: "9:00" },
      { timeZone: ZONE, localDate: "2026-03-11", localTime: "09:00", extra: true },
    ];
    for (const input of cases) {
      expect(await shiftDripBatchRemainder(batchId, input, { now, db: database.db })).toMatchObject(
        {
          ok: false,
          error: "invalid",
          status: 422,
        },
      );
    }

    const after = await rowsFor(batchId);
    expect(utcTimes(after)).toEqual(utcTimes(before));
  });
});

describe("drip batch send next now", () => {
  it("moves only the earliest row, sends it once and never pulls the rest earlier", async () => {
    const batchId = await createBatch(3);
    const now = new Date("2026-03-10T14:00:00Z");

    const result = await sendNextDripBatchMessage(batchId, {
      now,
      db: database.db,
      actor: "owner",
    });
    expect(result).toMatchObject({ ok: true, intervalSeconds: 20, remainingCount: 3 });
    if (!result.ok) throw new Error("Send next failed");
    expect(result.nextSendAtUtc.toISOString()).toBe(now.toISOString());

    const beforeTick = await rowsFor(batchId);
    expect(utcTimes(beforeTick)).toEqual([
      "2026-03-10T14:00:00.000Z",
      "2026-03-10T15:00:20.000Z",
      "2026-03-10T15:00:40.000Z",
    ]);

    const tick = await runScheduledSendTick({
      now,
      limit: 10,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<next@example.com>" }),
    });
    expect(tick).toMatchObject({ sent: 1, attempted: 1 });

    const afterTick = await rowsFor(batchId);
    expect(afterTick.map((row) => row.state)).toEqual(["sent", "scheduled", "scheduled"]);
    // Re-pacing only pushes a late remainder later; it never moves a message
    // earlier than the owner already scheduled it.
    expect(utcTimes(afterTick.slice(1))).toEqual([
      "2026-03-10T15:00:20.000Z",
      "2026-03-10T15:00:40.000Z",
    ]);
  });

  it("reports the moved instant for a single-row remainder and updates its local time", async () => {
    const batchId = await createBatch(1);
    const now = new Date("2026-03-10T14:00:00Z");

    const result = await sendNextDripBatchMessage(batchId, { now, db: database.db });
    expect(result).toMatchObject({ ok: true, intervalSeconds: 20, remainingCount: 1 });
    if (!result.ok) throw new Error("Send next failed");
    // The only row moved to `now`; the old future instant is no longer stored.
    expect(result.lastSendAtUtc.toISOString()).toBe(now.toISOString());

    const after = await rowsFor(batchId);
    expect(after[0]?.sendAtUtc.toISOString()).toBe(now.toISOString());
    // 14:00 UTC is 19:00 in Asia/Karachi.
    expect(after[0]?.localSendTime.toISOString()).toBe("2026-03-10T19:00:00.000Z");
    expect(after[0]?.timeZone).toBe(ZONE);
  });

  it("skips a claimed head and refuses a batch with no waiting rows", async () => {
    const batchId = await createBatch(2);
    const rows = await rowsFor(batchId);
    const claimed = rows[0];
    if (!claimed) throw new Error("Batch is empty");
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending", leaseExpiresAt: new Date("2026-03-10T10:10:00Z") })
      .where(eq(scheduledEmails.id, claimed.id));

    const result = await sendNextDripBatchMessage(batchId, {
      now: new Date("2026-03-10T14:00:00Z"),
      db: database.db,
    });
    expect(result).toMatchObject({ ok: true, remainingCount: 2 });
    const after = await rowsFor(batchId);
    expect(after[0]?.state).toBe("sending");
    expect(after[0]?.sendAtUtc.toISOString()).toBe("2026-03-10T15:00:00.000Z");
    expect(after[1]?.sendAtUtc.toISOString()).toBe("2026-03-10T14:00:00.000Z");

    await database.db
      .update(scheduledEmails)
      .set({ state: "sending" })
      .where(eq(scheduledEmails.batchId, batchId));
    expect(await sendNextDripBatchMessage(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
      status: 409,
    });
  });

  it("moves a paused batch's head without sending it before resume", async () => {
    const batchId = await createBatch(2);
    await database.db
      .update(scheduleBatches)
      .set({ state: "paused" })
      .where(eq(scheduleBatches.id, batchId));

    const now = new Date("2026-03-10T14:00:00Z");
    expect(await sendNextDripBatchMessage(batchId, { now, db: database.db })).toMatchObject({
      ok: true,
      state: "paused",
    });

    const tick = await runScheduledSendTick({
      now,
      limit: 10,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<paused@example.com>" }),
    });
    expect(tick).toMatchObject({ considered: 0, attempted: 0, sent: 0 });
  });
});

describe("drip batch waiting messages", () => {
  it("lists only scheduled rows with the identifying recipient and subject", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    const [claimed] = rows;
    if (!claimed) throw new Error("Batch is empty");
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending", leaseExpiresAt: new Date("2026-03-10T10:10:00Z") })
      .where(eq(scheduledEmails.id, claimed.id));

    const result = await listDripBatchMessages(batchId, { db: database.db });
    expect(result).toMatchObject({
      ok: true,
      state: "scheduled",
      totalCount: 3,
      intervalSeconds: 20,
    });
    if (!result.ok) throw new Error("Message list failed");

    expect(result.messages.map((message) => message.position)).toEqual([1, 2]);
    expect(result.messages[0]).toMatchObject({
      sendAtUtc: new Date("2026-03-10T15:00:20Z"),
      recipient: { address: "remainder-1@example.com", name: "Recipient 1" },
      subject: "Remainder template",
    });

    // Only the fields needed to identify the row cross this boundary. Bodies,
    // Cc/Bcc and draft ids never do.
    expect(Object.keys(result.messages[0] ?? {}).sort()).toEqual([
      "id",
      "position",
      "recipient",
      "sendAtUtc",
      "subject",
      "timeZone",
    ]);
    const serialized = JSON.stringify(result.messages);
    expect(serialized).not.toContain("bodyHtml");
    expect(serialized).not.toContain("bodyText");
    expect(serialized).not.toContain("draftId");
    expect(serialized).not.toContain("ccAddresses");
    expect(serialized).not.toContain("bccAddresses");
  });

  it("refuses terminal batches and reports a missing batch", async () => {
    const batchId = await createBatch(1);
    await database.db
      .update(scheduleBatches)
      .set({ state: "completed" })
      .where(eq(scheduleBatches.id, batchId));

    expect(await listDripBatchMessages(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
      status: 409,
    });
    expect(await listDripBatchMessages(randomUUID(), { db: database.db })).toMatchObject({
      ok: false,
      error: "not-found",
      status: 404,
    });
  });
});

describe("drip batch reordering", () => {
  it("reorders the complete waiting set and recomputes the timeline", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    const [first, second, third] = rows;
    if (!first || !second || !third) throw new Error("Batch rows are missing");

    const result = await reorderDripBatchMessages(
      batchId,
      { messageIds: [third.id, first.id, second.id] },
      { now: NOW, db: database.db, actor: "owner" },
    );
    expect(result).toMatchObject({
      ok: true,
      state: "scheduled",
      intervalSeconds: 20,
      remainingCount: 3,
      removedCount: 0,
    });
    if (!result.ok) throw new Error("Reorder failed");
    expect(result.nextSendAtUtc?.toISOString()).toBe("2026-03-10T15:00:00.000Z");
    expect(result.lastSendAtUtc?.toISOString()).toBe("2026-03-10T15:00:40.000Z");

    const after = await rowsFor(batchId);
    expect(after.map((row) => row.id)).toEqual([third.id, first.id, second.id]);
    expect(after.map((row) => row.batchPosition)).toEqual([0, 1, 2]);
    expect(utcTimes(after)).toEqual([
      "2026-03-10T15:00:00.000Z",
      "2026-03-10T15:00:20.000Z",
      "2026-03-10T15:00:40.000Z",
    ]);
    // 15:00 UTC is 20:00 in Asia/Karachi.
    expect(localTimes(after)).toEqual([
      "2026-03-10T20:00:00.000Z",
      "2026-03-10T20:00:20.000Z",
      "2026-03-10T20:00:40.000Z",
    ]);
  });

  it("rejects a stale, duplicated, partial or unknown set without moving rows", async () => {
    const batchId = await createBatch(3);
    const before = await rowsFor(batchId);
    const [first, second, third] = before;
    if (!first || !second || !third) throw new Error("Batch rows are missing");
    const full = [first.id, second.id, third.id];

    for (const input of [
      { messageIds: [] },
      { messageIds: full, extra: true },
      { messageIds: ["not-a-uuid"] },
    ]) {
      expect(
        await reorderDripBatchMessages(batchId, input, { now: NOW, db: database.db }),
      ).toMatchObject({ ok: false, status: 422 });
    }

    for (const messageIds of [
      [first.id, second.id],
      [first.id, first.id, second.id],
      [first.id, second.id, randomUUID()],
    ]) {
      expect(
        await reorderDripBatchMessages(batchId, { messageIds }, { now: NOW, db: database.db }),
      ).toMatchObject({ ok: false, error: "conflict", status: 409 });
    }

    // A dispatcher claim removes one row from the actionable set.
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending" })
      .where(eq(scheduledEmails.id, third.id));
    expect(
      await reorderDripBatchMessages(batchId, { messageIds: full }, { now: NOW, db: database.db }),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });

    const after = await rowsFor(batchId);
    expect(after.map((row) => row.sendAtUtc.toISOString())).toEqual(utcTimes(before));

    await database.db
      .update(scheduleBatches)
      .set({ state: "cancelled" })
      .where(eq(scheduleBatches.id, batchId));
    expect(
      await reorderDripBatchMessages(
        batchId,
        { messageIds: [first.id, second.id] },
        { now: NOW, db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });
    expect(
      await reorderDripBatchMessages(
        randomUUID(),
        { messageIds: [first.id] },
        { now: NOW, db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "not-found", status: 404 });
  });
});

describe("drip batch message removal", () => {
  it("closes the gap by re-timing the remaining rows and deleting the draft", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    const [first, middle, last] = rows;
    if (!first || !middle || !last) throw new Error("Batch rows are missing");
    const removedDraftId = middle.draftId;
    if (!removedDraftId) throw new Error("Middle row has no draft");

    const result = await removeDripBatchMessage(
      batchId,
      { messageId: middle.id, gap: "close" },
      { now: NOW, db: database.db, actor: "owner" },
    );
    expect(result).toMatchObject({
      ok: true,
      state: "scheduled",
      intervalSeconds: 20,
      remainingCount: 2,
      removedCount: 1,
    });
    if (!result.ok) throw new Error("Removal failed");
    expect(result.nextSendAtUtc?.toISOString()).toBe("2026-03-10T15:00:00.000Z");
    expect(result.lastSendAtUtc?.toISOString()).toBe("2026-03-10T15:00:20.000Z");

    const after = await rowsFor(batchId);
    const removed = after.find((row) => row.id === middle.id);
    expect(removed).toMatchObject({ state: "cancelled", draftId: null });
    expect(removed?.batchPosition).toBe(middle.batchPosition);

    const remaining = after.filter((row) => row.state === "scheduled");
    expect(remaining.map((row) => row.id)).toEqual([first.id, last.id]);
    expect(remaining.map((row) => row.batchPosition)).toEqual([2, 3]);
    expect(utcTimes(remaining)).toEqual(["2026-03-10T15:00:00.000Z", "2026-03-10T15:00:20.000Z"]);
    expect(remaining[0]?.nextAttemptAt).toBeNull();
    expect(remaining[0]?.leaseExpiresAt).toBeNull();

    const deleted = await database.db
      .select({ id: drafts.id })
      .from(drafts)
      .where(eq(drafts.id, removedDraftId));
    expect(deleted).toEqual([]);
    // The historical creation count is preserved; the removed row is cancelled.
    expect((await findScheduleBatchById(batchId, database.db))?.totalCount).toBe(3);
  });

  it("keeps every remaining instant when the owner keeps the gap", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    const [first, middle, last] = rows;
    if (!first || !middle || !last) throw new Error("Batch rows are missing");

    const result = await removeDripBatchMessage(
      batchId,
      { messageId: middle.id, gap: "keep" },
      { now: NOW, db: database.db },
    );
    expect(result).toMatchObject({
      ok: true,
      remainingCount: 2,
      nextSendAtUtc: new Date("2026-03-10T15:00:00Z"),
      lastSendAtUtc: new Date("2026-03-10T15:00:40Z"),
    });

    const after = await rowsFor(batchId);
    const remaining = after.filter((row) => row.state === "scheduled");
    expect(remaining.map((row) => row.id)).toEqual([first.id, last.id]);
    expect(remaining.map((row) => row.batchPosition)).toEqual([0, 2]);
    expect(utcTimes(remaining)).toEqual(["2026-03-10T15:00:00.000Z", "2026-03-10T15:00:40.000Z"]);
    expect(after.find((row) => row.id === middle.id)?.state).toBe("cancelled");
  });

  it("completes the batch when the last waiting message is removed", async () => {
    const batchId = await createBatch(2);
    const rows = await rowsFor(batchId);
    const [first, second] = rows;
    if (!first || !second) throw new Error("Batch rows are missing");

    expect(
      await removeDripBatchMessage(batchId, { messageId: first.id }, { now: NOW, db: database.db }),
    ).toMatchObject({ ok: true, state: "scheduled", remainingCount: 1 });
    // The omitted gap defaults to closing the hole.
    const afterFirst = await rowsFor(batchId);
    expect(afterFirst.find((row) => row.id === second.id)?.batchPosition).toBe(1);

    const lastResult = await removeDripBatchMessage(
      batchId,
      { messageId: second.id, gap: "close" },
      { now: NOW, db: database.db },
    );
    expect(lastResult).toMatchObject({
      ok: true,
      state: "completed",
      remainingCount: 0,
      nextSendAtUtc: null,
      lastSendAtUtc: null,
    });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("completed");
    const after = await rowsFor(batchId);
    expect(after.map((row) => row.state)).toEqual(["cancelled", "cancelled"]);
    expect(after.map((row) => row.draftId)).toEqual([null, null]);
  });

  it("rejects a claimed, alien or malformed message without changing anything", async () => {
    const batchId = await createBatch(2);
    const rows = await rowsFor(batchId);
    const [first, second] = rows;
    if (!first || !second) throw new Error("Batch rows are missing");

    await database.db
      .update(scheduledEmails)
      .set({ state: "sending" })
      .where(eq(scheduledEmails.id, first.id));
    expect(
      await removeDripBatchMessage(batchId, { messageId: first.id }, { now: NOW, db: database.db }),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });

    expect(
      await removeDripBatchMessage(
        batchId,
        { messageId: randomUUID() },
        { now: NOW, db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "not-found", status: 404 });

    expect(
      await removeDripBatchMessage(
        batchId,
        { messageId: second.id, gap: "sometimes" },
        { now: NOW, db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });

    expect((await rowsFor(batchId)).find((row) => row.id === second.id)?.state).toBe("scheduled");
  });
});

describe("drip batch resume re-timing", () => {
  it("moves the whole remainder to the resume instant at the stored spacing", async () => {
    const batchId = await createBatch(3);
    expect(await pauseDripBatch(batchId, { now: NOW, db: database.db })).toMatchObject({
      ok: true,
    });

    const resumeAt = new Date("2026-03-11T04:00:00Z");
    const result = await resumeDripBatch(batchId, {
      now: resumeAt,
      db: database.db,
      actor: "owner",
    });
    expect(result).toMatchObject({ ok: true, state: "scheduled", remainingCount: 3 });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("scheduled");

    const after = await rowsFor(batchId);
    expect(after.map((row) => row.batchPosition)).toEqual([0, 1, 2]);
    expect(utcTimes(after)).toEqual([
      "2026-03-11T04:00:00.000Z",
      "2026-03-11T04:00:20.000Z",
      "2026-03-11T04:00:40.000Z",
    ]);
    // 04:00 UTC is 09:00 in Asia/Karachi.
    expect(localTimes(after)).toEqual([
      "2026-03-11T09:00:00.000Z",
      "2026-03-11T09:00:20.000Z",
      "2026-03-11T09:00:40.000Z",
    ]);
  });

  it("leaves a sent row immutable and refuses a non-paused batch", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    const [sent, ...rest] = rows;
    if (!sent || rest.length !== 2) throw new Error("Batch rows are missing");
    await database.db
      .update(scheduledEmails)
      .set({ state: "sent", sentAt: new Date("2026-03-10T15:00:00Z") })
      .where(eq(scheduledEmails.id, sent.id));

    expect(await resumeDripBatch(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
      status: 409,
    });

    await pauseDripBatch(batchId, { now: NOW, db: database.db });
    const resumeAt = new Date("2026-03-11T04:00:00Z");
    expect(await resumeDripBatch(batchId, { now: resumeAt, db: database.db })).toMatchObject({
      ok: true,
      remainingCount: 2,
    });

    const after = await rowsFor(batchId);
    expect(after[0]?.sendAtUtc.toISOString()).toBe("2026-03-10T15:00:00.000Z");
    expect(utcTimes(after.slice(1))).toEqual([
      "2026-03-11T04:00:00.000Z",
      "2026-03-11T04:00:20.000Z",
    ]);
  });
});

describe("drip batch message audit", () => {
  it("records reorder and remove with counts and the gap choice only", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    const [first, second, third] = rows;
    if (!first || !second || !third) throw new Error("Batch rows are missing");

    await reorderDripBatchMessages(
      batchId,
      { messageIds: [third.id, first.id, second.id] },
      { now: NOW, db: database.db, actor: "owner-audit" },
    );
    await removeDripBatchMessage(
      batchId,
      { messageId: first.id, gap: "keep" },
      { now: NOW, db: database.db, actor: "owner-audit" },
    );

    const entries = (await listAuditEntries(100, database.db))
      .filter(
        (entry) => entry.targetId === batchId && entry.action !== "mail.schedule.batch_create",
      )
      .sort(
        (firstEntry, secondEntry) =>
          firstEntry.createdAt.getTime() - secondEntry.createdAt.getTime(),
      );

    expect(new Set(entries.map((entry) => entry.action))).toEqual(
      new Set(["mail.schedule.batch_reorder", "mail.schedule.batch_remove"]),
    );
    expect(
      entries.find((entry) => entry.action === "mail.schedule.batch_reorder")?.metadata,
    ).toEqual({ total: 3, remaining: 3, moved: 3 });
    expect(
      entries.find((entry) => entry.action === "mail.schedule.batch_remove")?.metadata,
    ).toEqual({
      total: 3,
      remaining: 2,
      removed: 1,
      gap: "keep",
    });

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("remainder-0@example.com");
    expect(serialized).not.toContain("Remainder template");
  });
});

describe("drip batch message content", () => {
  it("loads the private draft content and version for one waiting message", async () => {
    const batchId = await createBatch(2);
    const rows = await rowsFor(batchId);
    const target = rows[0];
    if (!target) throw new Error("Batch is empty");

    const result = await getDripBatchMessageContent(batchId, target.id, { db: database.db });
    expect(result).toMatchObject({ ok: true, state: "scheduled", totalCount: 2 });
    if (!result.ok) throw new Error("Content load failed");
    expect(result.message).toMatchObject({
      id: target.id,
      recipient: { address: "remainder-0@example.com", name: "Recipient 0" },
      subject: "Remainder template",
      bodyHtml: "<p>Remainder template</p>",
      bodyText: "Remainder template",
      version: 1,
    });
    expect(Object.keys(result.message).sort()).toEqual([
      "bodyHtml",
      "bodyText",
      "id",
      "recipient",
      "sendAtUtc",
      "subject",
      "version",
    ]);
    expect(JSON.stringify(result.message)).not.toContain("draftId");
  });

  it("updates the draft and queue version atomically so the dispatcher sends the edit", async () => {
    const batchId = await createBatch(1);
    const rows = await rowsFor(batchId);
    const target = rows[0];
    if (!target) throw new Error("Batch is empty");
    const originalDraftId = target.draftId;
    const originalKey = target.idempotencyKey;
    const originalSendAt = target.sendAtUtc.toISOString();

    const result = await updateDripBatchMessageContent(
      batchId,
      target.id,
      {
        subject: "Edited subject",
        bodyHtml: "<p>Edited body</p>",
        bodyText: "Edited body",
        version: 1,
      },
      { now: NOW, db: database.db, actor: "owner-audit" },
    );
    expect(result).toMatchObject({
      ok: true,
      state: "scheduled",
      remainingCount: 1,
      version: 2,
    });

    const [draft] = await database.db
      .select({
        subject: drafts.subject,
        bodyHtml: drafts.bodyHtml,
        bodyText: drafts.bodyText,
        version: drafts.version,
      })
      .from(drafts)
      .where(eq(drafts.id, originalDraftId ?? ""));
    expect(draft).toMatchObject({
      subject: "Edited subject",
      bodyHtml: "<p>Edited body</p>",
      bodyText: "Edited body",
      version: 2,
    });

    const after = await rowsFor(batchId);
    expect(after[0]).toMatchObject({
      draftId: originalDraftId,
      draftVersion: 2,
      idempotencyKey: originalKey,
      state: "scheduled",
    });
    expect(after[0]?.sendAtUtc.toISOString()).toBe(originalSendAt);

    const entries = (await listAuditEntries(100, database.db)).filter(
      (entry) => entry.targetId === batchId && entry.action === "mail.schedule.batch_message_edit",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.metadata).toEqual({ total: 1, remaining: 1, edited: 1 });

    let sentVersion: number | null = null;
    const tick = await runScheduledSendTick({
      now: BATCH_START,
      limit: 1,
      db: database.db,
      sendDraftImpl: (_draftId, input) => {
        sentVersion = input.version;
        return Promise.resolve({ ok: true, messageId: "<edited@example.com>" });
      },
    });
    expect(tick).toMatchObject({ sent: 1, attempted: 1 });
    expect(sentVersion).toBe(2);
  });

  it("rejects stale versions, claimed or terminal rows and unsafe content", async () => {
    const batchId = await createBatch(2);
    const rows = await rowsFor(batchId);
    const [target, other] = rows;
    if (!target || !other) throw new Error("Batch rows are missing");
    const draftId = target.draftId;
    if (!draftId) throw new Error("Target row has no draft");

    const good = {
      subject: "Edited subject",
      bodyHtml: "<p>Edited body</p>",
      bodyText: "Edited body",
      version: 1,
    };

    expect(
      await updateDripBatchMessageContent(
        batchId,
        target.id,
        { ...good, version: 9 },
        { db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });
    expect(
      await updateDripBatchMessageContent(
        batchId,
        target.id,
        { ...good, subject: "Hello\nBcc: victim@example.com" },
        { db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });
    expect(
      await updateDripBatchMessageContent(
        batchId,
        target.id,
        { ...good, to: "attacker@example.com" },
        { db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });
    expect(
      await updateDripBatchMessageContent(
        batchId,
        target.id,
        { ...good, bodyText: "x".repeat(500_001) },
        { db: database.db },
      ),
    ).toMatchObject({ ok: false, error: "invalid", status: 422 });
    expect(
      await updateDripBatchMessageContent(batchId, randomUUID(), good, { db: database.db }),
    ).toMatchObject({ ok: false, error: "not-found", status: 404 });

    await database.db
      .update(scheduledEmails)
      .set({ state: "sending" })
      .where(eq(scheduledEmails.id, target.id));
    expect(
      await updateDripBatchMessageContent(batchId, target.id, good, { db: database.db }),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });

    await database.db
      .update(scheduleBatches)
      .set({ state: "completed" })
      .where(eq(scheduleBatches.id, batchId));
    expect(
      await updateDripBatchMessageContent(batchId, other.id, good, { db: database.db }),
    ).toMatchObject({ ok: false, error: "conflict", status: 409 });

    const [draft] = await database.db
      .select({ subject: drafts.subject, version: drafts.version })
      .from(drafts)
      .where(eq(drafts.id, draftId));
    expect(draft).toMatchObject({ subject: "Remainder template", version: 1 });
  });

  it("keeps a committed edit when the audit writer fails", async () => {
    const batchId = await createBatch(1);
    const [target] = await rowsFor(batchId);
    if (!target) throw new Error("Batch is empty");

    const result = await updateDripBatchMessageContent(
      batchId,
      target.id,
      {
        subject: "Audit-safe",
        bodyHtml: "<p>Audit-safe</p>",
        bodyText: "Audit-safe",
        version: 1,
      },
      {
        db: database.db,
        audit: () => Promise.reject(new Error("audit unavailable")),
      },
    );
    expect(result).toMatchObject({ ok: true, version: 2 });
    const [row] = await rowsFor(batchId);
    expect(row?.draftVersion).toBe(2);
  });
});

describe("drip batch remainder listing", () => {
  it("reports the earliest waiting instant instead of the original start", async () => {
    const batchId = await createBatch(3);
    const [first] = await listScheduleBatchSummaries(database.db);
    expect(first?.nextSendAtUtc).toBe(BATCH_START.toISOString());

    const rows = await rowsFor(batchId);
    const head = rows[0];
    if (!head) throw new Error("Batch is empty");
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending" })
      .where(eq(scheduledEmails.id, head.id));

    const [afterClaim] = await listScheduleBatchSummaries(database.db);
    expect(afterClaim?.nextSendAtUtc).toBe("2026-03-10T15:00:20.000Z");
    expect(afterClaim?.remainingCount).toBe(3);
  });
});

describe("drip batch remainder audit", () => {
  it("records spacing, shift and send-next with counts and timing only", async () => {
    const batchId = await createBatch(3);

    await changeDripBatchSpacing(
      batchId,
      { intervalSeconds: 45 },
      { now: new Date("2026-03-10T10:00:00Z"), db: database.db, actor: "owner-audit" },
    );
    await shiftDripBatchRemainder(
      batchId,
      { timeZone: ZONE, localDate: "2026-03-11", localTime: "09:00" },
      { now: new Date("2026-03-10T10:00:00Z"), db: database.db, actor: "owner-audit" },
    );
    await sendNextDripBatchMessage(batchId, {
      now: new Date("2026-03-10T10:00:00Z"),
      db: database.db,
      actor: "owner-audit",
    });

    const entries = (await listAuditEntries(100, database.db))
      .filter(
        (entry) => entry.targetId === batchId && entry.action !== "mail.schedule.batch_create",
      )
      .sort((first, second) => first.createdAt.getTime() - second.createdAt.getTime());

    expect(entries.map((entry) => entry.action)).toEqual([
      "mail.schedule.batch_spacing",
      "mail.schedule.batch_shift",
      "mail.schedule.batch_send_next",
    ]);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        actor: "owner-audit",
        targetType: "schedule_batch",
        targetId: batchId,
      });
    }
    expect(entries[0]?.metadata).toEqual({ total: 3, remaining: 3, intervalSeconds: 45 });
    expect(entries[1]?.metadata).toEqual({ total: 3, remaining: 3, timeZone: ZONE });
    expect(entries[2]?.metadata).toEqual({ total: 3, remaining: 3 });

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("remainder-0@example.com");
    expect(serialized).not.toContain("Remainder template");
  });

  it("does not fail a committed change when the audit writer fails", async () => {
    const batchId = await createBatch(2);
    const result = await changeDripBatchSpacing(
      batchId,
      { intervalSeconds: 90 },
      {
        db: database.db,
        audit: () => Promise.reject(new Error("audit unavailable")),
      },
    );
    expect(result).toMatchObject({ ok: true, intervalSeconds: 90 });
    expect((await findScheduleBatchById(batchId, database.db))?.intervalSeconds).toBe(90);
  });
});
