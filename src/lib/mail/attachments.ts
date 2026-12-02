import { hasHeaderControlChars } from "./compose";

/**
 * Draft attachment contract shared by the composer, API routes and the send
 * pipeline. File bytes never appear here; only the metadata needed to render
 * and validate an attachment.
 */

export const MAX_DRAFT_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_DRAFT_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENT_FILENAME_CHARS = 180;

/**
 * Hard cap for one received attachment download, regardless of what the
 * provider metadata claims. A larger file is reported as `too-large` before
 * any bytes are buffered or decoded.
 */
export const MAX_RECEIVED_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Shown when a provider filename cannot be made safe for a header or path. */
export const FALLBACK_ATTACHMENT_FILENAME = "attachment";

/**
 * Allows one multipart envelope plus the largest permitted file. The real file
 * size is checked again before encryption, so this only rejects obvious
 * oversized requests before the body is buffered.
 */
export const MAX_ATTACHMENT_REQUEST_BYTES = MAX_ATTACHMENT_BYTES + 1024 * 1024;

export const ATTACHMENT_ERROR_CODES = ["invalid", "too-large", "too-many", "not-found"] as const;

export type AttachmentErrorCode = (typeof ATTACHMENT_ERROR_CODES)[number];

/** The only attachment fields that may reach the browser or a draft payload. */
export interface DraftAttachment {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/iu;

/**
 * Rejects names that could escape a directory, split a header or confuse a
 * mail client. Ordinary names, including Unicode and dotfiles, are allowed.
 */
export function sanitizeAttachmentFilename(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_ATTACHMENT_FILENAME_CHARS) return null;
  if (hasHeaderControlChars(value)) return null;
  if (value === "." || value === "..") return null;
  if (value.includes("/") || value.includes("\\")) return null;
  if (value.includes("..")) return null;
  return value;
}

/** Keeps the declared MIME type when it is well formed, otherwise falls back. */
export function normalizeAttachmentMimeType(value: string | null | undefined): string {
  const trimmed = (value ?? "").trim().toLowerCase();
  return MIME_TYPE_PATTERN.test(trimmed) ? trimmed : "application/octet-stream";
}

/**
 * Makes a filename received from a provider safe to store, display and put in a
 * `Content-Disposition` header. Unlike the draft validator this never rejects a
 * download: an unusable name becomes a generic one.
 */
export function sanitizeReceivedAttachmentFilename(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return FALLBACK_ATTACHMENT_FILENAME;

  // A provider may send a full path; keep only the final segment so `..` cannot
  // escape and path separators never reach a header.
  const base = (trimmed.split(/[/\\]/u).at(-1) ?? "").trim();
  if (
    base.length === 0 ||
    base.length > MAX_ATTACHMENT_FILENAME_CHARS ||
    base === "." ||
    base === ".." ||
    base.includes("..") ||
    hasHeaderControlChars(base)
  ) {
    return FALLBACK_ATTACHMENT_FILENAME;
  }
  return base;
}

/**
 * ASCII fallback for clients that do not understand RFC 5987. Accents are
 * stripped where possible; anything still outside printable ASCII becomes `_`.
 */
function asciiAttachmentFilename(filename: string): string {
  const ascii = filename
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/[^\x20-\x7e]/gu, "_")
    .replace(/["\\]/gu, "_")
    .replace(/[\u0000-\u001f\u007f]/gu, "_")
    .trim()
    .slice(0, MAX_ATTACHMENT_FILENAME_CHARS);
  return ascii.length > 0 ? ascii : FALLBACK_ATTACHMENT_FILENAME;
}

/** RFC 5987 percent-encoding; `'()*` are not valid `attr-char`, so encode them. */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * A forced-download disposition carrying both an ASCII fallback and the real
 * Unicode name. The filename is sanitized first, so a header cannot be split or
 * a path smuggled through.
 */
export function attachmentContentDisposition(filename: string): string {
  const safe = sanitizeReceivedAttachmentFilename(filename);
  return `attachment; filename="${asciiAttachmentFilename(safe)}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

/** Human-readable size for the composer's attachment chip. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${String(rounded)} ${units[unit] ?? "B"}`;
}

/** Returns the first limit a set of file sizes would violate, if any. */
export function attachmentLimitError(
  sizes: readonly number[],
  existing: { count: number; totalBytes: number },
): "too-large" | "too-many" | null {
  if (existing.count + sizes.length > MAX_DRAFT_ATTACHMENTS) return "too-many";
  let total = existing.totalBytes;
  for (const size of sizes) {
    if (!Number.isFinite(size) || size <= 0 || size > MAX_ATTACHMENT_BYTES) return "too-large";
    total += size;
  }
  if (total > MAX_DRAFT_ATTACHMENT_BYTES) return "too-large";
  return null;
}
