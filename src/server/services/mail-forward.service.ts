import "server-only";

import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import type { DraftRecord } from "@/lib/mail/compose";
import { buildForwardQuote, forwardSubject } from "@/lib/mail/forward";
import type { MailSyncProvider } from "@/lib/mail/sync";
import { getMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields } from "@/server/repositories/drafts.repository";
import { getOwnerProfile } from "@/server/repositories/owner-profile.repository";
import { getReaderMessage } from "@/server/repositories/reader.repository";
import {
  loadRawMessageBody,
  ReaderBodyError,
  type ReaderBodyErrorCode,
} from "@/server/services/mail-body.service";

export const FORWARD_ERROR_CODES = [
  "not-found",
  "invalid",
  "account-unavailable",
  "unsupported",
  "body-unavailable",
] as const;
export type ForwardErrorCode = (typeof FORWARD_ERROR_CODES)[number];

export type CreateForwardDraftResult =
  { ok: true; draft: DraftRecord } | { ok: false; error: ForwardErrorCode; status: number };

export interface CreateForwardDraftOptions {
  now?: Date;
  db?: DbExecutor;
  /** Test seam matching the reader's scripted provider body. */
  provider?: MailSyncProvider;
  fetchImpl?: typeof fetch;
}

const ERROR_STATUS: Record<ForwardErrorCode, number> = {
  "not-found": 404,
  invalid: 422,
  "account-unavailable": 409,
  unsupported: 422,
  "body-unavailable": 502,
};

function failure(error: ForwardErrorCode): CreateForwardDraftResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

function bodyFailure(code: ReaderBodyErrorCode): CreateForwardDraftResult | null {
  // A forward is still useful without the original body. Only a message or
  // account that disappeared between the header load and the body load fails.
  return code === "not-found" ? failure("not-found") : null;
}

/**
 * Creates a populated forward draft from a synced message.
 *
 * Recipients start empty and the draft carries no parent id, so the send
 * pipeline emits no In-Reply-To/References headers. The route only learns the
 * new draft id; provider and body text never leave through an error.
 */
export async function createForwardDraft(
  messageId: string,
  options: CreateForwardDraftOptions = {},
): Promise<CreateForwardDraftResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();

  const message = await getReaderMessage(messageId, db);
  if (!message) return failure("not-found");

  const account = await getMailAccount(message.accountId, db);
  if (!account || account.status === "disconnected") {
    return failure("account-unavailable");
  }

  const profile = await getOwnerProfile(db);

  let body: { html: string | null; text: string | null } = { html: null, text: null };
  try {
    body = await loadRawMessageBody(
      message,
      {
        now,
        db,
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      },
      db,
    );
  } catch (error) {
    if (error instanceof ReaderBodyError) {
      const failed = bodyFailure(error.code);
      if (failed) return failed;
    }
    // Auth, network, size and unsupported-provider failures degrade to a
    // header-only quote. The provider's message never reaches the client.
  }

  const quote = buildForwardQuote({
    from: { address: message.fromAddress, name: message.fromName },
    to: message.to,
    cc: message.cc,
    subject: message.subject,
    receivedAt: message.receivedAt,
    timeZone: profile?.timezone ?? "UTC",
    locale: profile?.locale ?? null,
    hourCycle: profile?.hourCycle ?? 24,
    html: body.html,
    text: body.text,
  });

  const created = await createDraftWithFields(
    {
      accountId: account.id,
      kind: "forward",
      inReplyToMessageId: null,
      fromAliasId: null,
      to: [],
      cc: [],
      bcc: [],
      subject: forwardSubject(message.subject),
      bodyHtml: quote.bodyHtml,
      bodyText: quote.bodyText,
    },
    db,
  ).catch((error: unknown) => {
    // Stored message JSON is untrusted. A value that cannot satisfy the draft
    // schema fails as a safe validation error, not an unhandled 500.
    if (error instanceof z.ZodError) {
      return { ok: false as const, error: "invalid" as const };
    }
    throw error;
  });
  if (!created.ok) {
    return failure(created.error === "account-not-found" ? "account-unavailable" : "invalid");
  }
  return { ok: true, draft: created.draft };
}

export const __test = { ERROR_STATUS, bodyFailure };
