import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { mailAccounts } from "@/lib/db/schema";
import { resetServerEnvForTesting } from "@/lib/env";
import {
  createMailAccount,
  setMailAccountStatus,
} from "@/server/repositories/mail-accounts.repository";
import {
  getPushSubscription,
  upsertPushSubscription,
} from "@/server/repositories/mail-push.repository";
import {
  gmailPushExternalId,
  stopGmailWatchForAccount,
} from "@/server/services/mail-push/gmail-watch.service";
import {
  getGooglePushConfiguration,
  type GooglePushConfiguration,
} from "@/server/services/mail-push/google-push-config";
import {
  handleGoogleWebhook,
  parseGooglePubSubBody,
  verifyGooglePushToken,
} from "@/server/services/mail-push/google-webhook.service";
import { runPushMaintenance } from "@/server/services/mail-push/push.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
let config: GooglePushConfiguration;
let keyResolver: JWTVerifyGetKey;
let signingKey: CryptoKey;

const now = new Date("2026-05-01T12:00:00Z");
const day = 24 * 60 * 60_000;
const TOPIC = process.env.GMAIL_PUBSUB_TOPIC ?? "";
const SERVICE_ACCOUNT = process.env.GMAIL_PUBSUB_SERVICE_ACCOUNT ?? "";

