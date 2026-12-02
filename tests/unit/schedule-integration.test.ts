import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { scheduledEmails } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  createDraftWithFields,
  getDraft,
  listDrafts,
} from "@/server/repositories/drafts.repository";
import { scheduleDraft } from "@/server/services/mail-send/schedule.service";
import { runScheduledSendTick } from "@/server/services/mail-send/scheduled-send.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-05-04T09:00:00Z");
const SEND_AT = new Date("2026-05-04T09:01:00.000Z");
const TICK = new Date("2026-05-04T09:02:00.000Z");

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
});

beforeEach(async () => {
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

async function seedAccount(kind: "gmail" | "imap"): Promise<string> {
  const address = `${randomUUID()}@example.com`;
  const account = await createMailAccount(
    {
      providerType: kind,
      address,
      displayName: "Scheduled integration",
      ...(kind === "gmail"
        ? {
            oauthTokens: {
              accessToken: "access-token",
              refreshToken: "refresh-token",
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          }
        : { credentials: { user: address, password: "secret" } }),
    },
    database.db,
  );
  return account.id;
}

async function seedDraft(accountId: string, recipient: string | null): Promise<string> {
  const created = await createDraftWithFields(
    {
      accountId,
      kind: "new",
      ...emptyFields,
      to: recipient ? [{ address: recipient, name: null }] : [],
      subject: "Queued from the composer",
      bodyHtml: "<p>Queued from the composer</p>",
      bodyText: "Queued from the composer",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

function input(idempotencyKey = randomUUID()) {
  return {
    version: 1,
    idempotencyKey,
    timeZone: "UTC",
    localDate: "2026-05-04",
    localTime: "09:01",
  };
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

async function readRow(id: string): Promise<typeof scheduledEmails.$inferSelect | undefined> {
  const rows = await database.db.select().from(scheduledEmails).where(eq(scheduledEmails.id, id));
  return rows[0];
}

describe("send later integration", () => {
  it("hides the scheduled draft, then the dispatcher sends it and deletes it", async () => {
    const accountId = await seedAccount("gmail");
    const draftId = await seedDraft(accountId, "ada@example.com");

    const created = await scheduleDraft(draftId, input(), { now: NOW, db: database.db });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.sendAtUtc).toEqual(SEND_AT);

    expect(await listDrafts({ accountId }, database.db)).toHaveLength(0);
    expect(await getDraft(draftId, database.db)).not.toBeNull();

    const calls = { count: 0 };
    const summary = await runScheduledSendTick({
      now: TICK,
      limit: 1,
      db: database.db,
      sendOptions: { fetchImpl: scriptedFetch(calls) },
    });
    expect(summary).toMatchObject({ considered: 1, attempted: 1, sent: 1, failed: 0 });
    expect(calls.count).toBe(1);

    expect(await readRow(created.scheduledEmailId)).toMatchObject({ state: "sent" });
    expect(await getDraft(draftId, database.db)).toBeNull();
    expect(await listDrafts({ accountId }, database.db)).toHaveLength(0);
  });

  it("makes the draft visible again when the dispatcher dead-letters it", async () => {
    const accountId = await seedAccount("imap");
    const draftId = await seedDraft(accountId, "ada@example.com");

    const created = await scheduleDraft(draftId, input(), { now: NOW, db: database.db });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(await listDrafts({ accountId }, database.db)).toHaveLength(0);

    const summary = await runScheduledSendTick({
      now: TICK,
      limit: 1,
      db: database.db,
      sendOptions: {
        fetchImpl: () => {
          throw new Error("the provider must not be called without recipients");
        },
      },
    });
    expect(summary).toMatchObject({ attempted: 1, sent: 0, retried: 0, failed: 1 });

    expect(await readRow(created.scheduledEmailId)).toMatchObject({
      state: "failed",
      lastError: "smtp-not-configured",
      nextAttemptAt: null,
    });
    const drafts = await listDrafts({ accountId }, database.db);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.id).toBe(draftId);
    expect(await getDraft(draftId, database.db)).not.toBeNull();
  });
});
