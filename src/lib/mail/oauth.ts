import { createHash, randomBytes } from "node:crypto";

import { z } from "zod";

/**
 * OAuth provider definitions and PKCE helpers.
 *
 * Pure functions only: no cookies, network or environment access, so they can
 * be unit-tested without a server runtime. Tokens themselves are never handled
 * here.
 */
export const OAUTH_PROVIDER_IDS = ["gmail", "microsoft"] as const;
export type OAuthProviderId = (typeof OAUTH_PROVIDER_IDS)[number];

export function isOAuthProviderId(value: string): value is OAuthProviderId {
  return (OAUTH_PROVIDER_IDS as readonly string[]).includes(value);
}

export interface OAuthProviderDefinition {
  id: OAuthProviderId;
  label: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userInfoEndpoint: string;
  /** Least-privilege scopes: read/change mail, send, and identify the account. */
  scopes: readonly string[];
  /** Extra authorization parameters required by the provider. */
  authorizationParams: Readonly<Record<string, string>>;
}

export const OAUTH_PROVIDERS: Readonly<Record<OAuthProviderId, OAuthProviderDefinition>> = {
  gmail: {
    id: "gmail",
    label: "Google",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    userInfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
    scopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/gmail.send",
    ],
    // `offline` plus `consent` guarantees a refresh token on first consent.
    authorizationParams: { access_type: "offline", prompt: "consent" },
  },
  microsoft: {
    id: "microsoft",
    label: "Microsoft",
    authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    userInfoEndpoint: "https://graph.microsoft.com/v1.0/me",
    scopes: [
      "offline_access",
      "openid",
      "email",
      "profile",
      "https://graph.microsoft.com/Mail.ReadWrite",
      "https://graph.microsoft.com/Mail.Send",
    ],
    authorizationParams: { response_mode: "query" },
  },
};

export function createCodeVerifier(): string {
  return randomBytes(48).toString("base64url");
}

export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function createOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

export interface AuthorizationUrlInput {
  provider: OAuthProviderId;
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
}

export function buildAuthorizationUrl(input: AuthorizationUrlInput): string {
  const provider = OAUTH_PROVIDERS[input.provider];
  const url = new URL(provider.authorizationEndpoint);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", provider.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [key, value] of Object.entries(provider.authorizationParams)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

const tokenPayloadSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().int().positive().optional(),
  token_type: z.string().optional(),
  scope: z.string().optional(),
});

export interface OAuthTokenPayload {
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number | null;
  scope: string | null;
}

/** Validates a token endpoint response without retaining unknown fields. */
export function parseTokenPayload(input: unknown): OAuthTokenPayload {
  const parsed = tokenPayloadSchema.parse(input);
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token ?? null,
    expiresInSeconds: parsed.expires_in ?? null,
    scope: parsed.scope ?? null,
  };
}

const profileSchema = z.object({
  email: z.string().nullish(),
  mail: z.string().nullish(),
  userPrincipalName: z.string().nullish(),
  name: z.string().nullish(),
  displayName: z.string().nullish(),
});

export interface OAuthProfile {
  email: string;
  name: string;
}

/**
 * Extracts the mailbox address and display name from Gmail's userinfo response
 * or Microsoft Graph's `/me` response. Returns null when no usable address is
 * present, so the caller can fail closed.
 */
export function parseOAuthProfile(provider: OAuthProviderId, input: unknown): OAuthProfile | null {
  const parsed = profileSchema.safeParse(input);
  if (!parsed.success) return null;

  const email =
    provider === "gmail"
      ? parsed.data.email
      : (parsed.data.mail ?? parsed.data.userPrincipalName ?? parsed.data.email);
  if (!email || !z.email().safeParse(email).success) return null;

  const fallbackName = email.split("@")[0] ?? email;
  const name = parsed.data.name?.trim() || parsed.data.displayName?.trim() || fallbackName;
  return { email, name: name.slice(0, 120) };
}
