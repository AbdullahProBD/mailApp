import "server-only";

import { formatDate, formatTime } from "@/lib/datetime/format";
import { isSupportedTimeZone } from "@/lib/datetime/timezone";
import { MAX_DRAFT_BODY_CHARS, MAX_RECIPIENT_NAME_CHARS, escapeHtml } from "@/lib/mail/compose";
import { sanitizeOutboundHtml } from "@/lib/mail/sanitize";

/**
 * Shared helpers for quoted bodies in replies and forwards.
 *
 * Everything here is deterministic and side-effect free. The services supply
 * the synced message, the owner's display preferences and the raw body from the
 * encrypted cache.
 */

export interface QuoteAddress {
  address: string;
  name: string | null;
}

/** Cleans a display name for a quoted header. */
export function cleanQuoteName(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .slice(0, MAX_RECIPIENT_NAME_CHARS);
  return name.length > 0 ? name : null;
}

function quoteTimeZone(timeZone: string): string {
  return timeZone && isSupportedTimeZone(timeZone) ? timeZone : "UTC";
}

function quoteLocale(locale: string | null | undefined): string | undefined {
  if (!locale) return undefined;
  try {
    new Intl.DateTimeFormat(locale);
    return locale;
  } catch {
    return undefined;
  }
}

/** Formats an instant as `1 Dec 2026 at 14:08` in the owner's zone. */
export function formatQuoteDate(input: {
  at: Date;
  timeZone: string;
  locale?: string | null | undefined;
  hourCycle?: 12 | 24 | undefined;
}): string {
  const locale = quoteLocale(input.locale);
  const dateOptions = {
    timeZone: quoteTimeZone(input.timeZone),
    dateStyle: "medium" as const,
    ...(locale ? { locale } : {}),
  };
  const timeOptions = {
    timeZone: quoteTimeZone(input.timeZone),
    hourCycle: input.hourCycle ?? 24,
    ...(locale ? { locale } : {}),
  };
  return `${formatDate(input.at, dateOptions)} at ${formatTime(input.at, timeOptions)}`;
}

export function quoteAddressText(address: QuoteAddress): string {
  const value = address.address.trim().slice(0, 320);
  const name = cleanQuoteName(address.name);
  return name ? `${name} <${value}>` : value;
}

export function quoteAddressHtml(address: QuoteAddress): string {
  const value = escapeHtml(address.address.trim().slice(0, 320));
  const name = cleanQuoteName(address.name);
  return name ? `${escapeHtml(name)} &lt;${value}&gt;` : value;
}

export function truncateQuoteText(value: string, max = MAX_DRAFT_BODY_CHARS): string {
  if (value.length <= max) return value;
  let end = max;
  // Never split a surrogate pair at the cap.
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function textToQuoteHtml(text: string): string {
  return `<div>${escapeHtml(text).replaceAll("\n", "<br>")}</div>`;
}

/**
 * Sanitises a raw body and fits it inside a caller-supplied wrapper.
 *
 * Truncated HTML is re-sanitised so cutting a tag can never leak partial
 * markup; the renderer is called with an empty body when nothing fits.
 */
export function fitQuotedHtml(input: {
  render: (body: string) => string;
  html: string | null;
  text: string | null;
}): string {
  const sanitized = input.html ? sanitizeOutboundHtml(input.html) : "";
  const source =
    sanitized.trim().length > 0 ? sanitized : input.text ? textToQuoteHtml(input.text) : "";

  let candidate = input.render(source);
  if (candidate.length <= MAX_DRAFT_BODY_CHARS) return candidate;

  let budget = Math.min(source.length, MAX_DRAFT_BODY_CHARS);
  while (budget > 0) {
    const repaired = sanitizeOutboundHtml(source.slice(0, budget));
    candidate = input.render(repaired);
    if (candidate.length <= MAX_DRAFT_BODY_CHARS) return candidate;
    budget = Math.floor(budget * 0.8);
  }
  return input.render("");
}
