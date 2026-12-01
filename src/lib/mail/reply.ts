import "server-only";

import { z } from "zod";

import { formatDate, formatTime } from "@/lib/datetime/format";
import { isSupportedTimeZone } from "@/lib/datetime/timezone";
import {
  MAX_DRAFT_BODY_CHARS,
  MAX_DRAFT_SUBJECT_CHARS,
  MAX_RECIPIENT_NAME_CHARS,
  escapeHtml,
  type DraftRecipient,
} from "@/lib/mail/compose";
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

function cleanName(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .slice(0, MAX_RECIPIENT_NAME_CHARS);
  return name.length > 0 ? name : null;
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
    target.push({ address, name: cleanName(source.name) });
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
  return truncateText(withPrefix.trimEnd(), MAX_DRAFT_SUBJECT_CHARS);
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

function quoteTimeZone(input: ReplyQuoteInput): string {
  return input.timeZone && isSupportedTimeZone(input.timeZone) ? input.timeZone : "UTC";
}

function quoteLocale(input: ReplyQuoteInput): string | undefined {
  if (!input.locale) return undefined;
  try {
    new Intl.DateTimeFormat(input.locale);
    return input.locale;
  } catch {
    return undefined;
  }
}

function formatQuoteDate(input: ReplyQuoteInput): string {
  const locale = quoteLocale(input);
  const dateOptions = {
    timeZone: quoteTimeZone(input),
    dateStyle: "medium" as const,
    ...(locale ? { locale } : {}),
  };
  const timeOptions = {
    timeZone: quoteTimeZone(input),
    hourCycle: input.hourCycle ?? 24,
    ...(locale ? { locale } : {}),
  };
  return `${formatDate(input.receivedAt, dateOptions)} at ${formatTime(
    input.receivedAt,
    timeOptions,
  )}`;
}

function senderForText(sender: ReplyAddress): string {
  const address = sender.address.trim().slice(0, 320);
  const name = cleanName(sender.name);
  return name ? `${name} <${address}>` : address;
}

function senderForHtml(sender: ReplyAddress): string {
  const address = escapeHtml(sender.address.trim().slice(0, 320));
  const name = cleanName(sender.name);
  return name ? `${escapeHtml(name)} &lt;${address}&gt;` : address;
}

function quoteHeaderText(input: ReplyQuoteInput): string {
  return `On ${formatQuoteDate(input)}, ${senderForText(input.sender)} wrote:`;
}

function quoteHeaderHtml(input: ReplyQuoteInput): string {
  return `<p>On ${escapeHtml(formatQuoteDate(input))}, ${senderForHtml(input.sender)} wrote:</p>`;
}

function truncateText(value: string, max = MAX_DRAFT_BODY_CHARS): string {
  if (value.length <= max) return value;
  let end = max;
  // Never split a surrogate pair at the cap.
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

function textToQuoteHtml(text: string): string {
  return `<div>${escapeHtml(text).replaceAll("\n", "<br>")}</div>`;
}

function fitHtmlQuote(headerHtml: string, rawHtml: string, text: string | null): string {
  const sanitized = sanitizeOutboundHtml(rawHtml);
  const source = sanitized.trim().length > 0 ? sanitized : text ? textToQuoteHtml(text) : "";

  const render = (body: string): string =>
    `${EMPTY_PARAGRAPH}${QUOTE_OPEN}${headerHtml}${body}${QUOTE_CLOSE}`;

  let candidate = render(source);
  if (candidate.length <= MAX_DRAFT_BODY_CHARS) return candidate;

  // Cutting sanitised HTML can leave an unclosed tag. Re-running the audited
  // sanitiser closes or discards the fragment, so a truncated quote is still
  // well-formed HTML and never contains partial markup.
  let budget = Math.min(source.length, MAX_DRAFT_BODY_CHARS);
  while (budget > 0) {
    const repaired = sanitizeOutboundHtml(source.slice(0, budget));
    candidate = render(repaired);
    if (candidate.length <= MAX_DRAFT_BODY_CHARS) return candidate;
    budget = Math.floor(budget * 0.8);
  }
  return render("");
}

function fitTextQuote(value: string): string {
  return truncateText(value);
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

  const bodyHtml = fitHtmlQuote(headerHtml, htmlSource ?? "", input.text);
  const subjectLine = input.subject?.trim() ? `Subject: ${input.subject.trim()}\n` : "";
  const quotedText = textSource
    ? textSource
        .split("\n")
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n")
    : "";
  const bodyText = fitTextQuote(
    `\n\n${headerText}\n${quotedText ? `${subjectLine}${quotedText}` : subjectLine.trimEnd()}`,
  );

  return { bodyHtml, bodyText };
}
