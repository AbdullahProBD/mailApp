import "server-only";

import { MailSendProviderError } from "@/lib/mail/send";
import { SyncProviderError } from "@/lib/mail/sync";
import type { OutboundMessage, OutboundRecipient } from "./message";

const GRAPH_SEND_URL = "https://graph.microsoft.com/v1.0/me/sendMail";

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

  return {
    message: {
      subject: message.subject,
      body: message.html
        ? { contentType: "HTML", content: message.html }
        : { contentType: "Text", content: message.text },
      from: graphAddress(message.from),
      toRecipients: graphRecipients(message.to),
      ccRecipients: graphRecipients(message.cc),
      bccRecipients: graphRecipients(message.bcc),
      ...(headers.length > 0 ? { internetMessageHeaders: headers } : {}),
    },
    saveToSentItems: true,
  };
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
