import "server-only";

import { randomUUID } from "node:crypto";

import MailComposer from "nodemailer/lib/mail-composer";
import { z } from "zod";

import {
  MAX_ATTACHMENT_BYTES,
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_ATTACHMENT_BYTES,
  normalizeAttachmentMimeType,
  sanitizeAttachmentFilename,
} from "@/lib/mail/attachments";
import {
  MAX_DRAFT_SUBJECT_CHARS,
  MAX_RECIPIENT_NAME_CHARS,
  hasHeaderControlChars,
} from "@/lib/mail/compose";
import { MailSendValidationError, normaliseMessageId } from "@/lib/mail/send";
import { escapeHtml, htmlToPlainText, sanitizeOutboundHtml } from "@/lib/mail/sanitize";

export interface OutboundRecipient {
  address: string;
  name: string | null;
}

/** Decrypted file bytes ready for MIME or Graph construction. */
export interface OutboundAttachment {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export interface BuildOutboundMessageInput {
  from: OutboundRecipient;
  to: readonly OutboundRecipient[];
  cc: readonly OutboundRecipient[];
  bcc: readonly OutboundRecipient[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  inReplyTo: string | null;
  references: readonly string[];
  attachments?: readonly OutboundAttachment[];
  now: Date;
}

export interface OutboundMessage {
  from: OutboundRecipient;
  to: OutboundRecipient[];
  cc: OutboundRecipient[];
  bcc: OutboundRecipient[];
  subject: string;
  text: string;
  html: string | null;
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  attachments: OutboundAttachment[];
  /** RFC 5322 bytes produced by nodemailer's MailComposer. */
  raw: Buffer;
  /** SMTP envelope; Bcc stays here and never in the visible headers. */
  envelope: { from: string; to: string[] };
}

function safeAddress(value: string, field: "sender" | "recipients"): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 320 || hasHeaderControlChars(trimmed)) {
    throw new MailSendValidationError("An email address is not valid.", field);
  }
  const parsed = z.email().max(320).safeParse(trimmed);
  if (!parsed.success) {
    throw new MailSendValidationError("An email address is not valid.", field);
  }
  return parsed.data;
}

function safeDisplayName(value: string | null, field: "sender" | "recipients"): string | null {
  if (value === null) return null;
  if (hasHeaderControlChars(value) || /[<>]/u.test(value)) {
    throw new MailSendValidationError("A display name is not valid.", field);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_RECIPIENT_NAME_CHARS) {
    throw new MailSendValidationError("A display name is too long.", field);
  }
  return trimmed;
}

function prepareRecipient(
  recipient: OutboundRecipient,
  field: "sender" | "recipients",
): OutboundRecipient {
  return {
    address: safeAddress(recipient.address, field),
    name: safeDisplayName(recipient.name, field),
  };
}

/**
 * Validates and de-duplicates every recipient field. Duplicates are removed
 * across To/Cc/Bcc so one address never receives the same message twice.
 */
export function prepareRecipients(
  fields: Pick<BuildOutboundMessageInput, "to" | "cc" | "bcc">,
): Pick<OutboundMessage, "to" | "cc" | "bcc"> {
  const seen = new Set<string>();
  const prepare = (list: readonly OutboundRecipient[]): OutboundRecipient[] => {
    const result: OutboundRecipient[] = [];
    for (const recipient of list) {
      const prepared = prepareRecipient(recipient, "recipients");
      const key = prepared.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(prepared);
    }
    return result;
  };

  return {
    to: prepare(fields.to),
    cc: prepare(fields.cc),
    bcc: prepare(fields.bcc),
  };
}

function safeSubject(value: string): string {
  if (hasHeaderControlChars(value)) {
    throw new MailSendValidationError("The subject contains invalid characters.", "subject");
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_DRAFT_SUBJECT_CHARS) {
    throw new MailSendValidationError("The subject is too long.", "subject");
  }
  return trimmed;
}

function senderDomain(address: string): string {
  const domain = address.split("@").pop()?.toLowerCase() ?? "";
  const labels = domain.split(".");
  const validLabel = (label: string): boolean =>
    label.length > 0 &&
    label.length <= 63 &&
    /^[a-z0-9-]+$/u.test(label) &&
    !label.startsWith("-") &&
    !label.endsWith("-");
  if (
    domain.length === 0 ||
    domain.length > 253 ||
    labels.length < 2 ||
    !labels.every(validLabel)
  ) {
    throw new MailSendValidationError("The sending address is not valid.", "sender");
  }
  return domain;
}

/** Always generated from the sender domain, never from draft content. */
export function generateMessageId(address: string): string {
  return `<${randomUUID()}@${senderDomain(address)}>`;
}

