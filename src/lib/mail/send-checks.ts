import type { DraftRecipient } from "./compose";

/**
 * Deterministic pre-send checks shared by the composer's Send button and
 * Cmd/Ctrl+Enter. The module only returns typed keys; every user-facing string
 * belongs to the UI so the copy can change without touching the checks.
 */

/** Confirming starts above this many To+Cc+Bcc recipients. */
export const LARGE_RECIPIENT_THRESHOLD = 10;

export const SEND_WARNING_KEYS = [
  "missing-subject",
  "attachment-mentioned",
  "empty-body",
  "large-recipient-list",
] as const;

export type SendWarningKey = (typeof SEND_WARNING_KEYS)[number];

export interface SendCheckInput {
  subject: string;
  bodyHtml: string;
  bodyText: string;
  to: readonly DraftRecipient[];
  cc: readonly DraftRecipient[];
  bcc: readonly DraftRecipient[];
  attachmentCount: number;
}

export interface SendCheckResult {
  recipientCount: number;
  /** A hard validation failure that must block without offering a confirmation. */
  hardError: "recipients-required" | null;
  /** Every warning, in stable order. Empty when the send needs no confirmation. */
  warnings: SendWarningKey[];
}

/**
 * Whole-word attachment words. Stems are listed explicitly so `detached` or
 * `unattached` cannot match an `attach` fragment, while common inflections are
 * still recognised.
 */
const ATTACHMENT_MENTION_PATTERN =
  /\b(?:attach|attached|attaching|attachment|attachments|enclosed|enclosing|enclosure|enclosures)\b/iu;

/** Removes quoted plain-text lines so a quoted reply cannot trigger the check. */
function withoutQuotedLines(text: string): string {
  return text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join("\n");
}

/**
 * Removes `<blockquote>` regions, including nested quotes. The TipTap editor
 * stores a reply's original message as a blockquote, and its plain-text output
 * does not carry the `>` prefixes.
 */
function withoutBlockquotes(html: string): string {
  let depth = 0;
  let result = "";
  let lastIndex = 0;
  for (const match of html.matchAll(/<\/?blockquote\b[^>]*>/giu)) {
    const index = match.index;
    if (depth === 0) result += html.slice(lastIndex, index);
    if (match[0].startsWith("</")) depth = Math.max(0, depth - 1);
    else depth += 1;
    lastIndex = index + match[0].length;
  }
  if (depth === 0) result += html.slice(lastIndex);
  return result;
}

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "tr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "table",
  "ul",
  "ol",
]);

/** Decodes the entity subset that can make an otherwise empty body non-empty. */
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/gu, (_match, code: string) => {
      const value = Number(code);
      return Number.isSafeInteger(value) && value >= 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/giu, (_match, code: string) => {
      const value = Number.parseInt(code, 16);
      return Number.isSafeInteger(value) && value >= 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : "";
    })
    .replace(/&nbsp;/giu, " ")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&amp;/giu, "&")
    .replace(/\u00a0/gu, " ");
}

/**
 * A conservative, dependency-free HTML-to-text pass used only for checks. It
 * walks tags instead of regex-stripping HTML, so comments and untrusted markup
 * can never leak into the analysis text as content.
 */
function htmlAnalysisText(html: string): string {
  let text = "";
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) {
      text += html.slice(index);
      break;
    }
    text += html.slice(index, open);
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      if (close === -1) break;
      index = close + 3;
      continue;
    }
    const close = html.indexOf(">", open + 1);
    if (close === -1) {
      text += html.slice(open);
      break;
    }
    const tag = html
      .slice(open + 1, close)
      .trim()
      .toLowerCase();
    const closing = tag.startsWith("/");
    const name = tag.replace(/^\//u, "").split(/[\s/]/u)[0] ?? "";
    if (!closing && name === "br") text += "\n";
    else if (closing && BLOCK_TAGS.has(name)) text += "\n";
    else text += " ";
    index = close + 1;
  }
  return decodeHtmlEntities(text);
}

function bodyAnalysisText(input: SendCheckInput): string {
  // Prefer the HTML when it carries text: it preserves the difference between
  // a typed line and a quoted `<blockquote>` even after TipTap rewrites text.
  const htmlText = withoutQuotedLines(htmlAnalysisText(withoutBlockquotes(input.bodyHtml)));
  if (htmlText.trim().length > 0) return htmlText;
  return withoutQuotedLines(input.bodyText);
}

function isBodyEmpty(input: SendCheckInput): boolean {
  if (input.bodyText.trim().length > 0) return false;
  // An image-only body is still content; an uploaded inline image would be
  // destroyed by treating it as an empty message.
  if (/<\s*img\b/iu.test(input.bodyHtml)) return false;
  return htmlAnalysisText(input.bodyHtml).trim().length === 0;
}

function mentionsAttachment(input: SendCheckInput): boolean {
  return ATTACHMENT_MENTION_PATTERN.test(bodyAnalysisText(input));
}

/**
 * Returns the warnings that need owner confirmation before the draft is sent.
 * Recipient presence is a hard error: the composer blocks it without a dialog,
 * matching the server's `recipients-required` response.
 */
export function checkSend(input: SendCheckInput): SendCheckResult {
  const recipientCount = input.to.length + input.cc.length + input.bcc.length;
  const warnings: SendWarningKey[] = [];

  if (input.subject.trim().length === 0) warnings.push("missing-subject");
  if (input.attachmentCount === 0 && mentionsAttachment(input)) {
    warnings.push("attachment-mentioned");
  }
  if (isBodyEmpty(input)) warnings.push("empty-body");
  if (recipientCount > LARGE_RECIPIENT_THRESHOLD) warnings.push("large-recipient-list");

  return {
    recipientCount,
    hardError: recipientCount === 0 ? "recipients-required" : null,
    warnings,
  };
}
