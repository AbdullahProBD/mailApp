import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";

import { isOAuthProviderId, OAUTH_PROVIDERS } from "@/lib/mail/oauth";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import {
  createMailAccount,
  findMailAccountByAddress,
  replaceMailAccountOAuthTokens,
} from "@/server/repositories/mail-accounts.repository";
import { getOwner } from "@/server/services/auth.service";
import {
  accountsSettingsUrl,
  completeOAuthAuthorization,
} from "@/server/services/mail-oauth.service";

/**
 * OAuth callback. State is validated against the single-use cookie before any
 * token is exchanged. Tokens are encrypted at rest and never returned to the
 * browser; the redirect carries only a status code.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  const { provider } = await params;
  if (!isOAuthProviderId(provider)) {
    return NextResponse.redirect(accountsSettingsUrl({ oauth: "unsupported" }));
  }

  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.redirect(new URL("/login", accountsSettingsUrl()));
  }

  const url = new URL(request.url);
  if (url.searchParams.get("error")) {
    return NextResponse.redirect(accountsSettingsUrl({ oauth: "denied" }));
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state || code.length > 4096 || state.length > 512) {
    return NextResponse.redirect(accountsSettingsUrl({ oauth: "invalid" }));
  }

  const completed = await completeOAuthAuthorization(provider, code, state);
  if (!completed.ok) {
    return NextResponse.redirect(accountsSettingsUrl({ oauth: completed.error }));
  }

  const tokens: Record<string, unknown> = {
    accessToken: completed.tokens.accessToken,
    refreshToken: completed.tokens.refreshToken,
    expiresAt: completed.tokens.expiresAt,
    scope: completed.tokens.scope,
    tokenType: completed.tokens.tokenType,
  };

  const existing = await findMailAccountByAddress(completed.profile.email);
  if (existing) {
    await replaceMailAccountOAuthTokens(existing.id, tokens);
    await appendAuditEntry({
      action: "mail.account.reconnected",
      actor: "owner",
      targetType: "mail_account",
      targetId: existing.id,
      metadata: { provider, label: OAUTH_PROVIDERS[provider].label },
    });
  } else {
    const created = await createMailAccount({
      providerType: provider,
      address: completed.profile.email,
      displayName: completed.profile.name,
      oauthTokens: tokens,
    });
    await appendAuditEntry({
      action: "mail.account.connected",
      actor: "owner",
      targetType: "mail_account",
      targetId: created.id,
      metadata: { provider, label: OAUTH_PROVIDERS[provider].label },
    });
  }

  revalidatePath("/settings/accounts");
  revalidatePath("/");
  return NextResponse.redirect(accountsSettingsUrl({ oauth: "connected" }));
}
