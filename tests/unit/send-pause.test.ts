import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import {
  accountSendQuota,
  draftSendClaims,
  drafts,
  mailAccounts,
  ownerProfile,
  scheduledEmails,
  sendReceipts,
} from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import { logger } from "@/lib/logger";
import type { SchedulingPreferences } from "@/lib/settings/preferences";
import { listAuditEntries, type AuditEntryInput } from "@/server/repositories/audit-log.repository";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields, getDraft } from "@/server/repositories/drafts.repository";
import {
  claimOwnerProfile,
  getOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";
import { enqueueScheduledEmail } from "@/server/repositories/scheduled-emails.repository";
import { buildOwnerDataExport, importOwnerData } from "@/server/services/data-privacy.service";
import {
  isSendPaused,
  updateSchedulingSettings,
} from "@/server/services/mail-send/send-pause.service";
import { runScheduledSendTick } from "@/server/services/mail-send/scheduled-send.service";
import { sendDraft } from "@/server/services/mail-send/send.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-05-04T09:00:00Z");
const MINUTE = 60_000;
const OWNER_EMAIL = "owner@example.com";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
});

beforeEach(async () => {
  await database.db.delete(scheduledEmails);
  await database.db.delete(sendReceipts);
  await database.db.delete(draftSendClaims);
  await database.db.delete(accountSendQuota);
  await database.db.delete(drafts);
  await database.db.delete(mailAccounts);
  await database.db.delete(ownerProfile);
});

