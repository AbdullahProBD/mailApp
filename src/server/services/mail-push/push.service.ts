import "server-only";

import { z } from "zod";

import { getServerEnv } from "@/lib/env";
import { hmacSha256Hex } from "@/lib/crypto/hash";
import { generateToken } from "@/lib/crypto/tokens";
import { SyncProviderError } from "@/lib/mail/sync";
import type { DbExecutor } from "@/lib/db/client";
import {
  listMailAccounts,
  setMailAccountStatus,
  type MailAccount,
} from "@/server/repositories/mail-accounts.repository";
import {
  deletePushSubscription,
  listPushSubscriptions,
  markPushSubscriptionFailure,
  upsertPushSubscription,
  type PushSubscription,
} from "@/server/repositories/mail-push.repository";
import { getFreshOAuthAccessToken } from "@/server/services/mail-oauth-tokens.service";
import { gmailPushExternalId, registerGmailWatch } from "./gmail-watch.service";
import { getGooglePushTopic } from "./google-push-config";

const GRAPH_API = "https://graph.microsoft.com/v1.0";
const GRAPH_RESOURCE = "me/messages";
const GRAPH_RENEW_BEFORE_MS = 24 * 60 * 60_000;
const GRAPH_SUBSCRIPTION_LIFETIME_MS = 2 * 24 * 60 * 60_000;
const GMAIL_RENEW_BEFORE_MS = 48 * 60 * 60_000;
const ERROR_RETRY_MS = 15 * 60_000;
const DUPLICATE_RETRY_MS = 3 * 24 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_LIMIT = 3;
const DEFAULT_MAX_DURATION_MS = 8_000;

const subscriptionSchema = z.object({
  id: z.string().min(1).max(300),
  resource: z.string().max(1000).optional(),
  expirationDateTime: z.string().min(1).max(100),
});

type GraphSubscription = z.infer<typeof subscriptionSchema>;

type PushAccount = MailAccount & { providerType: "gmail" | "microsoft" };

class PushProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PushProviderError";
  }
}

export interface PushMaintenanceSummary {
  considered: number;
  created: number;
  renewed: number;
  failed: number;
  skipped: number;
  durationMs: number;
}

export interface RunPushMaintenanceOptions {
  now?: Date;
  db?: DbExecutor;
  fetchImpl?: typeof fetch;
  limit?: number;
  maxDurationMs?: number;
  /** Test seam; production derives the public webhook URL from APP_URL. */
  notificationUrl?: string;
}

function isPushAccount(account: MailAccount): account is PushAccount {
  return account.providerType === "gmail" || account.providerType === "microsoft";
}

function graphError(status: number): PushProviderError {
  if (status === 401 || status === 403) {
    return new PushProviderError("Microsoft rejected the push subscription.", status);
  }
  if (status === 429) {
    return new PushProviderError(
      "Microsoft is limiting push subscriptions. Try again shortly.",
      429,
    );
  }
  return new PushProviderError("Microsoft could not update the push subscription.", status);
}

