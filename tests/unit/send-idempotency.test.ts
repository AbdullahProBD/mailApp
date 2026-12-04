import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setDatabaseForTesting } from "@/lib/db/client";
import { draftSendClaims, sendReceipts } from "@/lib/db/schema";
import type { DraftFields } from "@/lib/mail/compose";
import { SEND_MIN_INTERVAL_SECONDS_DEFAULT } from "@/lib/mail/send-quota";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import { addDraftAttachment } from "@/server/repositories/draft-attachments.repository";
import {
  createDraftWithFields,
  getDraft,
  updateDraft,
} from "@/server/repositories/drafts.repository";
import { sendDraft } from "@/server/services/mail-send/send.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-10T12:00:00Z");

const emptyFields: DraftFields = {
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  bodyHtml: "",
  bodyText: "",
  fromAliasId: null,
};

beforeAll(async () => {
  database = await createTestDatabase();
  setDatabaseForTesting(database.db);
});

afterAll(async () => {
  setDatabaseForTesting(null);
  await database.close();
});

async function seedAccount(address: string): Promise<string> {
  const account = await createMailAccount(
    {
      providerType: "gmail",
      address,
      displayName: "MailApp Owner",
      oauthTokens: {
        accessToken: `access-${address}`,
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
      subject: "Hello",
      bodyHtml: "<p>Hello</p>",
      bodyText: "Hello",
    },
    database.db,
  );
  if (!created.ok) throw new Error(`Draft seed failed: ${created.error}`);
  return created.draft.id;
}

async function claimsFor(draftId: string): Promise<(typeof draftSendClaims.$inferSelect)[]> {
  return database.db.select().from(draftSendClaims).where(eq(draftSendClaims.draftId, draftId));
}

async function receiptsFor(key: string): Promise<(typeof sendReceipts.$inferSelect)[]> {
  return database.db.select().from(sendReceipts).where(eq(sendReceipts.idempotencyKey, key));
}

function scriptedFetch(status: number, payload: unknown = { id: "gmail-id" }): typeof fetch {
  return () =>
    Promise.resolve(
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("draft send idempotency", () => {
  it("returns the stored message id for a known key without loading or delivering", async () => {
    const accountId = await seedAccount("gmail-receipt@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const messageId = "<receipt@example.com>";
    await database.db.insert(sendReceipts).values({
      idempotencyKey: key,
      draftId,
      messageId,
    });

    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: true, messageId });
    expect(called).toBe(false);
    expect(await getDraft(draftId, database.db)).not.toBeNull();
    expect(await claimsFor(draftId)).toEqual([]);
  });

  it("rejects a receipt whose key belongs to another draft", async () => {
    const accountId = await seedAccount("gmail-wrong-draft@example.com");
    const draftA = await seedDraft(accountId);
    const draftB = await seedDraft(accountId);
    const key = randomUUID();

    const sent = await sendDraft(
      draftA,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl: scriptedFetch(200) },
    );
    expect(sent).toMatchObject({ ok: true });
    expect(await getDraft(draftA, database.db)).toBeNull();
    expect(await receiptsFor(key)).toHaveLength(1);

    let calledForB = false;
    const result = await sendDraft(
      draftB,
      { version: 1, idempotencyKey: key },
      {
        db: database.db,
        now,
        fetchImpl: () => {
          calledForB = true;
          return Promise.resolve(new Response(null, { status: 200 }));
        },
      },
    );

    expect(result).toEqual({ ok: false, error: "invalid", status: 422 });
    expect(calledForB).toBe(false);
    expect(await getDraft(draftB, database.db)).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain("@");
  });

  it("lets one live claim win and rejects same-key and different-key retries", async () => {
    const accountId = await seedAccount("gmail-claim@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const started = deferred();
    const release = deferred();

    const fetchImpl: typeof fetch = async () => {
      started.resolve();
      await release.promise;
      return new Response(JSON.stringify({ id: "gmail-claim-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const first = sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );
    await started.promise;

    const sameKey = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );
    expect(sameKey).toEqual({ ok: false, error: "send-in-progress", status: 409 });

    const otherKey = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: randomUUID() },
      { db: database.db, now, fetchImpl },
    );
    expect(otherKey).toEqual({ ok: false, error: "send-in-progress", status: 409 });

    release.resolve();
    await expect(first).resolves.toMatchObject({ ok: true });
  });

  it("treats an expired lease as unknown and never takes it over", async () => {
    const accountId = await seedAccount("gmail-expired@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    await database.db.insert(draftSendClaims).values({
      draftId,
      idempotencyKey: key,
      state: "sending",
      leaseExpiresAt: new Date(now.getTime() - 1_000),
    });

    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "send-unknown", status: 409 });
    expect(called).toBe(false);
    const claims = await claimsFor(draftId);
    expect(claims[0]?.state).toBe("unknown");
  });

  it("never resends after an explicit unknown outcome", async () => {
    const accountId = await seedAccount("gmail-unknown@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    await database.db.insert(draftSendClaims).values({
      draftId,
      idempotencyKey: key,
      state: "unknown",
      leaseExpiresAt: new Date(now.getTime() + 90_000),
    });

    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "send-unknown", status: 409 });
    expect(called).toBe(false);
  });

  it("releases a definitive provider rejection so the same key can retry", async () => {
    const accountId = await seedAccount("gmail-retry@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    let status = 400;

    const first = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl: scriptedFetch(status, { error: "rejected" }) },
    );
    expect(first).toEqual({ ok: false, error: "provider-rejected", status: 422 });
    expect(await claimsFor(draftId)).toEqual([]);
    expect(await getDraft(draftId, database.db)).not.toBeNull();

    status = 200;
    // The definitive failure refunded the quota slot but keeps the pacing
    // timestamp, so the same key may retry once the minimum interval passes.
    const second = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      {
        db: database.db,
        now: new Date(now.getTime() + SEND_MIN_INTERVAL_SECONDS_DEFAULT * 1_000),
        fetchImpl: scriptedFetch(status),
      },
    );
    expect(second).toMatchObject({ ok: true });
    expect(await receiptsFor(key)).toHaveLength(1);
  });

  it("releases a stale-version claim before the provider is contacted", async () => {
    const accountId = await seedAccount("gmail-conflict@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(new Response(null, { status: 200 }));
    };

    const conflict = await sendDraft(
      draftId,
      { version: 0, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );
    expect(conflict).toEqual({ ok: false, error: "conflict", status: 409 });
    expect(called).toBe(false);
    expect(await claimsFor(draftId)).toEqual([]);

    const retry = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl: scriptedFetch(200) },
    );
    expect(retry).toMatchObject({ ok: true });
  });

  it("keeps a network failure unknown and blocks an automatic retry", async () => {
    const accountId = await seedAccount("gmail-network@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls += 1;
      return Promise.reject(new TypeError("fetch failed"));
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );
    expect(result).toEqual({ ok: false, error: "provider-network", status: 502 });
    expect((await claimsFor(draftId))[0]?.state).toBe("unknown");

    const retry = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );
    expect(retry).toEqual({ ok: false, error: "send-unknown", status: 409 });
    expect(calls).toBe(1);
  });

  it("keeps a timeout unknown", async () => {
    const accountId = await seedAccount("gmail-timeout@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const fetchImpl: typeof fetch = () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      return Promise.reject(error);
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toEqual({ ok: false, error: "provider-timeout", status: 504 });
    expect((await claimsFor(draftId))[0]?.state).toBe("unknown");
  });

  it("records a receipt, deletes the draft and clears the claim on success", async () => {
    const accountId = await seedAccount("gmail-success@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl: scriptedFetch(200) },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const receipts = await receiptsFor(key);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ draftId, messageId: result.messageId });
    expect(await getDraft(draftId, database.db)).toBeNull();
    expect(await claimsFor(draftId)).toEqual([]);

    const replay = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl: scriptedFetch(500) },
    );
    expect(replay).toEqual({ ok: true, messageId: result.messageId });
  });

  it("records a receipt even when a newer draft version is retained", async () => {
    const accountId = await seedAccount("gmail-retain@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    let edited = false;

    const fetchImpl: typeof fetch = async () => {
      if (!edited) {
        edited = true;
        const result = await updateDraft(
          draftId,
          {
            ...emptyFields,
            to: [{ address: "ada@example.com", name: "Ada" }],
            subject: "Newer edit",
            bodyHtml: "<p>Newer edit</p>",
            bodyText: "Newer edit",
            version: 1,
          },
          database.db,
        );
        if (!result.ok) throw new Error("Could not edit the draft during send");
      }
      return new Response(JSON.stringify({ id: "gmail-retain-id" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );

    expect(result).toMatchObject({ ok: true, draftRetained: true });
    expect(await getDraft(draftId, database.db)).toMatchObject({ subject: "Newer edit" });
    expect(await receiptsFor(key)).toHaveLength(1);
    expect(await claimsFor(draftId)).toEqual([]);
  });

  it("still sends attachments with an idempotency key", async () => {
    const accountId = await seedAccount("gmail-attach@example.com");
    const draftId = await seedDraft(accountId);
    const key = randomUUID();
    const added = await addDraftAttachment(
      {
        draftId,
        filename: "notes.txt",
        mimeType: "text/plain",
        content: Buffer.from("attachment ✓", "utf8"),
      },
      database.db,
    );
    if (!added.ok) throw new Error(`Attachment seed failed: ${added.error}`);

    let raw: string | undefined;
    const fetchImpl: typeof fetch = (_input, init) => {
      if (typeof init?.body === "string") {
        raw = (JSON.parse(init.body) as { raw?: string }).raw;
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: "gmail-attach-id" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };

    const result = await sendDraft(
      draftId,
      { version: 1, idempotencyKey: key },
      { db: database.db, now, fetchImpl },
    );

    expect(result.ok).toBe(true);
    const parsed = await simpleParser(Buffer.from(raw ?? "", "base64url"));
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe("notes.txt");
    expect(await receiptsFor(key)).toHaveLength(1);
  });
});
