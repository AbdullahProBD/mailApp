import "server-only";

import sanitizeHtml from "sanitize-html";

/**
 * The only audited path from message HTML to the reader iframe.
 *
 * The output still runs inside a sandboxed iframe with a restrictive CSP. The
 * santizer is defence in depth, not the only boundary: scripts, forms, frames,
 * SVG/MathML, remote fonts, CSS `url()` and every active-content vector are
 * removed before the string reaches `srcDoc`.
 */

export interface SanitizeMessageOptions {
  /** When false, images are removed instead of being pointed at the proxy. */
  loadImages: boolean;
  /** Returns a signed same-origin proxy path, or null to drop the image. */
  imageUrl: (rawUrl: string) => string | null;
  /** Returns a same-origin confirmation path, or null to drop the link. */
  linkUrl: (rawUrl: string) => string | null;
}

export interface SanitizedMessageBody {
  html: string;
  /** Every remote image in the message, whether or not it is loading. */
  imageCount: number;
  blockedImageCount: number;
  remoteHosts: string[];
}

/**
 * CSS values are restricted by property name first. This character allowlist
 * keeps colours, lengths, font stacks and border shorthands, while the
 * lookahead rejects every way to load or execute a resource from CSS.
 */
const SAFE_CSS_VALUE =
  /^(?!.*(?:url|expression|javascript|@import|behavior|var\(|attr\())[0-9a-z#(),.%+\/'"\s-]+$/iu;

const ALLOWED_STYLES: Record<string, RegExp[]> = {
  color: [SAFE_CSS_VALUE],
  "background-color": [SAFE_CSS_VALUE],
  "font-family": [SAFE_CSS_VALUE],
  "font-size": [SAFE_CSS_VALUE],
  "font-weight": [SAFE_CSS_VALUE],
  "font-style": [SAFE_CSS_VALUE],
  "text-decoration": [SAFE_CSS_VALUE],
  "text-align": [SAFE_CSS_VALUE],
  "vertical-align": [SAFE_CSS_VALUE],
  "line-height": [SAFE_CSS_VALUE],
  "letter-spacing": [SAFE_CSS_VALUE],
  "white-space": [SAFE_CSS_VALUE],
  "word-break": [SAFE_CSS_VALUE],
  "overflow-wrap": [SAFE_CSS_VALUE],
  width: [SAFE_CSS_VALUE],
  height: [SAFE_CSS_VALUE],
  "max-width": [SAFE_CSS_VALUE],
  "min-width": [SAFE_CSS_VALUE],
  "max-height": [SAFE_CSS_VALUE],
  "min-height": [SAFE_CSS_VALUE],
  margin: [SAFE_CSS_VALUE],
  "margin-top": [SAFE_CSS_VALUE],
  "margin-right": [SAFE_CSS_VALUE],
  "margin-bottom": [SAFE_CSS_VALUE],
  "margin-left": [SAFE_CSS_VALUE],
  padding: [SAFE_CSS_VALUE],
  "padding-top": [SAFE_CSS_VALUE],
  "padding-right": [SAFE_CSS_VALUE],
  "padding-bottom": [SAFE_CSS_VALUE],
  "padding-left": [SAFE_CSS_VALUE],
  border: [SAFE_CSS_VALUE],
  "border-top": [SAFE_CSS_VALUE],
  "border-right": [SAFE_CSS_VALUE],
  "border-bottom": [SAFE_CSS_VALUE],
  "border-left": [SAFE_CSS_VALUE],
  "border-collapse": [SAFE_CSS_VALUE],
  "border-spacing": [SAFE_CSS_VALUE],
  "border-radius": [SAFE_CSS_VALUE],
  display: [SAFE_CSS_VALUE],
};

const ALLOWED_TAGS = [
  "a",
  "b",
  "blockquote",
  "br",
  "caption",
  "center",
  "code",
  "col",
  "colgroup",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "font",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "li",
  "ol",
  "p",
  "pre",
  "s",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
];

const ALLOWED_ATTRIBUTES: sanitizeHtml.IOptions["allowedAttributes"] = {
  "*": ["style"],
  a: ["href", "title", "target", "rel"],
  img: ["src", "alt", "title", "width", "height"],
  font: ["color", "face", "size"],
  table: ["border", "cellpadding", "cellspacing", "width", "align", "bgcolor"],
  td: ["colspan", "rowspan", "width", "height", "align", "valign", "bgcolor"],
  th: ["colspan", "rowspan", "width", "height", "align", "valign", "bgcolor"],
  tr: ["align", "valign", "bgcolor"],
  col: ["width", "span"],
  colgroup: ["width", "span"],
  p: ["align"],
  div: ["align"],
  h1: ["align"],
  h2: ["align"],
  h3: ["align"],
  h4: ["align"],
  h5: ["align"],
  h6: ["align"],
};

function safeHeaderAttribute(raw: string | undefined, max = 1024): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value;
}

function safeOutboundLink(raw: string | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:", "mailto:"].includes(url.protocol)) return null;
    if ((url.protocol === "http:" || url.protocol === "https:") && (url.username || url.password)) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/**
 * Sanitises composer HTML for an outgoing message.
 *
 * This uses the same allow-list as the reader, but keeps safe http(s)/mailto
 * links and http(s) images instead of rewriting them through the app's proxy.
 * Scripts, event handlers, forms, frames, SVG/MathML, remote CSS and data URLs
 * never reach the MIME builder.
 */
export function sanitizeOutboundHtml(html: string): string {
  const transformTags: NonNullable<sanitizeHtml.IOptions["transformTags"]> = {
    a(tagName, attribs) {
      const href = safeOutboundLink(attribs.href);
      if (!href) return { tagName: "span", attribs: {} };
      const title = safeHeaderAttribute(attribs.title, 4096);
      return {
        tagName,
        attribs: {
          href,
          rel: "noopener noreferrer",
          ...(title ? { title } : {}),
        },
      };
    },
    img(tagName, attribs) {
      const url = safeRemoteImage(attribs.src);
      if (!url) return { tagName: "span", attribs: {} };

      const next: Record<string, string> = { src: url.toString() };
      for (const name of ["alt", "title", "width", "height"]) {
        const value = safeHeaderAttribute(
          attribs[name],
          name === "alt" || name === "title" ? 1024 : 16,
        );
        if (value) next[name] = value;
      }
      return { tagName, attribs: next };
    },
  };

  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRIBUTES,
    allowedStyles: { "*": ALLOWED_STYLES },
    allowedSchemes: ["http", "https", "mailto"],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags: [
      "script",
      "style",
      "textarea",
      "option",
      "noscript",
      "iframe",
      "object",
      "embed",
      "svg",
      "math",
      "template",
    ],
    transformTags,
    parser: { lowerCaseTags: true, lowerCaseAttributeNames: true },
    nestingLimit: 80,
  });
}

/** Plain-text fallback for a sanitised HTML part. */
export function htmlToPlainText(html: string): string {
  const withBreaks = html
    .replace(/<\s*br\s*\/?>/giu, "\n")
    .replace(/<\s*li\b[^>]*>/giu, "• ")
    .replace(/<\s*\/\s*(?:p|div|li|tr|h[1-6]|blockquote|pre|table)\s*>/giu, "\n");
  const stripped = sanitizeHtml(withBreaks, {
    allowedTags: [],
    allowedAttributes: {},
    disallowedTagsMode: "discard",
  });
  return stripped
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
    .replace(/\u00a0/gu, " ")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&amp;/giu, "&")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function safeRemoteImage(raw: string | undefined): URL | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.port && url.port !== "80" && url.port !== "443") return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Sanitises one message body and records how many remote images were blocked.
 * The caller decides whether images load; either way every image URL is
 * rewritten to the signed proxy, never left pointing at the sender's server.
 */
