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
  sendNextDripBatchMessage,
  shiftDripBatchRemainder,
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
