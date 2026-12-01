import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

import { getServerEnv } from "@/lib/env";
import { MAX_URL_LENGTH } from "@/lib/mail/remote-url";

const PURPOSE = "mailapp:image-proxy:v1";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/u;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

let cachedKey: Buffer | null = null;

function signingKey(): Buffer {
  cachedKey ??= createHmac("sha256", getServerEnv().SESSION_PEPPER).update(PURPOSE).digest();
  return cachedKey;
}

function signatureFor(token: string): string {
  return createHmac("sha256", signingKey()).update(token).digest("base64url");
}

/**
 * Rewrites a remote image URL into a signed same-origin proxy path.
 *
 * The signature stops the proxy from becoming an open fetcher: it only serves
 * URLs that the server itself put into a sanitised message body.
 */
export function createImageProxyPath(rawUrl: string): string | null {
  const value = rawUrl.trim();
  if (!value || value.length > MAX_URL_LENGTH) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const encoded = Buffer.from(url.toString(), "utf8").toString("base64url");
  if (!TOKEN_PATTERN.test(encoded)) return null;
  const signature = signatureFor(encoded);
  return `/api/mail/images?t=${encoded}&s=${signature}`;
}

/** Returns the original URL only when the token and signature match. */
export function verifyImageProxyToken(
  token: string | null,
  signature: string | null,
): string | null {
  if (!token || !signature) return null;
  if (token.length > 6000 || !TOKEN_PATTERN.test(token) || !SIGNATURE_PATTERN.test(signature)) {
    return null;
  }

  const expected = signatureFor(token);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length) return null;
  if (!timingSafeEqual(actualBuffer, expectedBuffer)) return null;

  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    if (decoded.length > MAX_URL_LENGTH) return null;
    const url = new URL(decoded);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Test seam: forget the key when SESSION_PEPPER changes between tests. */
export function resetImageProxyKeyForTesting(): void {
  cachedKey = null;
}
