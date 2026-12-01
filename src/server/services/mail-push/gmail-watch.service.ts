import "server-only";

import { z } from "zod";

import type { DbExecutor } from "@/lib/db/client";
import { SyncProviderError } from "@/lib/mail/sync";
import { getMailAccount } from "@/server/repositories/mail-accounts.repository";
import { getFreshOAuthAccessToken } from "@/server/services/mail-oauth-tokens.service";

const GMAIL_USERS_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const WATCH_REQUEST_TIMEOUT_MS = 20_000;
const STOP_REQUEST_TIMEOUT_MS = 10_000;
const MIN_WATCH_LIFETIME_MS = 60 * 60_000;
const MAX_WATCH_LIFETIME_MS = 8 * 24 * 60 * 60_000;
const MAX_EXTERNAL_ID_LENGTH = 320;

const watchResponseSchema = z.object({
  historyId: z.union([
    z.string().min(1).max(40),
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ]),
  expiration: z.union([
    z.string().min(1).max(20),
    z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  ]),
});

type GmailWatchResponse = z.infer<typeof watchResponseSchema>;

export interface GmailWatchOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
}

function gmailPushError(status: number): SyncProviderError {
  if (status === 401 || status === 403) {
    return new SyncProviderError(
      "Gmail rejected the push registration. Reconnect the account.",
      "auth",
      status,
    );
  }
  if (status === 404) {
    return new SyncProviderError("Gmail no longer recognizes this mailbox.", "unknown", 404);
  }
  if (status === 429) {
    return new SyncProviderError(
      "Gmail is limiting push registrations. Try again shortly.",
      "network",
      429,
    );
  }
  return new SyncProviderError(
    "Gmail could not register push notifications. Try again shortly.",
    "network",
    status,
  );
}

/** Stable provider-side key used to map a Pub/Sub notification back to a row. */
export function gmailPushExternalId(address: string): string {
  return address.trim().toLowerCase().slice(0, MAX_EXTERNAL_ID_LENGTH);
}

/**
 * Calls Gmail's users.watch. The same call creates and renews a watch; Gmail
 * keeps a single watch per mailbox and returns its new expiry and history id.
 */
export async function registerGmailWatch(
  accessToken: string,
  topicName: string,
  options: GmailWatchOptions = {},
): Promise<Date> {
  const now = options.now ?? new Date();
  const fetchImpl = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(`${GMAIL_USERS_API}/watch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ topicName }),
      cache: "no-store",
      signal: AbortSignal.timeout(WATCH_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Gmail took too long to register push updates.", "timeout");
    }
    throw new SyncProviderError("Could not reach Gmail. Try again shortly.", "network");
  }

  if (!response.ok) throw gmailPushError(response.status);

  const parsed = watchResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new SyncProviderError("Gmail returned an unexpected watch response.", "unknown");
  }

  return gmailWatchExpiry(parsed.data, now);
}

function gmailWatchExpiry(watch: GmailWatchResponse, now: Date): Date {
  const expiration = Number.parseInt(String(watch.expiration), 10);
  const minimum = now.getTime() + MIN_WATCH_LIFETIME_MS;
  const maximum = now.getTime() + MAX_WATCH_LIFETIME_MS;
  if (!Number.isFinite(expiration) || expiration < minimum || expiration > maximum) {
    throw new SyncProviderError("Gmail returned an invalid watch expiry.", "unknown");
  }
  return new Date(expiration);
}

/**
 * Best-effort users.stop for a Gmail account that is being removed.
 *
 * Every failure is swallowed: token refresh, network and Gmail errors must not
 * block or fail the owner's delete/disconnect action. The account is deleted
 * locally either way, and Pub/Sub deliveries cannot resolve a deleted row.
 */
export async function stopGmailWatchForAccount(
  accountId: string,
  options: GmailWatchOptions & { db?: DbExecutor } = {},
): Promise<void> {
  try {
    const account = await getMailAccount(accountId, options.db);
    if (!account || account.providerType !== "gmail" || !account.hasOauthTokens) return;

    const accessToken = await getFreshOAuthAccessToken(accountId, "gmail", {
      ...(options.now ? { now: options.now } : {}),
      ...(options.db ? { db: options.db } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

    await (options.fetchImpl ?? fetch)(`${GMAIL_USERS_API}/stop`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
    });
  } catch {
    // Deliberately silent: no token, address or provider text may be logged.
  }
}
