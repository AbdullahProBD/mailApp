import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { accountSendQuota, scheduledEmails } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import {
  clampSendDailyCap,
  clampSendMinIntervalSeconds,
  sendQuotaDate,
} from "@/lib/mail/send-quota";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields, getDraft } from "@/server/repositories/drafts.repository";
import { enqueueScheduledEmail } from "@/server/repositories/scheduled-emails.repository";
import { releaseSendQuota, reserveSendQuota } from "@/server/repositories/send-quota.repository";
import { runScheduledSendTick } from "@/server/services/mail-send/scheduled-send.service";
import { sendDraft } from "@/server/services/mail-send/send.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-05-04T09:00:00Z");
const QUOTA_DATE = "2026-05-04";
const INTERVAL_MS = 3_000;
const MINUTE = 60_000;

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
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
      displayName: "Quota owner",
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
      subject: "Quota hello",
      bodyHtml: "<p>Quota hello</p>",
      bodyText: "Quota hello",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

async function readQuotaRows(accountId: string) {
  return database.db
    .select()
    .from(accountSendQuota)
    .where(eq(accountSendQuota.accountId, accountId));
}

function scriptedFetch(status: number, calls: { count: number }): typeof fetch {
  return () => {
    calls.count += 1;
    return Promise.resolve(
      new Response(JSON.stringify({ id: "gmail-message-id" }), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  };
}

describe("send quota helpers", () => {
  it("uses the UTC calendar date for the quota row", () => {
    expect(sendQuotaDate(new Date("2026-05-04T23:59:59.999Z"))).toBe("2026-05-04");
    expect(sendQuotaDate(new Date("2026-05-05T00:00:00.000Z"))).toBe("2026-05-05");
  });

  it("defensively clamps out-of-range repository inputs", () => {
    expect(clampSendDailyCap(0)).toBe(1);
    expect(clampSendDailyCap(10_001)).toBe(10_000);
    expect(clampSendDailyCap(Number.NaN)).toBe(500);
    expect(clampSendMinIntervalSeconds(-1)).toBe(0);
    expect(clampSendMinIntervalSeconds(3_601)).toBe(3_600);
    expect(clampSendMinIntervalSeconds(Number.NaN)).toBe(3);
  });
});

describe("send quota repository", () => {
  it("reserves the first slot and returns the earliest next send", async () => {
    const accountId = await seedAccount();

    const result = await reserveSendQuota(accountId, NOW, 500, 3, database.db);

    expect(result).toEqual({
      ok: true,
      quotaDate: QUOTA_DATE,
      retryAt: new Date(NOW.getTime() + INTERVAL_MS),
    });
    const [row] = await readQuotaRows(accountId);
    expect(row).toMatchObject({
      accountId,
      quotaDate: QUOTA_DATE,
      sentCount: 1,
      dailyCap: 500,
      nextAllowedSendAt: new Date(NOW.getTime() + INTERVAL_MS),
    });
  });

  it("rejects a send inside the interval without consuming a slot", async () => {
    const accountId = await seedAccount();
    await reserveSendQuota(accountId, NOW, 500, 3, database.db);

    const tooSoon = await reserveSendQuota(
      accountId,
      new Date(NOW.getTime() + INTERVAL_MS - 1),
      500,
      3,
      database.db,
    );

    expect(tooSoon).toEqual({
      ok: false,
      error: "too-soon",
      retryAt: new Date(NOW.getTime() + INTERVAL_MS),
    });
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);

    const allowed = await reserveSendQuota(
      accountId,
      new Date(NOW.getTime() + INTERVAL_MS),
      500,
      3,
      database.db,
    );
    expect(allowed.ok).toBe(true);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(2);
  });

  it("rejects at the daily cap and keeps the row unchanged", async () => {
    const accountId = await seedAccount();
    const first = await reserveSendQuota(accountId, NOW, 1, 0, database.db);
    expect(first.ok).toBe(true);
    const next = new Date(NOW.getTime() + 1);

    const exhausted = await reserveSendQuota(accountId, next, 1, 0, database.db);

    expect(exhausted).toEqual({ ok: false, error: "daily-limit" });
    const [row] = await readQuotaRows(accountId);
    expect(row).toMatchObject({ sentCount: 1, dailyCap: 1 });
  });

  it("serializes concurrent reservations so one cap slot is won once", async () => {
    const accountId = await seedAccount();

    const results = await Promise.all([
      reserveSendQuota(accountId, NOW, 1, 0, database.db),
      reserveSendQuota(accountId, NOW, 1, 0, database.db),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.error === "daily-limit")).toHaveLength(
      1,
    );
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);
  });

  it("refunds without rewinding pacing and never drops below zero", async () => {
    const accountId = await seedAccount();
    const reserved = await reserveSendQuota(accountId, NOW, 500, 3, database.db);
    if (!reserved.ok) throw new Error("Expected a reservation");

    await releaseSendQuota(accountId, reserved.quotaDate, database.db);

    let [row] = await readQuotaRows(accountId);
    expect(row).toMatchObject({
      sentCount: 0,
      nextAllowedSendAt: new Date(NOW.getTime() + INTERVAL_MS),
    });

    await releaseSendQuota(accountId, reserved.quotaDate, database.db);
    [row] = await readQuotaRows(accountId);
    expect(row?.sentCount).toBe(0);
  });

  it("starts a new row on the next UTC day", async () => {
    const accountId = await seedAccount();
    const late = new Date("2026-05-04T23:59:59.000Z");
    const tomorrow = new Date("2026-05-05T00:00:00.000Z");

    await reserveSendQuota(accountId, late, 7, 0, database.db);
    const result = await reserveSendQuota(accountId, tomorrow, 500, 0, database.db);

    expect(result).toMatchObject({ ok: true, quotaDate: "2026-05-05" });
    const rows = await readQuotaRows(accountId);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.quotaDate === "2026-05-04")?.dailyCap).toBe(7);
    expect(rows.find((row) => row.quotaDate === "2026-05-05")?.dailyCap).toBe(500);
  });

  it("keeps an existing row's cap when the configured default changes", async () => {
    const accountId = await seedAccount();
    await database.db.insert(accountSendQuota).values({
      accountId,
      quotaDate: QUOTA_DATE,
      sentCount: 0,
      dailyCap: 2,
      nextAllowedSendAt: null,
    });

    expect((await reserveSendQuota(accountId, NOW, 500, 0, database.db)).ok).toBe(true);
    const next = new Date(NOW.getTime() + 1);
    expect((await reserveSendQuota(accountId, next, 500, 0, database.db)).ok).toBe(true);
    const third = await reserveSendQuota(
      accountId,
      new Date(NOW.getTime() + 2),
      500,
      0,
      database.db,
    );

    expect(third).toEqual({ ok: false, error: "daily-limit" });
    const rows = await readQuotaRows(accountId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quotaDate: QUOTA_DATE, sentCount: 2, dailyCap: 2 });

    const tomorrow = new Date("2026-05-05T00:00:00.000Z");
    await reserveSendQuota(accountId, tomorrow, 500, 0, database.db);
    const nextDay = (await readQuotaRows(accountId)).find((row) => row.quotaDate === "2026-05-05");
    expect(nextDay?.dailyCap).toBe(500);
  });

  it("clamps an out-of-range cap and interval at the repository boundary", async () => {
    const accountId = await seedAccount();

    const first = await reserveSendQuota(accountId, NOW, 0, 99_999, database.db);

    expect(first).toMatchObject({
      ok: true,
      retryAt: new Date(NOW.getTime() + 3_600_000),
    });
    const [row] = await readQuotaRows(accountId);
    expect(row).toMatchObject({ dailyCap: 1, sentCount: 1 });
  });
});

