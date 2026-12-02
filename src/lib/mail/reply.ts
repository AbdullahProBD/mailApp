import "server-only";

import { z } from "zod";

import { MAX_DRAFT_SUBJECT_CHARS, escapeHtml, type DraftRecipient } from "@/lib/mail/compose";
import {
  cleanQuoteName,
  fitQuotedHtml,
  formatQuoteDate,
  quoteAddressHtml,
  quoteAddressText,
  truncateQuoteText,
} from "@/lib/mail/quote";
import { htmlToPlainText, sanitizeOutboundHtml } from "@/lib/mail/sanitize";

/**
 * Reply derivation and quoted-body construction.
 *
 * Everything here is deterministic and side-effect free so the recipient
 * rules, subject handling and sanitising boundary can be tested without a
 * database or provider. The reply service supplies the synced message and the
 * owner's display preferences.
 */

export const REPLY_MODES = ["reply", "reply-all"] as const;
export type ReplyMode = (typeof REPLY_MODES)[number];

/** Strict, deliberately tiny request body for the reply endpoint. */
export const replyRequestSchema = z.object({ mode: z.enum(REPLY_MODES) }).strict();
export type ReplyRequest = z.infer<typeof replyRequestSchema>;

export interface ReplyAddress {
  address: string;
  name: string | null;
}

export interface ReplyAliasAddress {
  address: string;
  displayName?: string | null;
}

export interface ReplyRecipientSource {
  mode: ReplyMode;
  accountAddress: string;
  aliases: readonly ReplyAliasAddress[];
  ownerEmail: string | null;
  from: ReplyAddress;
  to: readonly ReplyAddress[];
  cc: readonly ReplyAddress[];
}

export interface ReplyRecipients {
  to: DraftRecipient[];
  cc: DraftRecipient[];
}

const OWNER_SUBJECT_PREFIX = /^re\s*:/iu;

function normaliseAddress(value: string): string | null {
  const address = value.trim().toLowerCase();
  if (!address || !z.email().safeParse(address).success) return null;
  return address;
}

/**
 * Every address the owner can send from. A message whose From is one of these
 * was written by the owner, so a normal reply has to target somebody else.
 */
function ownerAddressSet(input: ReplyRecipientSource): Set<string> {
  const addresses = new Set<string>();
  for (const value of [
    input.accountAddress,
    input.ownerEmail ?? "",
    ...input.aliases.map((alias) => alias.address),
  ]) {
    const address = normaliseAddress(value);
    if (address) addresses.add(address);
  }
  return addresses;
}

/**
 * Builds the To/Cc pair for a reply.
 *
 * A normal reply targets the original sender. If the owner sent the message,
 * it targets the first non-owner To recipient instead. Reply-all adds original
 * To and Cc recipients, excludes every owner address, and deduplicates
 * case-insensitively while keeping the To/Cc split. Bcc is never consulted by
 * the caller because a synced message row does not expose it here.
 */
export function deriveReplyRecipients(input: ReplyRecipientSource): ReplyRecipients {
  const owners = ownerAddressSet(input);
  const seen = new Set<string>();
  const to: DraftRecipient[] = [];
  const cc: DraftRecipient[] = [];

  const add = (target: DraftRecipient[], source: ReplyAddress): void => {
    const address = normaliseAddress(source.address);
    if (!address || owners.has(address) || seen.has(address)) return;
    seen.add(address);
    target.push({ address, name: cleanQuoteName(source.name) });
  };

  const senderAddress = normaliseAddress(input.from.address);
  const senderIsOwner = senderAddress !== null && owners.has(senderAddress);
  const senderEligible = senderAddress !== null && !senderIsOwner;

  if (input.mode === "reply") {
    if (senderEligible) add(to, input.from);
    if (to.length === 0) {
      // The owner's own copy of a sent message carries the original To list.
      const fallback = input.to.find((recipient) => {
        const address = normaliseAddress(recipient.address);
        return address !== null && !owners.has(address);
      });
      if (fallback) add(to, fallback);
    }
  } else {
    if (senderEligible) add(to, input.from);
    for (const recipient of input.to) add(to, recipient);
    for (const recipient of input.cc) add(cc, recipient);
  }

  return { to, cc };
}

/** Adds `Re:` once, keeps an existing prefix and caps the stored subject. */
export function replySubject(subject: string | null | undefined): string {
  const clean = (subject ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  const withPrefix = OWNER_SUBJECT_PREFIX.test(clean) ? clean : `Re: ${clean}`;
  return truncateQuoteText(withPrefix.trimEnd(), MAX_DRAFT_SUBJECT_CHARS);
}

export interface ReplyQuoteInput {
  sender: ReplyAddress;
  subject: string | null;
  receivedAt: Date;
  timeZone: string;
  locale?: string | null;
  hourCycle?: 12 | 24;
  /** Raw body from the encrypted cache or the provider. */
  html: string | null;
  text: string | null;
}

export interface ReplyQuote {
  bodyHtml: string;
  bodyText: string;
}

const EMPTY_PARAGRAPH = "<p></p>";
const QUOTE_OPEN = "<blockquote>";
const QUOTE_CLOSE = "</blockquote>";

function quoteDate(input: ReplyQuoteInput): string {
  return formatQuoteDate({
    at: input.receivedAt,
    timeZone: input.timeZone,
    locale: input.locale,
    hourCycle: input.hourCycle,
  });
}

function quoteHeaderText(input: ReplyQuoteInput): string {
  return `On ${quoteDate(input)}, ${quoteAddressText(input.sender)} wrote:`;
}

function quoteHeaderHtml(input: ReplyQuoteInput): string {
  return `<p>On ${escapeHtml(quoteDate(input))}, ${quoteAddressHtml(input.sender)} wrote:</p>`;
}

/**
 * Builds the composer body for a reply: an empty paragraph for the cursor,
 * then a sanitised blockquote. The plain-text alternative mirrors the same
 * header and quotes each original line. A header-only quote is returned when
 * the message has no body, which is still a valid reply draft.
 */
export function buildReplyQuote(input: ReplyQuoteInput): ReplyQuote {
  const headerText = quoteHeaderText(input);
  const headerHtml = quoteHeaderHtml(input);

  const textSource = input.text?.trim()
    ? input.text
    : input.html
      ? htmlToPlainText(sanitizeOutboundHtml(input.html))
      : "";
  const htmlSource = input.html?.trim() ? input.html : null;

  const bodyHtml = fitQuotedHtml({
    render: (body) => `${EMPTY_PARAGRAPH}${QUOTE_OPEN}${headerHtml}${body}${QUOTE_CLOSE}`,
    html: htmlSource,
    text: input.text,
  });
  const subjectLine = input.subject?.trim() ? `Subject: ${input.subject.trim()}\n` : "";
  const quotedText = textSource
    ? textSource
        .split("\n")
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n")
    : "";
  const bodyText = truncateQuoteText(
    `\n\n${headerText}\n${quotedText ? `${subjectLine}${quotedText}` : subjectLine.trimEnd()}`,
  );

  return { bodyHtml, bodyText };
}
