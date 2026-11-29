import "server-only";

import { cookies } from "next/headers";
import { z } from "zod";

import { constantTimeEqual } from "@/lib/crypto/hash";
import { decryptString, encryptString } from "@/lib/crypto";
import { getServerEnv } from "@/lib/env";
import {
  buildAuthorizationUrl,
  codeChallengeS256,
  createCodeVerifier,
  createOAuthState,
  isOAuthProviderId,
  OAUTH_PROVIDER_IDS,
  OAUTH_PROVIDERS,
  parseOAuthProfile,
  parseTokenPayload,
  type OAuthProviderId,
  type OAuthProfile,
} from "@/lib/mail/oauth";

/**
 * Server side of the OAuth authorization-code + PKCE flow.
 *
 * The one-time state and PKCE verifier live in an encrypted, HttpOnly,
 * same-site=Lax cookie that expires after ten minutes. Nothing secret is
 * written to logs or returned to the browser.
 */
const OAUTH_STATE_COOKIE = "__Host-mailapp_oauth_state";
const OAUTH_STATE_TTL_SECONDS = 600;
const OAUTH_STATE_AAD = { table: "oauth_state", rowId: "cookie" } as const;

const stateCookieSchema = z.object({
  provider: z.enum(OAUTH_PROVIDER_IDS),
  state: z.string().min(20).max(200),
  verifier: z.string().min(20).max(200),
  redirectUri: z.url(),
  createdAt: z.number().int().nonnegative(),
});

export type OAuthFlowError =
  "not_configured" | "invalid_state" | "expired" | "token_exchange" | "profile";

export type BeginOAuthResult =
  { ok: true; url: string } | { ok: false; error: Extract<OAuthFlowError, "not_configured"> };

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
  scope: string | null;
  tokenType: string;
}

export type CompleteOAuthResult =
  { ok: true; profile: OAuthProfile; tokens: OAuthTokens } | { ok: false; error: OAuthFlowError };

interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

function getOAuthClient(provider: OAuthProviderId): OAuthClient | null {
  const env = getServerEnv();
  const clientId = provider === "gmail" ? env.GOOGLE_CLIENT_ID : env.MICROSOFT_CLIENT_ID;
  const clientSecret =
    provider === "gmail" ? env.GOOGLE_CLIENT_SECRET : env.MICROSOFT_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function isOAuthConfigured(provider: string): boolean {
  return isOAuthProviderId(provider) && getOAuthClient(provider) !== null;
}

/** Settings URL carrying a non-secret status code for the account page. */
export function accountsSettingsUrl(params: Record<string, string> = {}): URL {
  const url = new URL("/settings/accounts", getServerEnv().APP_URL);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url;
}

function redirectUriFor(provider: OAuthProviderId): string {
  return new URL(`/api/accounts/oauth/${provider}/callback`, getServerEnv().APP_URL).toString();
}

async function setOAuthStateCookie(payload: z.infer<typeof stateCookieSchema>): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(OAUTH_STATE_COOKIE, encryptString(JSON.stringify(payload), OAUTH_STATE_AAD), {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: OAUTH_STATE_TTL_SECONDS,
    priority: "high",
  });
}

async function readOAuthStateCookie(): Promise<z.infer<typeof stateCookieSchema> | null> {
  const cookieStore = await cookies();
  const value = cookieStore.get(OAUTH_STATE_COOKIE)?.value;
  if (!value) return null;
  try {
    const parsed = stateCookieSchema.safeParse(JSON.parse(decryptString(value, OAUTH_STATE_AAD)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function clearOAuthStateCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(OAUTH_STATE_COOKIE, "", {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}

/** Creates state + PKCE, stores the cookie and returns the provider URL. */
export async function beginOAuthAuthorization(
  provider: OAuthProviderId,
): Promise<BeginOAuthResult> {
  const client = getOAuthClient(provider);
  if (!client) return { ok: false, error: "not_configured" };

  const state = createOAuthState();
  const verifier = createCodeVerifier();
  const redirectUri = redirectUriFor(provider);
  await setOAuthStateCookie({
    provider,
    state,
    verifier,
    redirectUri,
    createdAt: Date.now(),
  });

  return {
    ok: true,
    url: buildAuthorizationUrl({
      provider,
      clientId: client.clientId,
      redirectUri,
      state,
      challenge: codeChallengeS256(verifier),
    }),
  };
}

async function exchangeCode(
  provider: OAuthProviderId,
  client: OAuthClient,
  code: string,
  redirectUri: string,
  verifier: string,
): Promise<OAuthTokens | null> {
  const definition = OAUTH_PROVIDERS[provider];
  const response = await fetch(definition.tokenEndpoint, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code_verifier: verifier,
    }),
    cache: "no-store",
  });
  if (!response.ok) return null;

  try {
    const parsed = parseTokenPayload(await response.json());
    return {
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken,
      expiresAt:
        parsed.expiresInSeconds === null
          ? null
          : new Date(Date.now() + parsed.expiresInSeconds * 1000).toISOString(),
      scope: parsed.scope,
      tokenType: "Bearer",
    };
  } catch {
    return null;
  }
}

async function fetchProfile(
  provider: OAuthProviderId,
  accessToken: string,
): Promise<OAuthProfile | null> {
  const response = await fetch(OAUTH_PROVIDERS[provider].userInfoEndpoint, {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    cache: "no-store",
  });
  if (!response.ok) return null;
  return parseOAuthProfile(provider, await response.json().catch(() => null));
}

/**
 * Validates the callback state against the single-use cookie, exchanges the
 * code and fetches the mailbox address. The cookie is cleared before the
 * network calls so a replay of the same callback cannot succeed.
 */
export async function completeOAuthAuthorization(
  provider: OAuthProviderId,
  code: string,
  state: string,
): Promise<CompleteOAuthResult> {
  const stored = await readOAuthStateCookie();
  await clearOAuthStateCookie();

  if (!stored || stored.provider !== provider) return { ok: false, error: "invalid_state" };
  if (!constantTimeEqual(stored.state, state)) return { ok: false, error: "invalid_state" };
  if (Date.now() - stored.createdAt > OAUTH_STATE_TTL_SECONDS * 1000) {
    return { ok: false, error: "expired" };
  }

  const client = getOAuthClient(provider);
  if (!client) return { ok: false, error: "not_configured" };

  const tokens = await exchangeCode(provider, client, code, stored.redirectUri, stored.verifier);
  if (!tokens) return { ok: false, error: "token_exchange" };

  const profile = await fetchProfile(provider, tokens.accessToken);
  if (!profile) return { ok: false, error: "profile" };

  return { ok: true, profile, tokens };
}
