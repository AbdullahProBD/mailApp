import "server-only";

import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { after, NextResponse } from "next/server";
import { z } from "zod";

import type { DbExecutor } from "@/lib/db/client";
import { getRequestContext } from "@/lib/security/request-context";
import { findPushSubscriptionByExternalId } from "@/server/repositories/mail-push.repository";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";
import { syncMailAccount } from "@/server/services/mail-sync/sync.service";
import { getGooglePushConfiguration, type GooglePushConfiguration } from "./google-push-config";

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"] as const;
const GOOGLE_JWKS_URL = new URL("https://www.googleapis.com/oauth2/v3/certs");
const MAX_TOKEN_CHARS = 8_192;
const MAX_BODY_CHARS = 512_000;
const MAX_ENCODED_DATA_CHARS = 64_000;
const MAX_NOTIFICATION_BYTES = 16_384;
const IP_LIMIT = 120;
const IP_WINDOW_SECONDS = 60;
const REPLAY_WINDOW_SECONDS = 15;

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

const claimsSchema = z.object({
  email: z.email().max(320),
  email_verified: z.boolean().optional(),
});

const envelopeSchema = z.object({
  message: z.object({
    data: z.string().min(1).max(MAX_ENCODED_DATA_CHARS),
  }),
});

const notificationSchema = z.object({
  emailAddress: z.email().max(320),
  historyId: z.union([
    z.string().min(1).max(20),
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ]),
});

export interface GooglePubSubNotification {
  /** Normalized address used only as the stored subscription lookup key. */
  emailAddress: string;
  historyId: string;
}

export interface GoogleWebhookDependencies {
  /** Test seam; production derives the configuration from validated env. */
  config?: GooglePushConfiguration | null;
  db?: DbExecutor;
  now?: Date;
  /** Test seam; production uses Google's JWKS. Verification stays in this module. */
  keyResolver?: JWTVerifyGetKey;
  consumeLimit?: (input: {
    key: string;
    limit: number;
    windowSeconds: number;
  }) => Promise<{ allowed: boolean }>;
  claimReplay?: (key: string) => Promise<boolean>;
  /** Test seam; production schedules the sync with Next's after(). */
  scheduleSync?: (accountId: string) => void;
}

let remoteKeys: ReturnType<typeof createRemoteJWKSet> | null = null;

function defaultKeyResolver(): JWTVerifyGetKey {
  remoteKeys ??= createRemoteJWKSet(GOOGLE_JWKS_URL, {
    timeoutDuration: 5_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  });
  return remoteKeys;
}

function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer[ \t]+([A-Za-z0-9._-]+)$/iu.exec(header.trim());
  const token = match?.[1];
  if (!token || token.length > MAX_TOKEN_CHARS) return null;
  return token;
}

/**
 * Verifies the OIDC bearer token Google attaches to Pub/Sub push deliveries.
 *
 * Signature, issuer, audience and the signing service account must all match.
 * Configuration and tokens are never logged. A false result is deliberately
 * indistinguishable between an expired token, a foreign issuer and a missing
 * key so callers cannot probe deployment details.
 */
export async function verifyGooglePushToken(
  authorization: string | null,
  config: GooglePushConfiguration,
  keyResolver: JWTVerifyGetKey = defaultKeyResolver(),
): Promise<boolean> {
  const token = bearerToken(authorization);
  if (!token) return false;

  try {
    const { payload } = await jwtVerify(token, keyResolver, {
      issuer: [...GOOGLE_ISSUERS],
      audience: config.audience,
      algorithms: ["RS256"],
      clockTolerance: 5,
    });
    const claims = claimsSchema.safeParse(payload);
    if (!claims.success) return false;
    if (claims.data.email_verified === false) return false;
    return claims.data.email.toLowerCase() === config.serviceAccount.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Parses a Pub/Sub push envelope and its base64 message payload.
 *
 * The envelope is untrusted. Only emailAddress and historyId are retained; the
 * address is a lookup key, never proof of account identity.
 */
export function parseGooglePubSubBody(input: unknown): GooglePubSubNotification | null {
  const envelope = envelopeSchema.safeParse(input);
  if (!envelope.success) return null;

  const encoded = envelope.data.message.data;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/u.test(encoded)) return null;

  let decoded: Buffer;
  try {
    decoded = Buffer.from(encoded, "base64");
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.length > MAX_NOTIFICATION_BYTES) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(decoded.toString("utf8"));
  } catch {
    return null;
  }

  const parsed = notificationSchema.safeParse(payload);
  if (!parsed.success) return null;
  const historyId = String(parsed.data.historyId);
  if (!/^\d{1,20}$/u.test(historyId)) return null;

  return {
    emailAddress: parsed.data.emailAddress.toLowerCase(),
    historyId,
  };
}

