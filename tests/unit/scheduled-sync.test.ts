import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { MailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  createMailAccount,
  listAccountsDueForSync,
  recordMailAccountSync,
  setMailAccountStatus,
} from "@/server/repositories/mail-accounts.repository";
import { claimSyncLease, recordSyncFailure } from "@/server/repositories/mail-sync.repository";
import { isCronRequestAuthorized } from "@/server/services/cron-auth.service";
import { runScheduledMailSync } from "@/server/services/mail-sync/cron.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-04-01T12:00:00Z");
const MINUTE = 60_000;

let database: TestDatabase;
let never: MailAccount;
let old: MailAccount;
let errorRetry: MailAccount;
let recent: MailAccount;
let longInterval: MailAccount;
let needsReauth: MailAccount;
let disconnected: MailAccount;
let backoff: MailAccount;
let locked: MailAccount;

async function account(address: string, interval = 5): Promise<MailAccount> {
  return createMailAccount(
    {
      providerType: "imap",
      address,
      displayName: address,
      syncIntervalMinutes: interval,
    },
    database.db,
  );
}

beforeAll(async () => {
  database = await createTestDatabase();

  never = await account("never@example.com");
  old = await account("old@example.com");
  errorRetry = await account("retry@example.com");
  recent = await account("recent@example.com");
  longInterval = await account("long@example.com", 60);
  needsReauth = await account("reauth@example.com");
  disconnected = await account("disconnected@example.com");
  backoff = await account("backoff@example.com");
  locked = await account("locked@example.com");

  await recordMailAccountSync(old.id, new Date(NOW.getTime() - 10 * MINUTE), database.db);
  await recordMailAccountSync(recent.id, new Date(NOW.getTime() - MINUTE), database.db);
  await recordMailAccountSync(longInterval.id, new Date(NOW.getTime() - 10 * MINUTE), database.db);

  await setMailAccountStatus(errorRetry.id, "error", database.db);
  await recordMailAccountSync(needsReauth.id, new Date(NOW.getTime() - 10 * MINUTE), database.db);
  await setMailAccountStatus(needsReauth.id, "needs_reauth", database.db);
  await recordMailAccountSync(disconnected.id, new Date(NOW.getTime() - 10 * MINUTE), database.db);
  await setMailAccountStatus(disconnected.id, "disconnected", database.db);

  // A recorded failure pushes the next attempt into the future. The state row
  // is created by a lease claim, exactly as the sync service does.
  await claimSyncLease(backoff.id, MINUTE, new Date(NOW.getTime() - 2 * MINUTE), database.db);
  await recordSyncFailure(backoff.id, "temporary", NOW, database.db);
  // A live lease excludes an account even if its interval elapsed.
  await claimSyncLease(locked.id, 5 * MINUTE, NOW, database.db);
});

afterAll(async () => {
  await database.close();
});

describe("cron authorization", () => {
  const secret = process.env.CRON_SECRET ?? "";

  it("accepts the exact bearer secret", () => {
    expect(isCronRequestAuthorized(new Headers({ authorization: `Bearer ${secret}` }))).toBe(true);
  });

  it("rejects missing, malformed and wrong secrets", () => {
    expect(isCronRequestAuthorized(new Headers())).toBe(false);
    expect(isCronRequestAuthorized(new Headers({ authorization: secret }))).toBe(false);
    expect(isCronRequestAuthorized(new Headers({ authorization: "Bearer wrong-secret" }))).toBe(
      false,
    );
    expect(isCronRequestAuthorized(new Headers({ authorization: "Bearer " }))).toBe(false);
  });

  it("rejects requests a browser initiated", () => {
    for (const site of ["same-origin", "same-site", "cross-site"]) {
      expect(
        isCronRequestAuthorized(
          new Headers({ authorization: `Bearer ${secret}`, "sec-fetch-site": site }),
        ),
      ).toBe(false);
    }
    expect(
      isCronRequestAuthorized(
        new Headers({ authorization: `Bearer ${secret}`, "sec-fetch-site": "none" }),
      ),
    ).toBe(true);
  });
});

describe("due account selection", () => {
  it("returns only accounts whose interval elapsed and that are not backing off", async () => {
    const due = await listAccountsDueForSync(NOW, 10, database.db);
    const ids = due.map((row) => row.id);

    expect(ids).toContain(never.id);
    expect(ids).toContain(old.id);
    expect(ids).toContain(errorRetry.id);
    expect(ids).not.toContain(recent.id);
    expect(ids).not.toContain(longInterval.id);
    expect(ids).not.toContain(needsReauth.id);
    expect(ids).not.toContain(disconnected.id);
    expect(ids).not.toContain(backoff.id);
    expect(ids).not.toContain(locked.id);
    expect(ids).toHaveLength(3);
    // Never-synced accounts are surfaced before older synced ones.
    expect(ids[0]).toBe(never.id);
  });

  it("respects the tick limit", async () => {
    const due = await listAccountsDueForSync(NOW, 2, database.db);
    expect(due).toHaveLength(2);
  });
});

describe("scheduled sync tick", () => {
  it("runs due accounts sequentially and counts failures", async () => {
    const due = await listAccountsDueForSync(NOW, 10, database.db);
    const calls: string[] = [];
    const failing = due[1]?.id;

    const summary = await runScheduledMailSync({
      now: NOW,
      limit: 10,
      db: database.db,
      syncAccount: (accountId) => {
        calls.push(accountId);
        return Promise.resolve({ ok: accountId !== failing });
      },
    });

    expect(calls).toEqual(due.map((row) => row.id));
    expect(summary.considered).toBe(3);
    expect(summary.attempted).toBe(3);
    expect(summary.succeeded).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.skipped).toBe(0);
  });

  it("stops opening new syncs when the time budget is spent", async () => {
    let calls = 0;
    const summary = await runScheduledMailSync({
      now: NOW,
      limit: 10,
      db: database.db,
      maxDurationMs: 0,
      syncAccount: () => {
        calls += 1;
        return Promise.resolve({ ok: true });
      },
    });

    expect(calls).toBe(1);
    expect(summary.attempted).toBe(1);
    expect(summary.skipped).toBe(summary.considered - 1);
  });

  it("counts an unexpected throw as a failure without aborting the tick", async () => {
    let calls = 0;
    const summary = await runScheduledMailSync({
      now: NOW,
      limit: 10,
      db: database.db,
      syncAccount: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error("boom")) : Promise.resolve({ ok: true });
      },
    });

    expect(calls).toBe(3);
    expect(summary.failed).toBe(1);
    expect(summary.succeeded).toBe(2);
  });
});
