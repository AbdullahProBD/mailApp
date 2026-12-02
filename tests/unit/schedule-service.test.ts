import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { scheduledEmails } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import {
  createMailAccount,
  setMailAccountStatus,
} from "@/server/repositories/mail-accounts.repository";
import {
  createDraftWithFields,
  getDraft,
  listDrafts,
  updateDraft,
} from "@/server/repositories/drafts.repository";
import { enqueueScheduledEmail } from "@/server/repositories/scheduled-emails.repository";
import { scheduleDraft } from "@/server/services/mail-send/schedule.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-03-10T10:00:00Z");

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

async function seedAccount(address = `${randomUUID()}@example.com`): Promise<string> {
  const account = await createMailAccount(
    {
      providerType: "imap",
      address,
      displayName: "Scheduling owner",
      credentials: { user: address, password: "secret" },
    },
    database.db,
  );
  return account.id;
}

async function seedDraft(
  accountId: string,
  subject = "Scheduled draft",
  recipient: string | null = "ada@example.com",
): Promise<string> {
  const created = await createDraftWithFields(
    {
      accountId,
      kind: "new",
      ...emptyFields,
      to: recipient ? [{ address: recipient, name: "Ada" }] : [],
      subject,
      bodyHtml: `<p>${subject}</p>`,
      bodyText: subject,
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

function input(version: number, overrides: Record<string, string | number> = {}) {
  return {
    version,
    idempotencyKey: randomUUID(),
    timeZone: "Asia/Karachi",
    localDate: "2026-03-10",
    localTime: "17:30",
    ...overrides,
  };
}

describe("schedule draft service", () => {
  it("queues one row, leaves the draft untouched and returns only its id and instant", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const before = await getDraft(draftId, database.db);

    const result = await scheduleDraft(draftId, input(1), { now: NOW, db: database.db });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sendAtUtc.toISOString()).toBe("2026-03-10T12:30:00.000Z");

    const rows = await database.db
      .select()
      .from(scheduledEmails)
      .where(eq(scheduledEmails.draftId, draftId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId,
      draftId,
      draftVersion: 1,
      sendAtUtc: new Date("2026-03-10T12:30:00.000Z"),
      timeZone: "Asia/Karachi",
      localSendTime: new Date("2026-03-10T17:30:00.000Z"),
      state: "scheduled",
    });
    expect(result.scheduledEmailId).toBe(rows[0]?.id);

    // Scheduling is not an edit: content, version and timestamp all survive.
    expect(await getDraft(draftId, database.db)).toEqual(before);
  });

  it("returns the same row for a repeated idempotency key, even after an edit", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const body = input(1);

    const first = await scheduleDraft(draftId, body, { now: NOW, db: database.db });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const repeated = await scheduleDraft(draftId, body, { now: NOW, db: database.db });
    expect(repeated).toEqual(first);

    // A lost response is retried after an autosave; the key still wins.
    const current = await getDraft(draftId, database.db);
    if (!current) throw new Error("Draft disappeared");
    const edited = await updateDraft(
      draftId,
      {
        ...emptyFields,
        subject: "Edited after scheduling",
        version: current.version,
      },
      database.db,
    );
    expect(edited.ok).toBe(true);

    const afterEdit = await scheduleDraft(draftId, body, { now: NOW, db: database.db });
    expect(afterEdit).toEqual(first);

    const rows = await database.db
      .select()
      .from(scheduledEmails)
      .where(eq(scheduledEmails.idempotencyKey, body.idempotencyKey));
    expect(rows).toHaveLength(1);
  });

  it("returns conflict when an active row already exists for a different key", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    // Simulate the winner of a race: the row is already committed and visible.
    await enqueueScheduledEmail(
      {
        accountId,
        draftId,
        draftVersion: 1,
        draftPayload: {},
        sendAtUtc: new Date(NOW.getTime() + 3_600_000),
        timeZone: "UTC",
        localSendTime: new Date(NOW.getTime() + 3_600_000),
        idempotencyKey: randomUUID(),
      },
      database.db,
    );

    const result = await scheduleDraft(draftId, input(1), { now: NOW, db: database.db });
    expect(result).toEqual({ ok: false, error: "conflict", status: 409 });

    const rows = await database.db
      .select()
      .from(scheduledEmails)
      .where(eq(scheduledEmails.draftId, draftId));
    expect(rows).toHaveLength(1);
  });

  it("enforces one active row per draft in the database", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    const active = {
      accountId,
      draftId,
      draftVersion: 1,
      draftPayload: {},
      sendAtUtc: new Date(NOW.getTime() + 3_600_000),
      timeZone: "UTC",
      localSendTime: new Date(NOW.getTime() + 3_600_000),
    };

    await enqueueScheduledEmail({ ...active, idempotencyKey: randomUUID() }, database.db);
    await expect(
      enqueueScheduledEmail({ ...active, idempotencyKey: randomUUID() }, database.db),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
  });

  it("rejects a draft without any recipient", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId, "No recipients", null);

    const result = await scheduleDraft(draftId, input(1), { now: NOW, db: database.db });
    expect(result).toEqual({ ok: false, error: "recipients-required", status: 422 });

    const rows = await database.db
      .select()
      .from(scheduledEmails)
      .where(eq(scheduledEmails.draftId, draftId));
    expect(rows).toHaveLength(0);
  });

  it("rejects a stale draft version with conflict and queues nothing", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);

    const result = await scheduleDraft(draftId, input(2), { now: NOW, db: database.db });
    expect(result).toEqual({ ok: false, error: "conflict", status: 409 });

    const rows = await database.db
      .select()
      .from(scheduledEmails)
      .where(eq(scheduledEmails.draftId, draftId));
    expect(rows).toHaveLength(0);
  });

  it("returns not-found for a missing draft", async () => {
    const draftId = randomUUID();
    const result = await scheduleDraft(draftId, input(1), { now: NOW, db: database.db });
    expect(result).toEqual({ ok: false, error: "not-found", status: 404 });
  });

  it("returns account-unavailable for a disconnected sending account", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);
    await setMailAccountStatus(accountId, "disconnected", database.db);

    const result = await scheduleDraft(draftId, input(1), { now: NOW, db: database.db });
    expect(result).toEqual({ ok: false, error: "account-unavailable", status: 409 });
  });

  it("rejects past, too-close and too-far instants before touching the draft", async () => {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId);

    for (const overrides of [
      { localDate: "2026-03-09", localTime: "17:30" },
      { localDate: "2026-03-10", localTime: "10:00" },
      { localDate: "2027-03-12", localTime: "10:01" },
      { timeZone: "Mars/Olympus_Mons" },
    ]) {
      const result = await scheduleDraft(draftId, input(1, overrides), {
        now: NOW,
        db: database.db,
      });
      expect(result, JSON.stringify(overrides)).toEqual({
        ok: false,
        error: "invalid",
        status: 422,
      });
    }
    expect(await getDraft(draftId, database.db)).not.toBeNull();
  });
});