export function sanitizeMessageHtml(
  html: string,
  options: SanitizeMessageOptions,
): SanitizedMessageBody {
  const remoteHosts = new Set<string>();
  let imageCount = 0;
  let blockedImageCount = 0;

  const transformTags: NonNullable<sanitizeHtml.IOptions["transformTags"]> = {
    a(tagName, attribs) {
      const rawHref = attribs.href?.trim();
      const target = rawHref ? options.linkUrl(rawHref) : null;
      if (!target) return { tagName: "span", attribs: {} };
      return {
        tagName,
        attribs: {
          href: target,
          title: rawHref ?? "",
          rel: "nofollow noopener noreferrer",
          target: "_top",
        },
      };
    },
    img(tagName, attribs) {
      const url = safeRemoteImage(attribs.src);
      if (!url) return { tagName: "span", attribs: {} };

      remoteHosts.add(url.hostname.toLowerCase());
      imageCount += 1;
      const proxy = options.imageUrl(url.toString());
      if (!proxy) return { tagName: "span", attribs: {} };

      const next: Record<string, string> = {};
      for (const name of ["alt", "title", "width", "height"]) {
        const value = attribs[name];
        if (value) next[name] = value;
      }

      if (!options.loadImages) {
        blockedImageCount += 1;
        // A src-less <img> shows a broken-image icon. The banner already says
        // images are blocked, so drop the element rather than leave a fragment.
        return { tagName: "span", attribs: {} };
      }
      next.src = proxy;
      return { tagName, attribs: next };
    },
  };

  const clean = sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRIBUTES,
    allowedStyles: { "*": ALLOWED_STYLES },
    allowedSchemes: ["http", "https", "mailto"],
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags: [
      "script",
      "style",
      "textarea",
      "option",
      "noscript",
      "iframe",
      "object",
      "embed",
      "svg",
      "math",
      "template",
    ],
    transformTags,
    parser: { lowerCaseTags: true, lowerCaseAttributeNames: true },
    nestingLimit: 80,
  });

  return {
    html: clean,
    imageCount,
    blockedImageCount,
    remoteHosts: [...remoteHosts].sort(),
  };
}

