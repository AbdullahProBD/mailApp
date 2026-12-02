import "server-only";

import { MAX_DRAFT_SUBJECT_CHARS, escapeHtml } from "@/lib/mail/compose";
import {
  fitQuotedHtml,
  formatQuoteDate,
  quoteAddressHtml,
  quoteAddressText,
  truncateQuoteText,
  type QuoteAddress,
} from "@/lib/mail/quote";
import { htmlToPlainText, sanitizeOutboundHtml } from "@/lib/mail/sanitize";

/**
 * Forward derivation and quoted-body construction.
 *
 * A forward starts with no recipients: the owner chooses them. The original
 * message is embedded under a forwarded-message header instead of a reply
 * blockquote, and no threading headers are emitted for the new message.
 */

const FORWARD_SUBJECT_PREFIX = /^fwd?\s*:/iu;
const FORWARD_BANNER = "---------- Forwarded message ----------";
const EMPTY_PARAGRAPH = "<p></p>";

export interface ForwardQuoteInput {
  from: QuoteAddress;
  to: readonly QuoteAddress[];
  cc: readonly QuoteAddress[];
  subject: string | null;
  receivedAt: Date;
  timeZone: string;
  locale?: string | null | undefined;
  hourCycle?: 12 | 24 | undefined;
  /** Raw body from the encrypted cache or the provider. */
  html: string | null;
  text: string | null;
}

export interface ForwardQuote {
  bodyHtml: string;
  bodyText: string;
}

/** Adds `Fwd:` once, keeps an existing prefix and caps the stored subject. */
export function forwardSubject(subject: string | null | undefined): string {
  const clean = (subject ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  const withPrefix = FORWARD_SUBJECT_PREFIX.test(clean) ? clean : `Fwd: ${clean}`;
  return truncateQuoteText(withPrefix.trimEnd(), MAX_DRAFT_SUBJECT_CHARS);
}

interface HeaderRow {
  label: string;
  text: string;
  html: string;
}

function cleanSubject(subject: string | null | undefined): string {
  return (subject ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
}

function headerRows(input: ForwardQuoteInput): HeaderRow[] {
  const rows: HeaderRow[] = [
    {
      label: "From",
      text: quoteAddressText(input.from),
      html: quoteAddressHtml(input.from),
    },
    {
      label: "Date",
      text: formatQuoteDate({
        at: input.receivedAt,
        timeZone: input.timeZone,
        locale: input.locale,
        hourCycle: input.hourCycle,
      }),
      html: escapeHtml(
        formatQuoteDate({
          at: input.receivedAt,
          timeZone: input.timeZone,
          locale: input.locale,
          hourCycle: input.hourCycle,
        }),
      ),
    },
  ];

  const subject = cleanSubject(input.subject);
  if (subject) {
    rows.push({ label: "Subject", text: subject, html: escapeHtml(subject) });
  }
  if (input.to.length > 0) {
    rows.push({
      label: "To",
      text: input.to.map(quoteAddressText).join(", "),
      html: input.to.map(quoteAddressHtml).join(", "),
    });
  }
  if (input.cc.length > 0) {
    rows.push({
      label: "Cc",
      text: input.cc.map(quoteAddressText).join(", "),
      html: input.cc.map(quoteAddressHtml).join(", "),
    });
  }
  return rows;
}

function forwardHeaderText(input: ForwardQuoteInput): string {
  const rows = headerRows(input).map((row) => `${row.label}: ${row.text}`);
  return [FORWARD_BANNER, ...rows].join("\n");
}

function forwardHeaderHtml(input: ForwardQuoteInput): string {
  const rows = headerRows(input)
    .map((row) => `${escapeHtml(row.label)}: ${row.html}`)
    .join("<br>");
  return `<p>${FORWARD_BANNER}</p><div>${rows}</div>`;
}

/**
 * Builds the composer body for a forward: an empty paragraph for the cursor,
 * the forwarded-message header, then the sanitised original body. The
 * plain-text alternative mirrors the same header without quoting markers. A
 * header-only forward is returned when the message has no body.
 */
export function buildForwardQuote(input: ForwardQuoteInput): ForwardQuote {
  const headerText = forwardHeaderText(input);
  const headerHtml = forwardHeaderHtml(input);

  const textSource = input.text?.trim()
    ? input.text
    : input.html
      ? htmlToPlainText(sanitizeOutboundHtml(input.html))
      : "";
  const htmlSource = input.html?.trim() ? input.html : null;

  const bodyHtml = fitQuotedHtml({
    render: (body) => `${EMPTY_PARAGRAPH}${headerHtml}${body}`,
    html: htmlSource,
    text: input.text,
  });

  const bodyText = truncateQuoteText(`\n\n${headerText}${textSource ? `\n\n${textSource}` : ""}`);

  return { bodyHtml, bodyText };
}
