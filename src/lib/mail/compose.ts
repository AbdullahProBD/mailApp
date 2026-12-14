import { z } from "zod";

import type { DraftAttachment } from "./attachments";

/**
 * Composer types and validation shared by the browser, API routes and the
 * send pipeline. Nothing here imports server-only modules.
 */

export const DRAFT_KINDS = ["new", "reply", "reply-all", "forward"] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

export const MAX_DRAFT_SUBJECT_CHARS = 900;
export const MAX_DRAFT_BODY_CHARS = 500_000;
export const MAX_DRAFT_RECIPIENTS = 100;
export const MAX_RECIPIENT_NAME_CHARS = 120;
export const DRAFT_AUTOSAVE_DELAY_MS = 1_200;
export const DRAFT_RECOVERY_PREFIX = "mailapp.compose-recovery.v1:";

export interface DraftRecipient {
  address: string;
  name: string | null;
}

const recipientSchema = z.object({
  address: z.email().max(320),
  name: z.string().trim().max(MAX_RECIPIENT_NAME_CHARS).nullable(),
});

const recipientListSchema = z.array(recipientSchema).max(MAX_DRAFT_RECIPIENTS);
export { recipientListSchema };

/** Rejects CR/LF and other header control characters before a value is stored. */
export function hasHeaderControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

export const draftFieldsSchema = z.object({
  to: recipientListSchema,
  cc: recipientListSchema,
  bcc: recipientListSchema,
  subject: z.string().max(MAX_DRAFT_SUBJECT_CHARS),
  bodyHtml: z.string().max(MAX_DRAFT_BODY_CHARS),
  bodyText: z.string().max(MAX_DRAFT_BODY_CHARS),
  fromAliasId: z.uuid().nullable(),
});

export type DraftFields = z.infer<typeof draftFieldsSchema>;

const updateDraftSchema = draftFieldsSchema.extend({
  version: z.int().min(1),
});
export { updateDraftSchema };

export type UpdateDraftInput = z.infer<typeof updateDraftSchema>;

const createDraftSchema = z.object({
  accountId: z.uuid(),
  kind: z.enum(DRAFT_KINDS).default("new"),
  inReplyToMessageId: z.uuid().nullable().optional(),
  fromAliasId: z.uuid().nullable().optional(),
});
export { createDraftSchema };
export type CreateDraftInput = z.input<typeof createDraftSchema>;

