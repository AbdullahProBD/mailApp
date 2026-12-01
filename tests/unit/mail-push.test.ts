import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { mailAccounts } from "@/lib/db/schema";
import { hmacSha256Hex } from "@/lib/crypto/hash";
import { createMailAccount } from "@/server/repositories/mail-accounts.repository";
import {
  deletePushSubscription,
  getPushSubscription,
  markPushSubscriptionFailure,
  upsertPushSubscription,
} from "@/server/repositories/mail-push.repository";
import {
  parseMicrosoftNotifications,
  resolveMicrosoftNotifications,
} from "@/server/services/mail-push/microsoft-webhook.service";
import { runPushMaintenance } from "@/server/services/mail-push/push.service";
import { GET, POST } from "@/app/api/webhooks/microsoft/route";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-05-01T12:00:00Z");
const day = 24 * 60 * 60_000;
const PEPPER = process.env.SESSION_PEPPER ?? "";

beforeAll(async () => {
  database = await createTestDatabase();
});

beforeEach(async () => {
  await database.db.delete(mailAccounts);
});

afterAll(async () => {
  await database.close();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

function scriptedFetch(responses: Response[]): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const response = responses.shift();
    return response
      ? Promise.resolve(response)
      : Promise.reject(new Error(`unexpected fetch: ${url}`));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function microsoftAccount(address: string) {
  return createMailAccount(
    {
      providerType: "microsoft",
      address,
      displayName: address,
      oauthTokens: {
        accessToken: "valid-access",
        refreshToken: "refresh",
        expiresAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
        tokenType: "Bearer",
      },
    },
    database.db,
  );
}

describe("push subscription repository", () => {
  it("upserts one subscription per account and can record failure and delete", async () => {
    const account = await microsoftAccount("repo-push@example.com");
    const secretHash = hmacSha256Hex("client-state", PEPPER);
    const first = await upsertPushSubscription(
      {
        accountId: account.id,
        provider: "microsoft",
        externalId: "sub-1",
        resource: "me/messages",
        secretHash,
        expiresAt: new Date(now.getTime() + day),
      },
      now,
      database.db,
    );
    expect(first.status).toBe("active");
    expect((await getPushSubscription(account.id, database.db))?.externalId).toBe("sub-1");

    const second = await upsertPushSubscription(
      {
        accountId: account.id,
        provider: "microsoft",
        externalId: "sub-2",
        resource: "me/messages",
        secretHash,
        expiresAt: new Date(now.getTime() + 2 * day),
      },
      now,
      database.db,
    );
    expect(second.externalId).toBe("sub-2");

    await markPushSubscriptionFailure(
      account.id,
      "microsoft",
      "temporary failure",
      new Date(now.getTime() + 15 * 60_000),
      now,
      database.db,
    );
    const failed = await getPushSubscription(account.id, database.db);
    expect(failed).toMatchObject({
      externalId: "sub-2",
      status: "error",
      lastError: "temporary failure",
    });
    expect(failed?.nextAttemptAt?.getTime()).toBe(now.getTime() + 15 * 60_000);

    await deletePushSubscription(account.id, database.db);
    expect(await getPushSubscription(account.id, database.db)).toBeNull();
  });
});

describe("push maintenance", () => {
  it("creates a Graph subscription with a hashed clientState", async () => {
    const account = await microsoftAccount("create-push@example.com");
    const { fetchImpl, calls } = scriptedFetch([
      json(
        {
          id: "sub-created",
          resource: "me/messages",
          expirationDateTime: new Date(now.getTime() + 2 * day).toISOString(),
        },
        201,
      ),
    ]);

    const summary = await runPushMaintenance({
      now,
      db: database.db,
      fetchImpl,
      notificationUrl: "https://mail.example.com/api/webhooks/microsoft",
    });

    expect(summary).toMatchObject({ considered: 1, created: 1, renewed: 0, failed: 0 });
    const stored = await getPushSubscription(account.id, database.db);
    expect(stored).toMatchObject({
      provider: "microsoft",
      externalId: "sub-created",
      status: "active",
    });
    expect(stored?.secretHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(stored?.expiresAt.getTime()).toBe(now.getTime() + 2 * day);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://graph.microsoft.com/v1.0/subscriptions");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toMatchObject({
      changeType: "created,updated,deleted",
      notificationUrl: "https://mail.example.com/api/webhooks/microsoft",
      resource: "me/messages",
    });
    expect(typeof (calls[0]?.body as { clientState?: unknown }).clientState).toBe("string");
  });

  it("renews a subscription close to expiry without rotating its clientState", async () => {
    const account = await microsoftAccount("renew-push@example.com");
    const secretHash = hmacSha256Hex("existing-state", PEPPER);
    await upsertPushSubscription(
      {
        accountId: account.id,
        provider: "microsoft",
        externalId: "sub-renew",
        resource: "me/messages",
        secretHash,
        expiresAt: new Date(now.getTime() + 60 * 60_000),
      },
      now,
      database.db,
    );
    const { fetchImpl, calls } = scriptedFetch([
      json({
        id: "sub-renew",
        expirationDateTime: new Date(now.getTime() + 2 * day).toISOString(),
      }),
    ]);

    const summary = await runPushMaintenance({
      now,
      db: database.db,
      fetchImpl,
      notificationUrl: "https://mail.example.com/api/webhooks/microsoft",
    });

    expect(summary).toMatchObject({ considered: 1, created: 0, renewed: 1, failed: 0 });
    expect(calls[0]?.method).toBe("PATCH");
    expect(calls[0]?.url).toBe("https://graph.microsoft.com/v1.0/subscriptions/sub-renew");
    const stored = await getPushSubscription(account.id, database.db);
    expect(stored?.secretHash).toBe(secretHash);
    expect(stored?.expiresAt.getTime()).toBe(now.getTime() + 2 * day);
  });

  it("records a safe failure and backs off before the next attempt", async () => {
    const account = await microsoftAccount("fail-push@example.com");
    const { fetchImpl } = scriptedFetch([json({ error: "raw provider text" }, 500)]);

    const first = await runPushMaintenance({
      now,
      db: database.db,
      fetchImpl,
      notificationUrl: "https://mail.example.com/api/webhooks/microsoft",
    });
    expect(first).toMatchObject({ considered: 1, failed: 1 });

    const stored = await getPushSubscription(account.id, database.db);
    expect(stored?.status).toBe("error");
    expect(stored?.lastError).not.toContain("raw provider text");
    expect(stored?.lastError).not.toContain("valid-access");
    expect(stored?.nextAttemptAt?.getTime()).toBeGreaterThan(now.getTime());

    const second = await runPushMaintenance({
      now: new Date(now.getTime() + 60_000),
      db: database.db,
      fetchImpl,
      notificationUrl: "https://mail.example.com/api/webhooks/microsoft",
    });
    expect(second.considered).toBe(0);
  });

  it("skips Microsoft accounts without OAuth tokens", async () => {
    await createMailAccount(
      {
        providerType: "microsoft",
        address: "no-tokens-push@example.com",
        displayName: "No tokens",
      },
      database.db,
    );
    const summary = await runPushMaintenance({
      now,
      db: database.db,
      notificationUrl: "https://mail.example.com/api/webhooks/microsoft",
    });
    expect(summary.considered).toBe(0);
  });
});

describe("Microsoft webhook resolution", () => {
  it("echoes the subscription validation token as plain text", async () => {
    const url = "https://mail.example.com/api/webhooks/microsoft?validationToken=abc123";
    const response = await POST(new Request(url, { method: "POST", body: "{}" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toBe("abc123");

    const getResponse = GET(new Request(url));
    expect(getResponse.status).toBe(200);
    expect(await getResponse.text()).toBe("abc123");
  });

  async function seed(clientState: string, expiresAt: Date, status: "active" | "error" = "active") {
    const account = await microsoftAccount(`${status}-webhook@example.com`);
    await upsertPushSubscription(
      {
        accountId: account.id,
        provider: "microsoft",
        externalId: "sub-webhook",
        resource: "me/messages",
        secretHash: hmacSha256Hex(clientState, PEPPER),
        expiresAt,
      },
      now,
      database.db,
    );
    if (status === "error") {
      await markPushSubscriptionFailure(
        account.id,
        "microsoft",
        "failed",
        new Date(now.getTime() + 60_000),
        now,
        database.db,
      );
    }
    return account;
  }

  it("accepts only a matching clientState", async () => {
    const account = await seed("correct-state", new Date(now.getTime() + day));
    const good = await resolveMicrosoftNotifications(
      [
        {
          subscriptionId: "sub-webhook",
          clientState: "correct-state",
          changeType: "created",
          resource: "Messages/1",
        },
      ],
      { now, db: database.db, claimReplay: () => Promise.resolve(true) },
    );
    expect(good).toMatchObject({ accountIds: [account.id], accepted: 1, rejected: 0 });

    const bad = await resolveMicrosoftNotifications(
      [
        {
          subscriptionId: "sub-webhook",
          clientState: "wrong-state",
          changeType: "created",
          resource: "Messages/2",
        },
      ],
      { now, db: database.db, claimReplay: () => Promise.resolve(true) },
    );
    expect(bad).toMatchObject({ accountIds: [], accepted: 0, rejected: 1 });
  });

  it("rejects expired and failed subscriptions", async () => {
    await seed("expired-state", new Date(now.getTime() - 60_000));
    const expired = await resolveMicrosoftNotifications(
      [
        {
          subscriptionId: "sub-webhook",
          clientState: "expired-state",
          changeType: "updated",
        },
      ],
      { now, db: database.db, claimReplay: () => Promise.resolve(true) },
    );
    expect(expired.accountIds).toEqual([]);
    expect(expired.rejected).toBe(1);
  });

  it("suppresses a replay without rejecting its signature", async () => {
    await seed("replay-state", new Date(now.getTime() + day));
    const result = await resolveMicrosoftNotifications(
      [
        {
          subscriptionId: "sub-webhook",
          clientState: "replay-state",
          changeType: "created",
          resource: "Messages/3",
        },
      ],
      { now, db: database.db, claimReplay: () => Promise.resolve(false) },
    );
    expect(result).toMatchObject({ accountIds: [], accepted: 1, duplicates: 1, rejected: 0 });
  });

  it("rejects malformed and unknown change types", async () => {
    expect(parseMicrosoftNotifications({ value: [] })).toBeNull();
    expect(parseMicrosoftNotifications({ value: [{ subscriptionId: "" }] })).toBeNull();
    await seed("type-state", new Date(now.getTime() + day));
    const unknown = await resolveMicrosoftNotifications(
      [
        {
          subscriptionId: "sub-webhook",
          clientState: "type-state",
          changeType: "unknown",
          resource: "Messages/4",
        },
      ],
      { now, db: database.db, claimReplay: () => Promise.resolve(true) },
    );
    expect(unknown).toMatchObject({ accountIds: [], accepted: 0, rejected: 1 });
  });
});
