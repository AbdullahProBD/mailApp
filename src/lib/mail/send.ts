import { z } from "zod";

/**
 * Client-safe send contract. Provider modules add their own server-only
 * transport code; this file only owns request validation and safe error codes.
 */

export const sendDraftSchema = z
  .object({
    version: z.int().min(1),
    idempotencyKey: z.uuid(),
  })
  .strict();

export const MAIL_SEND_ERROR_CODES = [
  "invalid",
  "not-found",
  "conflict",
  "recipients-required",
  "account-unavailable",
  "account-needs-reauth",
  "smtp-not-configured",
  "smtp-credentials-missing",
  "provider-auth",
  "provider-network",
  "provider-timeout",
  "provider-rejected",
  "send-failed",
  "rate-limited",
  "send-paused",
  "send-in-progress",
  "send-unknown",
] as const;

export type MailSendErrorCode = (typeof MAIL_SEND_ERROR_CODES)[number];

const DEFINITIVE_SEND_FAILURES: ReadonlySet<string> = new Set<MailSendErrorCode>([
  "invalid",
  "not-found",
  "conflict",
  "recipients-required",
  "account-unavailable",
  "account-needs-reauth",
  "smtp-not-configured",
  "smtp-credentials-missing",
  "provider-auth",
  "provider-rejected",
  "rate-limited",
]);

/**
 * True when a failure proves the provider did not accept the message, so the
 * claim can be released and the same key may retry. Network, timeout and
 * catch-all failures may have reached the provider and must stay unknown.
 */
export function isDefinitiveSendFailure(error: string): boolean {
  return DEFINITIVE_SEND_FAILURES.has(error);
}

export type SendDraftResponse =
  { ok: true; messageId: string } | { ok: false; error: MailSendErrorCode };

/** A safe, typed validation failure; the message never contains addresses. */
export class MailSendValidationError extends Error {
  constructor(
    message: string,
    readonly field: "sender" | "recipients" | "subject" | "reply" | "attachments",
  ) {
    super(message);
    this.name = "MailSendValidationError";
  }
}

/** A provider failure that is already mapped to a stable category. */
export class MailSendProviderError extends Error {
  constructor(
    message: string,
    readonly failure: "auth" | "network" | "timeout" | "rejected" | "unknown",
    readonly status?: number,
  ) {
    super(message);
    this.name = "MailSendProviderError";
  }
}

const MESSAGE_ID_PATTERN = /^<[^<>\s@]+@[^<>\s]+>$/u;

/** Keeps provider-supplied Message-ID values valid and header-safe. */
export function normaliseMessageId(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  return MESSAGE_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export interface ReplySourceHeaders {
  messageIdHeader: string | null;
  referencesHeader: readonly string[];
}

/**
 * Builds a reply's threading headers from the parent message. The parent id is
 * added to References exactly once, whether or not the provider already listed
 * it there.
 */
export function replyHeaders(parent: ReplySourceHeaders | null): {
  inReplyTo: string | null;
  references: string[];
} {
  if (!parent) return { inReplyTo: null, references: [] };

  const parentId = normaliseMessageId(parent.messageIdHeader);
  if (!parentId) return { inReplyTo: null, references: [] };

  const references: string[] = [];
  const seen = new Set<string>();
  for (const value of parent.referencesHeader) {
    const id = normaliseMessageId(value);
    if (!id || seen.has(id)) continue;
    if (references.length >= 49 && !seen.has(parentId)) break;
    seen.add(id);
    references.push(id);
    if (references.length >= 50) break;
  }
  if (!seen.has(parentId)) references.push(parentId);
  return { inReplyTo: parentId, references };
}