function replyValues(
  inReplyTo: string | null,
  references: readonly string[],
): { inReplyTo: string | null; references: string[] } {
  const threadParent = inReplyTo ? normaliseMessageId(inReplyTo) : null;
  if (inReplyTo && !threadParent) {
    throw new MailSendValidationError("The reply message id is not valid.", "reply");
  }

  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of references) {
    const id = normaliseMessageId(value);
    if (!id || seen.has(id)) continue;
    if (result.length >= 49 && threadParent && !seen.has(threadParent)) break;
    seen.add(id);
    result.push(id);
    if (result.length >= 50) break;
  }
  if (threadParent && !seen.has(threadParent)) result.push(threadParent);
  return { inReplyTo: threadParent, references: result };
}

function prepareAttachments(attachments: readonly OutboundAttachment[]): OutboundAttachment[] {
  if (attachments.length > MAX_DRAFT_ATTACHMENTS) {
    throw new MailSendValidationError("Too many attachments.", "attachments");
  }

  let totalBytes = 0;
  const result: OutboundAttachment[] = [];
  for (const attachment of attachments) {
    const filename = sanitizeAttachmentFilename(attachment.filename);
    if (!filename) {
      throw new MailSendValidationError("An attachment name is not valid.", "attachments");
    }
    if (attachment.content.length === 0 || attachment.content.length > MAX_ATTACHMENT_BYTES) {
      throw new MailSendValidationError("An attachment size is not valid.", "attachments");
    }
    totalBytes += attachment.content.length;
    result.push({
      filename,
      mimeType: normalizeAttachmentMimeType(attachment.mimeType),
      content: attachment.content,
    });
  }
  if (totalBytes > MAX_DRAFT_ATTACHMENT_BYTES) {
    throw new MailSendValidationError("Attachments are too large.", "attachments");
  }
  return result;
}

function buildBody(bodyHtml: string, bodyText: string): { html: string | null; text: string } {
  const html = sanitizeOutboundHtml(bodyHtml);
  let text = bodyText.trim().length > 0 ? bodyText : "";

  if (html.trim().length > 0) {
    if (text.trim().length === 0) text = htmlToPlainText(html);
    // A message that is only an image still needs a valid text alternative.
    if (text.trim().length === 0) text = " ";
    return { html, text };
  }

  if (text.trim().length === 0) return { html: null, text: "" };

  // Plain-text-only drafts still get a harmless HTML alternative.
  const escaped = escapeHtml(text).replaceAll("\n", "<br />");
  return { html: `<div>${escaped}</div>`, text };
}

/**
 * Builds the exact RFC 5322 message every provider sends.
 *
 * MailComposer handles address encoding, header folding, MIME-Version, Date and
 * the multipart/alternative structure. Bcc is present in the envelope and is
 * removed from the visible headers by MailComposer.
 */
export async function buildOutboundMessage(
  input: BuildOutboundMessageInput,
): Promise<OutboundMessage> {
  const from = prepareRecipient(input.from, "sender");
  const { to, cc, bcc } = prepareRecipients(input);
  if (to.length + cc.length + bcc.length === 0) {
    throw new MailSendValidationError("Add at least one recipient.", "recipients");
  }

  const subject = safeSubject(input.subject);
  const { inReplyTo, references } = replyValues(input.inReplyTo, input.references);
  const body = buildBody(input.bodyHtml, input.bodyText);
  const attachments = prepareAttachments(input.attachments ?? []);
  const messageId = generateMessageId(from.address);
  const envelopeRecipients = [...to, ...cc, ...bcc].map((recipient) => recipient.address);

  const composer = new MailComposer({
    from: { address: from.address, ...(from.name ? { name: from.name } : {}) },
    to: to.map((recipient) => ({
      address: recipient.address,
      ...(recipient.name ? { name: recipient.name } : {}),
    })),
    cc: cc.map((recipient) => ({
      address: recipient.address,
      ...(recipient.name ? { name: recipient.name } : {}),
    })),
    bcc: bcc.map((recipient) => ({
      address: recipient.address,
      ...(recipient.name ? { name: recipient.name } : {}),
    })),
    subject,
    text: body.text,
    ...(body.html ? { html: body.html } : {}),
    messageId,
    date: input.now,
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
    ...(attachments.length > 0
      ? {
          attachments: attachments.map((attachment) => ({
            filename: attachment.filename,
            content: attachment.content,
            contentType: attachment.mimeType,
            contentDisposition: "attachment" as const,
          })),
        }
      : {}),
    envelope: { from: from.address, to: envelopeRecipients },
    disableFileAccess: true,
    disableUrlAccess: true,
    newline: "win",
    xMailer: false,
  });

  const message = composer.compile();
  const raw = await message.build();

  return {
    from,
    to,
    cc,
    bcc,
    subject,
    text: body.text,
    html: body.html,
    messageId,
    inReplyTo,
    references,
    attachments,
    raw,
    envelope: { from: from.address, to: envelopeRecipients },
  };
}
