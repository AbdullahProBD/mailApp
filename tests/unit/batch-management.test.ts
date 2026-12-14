import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { resetServerEnvForTesting } from "@/lib/env";
import {
  drafts,
  mailAccounts,
  ownerProfile,
  scheduleBatches,
  scheduledEmails,
  accountSendQuota,
} from "@/lib/db/schema";
import type { CreateDripBatchInput } from "@/lib/mail/batch";
import type { DraftFields } from "@/lib/mail/compose";
import { listAuditEntries } from "@/server/repositories/audit-log.repository";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields } from "@/server/repositories/drafts.repository";
import {
  findScheduleBatchById,
  listScheduleBatchSummaries,
  recordScheduleBatchSendFailure,
} from "@/server/repositories/schedule-batches.repository";
import { countDueScheduledEmails } from "@/server/repositories/scheduled-emails.repository";
import {
  cancelDripBatchRemaining,
  pauseDripBatch,
  resumeDripBatch,
} from "@/server/services/mail-send/batch-actions.service";
import { createDripBatch } from "@/server/services/mail-send/batch.service";
import { cancelScheduledSend } from "@/server/services/mail-send/scheduled-actions.service";
import {
  runScheduledSendTick,
  type SendScheduledDraft,
} from "@/server/services/mail-send/scheduled-send.service";
import {
  BATCH_FAILURE_PAUSE_THRESHOLD,
  batchAutoPauseReason,
  isAutoPauseReason,
} from "@/lib/mail/batches";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-03-10T10:00:00Z");
const BATCH_START = new Date("2026-03-10T15:00:00Z");

let database: TestDatabase;
let accountId: string;
let batchDraftId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
  await database.db.insert(ownerProfile).values({ email: "owner@example.com" });
});

beforeEach(async () => {
  // `audit_log` is append-only by trigger; entries are filtered by target id.
  await database.db.delete(scheduledEmails);
  await database.db.delete(scheduleBatches);
  await database.db.delete(accountSendQuota);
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
      displayName: "Batch owner",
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
      subject: "Batch template",
      bodyHtml: "<p>Batch template</p>",
      bodyText: "Batch template",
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
    timeZone: "Asia/Karachi",
    localDate: "2026-03-10",
    localTime: "20:00",
    intervalSeconds: 20,
    recipients: Array.from({ length: count }, (_, index) => ({
      address: `recipient-${String(index)}@example.com`,
      name: `Recipient ${String(index)}`,
    })),
    ...overrides,
  };
}

