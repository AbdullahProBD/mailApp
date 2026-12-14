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
import { createDripBatchSchema, type CreateDripBatchInput } from "@/lib/mail/batch";
import type { DraftFields } from "@/lib/mail/compose";
import { listAuditEntries, type AuditEntryInput } from "@/server/repositories/audit-log.repository";
import { createAlias } from "@/server/repositories/mail-account-aliases.repository";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields, listDrafts } from "@/server/repositories/drafts.repository";
import {
  findScheduleBatchById,
  repaceBatchRemainder,
} from "@/server/repositories/schedule-batches.repository";
import { enqueueScheduledEmail } from "@/server/repositories/scheduled-emails.repository";
import {
  createDripBatch,
  renderBatchHtml,
  renderBatchSubject,
  renderBatchText,
} from "@/server/services/mail-send/batch.service";
import { runScheduledSendTick } from "@/server/services/mail-send/scheduled-send.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

const NOW = new Date("2026-03-10T10:00:00Z");
const KARACHI_START = "2026-03-10T15:00:00.000Z";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
  await database.db.insert(ownerProfile).values({ email: "owner@example.com" });
});

beforeEach(async () => {
  await database.db.delete(scheduledEmails);
  await database.db.delete(scheduleBatches);
  await database.db.delete(accountSendQuota);
  await database.db.delete(drafts);
  await database.db.delete(mailAccounts);
  await database.db
    .update(ownerProfile)
    .set({ maxBatchSize: 500, sendPaused: false, defaultDailySendCap: 500 })
    .where(eq(ownerProfile.email, "owner@example.com"));
  resetServerEnvForTesting();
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

async function seedAccount(): Promise<{ id: string; address: string }> {
  const address = `${randomUUID()}@example.com`;
  const account = await createMailAccount(
    {
      providerType: "imap",
      address,
      displayName: "Batch owner",
      credentials: { user: address, password: "secret" },
    },
    database.db,
  );
  return { id: account.id, address };
}

async function seedDraft(accountId: string, overrides: Partial<DraftFields> = {}): Promise<string> {
  const created = await createDraftWithFields(
    {
      accountId,
      kind: "new",
      ...emptyFields,
      subject: "Batch hello",
      bodyHtml: "<p>Batch hello</p>",
      bodyText: "Batch hello",
      ...overrides,
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

function body(
  draftId: string,
  recipients: { address: string; name?: string | null }[],
  overrides: Partial<CreateDripBatchInput> = {},
): CreateDripBatchInput {
  return {
    draftId,
    version: 1,
    idempotencyKey: randomUUID(),
    timeZone: "Asia/Karachi",
    localDate: "2026-03-10",
    localTime: "20:00",
    intervalSeconds: 20,
    recipients,
    ...overrides,
  };
}

async function batchRows(batchId: string) {
  return database.db
    .select({ email: scheduledEmails, draft: drafts })
    .from(scheduledEmails)
    .innerJoin(drafts, eq(drafts.id, scheduledEmails.draftId))
    .where(eq(scheduledEmails.batchId, batchId))
    .orderBy(scheduledEmails.batchPosition);
}

describe("drip batch creation", () => {
  it("creates one private draft and one queue row per recipient with exact times", async () => {
    const account = await seedAccount();
    const alias = await createAlias(
      account.id,
      { address: "batch-alias@example.com", displayName: "Batch alias", isDefault: false },
      database.db,
    );
    expect(alias.ok).toBe(true);
    if (!alias.ok) return;
    const draftId = await seedDraft(account.id, { fromAliasId: alias.alias.id });
    const recipients = Array.from({ length: 30 }, (_, index) => ({
      address: `recipient-${String(index)}@example.com`,
      name: `Recipient ${String(index)}`,
    }));

    const result = await createDripBatch(body(draftId, recipients), {
      now: NOW,
      db: database.db,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.total).toBe(30);
    expect(result.startAtUtc.toISOString()).toBe(KARACHI_START);
    expect(result.lastSendAtUtc.toISOString()).toBe("2026-03-10T15:09:40.000Z");

    const rows = await batchRows(result.batchId);
    expect(rows).toHaveLength(30);

    // The worked example: 30 emails at 20 s spacing, position 29 at 8:09:40 PM.
    rows.forEach(({ email, draft }, position) => {
      expect(email.batchPosition).toBe(position);
      expect(email.sendAtUtc.toISOString()).toBe(
        new Date(Date.parse(KARACHI_START) + position * 20_000).toISOString(),
      );
      expect(email.localSendTime.toISOString()).toBe(
        new Date(Date.parse("2026-03-10T20:00:00.000Z") + position * 20_000).toISOString(),
      );
      expect(email.timeZone).toBe("Asia/Karachi");
      expect(email.draftVersion).toBe(1);
      expect(email.state).toBe("scheduled");
      expect(draft.fromAliasId).toBe(alias.alias.id);
      expect(draft.toAddresses).toEqual([
        { address: recipients[position]?.address, name: recipients[position]?.name },
      ]);
      expect(draft.ccAddresses).toEqual([]);
      expect(draft.bccAddresses).toEqual([]);
      expect(draft.attachments).toEqual([]);
      expect(draft.subject).toBe("Batch hello");
      expect(draft.toAddresses).toHaveLength(1);
    });
    expect(new Set(rows.map(({ draft }) => draft.id)).size).toBe(30);
    // Every generated draft is queued and therefore hidden from Drafts; only
    // the original source draft remains editable.
    const listed = await listDrafts({}, database.db);
    expect(listed.map((draft) => draft.id)).toEqual([draftId]);
  });

  it("deduplicates recipients case-insensitively and excludes every owner identity", async () => {
    const account = await seedAccount();
    const alias = await createAlias(
      account.id,
      { address: "alias@example.com", displayName: null, isDefault: false },
      database.db,
    );
    expect(alias.ok).toBe(true);
    const draftId = await seedDraft(account.id);

    const result = await createDripBatch(
      body(draftId, [
        { address: "ada@example.com", name: "Ada" },
        { address: "ADA@example.com", name: "Ada duplicate" },
        { address: "owner@example.com", name: "Owner profile" },
        { address: account.address.toUpperCase(), name: "Self" },
        { address: "alias@example.com", name: "Alias" },
      ]),
      { now: NOW, db: database.db },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.total).toBe(1);

    const rows = await batchRows(result.batchId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.draft.toAddresses).toEqual([{ address: "ada@example.com", name: "Ada" }]);
  });

  it("renders variables in subject, HTML and text with safe escaping", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id, {
      subject: "Hello {{name}} <{{email}}> {{unknown}}",
      bodyHtml: "<p>Dear {{name}}, your address is {{email}} and {{unknown}}.</p>",
      bodyText: "Dear {{name}}, your address is {{email}} and {{unknown}}.",
    });

    const result = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada <&> Co" }]),
      { now: NOW, db: database.db },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const [row] = await batchRows(result.batchId);
    expect(row?.draft.subject).toBe("Hello Ada <&> Co <ada@example.com> {{unknown}}");
    expect(row?.draft.bodyHtml).toBe(
      "<p>Dear Ada &lt;&amp;&gt; Co, your address is ada@example.com and {{unknown}}.</p>",
    );
    expect(row?.draft.bodyText).toBe(
      "Dear Ada <&> Co, your address is ada@example.com and {{unknown}}.",
    );
  });

  it("rejects a variable value that would inject a header into the subject", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id, { subject: "Hello {{name}}" });

    const result = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada\r\nBcc: evil@example.com" }]),
      { now: NOW, db: database.db },
    );
    expect(result).toEqual({ ok: false, error: "invalid", status: 422 });
    expect(await database.db.select().from(scheduleBatches)).toEqual([]);
    expect(await database.db.select().from(scheduledEmails)).toEqual([]);
    expect(await database.db.select().from(drafts)).toHaveLength(1); // the source only
  });

  it("returns the original batch when the same key is replayed", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    const request = body(draftId, [
      { address: "ada@example.com", name: "Ada" },
      { address: "grace@example.com", name: "Grace" },
    ]);

    const first = await createDripBatch(request, { now: NOW, db: database.db });
    const replay = await createDripBatch(request, { now: NOW, db: database.db });
    expect(replay).toEqual(first);
    expect(await database.db.select().from(scheduleBatches)).toHaveLength(1);
    expect(await database.db.select().from(scheduledEmails)).toHaveLength(2);

    // A retry after changed inputs still returns the original batch.
    const changed = await createDripBatch(
      { ...request, version: 2, intervalSeconds: 300 },
      { now: NOW, db: database.db },
    );
    expect(changed).toEqual(first);
  });

  it("audits a real creation once and never audits a replay", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    const entries: AuditEntryInput[] = [];
    const request = body(draftId, [{ address: "ada@example.com", name: "Ada" }]);

    const first = await createDripBatch(request, {
      now: NOW,
      db: database.db,
      actor: "owner-123",
      audit: (entry) => {
        entries.push(entry);
        return Promise.resolve();
      },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(entries).toEqual([
      {
        action: "mail.schedule.batch_create",
        actor: "owner-123",
        targetType: "schedule_batch",
        targetId: first.batchId,
        metadata: { total: 1, intervalSeconds: 20, timeZone: "Asia/Karachi" },
      },
    ]);

    const replay = await createDripBatch(request, {
      now: NOW,
      db: database.db,
      actor: "owner-123",
      audit: (entry) => {
        entries.push(entry);
        return Promise.resolve();
      },
    });
    expect(replay).toEqual(first);
    expect(entries).toHaveLength(1);
  });

  it("writes the default audit entry and survives an audit failure", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    const created = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada" }]),
      { now: NOW, db: database.db, actor: "owner-default" },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const audit = (await listAuditEntries(100, database.db)).find(
      (entry) => entry.targetId === created.batchId,
    );
    expect(audit).toMatchObject({
      action: "mail.schedule.batch_create",
      actor: "owner-default",
      targetType: "schedule_batch",
      metadata: { total: 1, intervalSeconds: 20, timeZone: "Asia/Karachi" },
    });
    expect(JSON.stringify(audit?.metadata)).not.toContain("ada@example.com");

    const tolerated = await createDripBatch(
      body(draftId, [{ address: "grace@example.com", name: "Grace" }]),
      {
        now: NOW,
        db: database.db,
        actor: "owner-default",
        audit: () => Promise.reject(new Error("audit store unavailable")),
      },
    );
    expect(tolerated.ok).toBe(true);
    expect(await database.db.select().from(scheduledEmails)).toHaveLength(2);
  });

  it("rejects an invalid recipient before creating any rows", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    const result = await createDripBatch(
      body(draftId, [
        { address: "ada@example.com", name: "Ada" },
        { address: "not-an-address", name: "Broken" },
      ]),
      { now: NOW, db: database.db },
    );
    expect(result).toEqual({ ok: false, error: "invalid", status: 422 });
    expect(await database.db.select().from(scheduleBatches)).toEqual([]);
    expect(await database.db.select().from(scheduledEmails)).toEqual([]);
    expect(await database.db.select().from(drafts)).toHaveLength(1);
  });

  it("rolls back drafts already created when a later recipient cannot be prepared", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    let calls = 0;

    const result = await createDripBatch(
      body(draftId, [
        { address: "ada@example.com", name: "Ada" },
        { address: "grace@example.com", name: "Grace" },
        { address: "linus@example.com", name: "Linus" },
      ]),
      {
        now: NOW,
        db: database.db,
        createDraftImpl: (input, executor) => {
          calls += 1;
          if (calls === 2) {
            return Promise.resolve({ ok: false, error: "invalid-alias" } as const);
          }
          return createDraftWithFields(input, executor);
        },
      },
    );

    expect(result).toEqual({ ok: false, error: "conflict", status: 409 });
    // The first generated draft and the batch row were rolled back with the
    // failed second recipient; only the untouched source draft remains.
    expect(await database.db.select().from(scheduleBatches)).toEqual([]);
    expect(await database.db.select().from(scheduledEmails)).toEqual([]);
    expect(await database.db.select().from(drafts)).toHaveLength(1);
  });

  it("rejects too many recipients for the owner's batch size", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    await database.db
      .update(ownerProfile)
      .set({ maxBatchSize: 1 })
      .where(eq(ownerProfile.email, "owner@example.com"));

    const result = await createDripBatch(
      body(draftId, [
        { address: "ada@example.com", name: "Ada" },
        { address: "grace@example.com", name: "Grace" },
      ]),
      { now: NOW, db: database.db },
    );
    expect(result).toEqual({ ok: false, error: "cap-exceeded", status: 422 });
    expect(await database.db.select().from(scheduledEmails)).toEqual([]);
  });

  it("rejects a new batch while sending is paused but still replays an existing key", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    const key = randomUUID();

    const created = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada" }], { idempotencyKey: key }),
      { now: NOW, db: database.db },
    );
    expect(created.ok).toBe(true);

    await database.db
      .update(ownerProfile)
      .set({ sendPaused: true })
      .where(eq(ownerProfile.email, "owner@example.com"));

    // A retry of an already-created intent returns the original batch, even
    // while paused; no second fan-out and no pause error.
    const replay = await createDripBatch(
      body(draftId, [{ address: "grace@example.com", name: "Grace" }], { idempotencyKey: key }),
      { now: NOW, db: database.db },
    );
    expect(replay).toMatchObject({ ok: true, total: 1 });

    const rejected = await createDripBatch(
      body(draftId, [{ address: "linus@example.com", name: "Linus" }], {
        idempotencyKey: randomUUID(),
      }),
      { now: NOW, db: database.db },
    );
    expect(rejected).toEqual({ ok: false, error: "send-paused", status: 423 });
    expect(await database.db.select().from(scheduleBatches)).toHaveLength(1);
    expect(await database.db.select().from(scheduledEmails)).toHaveLength(1);
  });

  it("rejects the eleventh active batch", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    for (let index = 0; index < 10; index += 1) {
      const created = await createDripBatch(
        body(draftId, [{ address: `recipient-${String(index)}@example.com`, name: null }]),
        { now: NOW, db: database.db },
      );
      expect(created.ok).toBe(true);
    }

    const rejected = await createDripBatch(
      body(draftId, [{ address: "one-too-many@example.com", name: null }]),
      { now: NOW, db: database.db },
    );
    expect(rejected).toEqual({ ok: false, error: "cap-exceeded", status: 422 });
  });

  it("rejects a batch that would exceed the pending scheduled-email cap", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    process.env.MAX_PENDING_SCHEDULED_EMAILS = "2";
    resetServerEnvForTesting();
    try {
      const first = await createDripBatch(
        body(draftId, [{ address: "first@example.com", name: null }]),
        { now: NOW, db: database.db },
      );
      expect(first.ok).toBe(true);

      const rejected = await createDripBatch(
        body(draftId, [
          { address: "second@example.com", name: null },
          { address: "third@example.com", name: null },
        ]),
        { now: NOW, db: database.db },
      );
      expect(rejected).toEqual({ ok: false, error: "cap-exceeded", status: 422 });
      expect(await database.db.select().from(scheduledEmails)).toHaveLength(1);
    } finally {
      delete process.env.MAX_PENDING_SCHEDULED_EMAILS;
      resetServerEnvForTesting();
    }
  });

  it("rejects an empty result after owner filtering and an unavailable account", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    const onlyOwner = await createDripBatch(
      body(draftId, [{ address: "owner@example.com", name: "Owner" }]),
      { now: NOW, db: database.db },
    );
    expect(onlyOwner).toEqual({ ok: false, error: "recipients-required", status: 422 });

    await database.db
      .update(mailAccounts)
      .set({ status: "disconnected" })
      .where(eq(mailAccounts.id, account.id));
    const disconnected = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada" }]),
      { now: NOW, db: database.db },
    );
    expect(disconnected).toEqual({ ok: false, error: "account-unavailable", status: 409 });
  });

  it("falls back to a transaction advisory lock when the owner profile is missing", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    await database.db.delete(ownerProfile);

    try {
      const result = await createDripBatch(
        body(draftId, [{ address: "ada@example.com", name: "Ada" }]),
        { now: NOW, db: database.db },
      );
      expect(result.ok).toBe(true);
    } finally {
      await database.db.insert(ownerProfile).values({ email: "owner@example.com" });
    }
  });

  it("serializes concurrent creations at the active-batch cap", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    for (let index = 0; index < 9; index += 1) {
      const created = await createDripBatch(
        body(draftId, [{ address: `filled-${String(index)}@example.com`, name: null }]),
        { now: NOW, db: database.db },
      );
      expect(created.ok).toBe(true);
    }

    const results = await Promise.all([
      createDripBatch(body(draftId, [{ address: "race-a@example.com", name: null }]), {
        now: NOW,
        db: database.db,
      }),
      createDripBatch(body(draftId, [{ address: "race-b@example.com", name: null }]), {
        now: NOW,
        db: database.db,
      }),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, error: "cap-exceeded", status: 422 },
    ]);
  });

  it("rejects a stale draft version and keeps unknown variables literal", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id, {
      subject: "Keep {{unknown}}",
      bodyHtml: "<p>Keep {{unknown}}</p>",
      bodyText: "Keep {{unknown}}",
    });

    const conflict = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada" }], { version: 2 }),
      { now: NOW, db: database.db },
    );
    expect(conflict).toEqual({ ok: false, error: "conflict", status: 409 });

    const created = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada" }]),
      { now: NOW, db: database.db },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const [row] = await batchRows(created.batchId);
    expect(row?.draft.subject).toBe("Keep {{unknown}}");
    expect(row?.draft.bodyHtml).toBe("<p>Keep {{unknown}}</p>");
    expect(row?.draft.bodyText).toBe("Keep {{unknown}}");
  });
});

