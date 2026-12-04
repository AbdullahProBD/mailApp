import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { drafts, mailAccounts, scheduledEmails } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import { logger } from "@/lib/logger";
import { listAuditEntries } from "@/server/repositories/audit-log.repository";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields, listDrafts } from "@/server/repositories/drafts.repository";
import {
  cancelScheduledSend,
  rescheduleScheduledSend,
  sendScheduledSendNow,
} from "@/server/services/mail-send/scheduled-actions.service";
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
  await database.db.delete(drafts);
  await database.db.delete(mailAccounts);
});

afterAll(async () => {
  vi.restoreAllMocks();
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

async function seedDraft(): Promise<{ accountId: string; draftId: string }> {
  const address = `${randomUUID()}@example.com`;
  const account = await createMailAccount(
    {
      providerType: "imap",
      address,
      displayName: "Audit owner",
      credentials: { user: address, password: "secret" },
    },
    database.db,
  );
  const created = await createDraftWithFields(
    {
      accountId: account.id,
      kind: "new",
      ...emptyFields,
      to: [{ address: "ada@example.com", name: "Ada" }],
      subject: "Audit subject that must never be logged",
      bodyHtml: "<p>Audit body that must never be logged.</p>",
      bodyText: "Audit body that must never be logged.",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return { accountId: account.id, draftId: created.draft.id };
}

function scheduleInput() {
  return {
    version: 1,
    idempotencyKey: randomUUID(),
    timeZone: "Asia/Karachi",
    localDate: "2026-03-10",
    localTime: "17:30",
  };
}

describe("scheduled-send audit trail", () => {
  it("writes create, reschedule, send-now and cancel entries without message content", async () => {
    const { draftId } = await seedDraft();
    const actor = randomUUID();

    const body = scheduleInput();
    const created = await scheduleDraft(draftId, body, {
      now: NOW,
      db: database.db,
      actor,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const emailId = created.scheduledEmailId;
    // A lost-response retry returns the original row and must not add a second
    // "create" entry for the same send.
    expect(await scheduleDraft(draftId, body, { now: NOW, db: database.db, actor })).toEqual(
      created,
    );
    expect(
      await rescheduleScheduledSend(
        emailId,
        { timeZone: "Asia/Karachi", localDate: "2026-03-11", localTime: "09:15" },
        { now: NOW, db: database.db, actor },
      ),
    ).toMatchObject({ ok: true });
    expect(await sendScheduledSendNow(emailId, { now: NOW, db: database.db, actor })).toEqual({
      ok: true,
    });
    expect(await cancelScheduledSend(emailId, { db: database.db, actor })).toEqual({ ok: true });

    const entries = (await listAuditEntries(50, database.db)).filter(
      (entry) => entry.targetId === emailId,
    );
    expect(entries.map((entry) => entry.action).sort()).toEqual(
      [
        "mail.schedule.cancel",
        "mail.schedule.create",
        "mail.schedule.reschedule",
        "mail.schedule.send_now",
      ].sort(),
    );
    for (const entry of entries) {
      expect(entry.targetType).toBe("scheduled_email");
      expect(entry.actor).toBe(actor);
    }

    const create = entries.find((entry) => entry.action === "mail.schedule.create");
    const reschedule = entries.find((entry) => entry.action === "mail.schedule.reschedule");
    const sendNow = entries.find((entry) => entry.action === "mail.schedule.send_now");
    const cancel = entries.find((entry) => entry.action === "mail.schedule.cancel");
    expect(create?.metadata).toEqual({ timeZone: "Asia/Karachi" });
    expect(reschedule?.metadata).toEqual({ timeZone: "Asia/Karachi" });
    expect(sendNow?.metadata).toEqual({});
    expect(cancel?.metadata).toEqual({});

    const serialised = JSON.stringify(entries);
    expect(serialised).not.toContain("ada@example.com");
    expect(serialised).not.toContain("Audit subject that must never be logged");
    expect(serialised).not.toContain("Audit body that must never be logged");
    expect(serialised).not.toContain("imap");
  });

  it("cancels through the edit path, returns the draft to Drafts and refuses a sending row", async () => {
    const { draftId } = await seedDraft();
    const created = await scheduleDraft(draftId, scheduleInput(), {
      now: NOW,
      db: database.db,
      actor: randomUUID(),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // The edit flow is cancel-then-open: the queue releases the draft first.
    expect((await listDrafts({}, database.db)).some((draft) => draft.id === draftId)).toBe(false);
    expect(await cancelScheduledSend(created.scheduledEmailId, { db: database.db })).toEqual({
      ok: true,
    });
    expect((await listDrafts({}, database.db)).some((draft) => draft.id === draftId)).toBe(true);

    const second = await seedDraft();
    const sending = await scheduleDraft(second.draftId, scheduleInput(), {
      now: NOW,
      db: database.db,
    });
    expect(sending.ok).toBe(true);
    if (!sending.ok) return;
    await database.db
      .update(scheduledEmails)
      .set({ state: "sending" })
      .where(eq(scheduledEmails.id, sending.scheduledEmailId));

    expect(await cancelScheduledSend(sending.scheduledEmailId, { db: database.db })).toEqual({
      ok: false,
      error: "conflict",
      status: 409,
    });
    // A sending row still owns its draft, so editing cannot open it.
    expect((await listDrafts({}, database.db)).some((draft) => draft.id === second.draftId)).toBe(
      false,
    );
  });

  it("never fails an action when the audit append fails", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const audit = () => Promise.reject(new Error("audit unavailable"));
    const actor = randomUUID();
    const { draftId } = await seedDraft();

    const created = await scheduleDraft(draftId, scheduleInput(), {
      now: NOW,
      db: database.db,
      actor,
      audit,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const emailId = created.scheduledEmailId;
    expect(
      await rescheduleScheduledSend(
        emailId,
        { timeZone: "UTC", localDate: "2026-03-11", localTime: "09:15" },
        { now: NOW, db: database.db, actor, audit },
      ),
    ).toMatchObject({ ok: true });
    expect(
      await sendScheduledSendNow(emailId, { now: NOW, db: database.db, actor, audit }),
    ).toEqual({ ok: true });
    expect(await cancelScheduledSend(emailId, { db: database.db, actor, audit })).toEqual({
      ok: true,
    });

    expect((await listAuditEntries(50, database.db)).filter((e) => e.targetId === emailId)).toEqual(
      [],
    );
  });
});