async function createBatch(count: number): Promise<string> {
  const result = await createDripBatch(body(count), { now: NOW, db: database.db });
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

describe("drip batch listing", () => {
  it("derives counts, newest-first order and account metadata without content", async () => {
    const olderId = await createBatch(2);
    const newerId = await createBatch(1);
    await database.db
      .update(scheduleBatches)
      .set({ createdAt: new Date("2026-03-10T09:00:00Z") })
      .where(eq(scheduleBatches.id, olderId));

    const olderRows = await rowsFor(olderId);
    await database.db
      .update(scheduledEmails)
      .set({ state: "sent", sentAt: NOW })
      .where(eq(scheduledEmails.id, olderRows[0]?.id ?? ""));
    await database.db
      .update(scheduledEmails)
      .set({ state: "failed", lastError: "provider-rejected" })
      .where(eq(scheduledEmails.id, olderRows[1]?.id ?? ""));

    const items = await listScheduleBatchSummaries(database.db);

    expect(items.map((item) => item.id)).toEqual([newerId, olderId]);
    const older = items.find((item) => item.id === olderId);
    expect(older).toMatchObject({
      state: "scheduled",
      accountName: "Batch owner",
      accountColor: "#16a34a",
      startAtUtc: BATCH_START.toISOString(),
      intervalSeconds: 20,
      totalCount: 2,
      sentCount: 1,
      failedCount: 1,
      cancelledCount: 0,
      remainingCount: 0,
    });
    expect(items.find((item) => item.id === newerId)).toMatchObject({
      totalCount: 1,
      sentCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      remainingCount: 1,
    });

    // No recipient, subject, body or draft id is part of the list contract.
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain("recipient-0@example.com");
    expect(serialized).not.toContain("Batch template");
    expect(serialized).not.toContain("draftId");
  });

  it("caps the list at 100 batches", async () => {
    for (let index = 0; index < 101; index += 1) {
      await database.db.insert(scheduleBatches).values({
        accountId,
        idempotencyKey: randomUUID(),
        startAtUtc: BATCH_START,
        startTimeZone: "Asia/Karachi",
        startLocalTime: new Date("2026-03-10T20:00:00Z"),
        intervalSeconds: 20,
        totalCount: 1,
      });
    }

    const items = await listScheduleBatchSummaries(database.db);
    expect(items).toHaveLength(100);
  });
});

describe("drip batch pause and resume", () => {
  it("pauses only scheduled/running batches and resumes only paused batches", async () => {
    const batchId = await createBatch(2);

    expect(await pauseDripBatch(batchId, { db: database.db, actor: "owner" })).toMatchObject({
      ok: true,
      state: "paused",
      remainingCount: 2,
    });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("paused");

    // A second pause is a conflict, not a silent success.
    expect(await pauseDripBatch(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
      status: 409,
    });

    expect(await resumeDripBatch(batchId, { db: database.db, actor: "owner" })).toMatchObject({
      ok: true,
      state: "scheduled",
      remainingCount: 2,
    });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("scheduled");

    // A second resume is a conflict too.
    expect(await resumeDripBatch(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
    });

    await database.db
      .update(scheduleBatches)
      .set({ state: "running" })
      .where(eq(scheduleBatches.id, batchId));
    expect(await pauseDripBatch(batchId, { db: database.db })).toMatchObject({ ok: true });

    await database.db
      .update(scheduleBatches)
      .set({ state: "completed" })
      .where(eq(scheduleBatches.id, batchId));
    expect(await pauseDripBatch(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
    });
    expect(await resumeDripBatch(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
    });

    expect(await pauseDripBatch(randomUUID(), { db: database.db })).toMatchObject({
      ok: false,
      error: "not-found",
      status: 404,
    });
    expect(await resumeDripBatch(randomUUID(), { db: database.db })).toMatchObject({
      ok: false,
      error: "not-found",
      status: 404,
    });
  });
});

describe("drip batch cancel remaining", () => {
  it("cancels only scheduled rows, deletes their drafts and leaves sent/failed rows alone", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    const [sentRow, remainingRow, failedRow] = rows;
    if (!sentRow || !remainingRow || !failedRow) throw new Error("Batch rows are missing");

    await database.db
      .update(scheduledEmails)
      .set({ state: "sent", sentAt: NOW })
      .where(eq(scheduledEmails.id, sentRow.id));
    await database.db
      .update(scheduledEmails)
      .set({ state: "failed", lastError: "provider-rejected" })
      .where(eq(scheduledEmails.id, failedRow.id));

    const remainingDraftId = remainingRow.draftId;
    if (!remainingDraftId) throw new Error("Remaining row has no draft");

    const result = await cancelDripBatchRemaining(batchId, {
      db: database.db,
      actor: "owner",
    });
    expect(result).toMatchObject({
      ok: true,
      state: "cancelled",
      cancelledCount: 1,
      remainingCount: 0,
    });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("cancelled");

    const after = await rowsFor(batchId);
    expect(after.map((row) => row.state)).toEqual(["sent", "cancelled", "failed"]);
    expect(after[0]?.draftId).toBe(sentRow.draftId);
    expect(after[1]?.draftId).toBeNull();
    expect(after[2]?.draftId).toBe(failedRow.draftId);

    const deleted = await database.db
      .select({ id: drafts.id })
      .from(drafts)
      .where(eq(drafts.id, remainingDraftId));
    expect(deleted).toEqual([]);

    // Sent and failed rows keep their drafts and terminal states.
    const kept = await database.db
      .select({ id: drafts.id })
      .from(drafts)
      .where(eq(drafts.id, sentRow.draftId ?? ""));
    expect(kept).toHaveLength(1);

    // A second cancel is a conflict, never a re-cancel or a draft sweep.
    expect(await cancelDripBatchRemaining(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
    });
    expect(await cancelDripBatchRemaining(randomUUID(), { db: database.db })).toMatchObject({
      ok: false,
      error: "not-found",
    });
  });

  it("allows a paused batch and leaves a concurrently claimed row untouched", async () => {
    const batchId = await createBatch(2);
    const rows = await rowsFor(batchId);
    const [claimed, scheduled] = rows;
    if (!claimed || !scheduled) throw new Error("Batch rows are missing");

    await pauseDripBatch(batchId, { db: database.db });
    // Simulate a dispatcher that claimed the first row before the pause.
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending", attempts: 1, leaseExpiresAt: new Date(NOW.getTime() + 120_000) })
      .where(eq(scheduledEmails.id, claimed.id));

    const result = await cancelDripBatchRemaining(batchId, { db: database.db });
    expect(result).toMatchObject({
      ok: true,
      cancelledCount: 1,
      remainingCount: 1,
    });
    const after = await rowsFor(batchId);
    expect(after.map((row) => row.state)).toEqual(["sending", "cancelled"]);
    expect(after[0]?.draftId).toBe(claimed.draftId);
    expect(after[1]?.draftId).toBeNull();
  });

  it("rejects completed batches", async () => {
    const batchId = await createBatch(1);
    await database.db
      .update(scheduleBatches)
      .set({ state: "completed" })
      .where(eq(scheduleBatches.id, batchId));

    expect(await cancelDripBatchRemaining(batchId, { db: database.db })).toMatchObject({
      ok: false,
      error: "conflict",
    });
  });

  it("completes a batch when every row is cancelled individually", async () => {
    const batchId = await createBatch(2);
    const rows = await rowsFor(batchId);

    for (const row of rows) {
      expect(await cancelScheduledSend(row.id, { db: database.db })).toEqual({ ok: true });
    }

    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("completed");
    const [item] = await listScheduleBatchSummaries(database.db);
    expect(item).toMatchObject({
      id: batchId,
      state: "completed",
      cancelledCount: 2,
      remainingCount: 0,
    });
  });
});