describe("batch rendering", () => {
  it("escapes HTML, leaves text plain and rejects subject controls only", () => {
    const variables = { email: "ada@example.com", name: 'Ada "\n<&>' };
    expect(renderBatchHtml("<p>{{name}} {{email}}</p>", variables)).toBe(
      "<p>Ada &quot;\n&lt;&amp;&gt; ada@example.com</p>",
    );
    expect(renderBatchText("{{name}} {{email}}", variables)).toBe('Ada "\n<&> ada@example.com');
    expect(renderBatchSubject("Hi {{name}}", variables)).toBeNull();
  });
});

describe("batch DST handling", () => {
  const cases = [
    {
      zone: "America/New_York",
      date: "2026-03-08",
      time: "01:30",
      kind: "gap",
      expectedStart: "2026-03-08T06:30:00.000Z",
    },
    {
      zone: "America/New_York",
      date: "2026-11-01",
      time: "00:30",
      kind: "overlap",
      expectedStart: "2026-11-01T04:30:00.000Z",
    },
    {
      zone: "Europe/London",
      date: "2026-03-29",
      time: "00:30",
      kind: "gap",
      expectedStart: "2026-03-29T00:30:00.000Z",
    },
    {
      zone: "Australia/Sydney",
      date: "2026-04-05",
      time: "01:30",
      kind: "overlap",
      expectedStart: "2026-04-04T14:30:00.000Z",
    },
    {
      zone: "Pacific/Auckland",
      date: "2026-09-27",
      time: "01:30",
      kind: "gap",
      expectedStart: "2026-09-26T13:30:00.000Z",
    },
    {
      zone: "Australia/Lord_Howe",
      date: "2026-10-04",
      time: "01:30",
      kind: "gap",
      expectedStart: "2026-10-03T15:00:00.000Z",
    },
  ];

  it("keeps exact UTC spacing and naive local increments across five zones", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    const seenZones = new Set<string>();

    for (const [index, testCase] of cases.entries()) {
      seenZones.add(testCase.zone);
      const result = await createDripBatch(
        body(
          draftId,
          Array.from({ length: 4 }, (_, position) => ({
            address: `${testCase.kind}-${String(index)}-${String(position)}@example.com`,
            name: `Person ${String(position)}`,
          })),
          {
            idempotencyKey: randomUUID(),
            timeZone: testCase.zone,
            localDate: testCase.date,
            localTime: testCase.time,
            intervalSeconds: 1800,
          },
        ),
        { now: new Date("2026-01-01T00:00:00Z"), db: database.db },
      );
      expect(result.ok, `${testCase.zone} ${testCase.kind}`).toBe(true);
      if (!result.ok) return;
      expect(result.startAtUtc.toISOString()).toBe(testCase.expectedStart);

      const rows = await batchRows(result.batchId);
      rows.forEach(({ email }, position) => {
        expect(email.sendAtUtc.toISOString()).toBe(
          new Date(Date.parse(testCase.expectedStart) + position * 1_800_000).toISOString(),
        );
        expect(email.localSendTime.toISOString()).toBe(
          new Date(
            Date.parse(`${testCase.date}T${testCase.time}:00.000Z`) + position * 1_800_000,
          ).toISOString(),
        );
        expect(email.timeZone).toBe(testCase.zone);
      });
    }

    expect(seenZones.size).toBe(5);
  });
});

