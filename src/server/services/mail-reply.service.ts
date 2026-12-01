import "server-only";

import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import type { DraftRecord } from "@/lib/mail/compose";
import {
  buildReplyQuote,
  deriveReplyRecipients,
  replySubject,
  type ReplyMode,
} from "@/lib/mail/reply";
import type { MailSyncProvider } from "@/lib/mail/sync";
import { listAccountAliases } from "@/server/repositories/mail-account-aliases.repository";
import { getMailAccount } from "@/server/repositories/mail-accounts.repository";
import { createDraftWithFields } from "@/server/repositories/drafts.repository";
import { getOwnerProfile } from "@/server/repositories/owner-profile.repository";
import { getReaderMessage } from "@/server/repositories/reader.repository";
import {
  loadRawMessageBody,
  ReaderBodyError,
  type ReaderBodyErrorCode,
} from "@/server/services/mail-body.service";

export const REPLY_ERROR_CODES = [
  "not-found",
  "invalid",
  "account-unavailable",
  "unsupported",
  "body-unavailable",
] as const;
export type ReplyErrorCode = (typeof REPLY_ERROR_CODES)[number];

export type CreateReplyDraftResult =
  { ok: true; draft: DraftRecord } | { ok: false; error: ReplyErrorCode; status: number };

export interface CreateReplyDraftOptions {
  now?: Date;
  db?: DbExecutor;
  /** Test seam matching the reader's scripted provider body. */
  provider?: MailSyncProvider;
  fetchImpl?: typeof fetch;
}

const ERROR_STATUS: Record<ReplyErrorCode, number> = {
  "not-found": 404,
  invalid: 422,
  "account-unavailable": 409,
  unsupported: 422,
  "body-unavailable": 502,
};

function failure(error: ReplyErrorCode): CreateReplyDraftResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

function bodyFailure(code: ReaderBodyErrorCode): CreateReplyDraftResult | null {
  // A reply is still useful without the original body. Only a message/account
  // that disappeared between the header load and the body load must fail.
  return code === "not-found" ? failure("not-found") : null;
}

/**
 * Creates a populated reply draft from a synced message.
 *
 * The draft stores the parent id, so the existing send pipeline adds the
 * In-Reply-To/References headers. Recipients, subject and the quoted body are
 * built here; the route only learns the new draft id. Provider and body text
 * never leave this function through an error.
 */
export async function createReplyDraft(
  messageId: string,
  input: { mode: ReplyMode },
  options: CreateReplyDraftOptions = {},
): Promise<CreateReplyDraftResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();

  const message = await getReaderMessage(messageId, db);
  if (!message) return failure("not-found");

  const account = await getMailAccount(message.accountId, db);
  if (!account || account.status === "disconnected") {
    return failure("account-unavailable");
  }

  const [aliases, profile] = await Promise.all([
    listAccountAliases(account.id, db),
    getOwnerProfile(db),
  ]);

  const recipients = deriveReplyRecipients({
    mode: input.mode,
    accountAddress: account.address,
    aliases,
    ownerEmail: profile?.email ?? null,
    from: { address: message.fromAddress, name: message.fromName },
    to: message.to,
    cc: message.cc,
  });
  if (recipients.to.length + recipients.cc.length === 0) {
    return failure("invalid");
  }

  const originalSubject = (message.subject ?? "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();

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

  const quote = buildReplyQuote({
    sender: { address: message.fromAddress, name: message.fromName },
    subject: originalSubject,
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
      kind: input.mode,
      inReplyToMessageId: message.id,
      fromAliasId: null,
      to: recipients.to,
      cc: recipients.cc,
      bcc: [],
      subject: replySubject(originalSubject),
      bodyHtml: quote.bodyHtml,
      bodyText: quote.bodyText,
    },
    db,
  ).catch((error: unknown) => {
    // Stored message JSON is untrusted. A recipient list that cannot satisfy
    // the draft schema fails as a safe validation error, not an unhandled 500.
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
