import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { isOAuthProviderId } from "@/lib/mail/oauth";
import { getOwner, isOwnerStepUpFresh } from "@/server/services/auth.service";
import { accountsSettingsUrl, beginOAuthAuthorization } from "@/server/services/mail-oauth.service";

/**
 * Starts the OAuth + PKCE flow. A fresh step-up is required because connecting
 * a mailbox can read and send mail as the owner.
 */
export async function GET(
  _request: NextRequest,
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
  if (!(await isOwnerStepUpFresh())) {
    return NextResponse.redirect(accountsSettingsUrl({ oauth: "step-up" }));
  }

  const started = await beginOAuthAuthorization(provider);
  if (!started.ok) {
    return NextResponse.redirect(accountsSettingsUrl({ oauth: "not-configured" }));
  }
  return NextResponse.redirect(started.url);
}