describe("drafts list visibility for scheduled rows", () => {
  async function seedQueuedDraft(state: "scheduled" | "sending" | "failed" | "cancelled") {
    const accountId = await seedAccount();
    const draftId = await seedDraft(accountId, `Visibility ${state}`);
    const queued = await enqueueScheduledEmail(
      {
        accountId,
        draftId,
        draftVersion: 1,
        draftPayload: {},
        sendAtUtc: new Date(NOW.getTime() + 3_600_000),
        timeZone: "UTC",
        localSendTime: new Date(NOW.getTime() + 3_600_000),
        idempotencyKey: randomUUID(),
      },
      database.db,
    );
    if (state !== "scheduled") {
      await database.db
        .update(scheduledEmails)
        .set({ state })
        .where(eq(scheduledEmails.id, queued.id));
    }
    return { accountId, draftId };
  }

  it("hides drafts in scheduled and sending states", async () => {
    for (const state of ["scheduled", "sending"] as const) {
      const { accountId, draftId } = await seedQueuedDraft(state);
      const drafts = await listDrafts({ accountId }, database.db);
      expect(drafts, state).toHaveLength(0);

      const all = await database.db
        .select()
        .from(scheduledEmails)
        .where(and(eq(scheduledEmails.draftId, draftId), eq(scheduledEmails.state, state)));
      expect(all, state).toHaveLength(1);
    }
  });

  it("shows the draft again after failed or cancelled", async () => {
    for (const state of ["failed", "cancelled"] as const) {
      const { accountId, draftId } = await seedQueuedDraft(state);
      const drafts = await listDrafts({ accountId }, database.db);
      expect(drafts, state).toHaveLength(1);
      expect(drafts[0]?.id, state).toBe(draftId);
    }
  });

  it("does not hide unrelated drafts", async () => {
    const accountId = await seedAccount();
    const visibleDraft = await seedDraft(accountId, "Visible");
    const hiddenDraft = await seedDraft(accountId, "Hidden");
    await enqueueScheduledEmail(
      {
        accountId,
        draftId: hiddenDraft,
        draftVersion: 1,
        draftPayload: {},
        sendAtUtc: new Date(NOW.getTime() + 3_600_000),
        timeZone: "UTC",
        localSendTime: new Date(NOW.getTime() + 3_600_000),
        idempotencyKey: randomUUID(),
      },
      database.db,
    );

    const drafts = await listDrafts({ accountId }, database.db);
    expect(drafts.map((draft) => draft.id)).toEqual([visibleDraft]);
  });
});