describe("drip batch drained without a successful send", () => {
  it("completes a batch when every row dead-letters", async () => {
    const batchId = await createBatch(2);
    const late = new Date(BATCH_START.getTime() + 20_000);

    const summary = await runScheduledSendTick({
      now: late,
      limit: 10,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: false, error: "provider-rejected", status: 422 }),
    });

    expect(summary).toMatchObject({ attempted: 2, sent: 0, retried: 0, failed: 2 });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("completed");
    expect((await rowsFor(batchId)).map((row) => row.state)).toEqual(["failed", "failed"]);
  });

  it("keeps a batch active while a failed row still has scheduled work", async () => {
    const batchId = await createBatch(2);
    const late = new Date(BATCH_START.getTime() + 20_000);

    const summary = await runScheduledSendTick({
      now: late,
      limit: 1,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: false, error: "provider-rejected", status: 422 }),
    });

    expect(summary).toMatchObject({ attempted: 1, failed: 1 });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("scheduled");
    expect((await rowsFor(batchId)).map((row) => row.state)).toEqual(["failed", "scheduled"]);
  });
});

describe("dispatcher paused-batch behaviour", () => {
  it("skips paused rows and sends them after resume without a burst", async () => {
    const batchId = await createBatch(2);
    expect(await pauseDripBatch(batchId, { db: database.db })).toMatchObject({ ok: true });

    const late = new Date("2026-03-10T15:01:00Z");
    expect(await countDueScheduledEmails(late, 100, database.db)).toBe(0);

    const pausedTick = await runScheduledSendTick({
      now: late,
      limit: 10,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<paused@example.com>" }),
    });
    expect(pausedTick).toMatchObject({ considered: 0, attempted: 0, sent: 0 });
    expect((await rowsFor(batchId)).map((row) => row.state)).toEqual(["scheduled", "scheduled"]);

    // Resume re-times the remainder from the resume instant at the stored
    // spacing, so a long pause never leaves a stale backlog.
    expect(await resumeDripBatch(batchId, { now: late, db: database.db })).toMatchObject({
      ok: true,
    });
    const resumedRows = await rowsFor(batchId);
    expect(resumedRows.map((row) => row.sendAtUtc.toISOString())).toEqual([
      late.toISOString(),
      new Date(late.getTime() + 20_000).toISOString(),
    ]);

    const resumedTick = await runScheduledSendTick({
      now: late,
      limit: 10,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<resumed@example.com>" }),
    });
    // Resume re-timed the second row to one interval after the resume instant,
    // so only the head is due at this tick and the batch cannot burst.
    expect(resumedTick).toMatchObject({ considered: 1, attempted: 1, sent: 1 });

    const after = await rowsFor(batchId);
    expect(after[0]?.state).toBe("sent");
    // The overdue remainder is re-paced at least one interval after the actual
    // send, so the resumed tick cannot burst the second message.
    expect(after[1]?.state).toBe("scheduled");
    expect(after[1]?.sendAtUtc.toISOString()).toBe("2026-03-10T15:01:20.000Z");
  });
});