afterEach(() => {
  vi.restoreAllMocks();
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

const settings: SchedulingPreferences = {
  dripIntervalSeconds: 20,
  dailySendCap: 500,
  lateSendThresholdMinutes: 10,
  maxBatchSize: 500,
  sendPaused: false,
};

async function claimOwner(): Promise<string> {
  const owner = await claimOwnerProfile({ email: OWNER_EMAIL }, database.db);
  return owner.id;
}

async function setPaused(paused: boolean): Promise<void> {
  const owner = await getOwnerProfile(database.db);
  if (!owner) throw new Error("Owner missing in test setup");
  await updateOwnerProfile(owner.id, { sendPaused: paused }, database.db);
}

async function seedAccount(): Promise<string> {
  const account = await createMailAccount(
    {
      providerType: "gmail",
      address: `${randomUUID()}@example.com`,
      displayName: "Pause owner",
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
      subject: "Pause hello",
      bodyHtml: "<p>Pause hello</p>",
      bodyText: "Pause hello",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

async function enqueueDue(
  accountId: string,
  draftId: string,
  sendAt: Date = new Date(NOW.getTime() - MINUTE),
): Promise<{ id: string }> {
  return enqueueScheduledEmail(
    {
      accountId,
      draftId,
      draftVersion: 1,
      draftPayload: { subject: "Pause hello", to: "ada@example.com" },
      sendAtUtc: sendAt,
      timeZone: "Europe/London",
      localSendTime: sendAt,
      idempotencyKey: randomUUID(),
    },
    database.db,
  );
}

async function readScheduledRow(
  id: string,
): Promise<typeof scheduledEmails.$inferSelect | undefined> {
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

async function auditActions(): Promise<string[]> {
  return (await listAuditEntries(500, database.db)).map((entry) => entry.action);
}

describe("send pause settings", () => {
  it("persists the toggle and only audits an actual change", async () => {
    const ownerId = await claimOwner();
    const written: AuditEntryInput[] = [];

    await updateSchedulingSettings(
      ownerId,
      { ...settings, dailySendCap: 42 },
      { db: database.db, audit: (entry) => Promise.resolve(void written.push(entry)) },
    );
    expect((await getOwnerProfile(database.db))?.defaultDailySendCap).toBe(42);
    expect(written).toEqual([]);

    await updateSchedulingSettings(
      ownerId,
      { ...settings, sendPaused: true },
      { db: database.db, audit: (entry) => Promise.resolve(void written.push(entry)) },
    );
    expect(await isSendPaused(database.db)).toBe(true);
    expect(written).toEqual([
      {
        action: "mail.send.pause",
        actor: "owner",
        targetType: "owner_profile",
        targetId: ownerId,
        metadata: {},
      },
    ]);

    written.length = 0;
    await updateSchedulingSettings(
      ownerId,
      { ...settings, sendPaused: true, lateSendThresholdMinutes: 30 },
      { db: database.db, audit: (entry) => Promise.resolve(void written.push(entry)) },
    );
    expect((await getOwnerProfile(database.db))?.lateSendThresholdMinutes).toBe(30);
    expect(written).toEqual([]);

    await updateSchedulingSettings(
      ownerId,
      { ...settings, sendPaused: false },
      { db: database.db, audit: (entry) => Promise.resolve(void written.push(entry)) },
    );
    expect(await isSendPaused(database.db)).toBe(false);
    expect(written.map((entry) => entry.action)).toEqual(["mail.send.resume"]);
  });

  it("saves the pause even when the audit append fails", async () => {
    const ownerId = await claimOwner();
    vi.spyOn(logger, "warn").mockImplementation(() => logger);

    await expect(
      updateSchedulingSettings(
        ownerId,
        { ...settings, sendPaused: true },
        {
          db: database.db,
          audit: () => Promise.reject(new Error("audit unavailable")),
        },
      ),
    ).resolves.toBeUndefined();

    expect(await isSendPaused(database.db)).toBe(true);
    expect(await auditActions()).not.toContain("mail.send.pause");
  });

  it("exports the flag and restores older exports as not paused", async () => {
    const ownerId = await claimOwner();
    await updateOwnerProfile(ownerId, { sendPaused: true }, database.db);

    const exported = await buildOwnerDataExport(new Date(), database.db);
    expect(exported.settings.sendPaused).toBe(true);

    await setPaused(false);
    await importOwnerData(exported, database.db);
    expect(await isSendPaused(database.db)).toBe(true);

    const { sendPaused: _omitted, ...oldSettings } = exported.settings;
    expect(_omitted).toBe(true);
    await importOwnerData({ ...exported, settings: oldSettings }, database.db);
    expect(await isSendPaused(database.db)).toBe(false);
  });
});

describe("interactive send pause", () => {
  it("blocks before the claim, quota reservation and provider call", async () => {
    await claimOwner();
    await setPaused(true);
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const calls = { count: 0 };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now: NOW, fetchImpl: scriptedFetch(calls) },
    );

    expect(result).toEqual({ ok: false, error: "send-paused", status: 423 });
    expect(calls.count).toBe(0);
    expect(await database.db.select().from(draftSendClaims)).toEqual([]);
    expect(await database.db.select().from(accountSendQuota)).toEqual([]);
    expect(await database.db.select().from(sendReceipts)).toEqual([]);
    expect(await getDraft(draftId, database.db)).not.toBeNull();
  });

  it("still replays a receipt while paused", async () => {
    await claimOwner();
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const calls = { count: 0 };

    const sent = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now: NOW, fetchImpl: scriptedFetch(calls) },
    );
    expect(sent.ok).toBe(true);
    await setPaused(true);

    const replay = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now: NOW, fetchImpl: scriptedFetch(calls) },
    );

    expect(replay).toEqual(sent);
    expect(calls.count).toBe(1);
  });

  it("treats a missing owner profile as not paused", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const calls = { count: 0 };

    expect(await isSendPaused(database.db)).toBe(false);
    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now: NOW, fetchImpl: scriptedFetch(calls) },
    );

    expect(result.ok).toBe(true);
    expect(calls.count).toBe(1);
  });
});