/**
 * A conservative iframe height from the sanitised content. It is a heuristic,
 * not a measurement: short messages should not reserve a fixed 40rem, and long
 * messages still cap out and scroll inside the frame.
 */
export function estimateReaderHeight(html: string): number {
  const text = html
    .replace(/<[^>]+>/gu, " ")
    .replace(/&[a-z#0-9]+;/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const blocks = (html.match(/<(?:p|div|tr|li|h[1-6]|blockquote|pre)\b/giu) ?? []).length;
  const images = (html.match(/<img\b/giu) ?? []).length;
  const lines = Math.ceil(text.length / 70);
  const estimate = 72 + lines * 26 + blocks * 10 + images * 140;
  return Math.max(180, Math.min(640, Math.round(estimate / 10) * 10));
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const URL_PATTERN = /(?:https?:\/\/|mailto:)[^\s<>"']+/giu;
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;

/**
 * Converts a text/plain body into safe HTML. Links are still routed through
 * the same confirmation page, and everything else is escaped.
 */
export function textMessageToHtml(
  text: string,
  linkUrl: (rawUrl: string) => string | null,
): string {
  let output = "";
  let cursor = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const index = match.index;
    const rawMatch = match[0];
    const trailing = rawMatch.match(TRAILING_PUNCTUATION)?.[0] ?? "";
    const candidate = trailing ? rawMatch.slice(0, -trailing.length) : rawMatch;
    output += escapeHtml(text.slice(cursor, index)).replaceAll("\n", "<br />");
    const target = linkUrl(candidate);
    output += target
      ? `<a href="${escapeHtml(target)}" title="${escapeHtml(candidate)}" rel="nofollow noopener noreferrer" target="_top">${escapeHtml(candidate)}</a>`
      : escapeHtml(candidate);
    output += escapeHtml(trailing);
    cursor = index + rawMatch.length;
  }
  output += escapeHtml(text.slice(cursor)).replaceAll("\n", "<br />");
  return `<div class="plain">${output}</div>`;
}

/**
 * Wraps sanitised body HTML in a complete document with its own CSP and
 * dark-mode-aware reading styles. Inline styles survive; external CSS, fonts,
 * scripts, media and frames cannot load.
 */
export function buildReaderDocument(bodyHtml: string, imageOrigin = "'self'"): string {
  const csp = [
    "default-src 'none'",
    `img-src ${imageOrigin} data:`,
    "style-src 'unsafe-inline'",
    "font-src 'none'",
    "media-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="referrer" content="no-referrer" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  :root { color-scheme: light dark; }
  html, body { margin: 0; padding: 0; }
  body {
    box-sizing: border-box;
    max-width: 74ch;
    margin: 0;
    padding: 1.25rem;
    overflow-wrap: anywhere;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    font-size: 16px;
    line-height: 1.55;
    color: #1f2937;
    background: #ffffff;
  }
  a { color: #1d4ed8; text-decoration: underline; text-underline-offset: 2px; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; border-collapse: collapse; }
  th, td { overflow-wrap: anywhere; }
  blockquote { margin: 0.75rem 0; padding-inline-start: 0.9rem; border-inline-start: 3px solid #d1d5db; color: #4b5563; }
  pre, code { font-family: ui-monospace, "SFMono-Regular", Menlo, monospace; font-size: 14px; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  hr { border: 0; border-top: 1px solid #e5e7eb; }
  .plain { white-space: normal; }
  @media (prefers-color-scheme: dark) {
    body { color: #e5e7eb; background: #111827; }
    /* Email inline colours assume a light canvas. Normalise them so dark
       reading mode never renders dark ink on a dark background. */
    body *:not(a) {
      color: inherit !important;
      background-color: transparent !important;
    }
    a { color: #93c5fd !important; }
    table, td, th { border-color: #4b5563 !important; }
    blockquote { border-color: #374151; }
    hr { border-color: #374151; }
  }
</style>
</head>
<body dir="auto">${bodyHtml}</body>
</html>`;
}