describe("drip batch action audit", () => {
  it("records pause, resume and cancel with counts only", async () => {
    const batchId = await createBatch(3);
    const rows = await rowsFor(batchId);
    await database.db
      .update(scheduledEmails)
      .set({ state: "sent", sentAt: NOW })
      .where(eq(scheduledEmails.id, rows[0]?.id ?? ""));

    await pauseDripBatch(batchId, { db: database.db, actor: "owner-audit" });
    await resumeDripBatch(batchId, { db: database.db, actor: "owner-audit" });
    await cancelDripBatchRemaining(batchId, { db: database.db, actor: "owner-audit" });

    const entries = (await listAuditEntries(100, database.db))
      .filter(
        (entry) => entry.targetId === batchId && entry.action !== "mail.schedule.batch_create",
      )
      .sort((first, second) => first.createdAt.getTime() - second.createdAt.getTime());

    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.action)).toEqual([
      "mail.schedule.batch_pause",
      "mail.schedule.batch_resume",
      "mail.schedule.batch_cancel",
    ]);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        actor: "owner-audit",
        targetType: "schedule_batch",
        targetId: batchId,
      });
    }
    // `cancelled` is omitted, not serialized as undefined, by the audit writer.
    expect(entries[0]?.metadata).toEqual({ total: 3, remaining: 2 });
    expect(entries[1]?.metadata).toEqual({ total: 3, remaining: 2 });
    expect(entries[2]?.metadata).toEqual({ total: 3, remaining: 0, cancelled: 2 });

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("recipient-0@example.com");
    expect(serialized).not.toContain("Batch template");
  });

  it("does not fail a committed transition when the audit writer fails", async () => {
    const batchId = await createBatch(1);
    const result = await pauseDripBatch(batchId, {
      db: database.db,
      actor: "owner",
      audit: () => Promise.reject(new Error("audit unavailable")),
    });
    expect(result).toMatchObject({ ok: true, state: "paused" });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("paused");
  });
});