async function graphRequest<T>(
  path: string,
  init: { method: "POST" | "PATCH"; body: Record<string, unknown> },
  schema: z.ZodType<T>,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`${GRAPH_API}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(init.body),
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new PushProviderError("Microsoft took too long to answer.");
    }
    throw new PushProviderError("Could not reach Microsoft. Try again shortly.");
  }

  if (!response.ok) throw graphError(response.status);
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new PushProviderError("Microsoft returned an unexpected subscription response.");
  }
  return parsed.data;
}

function subscriptionExpiry(subscription: GraphSubscription, now: Date): Date {
  const parsed = new Date(subscription.expirationDateTime);
  const minimum = now.getTime() + 60 * 60_000;
  const maximum = now.getTime() + 7 * 24 * 60 * 60_000;
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() < minimum || parsed.getTime() > maximum) {
    throw new PushProviderError("Microsoft returned an invalid subscription expiry.");
  }
  return parsed;
}

function notificationUrlFromEnv(): string | null {
  try {
    const url = new URL("/api/webhooks/microsoft", getServerEnv().APP_URL);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

async function createSubscription(
  accessToken: string,
  notificationUrl: string,
  now: Date,
  fetchImpl: typeof fetch,
): Promise<{ subscription: GraphSubscription; clientState: string }> {
  const clientState = generateToken(32);
  const subscription = await graphRequest(
    "/subscriptions",
    {
      method: "POST",
      body: {
        changeType: "created,updated,deleted",
        notificationUrl,
        resource: GRAPH_RESOURCE,
        expirationDateTime: new Date(now.getTime() + GRAPH_SUBSCRIPTION_LIFETIME_MS).toISOString(),
        clientState,
        latestSupportedTlsVersion: "v1_2",
      },
    },
    subscriptionSchema,
    accessToken,
    fetchImpl,
  );
  return { subscription, clientState };
}

async function renewSubscription(
  externalId: string,
  accessToken: string,
  now: Date,
  fetchImpl: typeof fetch,
): Promise<GraphSubscription> {
  return graphRequest(
    `/subscriptions/${encodeURIComponent(externalId)}`,
    {
      method: "PATCH",
      body: {
        expirationDateTime: new Date(now.getTime() + GRAPH_SUBSCRIPTION_LIFETIME_MS).toISOString(),
      },
    },
    subscriptionSchema,
    accessToken,
    fetchImpl,
  );
}

function failureMessage(error: unknown): string {
  if (error instanceof PushProviderError) return error.message;
  if (error instanceof SyncProviderError) return error.message;
  return "Push updates could not be renewed. Try again shortly.";
}

function failureDelay(error: unknown): number {
  if (error instanceof PushProviderError && error.status === 409) {
    // A subscription already exists outside our database. It expires on its
    // own within three days, so retrying sooner would only repeat the conflict.
    return DUPLICATE_RETRY_MS;
  }
  return ERROR_RETRY_MS;
}

function accountIsDue(
  account: PushAccount,
  subscription: PushSubscription | undefined,
  gmailTopic: string | null,
  now: Date,
): boolean {
  if (!subscription || subscription.provider !== account.providerType) return true;
  if (subscription.status === "error") {
    // A recorded failure must retry once its backoff window has elapsed, even
    // when the previous watch still has several days left.
    return !subscription.nextAttemptAt || subscription.nextAttemptAt.getTime() <= now.getTime();
  }

  if (account.providerType === "gmail") {
    if (!gmailTopic) return false;
    return (
      subscription.expiresAt.getTime() <= now.getTime() + GMAIL_RENEW_BEFORE_MS ||
      subscription.resource !== gmailTopic ||
      subscription.externalId !== gmailPushExternalId(account.address)
    );
  }

  return subscription.expiresAt.getTime() <= now.getTime() + GRAPH_RENEW_BEFORE_MS;
}

async function maintainGmailWatch(
  account: PushAccount,
  accessToken: string,
  topic: string,
  existing: PushSubscription | undefined,
  now: Date,
  fetchImpl: typeof fetch,
  db: DbExecutor | undefined,
): Promise<"created" | "renewed"> {
  let expiresAt: Date;
  try {
    expiresAt = await registerGmailWatch(accessToken, topic, {
      now,
      fetchImpl,
    });
  } catch (error) {
    // Gmail keeps one watch per mailbox, so the registration call is also the
    // renewal. A 404 means our stored watch is stale; remove it and register
    // again exactly once before recording a failure.
    if (!existing || !(error instanceof SyncProviderError) || error.status !== 404) {
      throw error;
    }
    await deletePushSubscription(account.id, db);
    expiresAt = await registerGmailWatch(accessToken, topic, {
      now,
      fetchImpl,
    });
  }

  await upsertPushSubscription(
    {
      accountId: account.id,
      provider: "gmail",
      externalId: gmailPushExternalId(account.address),
      resource: topic,
      secretHash: null,
      expiresAt,
    },
    now,
    db,
  );
  return existing ? "renewed" : "created";
}

async function maintainMicrosoftSubscription(
  account: PushAccount,
  accessToken: string,
  notificationUrl: string,
  existing: PushSubscription | undefined,
  now: Date,
  fetchImpl: typeof fetch,
  db: DbExecutor | undefined,
): Promise<"created" | "renewed"> {
  if (existing && existing.expiresAt.getTime() > now.getTime()) {
    try {
      const renewedSubscription = await renewSubscription(
        existing.externalId,
        accessToken,
        now,
        fetchImpl,
      );
      await upsertPushSubscription(
        {
          accountId: account.id,
          provider: "microsoft",
          externalId: renewedSubscription.id,
          resource: renewedSubscription.resource ?? GRAPH_RESOURCE,
          secretHash: existing.secretHash,
          expiresAt: subscriptionExpiry(renewedSubscription, now),
        },
        now,
        db,
      );
      return "renewed";
    } catch (error) {
      // A subscription deleted on the provider side is recreated with a
      // fresh clientState; anything else is retried with backoff.
      if (!(error instanceof PushProviderError) || error.status !== 404) throw error;
      await deletePushSubscription(account.id, db);
    }
  }

  const createdSubscription = await createSubscription(
    accessToken,
    notificationUrl,
    now,
    fetchImpl,
  );
  await upsertPushSubscription(
    {
      accountId: account.id,
      provider: "microsoft",
      externalId: createdSubscription.subscription.id,
      resource: createdSubscription.subscription.resource ?? GRAPH_RESOURCE,
      secretHash: hmacSha256Hex(createdSubscription.clientState, getServerEnv().SESSION_PEPPER),
      expiresAt: subscriptionExpiry(createdSubscription.subscription, now),
    },
    now,
    db,
  );
  return "created";
}

/**
 * Creates or renews provider push subscriptions for connected accounts.
 *
 * Microsoft Graph and Gmail share one per-tick budget so push maintenance can
 * never starve mail sync. Only accounts with stored OAuth tokens are
 * considered, and a provider is skipped when its webhook configuration is
 * absent. The Gmail watch is optional; polling-only installations keep working.
 */
export async function runPushMaintenance(
  options: RunPushMaintenanceOptions = {},
): Promise<PushMaintenanceSummary> {
  const now = options.now ?? new Date();
  const db = options.db;
  const fetchImpl = options.fetchImpl ?? fetch;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  const notificationUrl = options.notificationUrl ?? notificationUrlFromEnv();
  const gmailTopic = getGooglePushTopic();
  const microsoftEnabled = Boolean(notificationUrl?.startsWith("https://"));
  const startedAt = Date.now();

  if (!microsoftEnabled && !gmailTopic) {
    return {
      considered: 0,
      created: 0,
      renewed: 0,
      failed: 0,
      skipped: 0,
      durationMs: Date.now() - startedAt,
    };
  }

  const accounts = (await listMailAccounts(db)).filter(
    (account): account is PushAccount =>
      isPushAccount(account) &&
      account.hasOauthTokens &&
      account.status !== "needs_reauth" &&
      account.status !== "disconnected" &&
      (account.providerType === "gmail" ? gmailTopic !== null : microsoftEnabled),
  );
  const subscriptions = await listPushSubscriptions(db);
  const byAccount = new Map<string, PushSubscription>(
    subscriptions.map((subscription) => [subscription.accountId, subscription] as const),
  );
  const due = accounts.filter((account) =>
    accountIsDue(account, byAccount.get(account.id), gmailTopic, now),
  );

  let created = 0;
  let renewed = 0;
  let failed = 0;
  let attempted = 0;

  for (const account of due) {
    if (attempted >= limit) break;
    if (attempted > 0 && Date.now() - startedAt >= maxDurationMs) break;
    attempted += 1;

    const stored = byAccount.get(account.id);
    const existing = stored?.provider === account.providerType ? stored : undefined;
    try {
      const accessToken = await getFreshOAuthAccessToken(account.id, account.providerType, {
        now,
        ...(db ? { db } : {}),
        fetchImpl,
      });

      if (account.providerType === "gmail") {
        if (!gmailTopic) continue;
        const outcome = await maintainGmailWatch(
          account,
          accessToken,
          gmailTopic,
          existing,
          now,
          fetchImpl,
          db,
        );
        if (outcome === "renewed") renewed += 1;
        else created += 1;
      } else {
        if (!notificationUrl) continue;
        const outcome = await maintainMicrosoftSubscription(
          account,
          accessToken,
          notificationUrl,
          existing,
          now,
          fetchImpl,
          db,
        );
        if (outcome === "renewed") renewed += 1;
        else created += 1;
      }
    } catch (error) {
      failed += 1;
      if (
        (error instanceof SyncProviderError && error.code === "auth") ||
        (error instanceof PushProviderError && (error.status === 401 || error.status === 403))
      ) {
        await setMailAccountStatus(account.id, "needs_reauth", db).catch(() => undefined);
      }
      await markPushSubscriptionFailure(
        account.id,
        account.providerType,
        failureMessage(error),
        new Date(now.getTime() + failureDelay(error)),
        now,
        db,
      );
    }
  }

  return {
    considered: due.length,
    created,
    renewed,
    failed,
    skipped: due.length - attempted,
    durationMs: Date.now() - startedAt,
  };
}