describe("send pipeline quota integration", () => {
  it("reserves on success and does not reserve again for a receipt replay", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const calls = { count: 0 };

    const sent = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now: NOW, fetchImpl: scriptedFetch(200, calls) },
    );

    expect(sent.ok).toBe(true);
    expect(calls.count).toBe(1);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);

    const replay = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now: NOW, fetchImpl: scriptedFetch(500, calls) },
    );

    expect(replay).toEqual(sent);
    expect(calls.count).toBe(1);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);
  });

  it("rate-limits a second send inside the interval without calling the provider", async () => {
    const accountId = await seedAccount();
    const firstDraft = await seedDraft(accountId);
    const secondDraft = await seedDraft(accountId);
    const calls = { count: 0 };
    const fetchImpl = scriptedFetch(200, calls);

    const first = await sendDraft(
      firstDraft,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now: NOW, fetchImpl },
    );
    expect(first.ok).toBe(true);

    const tooSoon = await sendDraft(
      secondDraft,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now: new Date(NOW.getTime() + INTERVAL_MS - 1), fetchImpl },
    );

    expect(tooSoon).toEqual({ ok: false, error: "rate-limited", status: 429 });
    expect(calls.count).toBe(1);
    expect(await getDraft(secondDraft, database.db)).not.toBeNull();
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);

    const retry = await sendDraft(
      secondDraft,
      { version: 1, idempotencyKey: randomUUID() },
      {
        db: database.db,
        now: new Date(NOW.getTime() + INTERVAL_MS),
        fetchImpl,
      },
    );
    expect(retry.ok).toBe(true);
    expect(calls.count).toBe(2);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(2);
  });

  it("rate-limits at the daily cap without calling the provider", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    await database.db.insert(accountSendQuota).values({
      accountId,
      quotaDate: QUOTA_DATE,
      sentCount: 1,
      dailyCap: 1,
      nextAllowedSendAt: null,
    });
    let called = false;

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      {
        db: database.db,
        now: NOW,
        fetchImpl: () => {
          called = true;
          return Promise.resolve(new Response(null, { status: 200 }));
        },
      },
    );

    expect(result).toEqual({ ok: false, error: "rate-limited", status: 429 });
    expect(called).toBe(false);
    expect(await getDraft(draftId, database.db)).not.toBeNull();
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);
  });

  it("refunds a definitive failure but keeps the pacing timestamp", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const failedCalls = { count: 0 };

    const failed = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now: NOW, fetchImpl: scriptedFetch(400, failedCalls) },
    );

    expect(failed).toEqual({ ok: false, error: "provider-rejected", status: 422 });
    const [refunded] = await readQuotaRows(accountId);
    expect(refunded).toMatchObject({
      sentCount: 0,
      nextAllowedSendAt: new Date(NOW.getTime() + INTERVAL_MS),
    });

    const immediateRetry = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      {
        db: database.db,
        now: new Date(NOW.getTime() + 1_000),
        fetchImpl: scriptedFetch(200, failedCalls),
      },
    );
    expect(immediateRetry).toEqual({ ok: false, error: "rate-limited", status: 429 });
    expect(failedCalls.count).toBe(1);

    const retry = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      {
        db: database.db,
        now: new Date(NOW.getTime() + INTERVAL_MS),
        fetchImpl: scriptedFetch(200, failedCalls),
      },
    );
    expect(retry.ok).toBe(true);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);
  });

  it("keeps the slot for an unknown provider outcome", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls += 1;
      return Promise.reject(new TypeError("fetch failed"));
    };

    const failed = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now: NOW, fetchImpl },
    );

    expect(failed).toEqual({ ok: false, error: "provider-network", status: 502 });
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);

    const retry = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now: new Date(NOW.getTime() + INTERVAL_MS), fetchImpl },
    );
    expect(retry).toEqual({ ok: false, error: "send-unknown", status: 409 });
    expect(calls).toBe(1);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);
  });

  it("keeps the slot for a provider timeout", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const fetchImpl: typeof fetch = () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      return Promise.reject(error);
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now: NOW, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "provider-timeout", status: 504 });
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);
  });

  it("dispatcher retries a rate-limited row without taking a second quota slot", async () => {
    const accountId = await seedAccount();
    const firstDraft = await seedDraft(accountId);
    const secondDraft = await seedDraft(accountId);
    const calls = { count: 0 };
    const fetchImpl = scriptedFetch(200, calls);
    const due = new Date(NOW.getTime() - MINUTE);

    await enqueueScheduledEmail(
      {
        accountId,
        draftId: firstDraft,
        draftVersion: 1,
        draftPayload: { subject: "First" },
        sendAtUtc: due,
        timeZone: "Europe/London",
        localSendTime: due,
        idempotencyKey: randomUUID(),
      },
      database.db,
    );
    const second = await enqueueScheduledEmail(
      {
        accountId,
        draftId: secondDraft,
        draftVersion: 1,
        draftPayload: { subject: "Second" },
        sendAtUtc: new Date(due.getTime() + 1),
        timeZone: "Europe/London",
        localSendTime: due,
        idempotencyKey: randomUUID(),
      },
      database.db,
    );

    const firstTick = await runScheduledSendTick({
      now: NOW,
      limit: 2,
      db: database.db,
      sendOptions: { fetchImpl },
    });

    expect(firstTick).toMatchObject({ attempted: 2, sent: 1, retried: 1, failed: 0 });
    expect(calls.count).toBe(1);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(1);

    const [retried] = await database.db
      .select()
      .from(scheduledEmails)
      .where(eq(scheduledEmails.id, second.id));
    expect(retried).toMatchObject({
      state: "scheduled",
      lastError: "rate-limited",
      attempts: 1,
      nextAttemptAt: new Date(NOW.getTime() + MINUTE),
    });

    const secondTick = await runScheduledSendTick({
      now: new Date(NOW.getTime() + MINUTE),
      limit: 2,
      db: database.db,
      sendOptions: { fetchImpl },
    });

    expect(secondTick).toMatchObject({ attempted: 1, sent: 1, failed: 0 });
    expect(calls.count).toBe(2);
    expect((await readQuotaRows(accountId))[0]?.sentCount).toBe(2);
  });
});