describe("drip batch automatic pause", () => {
  const allDue = new Date("2026-03-10T15:05:00Z");
  const failDefinitive = () =>
    Promise.resolve({ ok: false as const, error: "provider-rejected" as const, status: 422 });
  const failRateLimited = () =>
    Promise.resolve({ ok: false as const, error: "rate-limited" as const, status: 429 });
  const failAuth = () =>
    Promise.resolve({ ok: false as const, error: "provider-auth" as const, status: 401 });

  /** A second account with its own waiting batch, created later than the first. */
  async function createSecondAccountBatch(): Promise<string> {
    const account = await createMailAccount(
      {
        providerType: "imap",
        address: `${randomUUID()}@example.com`,
        displayName: "Other owner",
        iconColor: "#0ea5e9",
        credentials: { user: "other", password: "secret" },
      },
      database.db,
    );
    const draft = await createDraftWithFields(
      {
        accountId: account.id,
        kind: "new",
        to: [],
        cc: [],
        bcc: [],
        subject: "Other template",
        bodyHtml: "<p>Other</p>",
        bodyText: "Other",
        fromAliasId: null,
      },
      database.db,
    );
    if (!draft.ok) throw new Error(`Second draft seed failed: ${draft.error}`);
    const result = await createDripBatch(body(2, { draftId: draft.draft.id, localTime: "21:00" }), {
      now: NOW,
      db: database.db,
    });
    if (!result.ok) throw new Error(`Second batch creation failed: ${result.error}`);
    return result.batchId;
  }

  it("pauses after three consecutive failures and leaves the rest scheduled", async () => {
    const batchId = await createBatch(5);

    const summary = await runScheduledSendTick({
      now: allDue,
      limit: 10,
      db: database.db,
      sendDraftImpl: failDefinitive,
    });
    expect(summary).toMatchObject({
      attempted: 3,
      failed: 3,
      paused: true,
      autoPauseReason: "repeated-failures",
    });

    const batch = await findScheduleBatchById(batchId, database.db);
    expect(batch).toMatchObject({
      state: "paused",
      consecutiveFailures: 3,
      pauseReason: "repeated-failures",
    });
    const rows = await rowsFor(batchId);
    expect(rows.filter((row) => row.state === "failed")).toHaveLength(3);
    expect(rows.filter((row) => row.state === "scheduled")).toHaveLength(2);

    const audit = (await listAuditEntries(100, database.db)).filter(
      (entry) => entry.targetId === batchId && entry.action === "mail.schedule.batch_auto_pause",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({
      total: 5,
      remaining: 2,
      pauseReason: "repeated-failures",
    });
    expect(JSON.stringify(audit)).not.toContain("recipient-0@example.com");

    const [listed] = await listScheduleBatchSummaries(database.db);
    expect(listed).toMatchObject({
      id: batchId,
      state: "paused",
      pauseReason: "repeated-failures",
    });
  });

  it("resets the streak after a success so three later failures pause", async () => {
    const batchId = await createBatch(6);
    const runOne = (sendDraftImpl: SendScheduledDraft, now: Date = allDue) =>
      runScheduledSendTick({ now, limit: 1, db: database.db, sendDraftImpl });

    await runOne(failDefinitive);
    expect((await findScheduleBatchById(batchId, database.db))?.consecutiveFailures).toBe(1);

    await runOne(() => Promise.resolve({ ok: true, messageId: "<ok@example.com>" }));
    expect((await findScheduleBatchById(batchId, database.db))?.consecutiveFailures).toBe(0);

    // The successful send re-paced the remainder one interval after itself, so
    // the later failure attempts move the clock forward too.
    const afterSuccess = new Date("2026-03-10T15:06:00Z");
    await runOne(failDefinitive, afterSuccess);
    expect((await findScheduleBatchById(batchId, database.db))?.consecutiveFailures).toBe(1);
    await runOne(failDefinitive, afterSuccess);
    expect(await findScheduleBatchById(batchId, database.db)).toMatchObject({
      state: "scheduled",
      consecutiveFailures: 2,
    });

    const summary = await runOne(failDefinitive, afterSuccess);
    expect(summary).toMatchObject({ paused: true, autoPauseReason: "repeated-failures" });
    expect(await findScheduleBatchById(batchId, database.db)).toMatchObject({
      state: "paused",
      consecutiveFailures: 3,
      pauseReason: "repeated-failures",
    });
  });

  it("pauses on the first provider rate-limit response", async () => {
    const batchId = await createBatch(3);
    const summary = await runScheduledSendTick({
      now: allDue,
      limit: 10,
      db: database.db,
      sendDraftImpl: failRateLimited,
    });

    expect(summary).toMatchObject({
      attempted: 1,
      paused: true,
      autoPauseReason: "provider-rate-limit",
    });
    expect(await findScheduleBatchById(batchId, database.db)).toMatchObject({
      state: "paused",
      consecutiveFailures: 1,
      pauseReason: "provider-rate-limit",
    });
    // The rate-limited row is back on the queue with backoff; every row stays
    // ready for the next tick after resume.
    expect((await rowsFor(batchId)).filter((row) => row.state === "scheduled")).toHaveLength(3);
  });

  it("pauses every active batch for the account on an authentication error", async () => {
    const first = await createBatch(2);
    const second = await createBatch(2);
    const otherAccount = await createSecondAccountBatch();

    const summary = await runScheduledSendTick({
      now: allDue,
      limit: 10,
      db: database.db,
      sendDraftImpl: failAuth,
    });
    expect(summary).toMatchObject({
      paused: true,
      autoPauseReason: "account-needs-reauth",
    });

    expect(await findScheduleBatchById(first, database.db)).toMatchObject({
      state: "paused",
      pauseReason: "account-needs-reauth",
    });
    expect(await findScheduleBatchById(second, database.db)).toMatchObject({
      state: "paused",
      pauseReason: "account-needs-reauth",
    });
    // A different account is untouched.
    expect(await findScheduleBatchById(otherAccount, database.db)).toMatchObject({
      state: "scheduled",
      pauseReason: null,
    });

    const audit = (await listAuditEntries(100, database.db)).filter(
      (entry) =>
        entry.action === "mail.schedule.batch_auto_pause" &&
        (entry.targetId === first || entry.targetId === second),
    );
    expect(audit.map((entry) => entry.targetId).sort()).toEqual([first, second].sort());
  });

  it("counts transient attempts and maps account config errors", async () => {
    const batchId = await createBatch(2);
    for (let attempt = 1; attempt < BATCH_FAILURE_PAUSE_THRESHOLD; attempt += 1) {
      const outcome = await recordScheduleBatchSendFailure(
        { batchId, accountId, errorCode: "provider-timeout", now: NOW },
        database.db,
      );
      expect(outcome).toMatchObject({
        paused: false,
        reason: null,
        consecutiveFailures: attempt,
      });
    }

    const third = await recordScheduleBatchSendFailure(
      { batchId, accountId, errorCode: "provider-timeout", now: NOW },
      database.db,
    );
    expect(third).toMatchObject({
      paused: true,
      reason: "repeated-failures",
      consecutiveFailures: BATCH_FAILURE_PAUSE_THRESHOLD,
    });
    expect(third.pausedBatches.map((paused) => paused.batchId)).toEqual([batchId]);

    expect(batchAutoPauseReason("smtp-not-configured", 1)).toBe("account-needs-reauth");
    expect(batchAutoPauseReason("smtp-credentials-missing", 1)).toBe("account-needs-reauth");
    expect(batchAutoPauseReason("provider-auth", 1)).toBe("account-needs-reauth");
    expect(batchAutoPauseReason("rate-limited", 1)).toBe("provider-rate-limit");
    expect(batchAutoPauseReason("provider-rejected", 1)).toBeNull();
    expect(isAutoPauseReason("repeated-failures")).toBe(true);
    expect(isAutoPauseReason("something-else")).toBe(false);
  });

  it("clears the reason and streak on resume so a success can continue", async () => {
    const batchId = await createBatch(4);
    await runScheduledSendTick({
      now: allDue,
      limit: 10,
      db: database.db,
      sendDraftImpl: failRateLimited,
    });
    expect((await findScheduleBatchById(batchId, database.db))?.state).toBe("paused");

    const resumeAt = new Date("2026-03-11T04:00:00Z");
    expect(await resumeDripBatch(batchId, { now: resumeAt, db: database.db })).toMatchObject({
      ok: true,
      state: "scheduled",
      remainingCount: 4,
    });
    expect(await findScheduleBatchById(batchId, database.db)).toMatchObject({
      state: "scheduled",
      consecutiveFailures: 0,
      pauseReason: null,
    });

    const tick = await runScheduledSendTick({
      now: resumeAt,
      limit: 1,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: true, messageId: "<resumed@example.com>" }),
    });
    expect(tick).toMatchObject({ sent: 1, paused: false, autoPauseReason: null });
    expect((await rowsFor(batchId)).filter((row) => row.state === "scheduled")).toHaveLength(3);
  });
});

