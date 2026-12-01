import "server-only";

import { MailSendProviderError } from "@/lib/mail/send";
import { SyncProviderError } from "@/lib/mail/sync";

const GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";

export interface GmailSendOptions {
  fetchImpl?: typeof fetch;
}

function gmailStatusError(status: number): never {
  if (status === 401 || status === 403) {
    throw new SyncProviderError(
      "Gmail rejected this connection. Reconnect the account.",
      "auth",
      status,
    );
  }
  if (status === 429) {
    throw new SyncProviderError(
      "Gmail is limiting requests. Try again shortly.",
      "network",
      status,
    );
  }
  if (status === 400 || status === 422) {
    throw new MailSendProviderError(
      "Gmail rejected this message. Check the recipients and try again.",
      "rejected",
      status,
    );
  }
  throw new SyncProviderError(
    "Gmail is temporarily unavailable. Try again shortly.",
    "network",
    status,
  );
}

/** Sends a raw RFC 5322 message through Gmail's send endpoint. */
export async function sendGmailRaw(
  accessToken: string,
  raw: Buffer,
  options: GmailSendOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(GMAIL_SEND_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ raw: raw.toString("base64url") }),
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Gmail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Gmail. Try again shortly.", "network");
  }

  if (!response.ok) gmailStatusError(response.status);
  // Gmail returns a JSON id for the sent copy, but the caller's contract is the
  // RFC 5322 Message-ID generated before sending. Do not parse provider text.
}
