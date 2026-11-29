import { describe, expect, it } from "vitest";

import {
  buildAuthorizationUrl,
  codeChallengeS256,
  createCodeVerifier,
  createOAuthState,
  isOAuthProviderId,
  parseOAuthProfile,
  parseTokenPayload,
} from "@/lib/mail/oauth";

describe("OAuth PKCE helpers", () => {
  it("computes the RFC 7636 S256 challenge", () => {
    expect(codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("creates URL-safe verifiers and state with enough entropy", () => {
    const verifier = createCodeVerifier();
    const state = createOAuthState();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{64}$/u);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(createCodeVerifier()).not.toBe(verifier);
    expect(createOAuthState()).not.toBe(state);
  });

  it("recognizes only supported providers", () => {
    expect(isOAuthProviderId("gmail")).toBe(true);
    expect(isOAuthProviderId("microsoft")).toBe(true);
    expect(isOAuthProviderId("yahoo")).toBe(false);
    expect(isOAuthProviderId("constructor")).toBe(false);
  });
});

describe("authorization URL", () => {
  const base = {
    clientId: "client-id",
    redirectUri: "https://mail.example.test/api/accounts/oauth/gmail/callback",
    state: "state-value",
    challenge: "challenge-value",
  };

  it("requests offline access with least-privilege Gmail scopes", () => {
    const url = new URL(buildAuthorizationUrl({ ...base, provider: "gmail" }));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-value");
    expect(url.searchParams.get("state")).toBe("state-value");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    const scopes = url.searchParams.get("scope")?.split(" ") ?? [];
    expect(scopes).toContain("https://www.googleapis.com/auth/gmail.modify");
    expect(scopes).toContain("https://www.googleapis.com/auth/gmail.send");
    expect(scopes).not.toContain("https://mail.google.com/");
  });

  it("uses the common Microsoft tenant and Graph mail scopes", () => {
    const url = new URL(buildAuthorizationUrl({ ...base, provider: "microsoft" }));
    expect(url.origin + url.pathname).toBe(
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    );
    expect(url.searchParams.get("response_mode")).toBe("query");
    const scopes = url.searchParams.get("scope")?.split(" ") ?? [];
    expect(scopes).toContain("offline_access");
    expect(scopes).toContain("https://graph.microsoft.com/Mail.ReadWrite");
    expect(scopes).toContain("https://graph.microsoft.com/Mail.Send");
  });
});

describe("token payload parsing", () => {
  it("normalizes the token response and drops unknown fields", () => {
    expect(
      parseTokenPayload({
        access_token: "access",
        refresh_token: "refresh",
        expires_in: 3600,
        token_type: "Bearer",
        scope: "mail",
        id_token: "ignored",
      }),
    ).toEqual({
      accessToken: "access",
      refreshToken: "refresh",
      expiresInSeconds: 3600,
      scope: "mail",
    });
  });

  it("rejects a response without an access token", () => {
    expect(() => parseTokenPayload({ refresh_token: "refresh" })).toThrow();
    expect(() => parseTokenPayload(null)).toThrow();
  });
});

describe("profile parsing", () => {
  it("reads the Gmail userinfo address", () => {
    expect(parseOAuthProfile("gmail", { email: "ada@example.com", name: "Ada Lovelace" })).toEqual({
      email: "ada@example.com",
      name: "Ada Lovelace",
    });
  });

  it("reads Microsoft mail or userPrincipalName", () => {
    expect(
      parseOAuthProfile("microsoft", {
        mail: "grace@example.com",
        displayName: "Grace Hopper",
      }),
    ).toEqual({ email: "grace@example.com", name: "Grace Hopper" });
    expect(
      parseOAuthProfile("microsoft", {
        mail: null,
        userPrincipalName: "alan@example.com",
      }),
    ).toEqual({ email: "alan@example.com", name: "alan" });
  });

  it("fails closed without a valid address", () => {
    expect(parseOAuthProfile("gmail", { name: "No address" })).toBeNull();
    expect(parseOAuthProfile("microsoft", { mail: "not-an-address" })).toBeNull();
    expect(parseOAuthProfile("gmail", null)).toBeNull();
  });
});