beforeAll(async () => {
  database = await createTestDatabase();
  const loaded = getGooglePushConfiguration();
  if (!loaded) throw new Error("Gmail push test configuration is missing");
  config = loaded;

  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  keyResolver = createLocalJWKSet({
    keys: [{ ...jwk, kid: "test-key", alg: "RS256", use: "sig" }],
  });
  signingKey = privateKey;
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
  headers: Headers;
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
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const response = responses.shift();
    return response
      ? Promise.resolve(response)
      : Promise.reject(new Error(`unexpected fetch: ${url}`));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function gmailAccount(
  address: string,
  options: { sortOrder?: number; tokens?: boolean; status?: "active" | "needs_reauth" } = {},
) {
  const account = await createMailAccount(
    {
      providerType: "gmail",
      address,
      displayName: address,
      sortOrder: options.sortOrder ?? 0,
      ...(options.tokens === false
        ? {}
        : {
            oauthTokens: {
              accessToken: "valid-access",
              refreshToken: "refresh",
              expiresAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
              tokenType: "Bearer",
            },
          }),
    },
    database.db,
  );
  if (options.status === "needs_reauth") {
    await setMailAccountStatus(account.id, "needs_reauth", database.db);
  }
  return account;
}

async function microsoftAccount(address: string, sortOrder: number) {
  return createMailAccount(
    {
      providerType: "microsoft",
      address,
      displayName: address,
      sortOrder,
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

async function seedGmailWatch(
  address: string,
  options: { expiresAt?: Date; resource?: string } = {},
) {
  const account = await gmailAccount(address);
  await upsertPushSubscription(
    {
      accountId: account.id,
      provider: "gmail",
      externalId: gmailPushExternalId(address),
      resource: options.resource ?? TOPIC,
      secretHash: null,
      expiresAt: options.expiresAt ?? new Date(now.getTime() + 2 * day),
    },
    now,
    database.db,
  );
  return account;
}

describe("Gmail watch maintenance", () => {
  it("creates a watch and stores its expiry and mailbox lookup key", async () => {
    const account = await gmailAccount("Create@Example.com");
    const expiresAt = now.getTime() + 7 * day;
    const { fetchImpl, calls } = scriptedFetch([
      json({ historyId: "100", expiration: String(expiresAt) }),
    ]);

    const summary = await runPushMaintenance({ now, db: database.db, fetchImpl });

    expect(summary).toMatchObject({
      considered: 1,
      created: 1,
      renewed: 0,
      failed: 0,
      skipped: 0,
    });
    const stored = await getPushSubscription(account.id, database.db);
    expect(stored).toMatchObject({
      provider: "gmail",
      externalId: "create@example.com",
      resource: TOPIC,
      secretHash: null,
      status: "active",
    });
    expect(stored?.expiresAt.getTime()).toBe(expiresAt);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/watch");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer valid-access");
    expect(calls[0]?.body).toEqual({ topicName: TOPIC });
  });

  it("renews a watch close to expiry and replaces its expiry from the response", async () => {
    const account = await seedGmailWatch("renew-watch@example.com", {
      expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
    });
    const expiresAt = now.getTime() + 7 * day;
    const { fetchImpl, calls } = scriptedFetch([
      json({ historyId: "101", expiration: String(expiresAt) }),
    ]);

    const summary = await runPushMaintenance({ now, db: database.db, fetchImpl });

    expect(summary).toMatchObject({ considered: 1, created: 0, renewed: 1, failed: 0 });
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/watch");
    const stored = await getPushSubscription(account.id, database.db);
    expect(stored?.expiresAt.getTime()).toBe(expiresAt);
    expect(stored?.status).toBe("active");
  });

  it("re-registers once when Gmail reports the stored watch as missing", async () => {
    const account = await seedGmailWatch("missing-watch@example.com", {
      expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
    });
    const expiresAt = now.getTime() + 7 * day;
    const { fetchImpl, calls } = scriptedFetch([
      json({ error: "not found" }, 404),
      json({ historyId: "102", expiration: String(expiresAt) }),
    ]);

    const summary = await runPushMaintenance({ now, db: database.db, fetchImpl });

    expect(summary).toMatchObject({ considered: 1, created: 0, renewed: 1, failed: 0 });
    expect(calls).toHaveLength(2);
    const stored = await getPushSubscription(account.id, database.db);
    expect(stored).toMatchObject({ externalId: "missing-watch@example.com", status: "active" });
    expect(stored?.expiresAt.getTime()).toBe(expiresAt);
  });

  it("records a safe failure and backs off before retrying", async () => {
    const account = await gmailAccount("fail-watch@example.com");
    const { fetchImpl, calls } = scriptedFetch([
      json({ error: "raw provider text valid-access" }, 500),
    ]);

    const first = await runPushMaintenance({ now, db: database.db, fetchImpl });
    expect(first).toMatchObject({ considered: 1, failed: 1, created: 0, renewed: 0 });

    const stored = await getPushSubscription(account.id, database.db);
    expect(stored?.status).toBe("error");
    expect(stored?.lastError).not.toContain("raw provider text");
    expect(stored?.lastError).not.toContain("valid-access");
    expect(stored?.nextAttemptAt?.getTime()).toBeGreaterThan(now.getTime());

    const second = await runPushMaintenance({
      now: new Date(now.getTime() + 60_000),
      db: database.db,
      fetchImpl,
    });
    expect(second.considered).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it("rejects an expiry outside Gmail's documented watch lifetime", async () => {
    const account = await gmailAccount("bad-expiry@example.com");
    const { fetchImpl } = scriptedFetch([
      json({ historyId: "103", expiration: String(now.getTime() + 9 * day) }),
    ]);

    const summary = await runPushMaintenance({ now, db: database.db, fetchImpl });

    expect(summary.failed).toBe(1);
    const stored = await getPushSubscription(account.id, database.db);
    expect(stored?.lastError).toContain("invalid watch expiry");
  });

  it("skips accounts without OAuth tokens and accounts that need reauthentication", async () => {
    await gmailAccount("no-tokens-watch@example.com", { tokens: false });
    await gmailAccount("reauth-watch@example.com", { status: "needs_reauth" });
    const { fetchImpl, calls } = scriptedFetch([]);

    const summary = await runPushMaintenance({ now, db: database.db, fetchImpl });

    expect(summary.considered).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("skips Gmail maintenance when Gmail push is not configured", async () => {
    await gmailAccount("unconfigured-watch@example.com");
    const originalTopic = process.env.GMAIL_PUBSUB_TOPIC;
    delete process.env.GMAIL_PUBSUB_TOPIC;
    resetServerEnvForTesting();

    try {
      const { fetchImpl, calls } = scriptedFetch([]);
      const summary = await runPushMaintenance({ now, db: database.db, fetchImpl });
      expect(summary.considered).toBe(0);
      expect(calls).toHaveLength(0);
    } finally {
      if (originalTopic === undefined) delete process.env.GMAIL_PUBSUB_TOPIC;
      else process.env.GMAIL_PUBSUB_TOPIC = originalTopic;
      resetServerEnvForTesting();
    }
  });

  it("shares the per-tick budget across Gmail and Microsoft accounts", async () => {
    await gmailAccount("budget-1@example.com", { sortOrder: 1 });
    await gmailAccount("budget-2@example.com", { sortOrder: 2 });
    await microsoftAccount("budget-3@example.com", 3);
    await microsoftAccount("budget-4@example.com", 4);
    const { fetchImpl, calls } = scriptedFetch([
      json({ historyId: "110", expiration: String(now.getTime() + 7 * day) }),
      json({ historyId: "111", expiration: String(now.getTime() + 7 * day) }),
      json({
        id: "graph-sub-1",
        resource: "me/messages",
        expirationDateTime: new Date(now.getTime() + 2 * day).toISOString(),
      }),
      json({
        id: "graph-sub-2",
        resource: "me/messages",
        expirationDateTime: new Date(now.getTime() + 2 * day).toISOString(),
      }),
    ]);

    const bounded = await runPushMaintenance({
      now,
      db: database.db,
      fetchImpl,
      limit: 2,
    });
    expect(bounded).toMatchObject({
      considered: 4,
      created: 2,
      renewed: 0,
      failed: 0,
      skipped: 2,
    });
    expect(calls).toHaveLength(2);

    const rest = await runPushMaintenance({ now, db: database.db, fetchImpl, limit: 3 });
    expect(rest).toMatchObject({ considered: 2, created: 2, failed: 0, skipped: 0 });
    expect(calls).toHaveLength(4);
  });

  it("stops the watch best-effort and never throws", async () => {
    const account = await gmailAccount("stop-watch@example.com");
    const { fetchImpl, calls } = scriptedFetch([new Response(null, { status: 204 })]);

    await expect(
      stopGmailWatchForAccount(account.id, {
        now,
        db: database.db,
        fetchImpl,
      }),
    ).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/stop");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer valid-access");

    const failing = scriptedFetch([json({ error: "forbidden" }, 403)]);
    await expect(
      stopGmailWatchForAccount(account.id, {
        now,
        db: database.db,
        fetchImpl: failing.fetchImpl,
      }),
    ).resolves.toBeUndefined();
  });
});

async function signToken(
  overrides: {
    issuer?: string;
    audience?: string;
    email?: string;
    emailVerified?: boolean;
  } = {},
): Promise<string> {
  return new SignJWT({
    email: overrides.email ?? config.serviceAccount,
    email_verified: overrides.emailVerified ?? true,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .setIssuer(overrides.issuer ?? "https://accounts.google.com")
    .setAudience(overrides.audience ?? config.audience)
    .setSubject("1234567890")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signingKey);
}

function pushEnvelope(payload: unknown): string {
  return JSON.stringify({
    message: {
      data: Buffer.from(JSON.stringify(payload)).toString("base64"),
      messageId: "1",
      publishTime: new Date().toISOString(),
    },
    subscription: "projects/mailapp-tests/subscriptions/gmail-push",
  });
}

function webhookRequest(
  body: string,
  token?: string,
  headers: Record<string, string> = {},
): Request {
  return new Request(config.audience, {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
}

function webhookDependencies(
  overrides: {
    config?: GooglePushConfiguration | null;
    claimReplay?: (key: string) => Promise<boolean>;
    consumeLimit?: () => Promise<{ allowed: boolean }>;
  } = {},
) {
  const scheduled: string[] = [];
  return {
    scheduled,
    dependencies: {
      config: overrides.config === undefined ? config : overrides.config,
      db: database.db,
      now,
      keyResolver,
      consumeLimit: overrides.consumeLimit ?? (() => Promise.resolve({ allowed: true })),
      claimReplay: overrides.claimReplay ?? (() => Promise.resolve(true)),
      scheduleSync: (accountId: string) => {
        scheduled.push(accountId);
      },
    },
  };
}

describe("Gmail Pub/Sub webhook", () => {
  it("accepts a valid OIDC token and schedules a targeted sync", async () => {
    const account = await seedGmailWatch("webhook-ok@example.com");
    const token = await signToken();
    const { dependencies, scheduled } = webhookDependencies();

    const response = await handleGoogleWebhook(
      webhookRequest(
        pushEnvelope({ emailAddress: "webhook-ok@example.com", historyId: "200" }),
        token,
      ),
      dependencies,
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      ok: true,
      accepted: 1,
      rejected: 0,
      duplicates: 0,
    });
    expect(scheduled).toEqual([account.id]);
  });

  it("accepts the legacy accounts.google.com issuer", async () => {
    await seedGmailWatch("legacy-issuer@example.com");
    const token = await signToken({ issuer: "accounts.google.com" });
    const { dependencies, scheduled } = webhookDependencies();

    const response = await handleGoogleWebhook(
      webhookRequest(
        pushEnvelope({ emailAddress: "legacy-issuer@example.com", historyId: "201" }),
        token,
      ),
      dependencies,
    );

    expect(response.status).toBe(202);
    expect(scheduled).toHaveLength(1);
  });

  it("rejects wrong audience, issuer, service account and signature", async () => {
    await seedGmailWatch("wrong-claims@example.com");
    const body = pushEnvelope({
      emailAddress: "wrong-claims@example.com",
      historyId: "202",
    });

    const cases = [
      await signToken({ audience: "https://evil.example.com/api/webhooks/google" }),
      await signToken({ issuer: "https://issuer.example.com" }),
      await signToken({ email: "other@mailapp-tests.iam.gserviceaccount.com" }),
      await signToken({ emailVerified: false }),
    ];

    for (const token of cases) {
      const { dependencies, scheduled } = webhookDependencies();
      const response = await handleGoogleWebhook(webhookRequest(body, token), dependencies);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("");
      expect(scheduled).toHaveLength(0);
    }

    const { dependencies, scheduled } = webhookDependencies();
    const unsigned = await handleGoogleWebhook(webhookRequest(body), dependencies);
    expect(unsigned.status).toBe(401);
    expect(scheduled).toHaveLength(0);
  });

  it("rejects a valid-looking token signed by a different key", async () => {
    await seedGmailWatch("wrong-key@example.com");
    const { privateKey: foreignKey } = await generateKeyPair("RS256", {
      extractable: true,
    });
    const token = await new SignJWT({
      email: SERVICE_ACCOUNT,
      email_verified: true,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer("https://accounts.google.com")
      .setAudience(config.audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(foreignKey);

    const { dependencies, scheduled } = webhookDependencies();
    const response = await handleGoogleWebhook(
      webhookRequest(
        pushEnvelope({ emailAddress: "wrong-key@example.com", historyId: "203" }),
        token,
      ),
      dependencies,
    );

    expect(response.status).toBe(401);
    expect(scheduled).toHaveLength(0);
  });

  it("fails closed when configuration is missing and when the limiter is down", async () => {
    const token = await signToken();
    const body = pushEnvelope({ emailAddress: "config@example.com", historyId: "204" });

    const missing = await handleGoogleWebhook(webhookRequest(body, token), {
      config: null,
    });
    expect(missing.status).toBe(503);

    const outage = webhookDependencies({
      consumeLimit: () => Promise.reject(new Error("limiter unavailable")),
    });
    const response = await handleGoogleWebhook(webhookRequest(body, token), outage.dependencies);
    expect(response.status).toBe(503);
  });

  it("rate-limits callers before touching the body", async () => {
    const token = await signToken();
    const { dependencies } = webhookDependencies({
      consumeLimit: () => Promise.resolve({ allowed: false }),
    });

    const response = await handleGoogleWebhook(
      webhookRequest(
        pushEnvelope({ emailAddress: "limited@example.com", historyId: "205" }),
        token,
      ),
      dependencies,
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
  });

  it("rejects malformed envelopes and oversized bodies", async () => {
    const token = await signToken();
    const { dependencies } = webhookDependencies();

    for (const body of [
      "not json",
      "{}",
      JSON.stringify({ message: { data: "not-base64!!" } }),
      JSON.stringify({
        message: { data: Buffer.from(JSON.stringify({ emailAddress: "bad" })).toString("base64") },
      }),
    ]) {
      const response = await handleGoogleWebhook(webhookRequest(body, token), dependencies);
      expect(response.status).toBe(400);
    }

    const oversized = await handleGoogleWebhook(
      webhookRequest("x".repeat(512_001), token),
      dependencies,
    );
    expect(oversized.status).toBe(413);
  });

  it("acknowledges duplicates without scheduling another sync", async () => {
    const account = await seedGmailWatch("replay@example.com");
    const token = await signToken();
    const keys: string[] = [];
    const { dependencies, scheduled } = webhookDependencies({
      claimReplay: (key) => {
        keys.push(key);
        return Promise.resolve(false);
      },
    });

    const response = await handleGoogleWebhook(
      webhookRequest(pushEnvelope({ emailAddress: "replay@example.com", historyId: "206" }), token),
      dependencies,
    );

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(scheduled).toHaveLength(0);
    const stored = await getPushSubscription(account.id, database.db);
    expect(keys[0]).toBe(`webhook:google:${stored?.id ?? ""}:206`);
  });

  it("acknowledges notifications for unknown, expired or stale mailboxes", async () => {
    const token = await signToken();
    const { dependencies, scheduled } = webhookDependencies();

    const unknown = await handleGoogleWebhook(
      webhookRequest(
        pushEnvelope({ emailAddress: "unknown@example.com", historyId: "207" }),
        token,
      ),
      dependencies,
    );
    expect(unknown.status).toBe(202);
    expect(await unknown.json()).toMatchObject({ accepted: 0, rejected: 1 });

    await seedGmailWatch("expired@example.com", { expiresAt: new Date(now.getTime() - 1_000) });
    const expired = await handleGoogleWebhook(
      webhookRequest(
        pushEnvelope({ emailAddress: "expired@example.com", historyId: "208" }),
        token,
      ),
      dependencies,
    );
    expect(expired.status).toBe(202);
    expect(await expired.json()).toMatchObject({ accepted: 0, rejected: 1 });

    await seedGmailWatch("stale-topic@example.com", {
      resource: "projects/other/topics/gmail-push",
    });
    const stale = await handleGoogleWebhook(
      webhookRequest(
        pushEnvelope({ emailAddress: "stale-topic@example.com", historyId: "209" }),
        token,
      ),
      dependencies,
    );
    expect(stale.status).toBe(202);
    expect(await stale.json()).toMatchObject({ accepted: 0, rejected: 1 });
    expect(scheduled).toHaveLength(0);
  });

  it("parses only the documented Pub/Sub payload fields", () => {
    const valid = Buffer.from(
      JSON.stringify({ emailAddress: "Person@Example.com", historyId: "123", extra: "ignored" }),
    ).toString("base64");
    expect(parseGooglePubSubBody({ message: { data: valid } })).toEqual({
      emailAddress: "person@example.com",
      historyId: "123",
    });

    expect(parseGooglePubSubBody({ message: { data: "not-base64!!" } })).toBeNull();
    expect(parseGooglePubSubBody({ message: {} })).toBeNull();
    expect(
      parseGooglePubSubBody({
        message: { data: Buffer.from("[]").toString("base64") },
      }),
    ).toBeNull();
  });

  it("exposes a verifier that rejects a token for a different service account", async () => {
    const token = await signToken({ email: "other@mailapp-tests.iam.gserviceaccount.com" });
    expect(await verifyGooglePushToken(`Bearer ${token}`, config, keyResolver)).toBe(false);
    expect(await verifyGooglePushToken(`Bearer ${await signToken()}`, config, keyResolver)).toBe(
      true,
    );
  });
});