describe("scheduled dispatcher pause", () => {
  it("returns paused before reclaiming or claiming and leaves rows untouched", async () => {
    await claimOwner();
    await setPaused(true);
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const sendAt = new Date(NOW.getTime() - 10 * MINUTE);
    const queued = await enqueueDue(accountId, draftId, sendAt);

    // An expired lease must not be reclaimed while the stop is active.
    const sendingDraft = await seedDraft(accountId);
    const sendingRow = await enqueueDue(accountId, sendingDraft);
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending", leaseExpiresAt: new Date(NOW.getTime() - MINUTE) })
      .where(eq(scheduledEmails.id, sendingRow.id));

    let called = false;
    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 3,
      clock: () => NOW.getTime(),
      db: database.db,
      sendDraftImpl: () => {
        called = true;
        return Promise.resolve({ ok: true, messageId: "<never@example.com>" });
      },
    });

    expect(summary).toEqual({
      paused: true,
      considered: 0,
      attempted: 0,
      sent: 0,
      retried: 0,
      deferred: 0,
      failed: 0,
      skipped: 0,
      held: 0,
      durationMs: 0,
      autoPauseReason: null,
    });
    expect(called).toBe(false);
    expect(await readScheduledRow(queued.id)).toMatchObject({
      state: "scheduled",
      attempts: 0,
      sendAtUtc: sendAt,
      nextAttemptAt: null,
      lastError: null,
      leaseExpiresAt: null,
    });
    expect(await readScheduledRow(sendingRow.id)).toMatchObject({
      state: "sending",
      leaseExpiresAt: new Date(NOW.getTime() - MINUTE),
    });
    expect(await getDraft(draftId, database.db)).not.toBeNull();
  });

  it("sends overdue rows on the next tick after resume", async () => {
    await claimOwner();
    await setPaused(true);
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueueDue(accountId, draftId, new Date(NOW.getTime() - 10 * MINUTE));

    expect(await runScheduledSendTick({ now: NOW, db: database.db })).toMatchObject({
      paused: true,
      attempted: 0,
    });

    await setPaused(false);
    const calls = { count: 0 };
    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendOptions: { fetchImpl: scriptedFetch(calls) },
    });

    expect(summary).toMatchObject({ paused: false, attempted: 1, sent: 1 });
    expect(calls.count).toBe(1);
    expect(await readScheduledRow(queued.id)).toMatchObject({ state: "sent" });
  });

  it("respects quota pacing for overdue rows after resume", async () => {
    await claimOwner();
    const accountId = await seedAccount();
    const firstDraft = await seedDraft(accountId);
    const secondDraft = await seedDraft(accountId);
    const sendAt = new Date(NOW.getTime() - 10 * MINUTE);
    const first = await enqueueDue(accountId, firstDraft, sendAt);
    const second = await enqueueDue(accountId, secondDraft, sendAt);
    const calls = { count: 0 };

    const burst = await runScheduledSendTick({
      now: NOW,
      limit: 2,
      db: database.db,
      sendOptions: { fetchImpl: scriptedFetch(calls) },
    });

    expect(burst).toMatchObject({
      paused: false,
      considered: 2,
      attempted: 2,
      sent: 1,
      retried: 1,
    });
    expect(calls.count).toBe(1);
    expect(await readScheduledRow(first.id)).toMatchObject({ state: "sent" });
    expect(await readScheduledRow(second.id)).toMatchObject({
      state: "scheduled",
      lastError: "rate-limited",
      attempts: 1,
    });

    const retry = await runScheduledSendTick({
      now: new Date(NOW.getTime() + MINUTE),
      limit: 1,
      db: database.db,
      sendOptions: { fetchImpl: scriptedFetch(calls) },
    });

    expect(retry).toMatchObject({ attempted: 1, sent: 1 });
    expect(calls.count).toBe(2);
    expect(await readScheduledRow(second.id)).toMatchObject({ state: "sent" });
  });

  it("returns a mid-tick paused claim without spending an attempt", async () => {
    await claimOwner();
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const queued = await enqueueDue(accountId, draftId);

    const summary = await runScheduledSendTick({
      now: NOW,
      limit: 1,
      db: database.db,
      sendDraftImpl: () =>
        Promise.resolve({ ok: false as const, error: "send-paused" as const, status: 423 }),
    });

    expect(summary).toMatchObject({
      paused: true,
      attempted: 1,
      sent: 0,
      retried: 0,
      failed: 0,
    });
    expect(await readScheduledRow(queued.id)).toMatchObject({
      state: "scheduled",
      attempts: 0,
      nextAttemptAt: null,
      leaseExpiresAt: null,
    });
  });
});