describe("batch re-pacing", () => {
  async function seedBatchRows(
    count: number,
    start: Date,
    intervalSeconds = 20,
  ): Promise<{ batchId: string; ids: string[] }> {
    const account = await seedAccount();
    const created = await database.db
      .insert(scheduleBatches)
      .values({
        accountId: account.id,
        idempotencyKey: randomUUID(),
        startAtUtc: start,
        startTimeZone: "UTC",
        startLocalTime: start,
        intervalSeconds,
        totalCount: count,
      })
      .returning({ id: scheduleBatches.id });
    const batch = created[0];
    if (!batch) throw new Error("Batch seed failed");

    const ids: string[] = [];
    for (let position = 0; position < count; position += 1) {
      // The active-draft unique index means every queued row owns its draft.
      const rowDraftId = await seedDraft(account.id, { subject: `Position ${String(position)}` });
      const row = await enqueueScheduledEmail(
        {
          accountId: account.id,
          batchId: batch.id,
          batchPosition: position,
          draftId: rowDraftId,
          draftVersion: 1,
          draftPayload: {},
          sendAtUtc: new Date(start.getTime() + position * intervalSeconds * 1_000),
          timeZone: "UTC",
          localSendTime: new Date(start.getTime() + position * intervalSeconds * 1_000),
          idempotencyKey: randomUUID(),
        },
        database.db,
      );
      ids.push(row.id);
    }
    return { batchId: batch.id, ids };
  }

  it("moves only the unsent remainder, never earlier, and preserves spacing", async () => {
    const start = new Date("2026-03-10T20:00:00Z");
    const late = new Date("2026-03-10T20:01:00Z");
    const { batchId, ids } = await seedBatchRows(6, start);

    // Position 0 is sent late; position 3 was already cancelled.
    await database.db
      .update(scheduledEmails)
      .set({ state: "sent" })
      .where(eq(scheduledEmails.id, ids[0] ?? ""));
    await database.db
      .update(scheduledEmails)
      .set({ state: "cancelled" })
      .where(eq(scheduledEmails.id, ids[3] ?? ""));

    const moved = await repaceBatchRemainder(batchId, 0, late, 20, database.db);
    expect(moved).toBe(4); // positions 1, 2, 4, 5

    const rows = await database.db.select().from(scheduledEmails);
    const byPosition = new Map(rows.map((row) => [row.batchPosition, row]));

    // position 1 is now one interval after the actual send, not the old slot.
    expect(byPosition.get(1)?.sendAtUtc.toISOString()).toBe("2026-03-10T20:01:20.000Z");
    expect(byPosition.get(2)?.sendAtUtc.toISOString()).toBe("2026-03-10T20:01:40.000Z");
    expect(byPosition.get(3)?.sendAtUtc.toISOString()).toBe("2026-03-10T20:01:00.000Z");
    expect(byPosition.get(4)?.sendAtUtc.toISOString()).toBe("2026-03-10T20:02:20.000Z");
    expect(byPosition.get(5)?.sendAtUtc.toISOString()).toBe("2026-03-10T20:02:40.000Z");
    // Local naive times advance by the same elapsed delta.
    expect(byPosition.get(1)?.localSendTime.toISOString()).toBe("2026-03-10T20:01:20.000Z");
    expect(byPosition.get(4)?.localSendTime.toISOString()).toBe("2026-03-10T20:02:20.000Z");

    // A second pass with the same now is a no-op and never rewinds a row.
    expect(await repaceBatchRemainder(batchId, 0, late, 20, database.db)).toBe(0);

    // Terminal and already-sent rows are untouched.
    expect(byPosition.get(0)?.sendAtUtc.toISOString()).toBe("2026-03-10T20:00:00.000Z");
    expect(byPosition.get(3)?.sendAtUtc.toISOString()).toBe("2026-03-10T20:01:00.000Z");
  });

  it("never moves a row earlier even when now is behind its current slot", async () => {
    const start = new Date("2026-03-10T20:00:00Z");
    const { batchId } = await seedBatchRows(4, start);

    const moved = await repaceBatchRemainder(
      batchId,
      0,
      new Date("2026-03-10T19:59:00Z"),
      20,
      database.db,
    );
    expect(moved).toBe(0);
    const rows = await database.db.select().from(scheduledEmails);
    expect(rows.map((row) => row.sendAtUtc.toISOString())).toEqual([
      "2026-03-10T20:00:00.000Z",
      "2026-03-10T20:00:20.000Z",
      "2026-03-10T20:00:40.000Z",
      "2026-03-10T20:01:00.000Z",
    ]);
  });

  it("the dispatcher re-paces after a late send so the next tick cannot burst", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    const start = new Date("2026-03-10T15:00:00Z");
    const created = await createDripBatch(
      body(
        draftId,
        [
          { address: "first@example.com", name: "First" },
          { address: "second@example.com", name: "Second" },
          { address: "third@example.com", name: "Third" },
        ],
        {},
      ),
      { now: NOW, db: database.db },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const late = new Date(start.getTime() + 60_000);
    const sent: string[] = [];
    const summary = await runScheduledSendTick({
      now: late,
      limit: 10,
      db: database.db,
      sendDraftImpl: (id) => {
        sent.push(id);
        return Promise.resolve({ ok: true, messageId: `<${id}@example.com>` });
      },
    });
    expect(summary.sent).toBe(1);
    expect(summary.attempted).toBe(1);
    expect(sent).toHaveLength(1);

    const rows = await batchRows(created.batchId);
    expect(rows[0]?.email.state).toBe("sent");
    // The first remaining row is one interval after the actual send instant.
    expect(rows[1]?.email.sendAtUtc.toISOString()).toBe("2026-03-10T15:01:20.000Z");
    expect(rows[2]?.email.sendAtUtc.toISOString()).toBe("2026-03-10T15:01:40.000Z");

    // The same tick cannot claim them because they are now future rows.
    const immediate = await runScheduledSendTick({
      now: late,
      limit: 10,
      db: database.db,
      sendDraftImpl: (id) => {
        sent.push(id);
        return Promise.resolve({ ok: true, messageId: `<${id}@example.com>` });
      },
    });
    expect(immediate.attempted).toBe(0);

    // The next interval releases exactly one more message, preserving pacing.
    const next = await runScheduledSendTick({
      now: new Date("2026-03-10T15:01:20.000Z"),
      limit: 10,
      db: database.db,
      sendDraftImpl: (id) => {
        sent.push(id);
        return Promise.resolve({ ok: true, messageId: `<${id}@example.com>` });
      },
    });
    expect(next.sent).toBe(1);
    expect(sent).toHaveLength(2);
    const afterNext = await batchRows(created.batchId);
    expect(afterNext[2]?.email.sendAtUtc.toISOString()).toBe("2026-03-10T15:01:40.000Z");

    // The final message drains the batch, which stops counting against the
    // active-batch cap.
    const last = await runScheduledSendTick({
      now: new Date("2026-03-10T15:01:40.000Z"),
      limit: 10,
      db: database.db,
      sendDraftImpl: (id) => {
        sent.push(id);
        return Promise.resolve({ ok: true, messageId: `<${id}@example.com>` });
      },
    });
    expect(last.sent).toBe(1);
    expect((await findScheduleBatchById(created.batchId, database.db))?.state).toBe("completed");
  });

  it("does not report a re-pacing failure as a failed delivery", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    const start = new Date("2026-03-10T15:00:00Z");
    const created = await createDripBatch(
      body(draftId, [
        { address: "first@example.com", name: "First" },
        { address: "second@example.com", name: "Second" },
      ]),
      { now: NOW, db: database.db },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const summary = await runScheduledSendTick({
      now: start,
      limit: 10,
      db: database.db,
      sendDraftImpl: (id) => Promise.resolve({ ok: true, messageId: `<${id}@example.com>` }),
      repaceAfterSendImpl: () => Promise.reject(new Error("repace write failed")),
    });

    expect(summary.sent).toBe(1);
    expect(summary.failed).toBe(0);
    const rows = await batchRows(created.batchId);
    expect(rows[0]?.email.state).toBe("sent");
    // Without re-pacing the next row keeps its original slot; the next tick
    // resumes from the stored times, and the send receipt is already durable.
    expect(rows[1]?.email.sendAtUtc.toISOString()).toBe("2026-03-10T15:00:20.000Z");
  });
});

