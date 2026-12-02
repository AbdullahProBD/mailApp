import "server-only";

import { MailSendProviderError, MailSendValidationError } from "@/lib/mail/send";
import { SyncProviderError } from "@/lib/mail/sync";
import type { OutboundAttachment, OutboundMessage, OutboundRecipient } from "./message";

const GRAPH_SEND_URL = "https://graph.microsoft.com/v1.0/me/sendMail";

/**
 * Graph's JSON `sendMail` accepts a small message envelope. Attachments are
 * base64-inflated, so a draft that is fine for SMTP/Gmail can still exceed the
 * JSON request limit. Fail with a validation error instead of a provider 413.
 */
export const MAX_GRAPH_JSON_BYTES = 3 * 1024 * 1024;

export interface GraphSendOptions {
  fetchImpl?: typeof fetch;
}

interface GraphEmailAddress {
  address: string;
  name?: string;
}

function graphAddress(recipient: OutboundRecipient): { emailAddress: GraphEmailAddress } {
  return {
    emailAddress: {
      address: recipient.address,
      ...(recipient.name ? { name: recipient.name } : {}),
    },
  };
}

function graphRecipients(
  recipients: readonly OutboundRecipient[],
): { emailAddress: GraphEmailAddress }[] {
  return recipients.map(graphAddress);
}

function graphAttachments(attachments: readonly OutboundAttachment[]): {
  "@odata.type": string;
  name: string;
  contentType: string;
  contentBytes: string;
}[] {
  return attachments.map((attachment) => ({
    "@odata.type": "#microsoft.graph.fileAttachment",
    name: attachment.filename,
    contentType: attachment.mimeType,
    contentBytes: attachment.content.toString("base64"),
  }));
}

function graphStatusError(status: number): never {
  if (status === 401 || status === 403) {
    throw new SyncProviderError(
      "Microsoft rejected this connection. Reconnect the account.",
      "auth",
      status,
    );
  }
  if (status === 429) {
    throw new SyncProviderError(
      "Microsoft is limiting requests. Try again shortly.",
      "network",
      status,
    );
  }
  if (status === 400 || status === 422) {
    throw new MailSendProviderError(
      "Microsoft rejected this message. Check the recipients and try again.",
      "rejected",
      status,
    );
  }
  throw new SyncProviderError(
    "Microsoft mail is temporarily unavailable. Try again shortly.",
    "network",
    status,
  );
}

/**
 * Graph's JSON sendMail payload. The body is HTML when available and plain
 * text otherwise; Graph accepts one body part per message.
 */
export function buildGraphSendPayload(message: OutboundMessage): Record<string, unknown> {
  const headers: { name: string; value: string }[] = [];
  if (message.inReplyTo) {
    headers.push({ name: "In-Reply-To", value: message.inReplyTo });
  }
  if (message.references.length > 0) {
    headers.push({ name: "References", value: message.references.join(" ") });
  }

  // Reject before building megabytes of base64 when the raw attachment bytes
  // already cannot fit once encoded. Base64 is 4 bytes per 3 input bytes; the
  // margin leaves room for the JSON envelope and body.
  const attachmentBytes = message.attachments.reduce(
    (total, attachment) => total + attachment.content.length,
    0,
  );
  const estimatedBase64Bytes = Math.ceil(attachmentBytes / 3) * 4;
  if (estimatedBase64Bytes > MAX_GRAPH_JSON_BYTES - 64 * 1024) {
    throw new MailSendValidationError(
      "Attachments are too large for Microsoft Graph. Remove some files or send through another account.",
      "attachments",
    );
  }

  const payload: Record<string, unknown> = {
    message: {
      subject: message.subject,
      body: message.html
        ? { contentType: "HTML", content: message.html }
        : { contentType: "Text", content: message.text },
      from: graphAddress(message.from),
      toRecipients: graphRecipients(message.to),
      ccRecipients: graphRecipients(message.cc),
      bccRecipients: graphRecipients(message.bcc),
      ...(message.attachments.length > 0
        ? { attachments: graphAttachments(message.attachments) }
        : {}),
      ...(headers.length > 0 ? { internetMessageHeaders: headers } : {}),
    },
    saveToSentItems: true,
  };

  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_GRAPH_JSON_BYTES) {
    throw new MailSendValidationError(
      "Attachments are too large for Microsoft Graph. Remove some files or send through another account.",
      "attachments",
    );
  }
  return payload;
}

/** Sends one already-validated message through Microsoft Graph. */
export async function sendGraphMessage(
  accessToken: string,
  message: OutboundMessage,
  options: GraphSendOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(GRAPH_SEND_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(buildGraphSendPayload(message)),
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Microsoft mail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Microsoft mail. Try again shortly.", "network");
  }

  if (!response.ok) graphStatusError(response.status);
  // Graph returns 202 with no body. Do not parse provider text.
}