describe("drip batch daily quota deferral", () => {
  it("defers the whole remainder to the next UTC day without pausing the batch", async () => {
    const batchId = await createBatch(3);
    await database.db.insert(accountSendQuota).values({
      accountId,
      // The batch starts on 2026-03-10 UTC.
      quotaDate: "2026-03-10",
      sentCount: 1,
      dailyCap: 1,
    });

    const tick = await runScheduledSendTick({
      now: new Date("2026-03-10T15:01:00Z"),
      limit: 3,
      db: database.db,
      sendDraftImpl: () => Promise.resolve({ ok: false, error: "rate-limited", status: 429 }),
    });

    // The first deferral re-anchors the remainder, so only one row is processed.
    expect(tick).toMatchObject({
      attempted: 1,
      sent: 0,
      retried: 0,
      deferred: 1,
      failed: 0,
      paused: false,
      autoPauseReason: null,
    });
    const batch = await findScheduleBatchById(batchId, database.db);
    expect(batch).toMatchObject({ state: "scheduled", consecutiveFailures: 0, pauseReason: null });

    const nextDay = Date.UTC(2026, 2, 11, 0, 0, 0, 0);
    const rows = await rowsFor(batchId);
    expect(rows.map((row) => row.sendAtUtc.getTime())).toEqual([
      nextDay,
      nextDay + 20_000,
      nextDay + 40_000,
    ]);
    expect(rows.every((row) => row.state === "scheduled")).toBe(true);
    expect(rows[0]).toMatchObject({ attempts: 0, lastError: null, nextAttemptAt: null });
  });
});