describe("drip batch request schema", () => {
  it("bounds the recipient list, interval and body shape", () => {
    const draftId = randomUUID();
    const valid = {
      draftId,
      version: 1,
      idempotencyKey: randomUUID(),
      timeZone: "UTC",
      localDate: "2026-03-10",
      localTime: "20:00",
      intervalSeconds: 20,
      recipients: [{ address: "ada@example.com", name: "Ada" }],
    };
    expect(createDripBatchSchema.safeParse(valid).success).toBe(true);
    expect(createDripBatchSchema.safeParse({ ...valid, intervalSeconds: 4 }).success).toBe(false);
    expect(createDripBatchSchema.safeParse({ ...valid, intervalSeconds: 3601 }).success).toBe(
      false,
    );
    expect(createDripBatchSchema.safeParse({ ...valid, extra: true }).success).toBe(false);
    expect(createDripBatchSchema.safeParse({ ...valid, recipients: [] }).success).toBe(false);
  });

  it("exposes the batch repository state and interval", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    const created = await createDripBatch(
      body(draftId, [{ address: "ada@example.com", name: "Ada" }]),
      { now: NOW, db: database.db },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const batch = await findScheduleBatchById(created.batchId, database.db);
    expect(batch).toMatchObject({
      accountId: account.id,
      intervalSeconds: 20,
      totalCount: 1,
      state: "scheduled",
      startTimeZone: "Asia/Karachi",
    });
    expect(batch?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/u);
  });
});

