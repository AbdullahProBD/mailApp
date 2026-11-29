import "server-only";

import { constantTimeEqual } from "@/lib/crypto/hash";
import { getServerEnv } from "@/lib/env";

/**
 * Authorises a scheduler request.
 *
 * The secret is compared in constant time, and requests that a browser
 * demonstrably initiated are rejected even if they somehow carry the secret.
 * Schedulers and server-side HTTP clients do not send `Sec-Fetch-Site`, so a
 * missing header is allowed.
 */
export function isCronRequestAuthorized(headers: Headers): boolean {
  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "none") return false;

  const authorization = headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!authorization.startsWith(prefix)) return false;
  const presented = authorization.slice(prefix.length);
  if (presented.length === 0) return false;
  return constantTimeEqual(presented, getServerEnv().CRON_SECRET);
}
