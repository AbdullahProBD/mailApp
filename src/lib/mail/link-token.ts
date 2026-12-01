import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

import { getServerEnv } from "@/lib/env";
import { assessExternalLink, type LinkAssessment } from "@/lib/mail/remote-url";

const PURPOSE = "mailapp:link-confirmation:v1";
const LINK_TTL_SECONDS = 24 * 60 * 60;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/u;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const MESSAGE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

let cachedKey: Buffer | null = null;

function signingKey(): Buffer {
  cachedKey ??= createHmac("sha256", getServerEnv().SESSION_PEPPER).update(PURPOSE).digest();
  return cachedKey;
}

function signatureFor(token: string): string {
  return createHmac("sha256", signingKey()).update(token).digest("base64url");
}

export interface VerifiedLink {
  link: LinkAssessment;
  messageId: string | null;
}

/**
 * Builds a link-confirmation URL that authenticates itself.
 *
 * The reader iframe has an opaque origin, so a Strict session cookie is not
 * sent when a link replaces the top-level page. Signing the destination and
 * expiry lets the confirmation page work without weakening the session cookie.
 */
export function createLinkConfirmationPath(
  rawUrl: string,
  messageId: string | null,
): string | null {
  const assessed = assessExternalLink(rawUrl);
  if (!assessed.ok) return null;
  if (messageId && !MESSAGE_ID_PATTERN.test(messageId)) return null;

  const expiresAt = Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS;
  const payload = `${String(expiresAt)}\n${messageId ?? ""}\n${assessed.link.href}`;
  const token = Buffer.from(payload, "utf8").toString("base64url");
  if (token.length > 6000) return null;
  return `/mail/link?t=${token}&s=${signatureFor(token)}`;
}

/** Returns the destination only when the signature, expiry and scheme are valid. */
export function verifyLinkConfirmationToken(
  token: string | null,
  signature: string | null,
  now: Date = new Date(),
): VerifiedLink | null {
  if (!token || !signature) return null;
  if (token.length > 6000 || !TOKEN_PATTERN.test(token) || !SIGNATURE_PATTERN.test(signature)) {
    return null;
  }

  const expected = signatureFor(token);
  const actualBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (actualBuffer.length !== expectedBuffer.length) return null;
  if (!timingSafeEqual(actualBuffer, expectedBuffer)) return null;

  let payload: string;
  try {
    payload = Buffer.from(token, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const [expiresRaw, messageIdRaw, ...hrefParts] = payload.split("\n");
  const href = hrefParts.join("\n");
  const expiresAt = Number.parseInt(expiresRaw ?? "", 10);
  if (!Number.isSafeInteger(expiresAt) || expiresAt * 1000 < now.getTime()) return null;
  if (!href) return null;

  const assessed = assessExternalLink(href);
  if (!assessed.ok) return null;
  const messageId = messageIdRaw && MESSAGE_ID_PATTERN.test(messageIdRaw) ? messageIdRaw : null;
  return { link: assessed.link, messageId };
}

/** Test seam: forget the key when SESSION_PEPPER changes between tests. */
export function resetLinkTokenKeyForTesting(): void {
  cachedKey = null;
}
