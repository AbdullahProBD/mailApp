import "server-only";

import { z } from "zod";

import type { DbExecutor } from "@/lib/db/client";
import { OAUTH_PROVIDERS, parseTokenPayload, type OAuthProviderId } from "@/lib/mail/oauth";
import { SyncProviderError } from "@/lib/mail/sync";
import {
  getMailAccountCredentials,
  storeRefreshedOAuthTokens,
} from "@/server/repositories/mail-accounts.repository";
import { getOAuthClient, type OAuthClient } from "./mail-oauth-client.service";

const tokenBagSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).nullish(),
  expiresAt: z.string().nullish(),
  scope: z.string().nullish(),
  tokenType: z.string().nullish(),
});

const errorPayloadSchema = z.object({ error: z.string() });

/** Refresh a little early so a token cannot expire mid-request. */
export const TOKEN_EXPIRY_SKEW_MS = 60_000;

export interface FreshAccessTokenOptions {
  now?: Date;
  db?: DbExecutor;
  fetchImpl?: typeof fetch;
  /** Test seam; production reads the deployment's OAuth client. */
  client?: OAuthClient;
}

function reauthenticate(provider: OAuthProviderId): SyncProviderError {
  const label = OAUTH_PROVIDERS[provider].label;
  return new SyncProviderError(`${label} needs you to reconnect this account.`, "auth");
}

/**
 * Returns a usable access token, rotating and persisting it when expired.
 *
 * Refresh tokens are encrypted with the same account-bound key as the original
 * tokens. A revoked or expired refresh token is reported as an authentication
 * failure so the account becomes `needs_reauth`; transient token-endpoint
 * failures stay retryable.
 */
export async function getFreshOAuthAccessToken(
  accountId: string,
  provider: OAuthProviderId,
  options: FreshAccessTokenOptions = {},
): Promise<string> {
  const { oauthTokens } = await getMailAccountCredentials(accountId, options.db);
  const parsed = tokenBagSchema.safeParse(oauthTokens);
  if (!parsed.success) throw reauthenticate(provider);
  const tokens = parsed.data;

  const now = options.now ?? new Date();
  const expiresAt = tokens.expiresAt ? new Date(tokens.expiresAt) : null;
  const stillValid =
    expiresAt === null || Number.isNaN(expiresAt.getTime())
      ? true
      : expiresAt.getTime() - now.getTime() > TOKEN_EXPIRY_SKEW_MS;
  if (stillValid) return tokens.accessToken;

  if (!tokens.refreshToken) throw reauthenticate(provider);
  const client = options.client ?? getOAuthClient(provider);
  if (!client) {
    throw new SyncProviderError("OAuth is not configured on this deployment.", "unknown");
  }

  // Omitting scope keeps the original consent; providers reject an incomplete
  // or widened scope set on refresh.
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: tokens.refreshToken,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  });

  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(OAUTH_PROVIDERS[provider].tokenEndpoint, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("The sign-in service took too long to respond.", "timeout");
    }
    throw new SyncProviderError(
      "Could not reach the sign-in service. Try again shortly.",
      "network",
    );
  }

  if (!response.ok) {
    const payload = errorPayloadSchema.safeParse(await response.json().catch(() => null));
    const errorCode = payload.success ? payload.data.error : null;
    const denied = response.status === 400 || response.status === 401 || response.status === 403;
    if (denied || errorCode === "invalid_grant") throw reauthenticate(provider);
    if (response.status === 429 || response.status >= 500) {
      throw new SyncProviderError(
        "The sign-in service is temporarily unavailable. Try again shortly.",
        "network",
      );
    }
    throw new SyncProviderError("Could not renew this account's sign-in.", "unknown");
  }

  let renewed;
  try {
    renewed = parseTokenPayload(await response.json());
  } catch {
    throw new SyncProviderError("The sign-in service returned an invalid response.", "unknown");
  }

  const stored = {
    accessToken: renewed.accessToken,
    refreshToken: renewed.refreshToken ?? tokens.refreshToken,
    expiresAt:
      renewed.expiresInSeconds === null
        ? tokens.expiresAt
        : new Date(now.getTime() + renewed.expiresInSeconds * 1000).toISOString(),
    scope: renewed.scope ?? tokens.scope,
    tokenType: "Bearer",
  };
  await storeRefreshedOAuthTokens(accountId, { ...stored }, options.db);
  return stored.accessToken;
}
