import "server-only";

import { z } from "zod";

import { getDb, type DbExecutor } from "@/lib/db/client";
import type { DraftRecord } from "@/lib/mail/compose";
import {
  buildEditBody,
  buildOwnerAddressSet,
  deriveEditRecipients,
  editAliasId,
  editSubject,
  normalizeMailAddress,
} from "@/lib/mail/edit-as-new";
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

export const EDIT_ERROR_CODES = [
  "not-found",
  "invalid",
  "account-unavailable",
  "unsupported",
  "body-unavailable",
] as const;
export type EditErrorCode = (typeof EDIT_ERROR_CODES)[number];

export type CreateEditDraftResult =
  { ok: true; draft: DraftRecord } | { ok: false; error: EditErrorCode; status: number };

export interface CreateEditDraftOptions {
  now?: Date;
  db?: DbExecutor;
  /** Test seam matching the reader's scripted provider body. */
  provider?: MailSyncProvider;
  fetchImpl?: typeof fetch;
}

const ERROR_STATUS: Record<EditErrorCode, number> = {
  "not-found": 404,
  invalid: 422,
  "account-unavailable": 409,
  unsupported: 422,
  "body-unavailable": 502,
};

function failure(error: EditErrorCode): CreateEditDraftResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

function bodyFailure(code: ReaderBodyErrorCode): CreateEditDraftResult | null {
  // Editing is still useful without the original body. Only a message or
  // account that disappeared between the header load and the body load fails.
  return code === "not-found" ? failure("not-found") : null;
}

/**
 * Creates a populated "edit as new" draft from a message the owner sent.
 *
 * The draft is unthreaded (`kind: "new"`, no parent id) and copies the original
 * To/Cc split, subject and plain body without a quote header. Provider and body
 * text never leave this function through an error.
 */
export async function createEditDraft(
  messageId: string,
  options: CreateEditDraftOptions = {},
): Promise<CreateEditDraftResult> {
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

  const ownerInput = {
    accountAddress: account.address,
    aliases,
    ownerEmail: profile?.email ?? null,
  };
  const from = normalizeMailAddress(message.fromAddress);
  if (!from || !buildOwnerAddressSet(ownerInput).has(from)) {
    // Received mail is not editable. The error never carries the address.
    return failure("invalid");
  }

  const recipients = deriveEditRecipients({
    ...ownerInput,
    to: message.to,
    cc: message.cc,
  });
  if (recipients.to.length + recipients.cc.length === 0) {
    return failure("invalid");
  }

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
    // Auth, network, size and unsupported-provider failures degrade to an
    // empty body. The provider's message never reaches the client.
  }

  const editBody = buildEditBody(body);

  const created = await createDraftWithFields(
    {
      accountId: account.id,
      kind: "new",
      inReplyToMessageId: null,
      fromAliasId: editAliasId(message.fromAddress, aliases),
      to: recipients.to,
      cc: recipients.cc,
      bcc: [],
      subject: editSubject(message.subject),
      bodyHtml: editBody.bodyHtml,
      bodyText: editBody.bodyText,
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
