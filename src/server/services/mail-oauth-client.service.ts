import "server-only";

import { getServerEnv } from "@/lib/env";
import type { OAuthProviderId } from "@/lib/mail/oauth";

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

/** Reads the deployment's OAuth client for one provider; null when absent. */
export function getOAuthClient(provider: OAuthProviderId): OAuthClient | null {
  const env = getServerEnv();
  const clientId = provider === "gmail" ? env.GOOGLE_CLIENT_ID : env.MICROSOFT_CLIENT_ID;
  const clientSecret =
    provider === "gmail" ? env.GOOGLE_CLIENT_SECRET : env.MICROSOFT_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}