async function defaultConsumeLimit(input: {
  key: string;
  limit: number;
  windowSeconds: number;
}): Promise<{ allowed: boolean }> {
  return consumeDistributedRateLimit(input);
}

async function defaultClaimReplay(key: string): Promise<boolean> {
  const result = await consumeDistributedRateLimit({
    key,
    limit: 1,
    windowSeconds: REPLAY_WINDOW_SECONDS,
  });
  return result.allowed;
}

function defaultScheduleSync(accountId: string): void {
  after(() => Promise.allSettled([syncMailAccount(accountId, { limit: 100 })]));
}

/**
 * Handles POST /api/webhooks/google.
 *
 * Order matters: configuration and limiter checks run first, the OIDC token is
 * verified before the body is read, and the stored subscription row decides
 * whether a notification belongs to an account. Duplicates are acknowledged.
 */
export async function handleGoogleWebhook(
  request: Request,
  dependencies: GoogleWebhookDependencies = {},
): Promise<NextResponse> {
  const config =
    dependencies.config === undefined ? getGooglePushConfiguration() : dependencies.config;
  if (!config) {
    // Missing configuration fails closed: unsigned notifications are never
    // parsed, and Pub/Sub retries once the deployment is configured.
    return new NextResponse(null, { status: 503, headers: HEADERS });
  }

  const { ipHash } = getRequestContext(request.headers);
  let limit: { allowed: boolean };
  try {
    limit = await (dependencies.consumeLimit ?? defaultConsumeLimit)({
      key: `webhook:google:ip:${ipHash}`,
      limit: IP_LIMIT,
      windowSeconds: IP_WINDOW_SECONDS,
    });
  } catch {
    // A webhook that cannot prove it is rate-limited is not acknowledged.
    return new NextResponse(null, { status: 503, headers: HEADERS });
  }
  if (!limit.allowed) {
    return NextResponse.json(
      { ok: false },
      { status: 429, headers: { ...HEADERS, "retry-after": String(IP_WINDOW_SECONDS) } },
    );
  }

  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_CHARS) {
    return NextResponse.json({ ok: false }, { status: 413, headers: HEADERS });
  }

  const authorized = await verifyGooglePushToken(
    request.headers.get("authorization"),
    config,
    dependencies.keyResolver ?? defaultKeyResolver(),
  );
  if (!authorized) {
    return new NextResponse(null, { status: 401, headers: HEADERS });
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return NextResponse.json({ ok: false }, { status: 400, headers: HEADERS });
  }
  if (text.length > MAX_BODY_CHARS) {
    return NextResponse.json({ ok: false }, { status: 413, headers: HEADERS });
  }

  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400, headers: HEADERS });
  }

  const notification = parseGooglePubSubBody(input);
  if (!notification) {
    return NextResponse.json({ ok: false }, { status: 400, headers: HEADERS });
  }

  const now = dependencies.now ?? new Date();
  let subscription;
  try {
    subscription = await findPushSubscriptionByExternalId(
      "gmail",
      notification.emailAddress,
      dependencies.db,
    );
  } catch {
    return new NextResponse(null, { status: 503, headers: HEADERS });
  }

  if (
    !subscription ||
    subscription.provider !== "gmail" ||
    subscription.status !== "active" ||
    subscription.expiresAt.getTime() <= now.getTime() ||
    subscription.resource !== config.topic
  ) {
    // Unknown or stale mailboxes are acknowledged so Pub/Sub does not retry a
    // notification that can never match a live watch.
    return NextResponse.json(
      { ok: true, accepted: 0, rejected: 1, duplicates: 0 },
      { status: 202, headers: HEADERS },
    );
  }

  let accepted: boolean;
  try {
    accepted = await (dependencies.claimReplay ?? defaultClaimReplay)(
      `webhook:google:${subscription.id}:${notification.historyId}`,
    );
  } catch {
    return new NextResponse(null, { status: 503, headers: HEADERS });
  }
  if (!accepted) {
    return NextResponse.json(
      { ok: true, accepted: 1, rejected: 0, duplicates: 1 },
      { status: 202, headers: HEADERS },
    );
  }

  try {
    (dependencies.scheduleSync ?? defaultScheduleSync)(subscription.accountId);
  } catch {
    // The notification is still acknowledged; the scheduled sync catches up if
    // background work cannot be scheduled in this runtime.
  }

  return NextResponse.json(
    { ok: true, accepted: 1, rejected: 0, duplicates: 0 },
    { status: 202, headers: HEADERS },
  );
}