export interface DraftBody {
  to: DraftRecipient[];
  cc: DraftRecipient[];
  bcc: DraftRecipient[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  fromAliasId: string | null;
}

export interface DraftRecord extends DraftBody {
  id: string;
  accountId: string;
  kind: DraftKind;
  inReplyToMessageId: string | null;
  attachments: DraftAttachment[];
  version: number;
  updatedAt: string;
}

export interface DraftSummary {
  id: string;
  accountId: string;
  accountName: string;
  accountAddress: string;
  accountColor: string | null;
  kind: DraftKind;
  subject: string;
  recipients: string[];
  updatedAt: string;
}

export interface ComposeAlias {
  id: string;
  address: string;
  displayName: string | null;
  isDefault: boolean;
}

export interface ComposeAccount {
  id: string;
  address: string;
  displayName: string;
  iconColor: string | null;
  providerType: "gmail" | "microsoft" | "imap";
  signatureId: string | null;
  isDefaultSender: boolean;
  /** Owner daily cap for a UTC day, applied to every account. */
  dailySendCap: number;
  /** Messages already sent from this account in the current UTC day. */
  dailySentCount: number;
  aliases: ComposeAlias[];
}

export interface ComposeSignature {
  id: string;
  name: string;
  bodyHtml: string;
  isDefault: boolean;
}

export interface ComposeTemplate {
  id: string;
  name: string;
  subject: string | null;
  bodyHtml: string;
  bodyText: string | null;
}

export interface ComposeBootstrap {
  /** Owner scheduling/display zone and formats. Never credentials. */
  timeZone: string;
  locale: string;
  hourCycle: 12 | 24;
  /** Owner default for a new drip batch; optional for older bootstrap callers. */
  dripIntervalSeconds?: number;
  /** Owner-wide emergency stop, when the bootstrap knows it. */
  sendPaused?: boolean;
  /** A drip batch above this count needs a fresh step-up. */
  batchStepUpThreshold?: number;
  accounts: ComposeAccount[];
  signatures: ComposeSignature[];
  templates: ComposeTemplate[];
}

function cleanName(value: string | null | undefined): string | null {
  if (!value) return null;
  const name = value
    .replace(/[\r\n]+/gu, " ")
    .trim()
    .slice(0, MAX_RECIPIENT_NAME_CHARS);
  return name.length > 0 ? name : null;
}

/**
 * Parses a pasted recipient into an address plus optional display name.
 * Accepts `Name <address>`, `"Last, First" <address>` and a bare address.
 */
export function parseRecipient(raw: string): DraftRecipient | null {
  const value = raw
    .trim()
    .replace(/[;,]+$/u, "")
    .trim();
  if (!value) return null;

  const angled = /^(.*?)<([^<>]+)>$/u.exec(value);
  if (angled) {
    const address = angled[2]?.trim().toLowerCase() ?? "";
    if (!z.email().safeParse(address).success) return null;
    const name = cleanName(angled[1]?.trim().replace(/^"|"$/gu, ""));
    return { address, name };
  }

  const address = value.toLowerCase();
  if (!z.email().safeParse(address).success) return null;
  return { address, name: null };
}

/**
 * Splits pasted text on commas, semicolons and newlines that are outside an
 * angle-address or a quoted display name. Never throws away input silently:
 * callers can surface unparsed fragments as an error.
 */
export function splitRecipientText(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let inAngles = false;

  for (const char of text) {
    if (char === '"') inQuotes = !inQuotes;
    else if (char === "<" && !inQuotes) inAngles = true;
    else if (char === ">" && !inQuotes) inAngles = false;

    if (!inQuotes && !inAngles && (char === "," || char === ";" || char === "\n")) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Parses a free-form recipient value, dropping invalid fragments. */
export function parseRecipientList(text: string): {
  recipients: DraftRecipient[];
  invalid: string[];
} {
  const recipients: DraftRecipient[] = [];
  const invalid: string[] = [];
  for (const part of splitRecipientText(text)) {
    const parsed = parseRecipient(part);
    if (parsed) recipients.push(parsed);
    else invalid.push(part);
  }
  return { recipients: dedupeRecipients(recipients), invalid };
}

export function dedupeRecipients(recipients: readonly DraftRecipient[]): DraftRecipient[] {
  const seen = new Set<string>();
  const result: DraftRecipient[] = [];
  for (const recipient of recipients) {
    const key = recipient.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(recipient);
  }
  return result;
}

export function formatRecipient(recipient: DraftRecipient): string {
  return recipient.name ? `${recipient.name} <${recipient.address}>` : recipient.address;
}

export function recipientSummary(recipients: readonly DraftRecipient[]): string[] {
  return recipients.map((recipient) => recipient.address);
}

/**
 * Normalises editor output into the multipart pair we persist and send.
 * HTML is not trusted here; the send pipeline sanitises it again.
 */
export function normaliseDraftBody(
  html: string,
  text: string,
): {
  bodyHtml: string;
  bodyText: string;
} {
  return {
    bodyHtml: html.slice(0, MAX_DRAFT_BODY_CHARS),
    bodyText: text.slice(0, MAX_DRAFT_BODY_CHARS),
  };
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

/** Converts plain text into safe paragraph HTML for the rich editor. */
export function plainTextToHtml(text: string): string {
  if (!text.trim()) return "";
  return text
    .split(/\n{2,}/u)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/gu, "<br>")}</p>`)
    .join("");
}