describe("batch creation step-up and daily-quota confirmation", () => {
  function recipients(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      address: `recipient-${String(index)}@example.com`,
      name: null,
    }));
  }

  async function setCap(cap: number) {
    await database.db
      .update(ownerProfile)
      .set({ defaultDailySendCap: cap })
      .where(eq(ownerProfile.email, "owner@example.com"));
  }

  async function seedSentToday(accountId: string, sentCount: number) {
    await database.db.insert(accountSendQuota).values({
      accountId,
      // The batch starts on 2026-03-10 UTC, the same day as NOW.
      quotaDate: "2026-03-10",
      sentCount,
      dailyCap: sentCount,
    });
  }

  it("requires a fresh step-up above the threshold and creates nothing without it", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    const blocked = await createDripBatch(body(draftId, recipients(51)), {
      now: NOW,
      db: database.db,
      stepUpVerified: false,
    });
    expect(blocked).toEqual({ ok: false, error: "step-up-required", status: 403 });
    expect(await database.db.select().from(scheduleBatches)).toHaveLength(0);
    expect(await database.db.select().from(drafts)).toHaveLength(1);

    const created = await createDripBatch(body(draftId, recipients(51)), {
      now: NOW,
      db: database.db,
      stepUpVerified: true,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const audit = (await listAuditEntries(20, database.db)).find(
      (entry) => entry.targetId === created.batchId,
    );
    expect(audit?.metadata).toMatchObject({ stepUpVerified: true });
  });

  it("creates a batch at the threshold without a step-up", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);

    const created = await createDripBatch(body(draftId, recipients(50)), {
      now: NOW,
      db: database.db,
    });
    expect(created.ok).toBe(true);
  });

  it("rejects an unacknowledged batch above the day's remaining quota", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    await setCap(2);
    await seedSentToday(account.id, 1);

    const blocked = await createDripBatch(body(draftId, recipients(2)), {
      now: NOW,
      db: database.db,
    });
    expect(blocked).toEqual({ ok: false, error: "daily-cap-confirmation", status: 422 });

    const created = await createDripBatch(
      body(draftId, recipients(2), { acknowledgeDailyOverflow: true }),
      { now: NOW, db: database.db },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const audit = (await listAuditEntries(20, database.db)).find(
      (entry) => entry.targetId === created.batchId,
    );
    expect(audit?.metadata).toMatchObject({ dailyOverflowAcknowledged: true });
  });

  it("draws on a fresh cap when the batch starts on a later UTC day", async () => {
    const account = await seedAccount();
    const draftId = await seedDraft(account.id);
    await setCap(2);
    await seedSentToday(account.id, 2);

    // 2026-03-11 20:00 Asia/Karachi is the next UTC day, so today's exhausted
    // count does not apply and the fresh cap has room for both messages.
    const created = await createDripBatch(
      body(draftId, recipients(2), { localDate: "2026-03-11", localTime: "20:00" }),
      { now: NOW, db: database.db },
    );
    expect(created.ok).toBe(true);
  });
});
