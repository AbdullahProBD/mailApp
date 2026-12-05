import "server-only";

import { z } from "zod";

import { CryptoError, decryptBytes } from "@/lib/crypto";
import { getDb, type DbExecutor } from "@/lib/db/client";
import { getServerEnv } from "@/lib/env";
import { MAX_DRAFT_ATTACHMENT_BYTES } from "@/lib/mail/attachments";
import type { DraftRecord } from "@/lib/mail/compose";
import { logger } from "@/lib/logger";
import {
  MAIL_SEND_ERROR_CODES,
  MailSendProviderError,
  MailSendValidationError,
  isDefinitiveSendFailure,
  replyHeaders,
  type MailSendErrorCode,
} from "@/lib/mail/send";
import { SyncProviderError } from "@/lib/mail/sync";
import { appendAuditEntry } from "@/server/repositories/audit-log.repository";
import { listAccountAliases } from "@/server/repositories/mail-account-aliases.repository";
import {
  getMailAccount,
  getMailAccountCredentials,
  setMailAccountStatus,
  type MailAccount,
} from "@/server/repositories/mail-accounts.repository";
import { getDraft } from "@/server/repositories/drafts.repository";
import { listDraftAttachmentCiphertexts } from "@/server/repositories/draft-attachments.repository";
import {
  claimDraftSend,
  completeDraftSend,
  findSendReceipt,
  markDraftSendClaimUnknown,
  releaseDraftSendClaim,
  warnClaimCleanupFailed,
} from "@/server/repositories/draft-send.repository";
import { getReplySourceMessage } from "@/server/repositories/mail-send.repository";
import { getOwnerProfile } from "@/server/repositories/owner-profile.repository";
import {
  releaseSendQuota,
  reserveSendQuota,
  type SendQuotaReservation,
} from "@/server/repositories/send-quota.repository";
import { getFreshOAuthAccessToken } from "@/server/services/mail-oauth-tokens.service";
import type { ImapClientFactory } from "@/server/services/mail-sync/imap.provider";
import { sendGmailRaw } from "./gmail.provider";
import { sendGraphMessage } from "./graph.provider";
import { buildOutboundMessage, type OutboundAttachment, type OutboundMessage } from "./message";
import { isSendPaused } from "./send-pause.service";
import {
  sendSmtpMessage,
  SmtpConfigurationError,
  type SmtpTransportFactory,
} from "./smtp.provider";

export interface SendDraftOptions {
  now?: Date;
  db?: DbExecutor;
  /** Test seam for OAuth token refresh and provider requests. */
  fetchImpl?: typeof fetch;
  /** Test seam for IMAP/SMTP delivery. */
  smtpTransportFactory?: SmtpTransportFactory;
  imapClientFactory?: ImapClientFactory;
}

export type SendDraftServiceResult =
  | { ok: true; messageId: string; draftRetained?: boolean }
  | { ok: false; error: MailSendErrorCode; status: number };

const ERROR_STATUS: Record<MailSendErrorCode, number> = {
  invalid: 422,
  "not-found": 404,
  conflict: 409,
  "recipients-required": 422,
  "account-unavailable": 409,
  "account-needs-reauth": 409,
  "smtp-not-configured": 422,
  "smtp-credentials-missing": 422,
  "provider-auth": 502,
  "provider-network": 502,
  "provider-timeout": 504,
  "provider-rejected": 422,
  "send-failed": 500,
  "rate-limited": 429,
  // The owner-wide emergency stop uses 423 Locked: the request is valid but
  // sending is deliberately unavailable until the owner resumes.
  "send-paused": 423,
  "send-in-progress": 409,
  "send-unknown": 409,
};

function failure(error: MailSendErrorCode): SendDraftServiceResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

/**
 * Internal result of the claimed pipeline. `reservation` is non-null once a
 * quota slot was consumed, so the caller can refund only a slot it actually
 * took. A quota rejection never reserves and must not be refunded as if a
 * provider attempt had failed.
 */
interface ClaimedSendOutcome {
  result: SendDraftServiceResult;
  reservation: SendQuotaReservation | null;
}

function claimedFailure(error: MailSendErrorCode): ClaimedSendOutcome {
  return { result: failure(error), reservation: null };
}

function providerFailure(error: unknown): { error: MailSendErrorCode; auth: boolean } {
  if (error instanceof MailSendProviderError) {
    switch (error.failure) {
      case "auth":
        return { error: "provider-auth", auth: true };
      case "network":
        return { error: "provider-network", auth: false };
      case "timeout":
        return { error: "provider-timeout", auth: false };
      case "rejected":
        return { error: "provider-rejected", auth: false };
      case "unknown":
        return { error: "send-failed", auth: false };
    }
  }
  if (error instanceof SyncProviderError) {
    switch (error.code) {
      case "auth":
        return { error: "provider-auth", auth: true };
      case "network":
        return { error: "provider-network", auth: false };
      case "timeout":
        return { error: "provider-timeout", auth: false };
      case "unknown":
        return { error: "send-failed", auth: false };
    }
  }
  if (error instanceof SmtpConfigurationError) {
    return {
      error: error.reason === "server-missing" ? "smtp-not-configured" : "smtp-credentials-missing",
      auth: false,
    };
  }
  if (error instanceof MailSendValidationError) {
    return { error: "invalid", auth: false };
  }
  return { error: "send-failed", auth: false };
}

async function deliver(
  account: MailAccount,
  message: OutboundMessage,
  options: SendDraftOptions,
): Promise<void> {
  const now = options.now ?? new Date();
  const db = options.db;

  if (account.providerType === "gmail" || account.providerType === "microsoft") {
    // The same refresh-and-persist path used by sync, so a rotated token is
    // shared between reading and sending.
    const accessToken = await getFreshOAuthAccessToken(account.id, account.providerType, {
      now,
      ...(db ? { db } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    if (account.providerType === "gmail") {
      await sendGmailRaw(accessToken, message.raw, {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      return;
    }
    await sendGraphMessage(accessToken, message, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    return;
  }

  const { credentials } = await getMailAccountCredentials(account.id, db);
  await sendSmtpMessage(account, credentials, message, {
    ...(options.smtpTransportFactory ? { transportFactory: options.smtpTransportFactory } : {}),
    ...(options.imapClientFactory ? { imapClientFactory: options.imapClientFactory } : {}),
  });
}

/**
 * Runs the existing send pipeline after the draft claim has been taken.
 * Definitive failures are cleaned up by `sendDraft`; this function only maps
 * the outcome.
 */
async function sendClaimedDraft(
  draftId: string,
  input: { version: number; idempotencyKey: string },
  options: SendDraftOptions,
  db: DbExecutor,
  now: Date,
): Promise<ClaimedSendOutcome> {
  let draft: DraftRecord | null;
  try {
    draft = await getDraft(draftId, db);
  } catch (error) {
    // Stored JSON is re-validated on read. A malformed row must fail safely,
    // not crash the route or reach the provider.
    return claimedFailure(error instanceof z.ZodError ? "invalid" : "send-failed");
  }
  if (!draft) return claimedFailure("not-found");
  if (draft.version !== input.version) return claimedFailure("conflict");

  if (draft.to.length + draft.cc.length + draft.bcc.length === 0) {
    return claimedFailure("recipients-required");
  }

  const account = await getMailAccount(draft.accountId, db);
  if (!account || account.status === "disconnected") {
    return claimedFailure("account-unavailable");
  }
  if (account.status === "needs_reauth") {
    return claimedFailure("account-needs-reauth");
  }

  let from = { address: account.address, name: account.displayName };
  if (draft.fromAliasId) {
    const aliases = await listAccountAliases(account.id, db);
    const alias = aliases.find((entry) => entry.id === draft.fromAliasId);
    if (!alias) return claimedFailure("account-unavailable");
    from = { address: alias.address, name: alias.displayName ?? account.displayName };
  }

  const parent = draft.inReplyToMessageId
    ? await getReplySourceMessage(draft.inReplyToMessageId, db)
    : null;
  // A parent from another account or removed by a later sync must not block the
  // send. It only means the message loses threading headers.
  const threading = replyHeaders(parent && parent.accountId === draft.accountId ? parent : null);

  // Attachment ciphertext is decrypted only here, immediately before message
  // construction. A tampered row fails as a safe validation error and the
  // draft is retained.
  let attachments: OutboundAttachment[];
  try {
    const stored = await listDraftAttachmentCiphertexts(draftId, db);
    let totalBytes = 0;
    attachments = stored.map((attachment) => {
      const content = decryptBytes(attachment.contentEncrypted, {
        table: "draft_attachments",
        rowId: attachment.id,
      });
      if (content.length !== attachment.sizeBytes) throw new CryptoError();
      totalBytes += content.length;
      return { filename: attachment.filename, mimeType: attachment.mimeType, content };
    });
    if (totalBytes > MAX_DRAFT_ATTACHMENT_BYTES) return claimedFailure("invalid");
  } catch (error) {
    return claimedFailure(error instanceof CryptoError ? "invalid" : "send-failed");
  }

  let message: OutboundMessage;
  try {
    message = await buildOutboundMessage({
      from,
      to: draft.to,
      cc: draft.cc,
      bcc: draft.bcc,
      subject: draft.subject,
      bodyHtml: draft.bodyHtml,
      bodyText: draft.bodyText,
      inReplyTo: threading.inReplyTo,
      references: threading.references,
      attachments,
      now,
    });
  } catch (error) {
    const mapped = providerFailure(error);
    return { result: failure(mapped.error), reservation: null };
  }

  // All local validation and message construction succeeded. Reserve the
  // account's single daily/pacing slot immediately before the provider call, so
  // malformed drafts and attachment failures never consume quota and an
  // overlapping send cannot race past the cap. The owner's scheduling setting
  // is authoritative; the environment cap only bootstraps an unclaimed install.
  const env = getServerEnv();
  const profile = await getOwnerProfile(db);
  const reserved = await reserveSendQuota(
    account.id,
    now,
    profile?.defaultDailySendCap ?? env.SEND_DAILY_CAP,
    env.SEND_MIN_INTERVAL_SECONDS,
    db,
  );
  if (!reserved.ok) {
    // Both cap exhaustion and pacing reuse the existing 429 code. Nothing was
    // reserved, so `sendDraft` only releases the draft claim and never refunds.
    return { result: failure("rate-limited"), reservation: null };
  }
  const reservation: SendQuotaReservation = {
    accountId: account.id,
    quotaDate: reserved.quotaDate,
  };

  try {
    await deliver(account, message, { ...options, now });
  } catch (error) {
    const mapped = providerFailure(error);
    if (mapped.auth) {
      await setMailAccountStatus(account.id, "needs_reauth", db);
    }
    return {
      result: { ok: false, error: mapped.error, status: ERROR_STATUS[mapped.error] },
      reservation,
    };
  }

  // Provider acceptance is the point of no return. Record the receipt and
  // perform the version-checked deletion atomically; a newer autosave retains
  // the draft but the key is still spent.
  const completed = await completeDraftSend(
    {
      draftId,
      idempotencyKey: input.idempotencyKey,
      version: input.version,
      messageId: message.messageId,
    },
    db,
  );

  try {
    await appendAuditEntry(
      {
        action: "mail.message.sent",
        actor: "owner",
        targetType: "mail_draft",
        targetId: draftId,
        metadata: {
          provider: account.providerType,
          messageId: completed.messageId,
          draftRetained: !completed.deleted,
        },
      },
      db,
    );
  } catch {
    // The provider already accepted the message; an audit hiccup must not turn
    // a successful send into a failure the client might retry.
    logger.warn({ event: "mail.send.audit_failed" }, "Could not append send audit entry");
  }
  return {
    result: {
      ok: true,
      messageId: completed.messageId,
      ...(completed.deleted ? {} : { draftRetained: true }),
    },
    reservation,
  };
}

/**
 * Sends one saved draft at most once per idempotency key.
 *
 * A receipt short-circuits a repeat key before the draft is loaded. Otherwise
 * one live claim owns the send; every validation failure that proves nothing
 * was delivered releases it for the same key, while network/timeout/catch-all
 * failures keep an explicit unknown state that is never resent automatically.
 * This is not exactly-once: the provider call itself can still be ambiguous.
 */
export async function sendDraft(
  draftId: string,
  input: { version: number; idempotencyKey: string },
  options: SendDraftOptions = {},
): Promise<SendDraftServiceResult> {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();

  try {
    const receipt = await findSendReceipt(input.idempotencyKey, db);
    if (receipt) {
      // A key is scoped to the draft it was generated for. A reused key must
      // never turn a different draft into a silent no-op or reveal its message.
      if (receipt.draftId !== draftId) return failure("invalid");
      return { ok: true, messageId: receipt.messageId };
    }
  } catch {
    return failure("send-failed");
  }

  // The emergency stop is checked after the receipt replay (a completed key
  // must keep returning its receipt) and before any claim or quota reservation.
  // A read failure fails closed: never send if the pause flag cannot be checked.
  try {
    if (await isSendPaused(db)) return failure("send-paused");
  } catch {
    return failure("send-failed");
  }

  let claim;
  try {
    claim = await claimDraftSend(draftId, input.idempotencyKey, { now, db });
  } catch {
    return failure("send-failed");
  }
  if (!claim.ok) {
    return claim.error === "draft-missing" ? failure("not-found") : failure(claim.error);
  }

  let outcome: ClaimedSendOutcome;
  try {
    outcome = await sendClaimedDraft(draftId, input, options, db, now);
  } catch {
    // An unexpected error after the claim is deliberately unknown: it may have
    // happened after the provider accepted the message. Any reservation already
    // taken stays consumed, which is the safe choice for an unknown outcome.
    try {
      await markDraftSendClaimUnknown(draftId, input.idempotencyKey, { now, db });
    } catch {
      warnClaimCleanupFailed("mail.send.claim_unknown_failed");
    }
    return failure("send-failed");
  }

  const result = outcome.result;
  if (!result.ok) {
    const definitive = isDefinitiveSendFailure(result.error);
    // A definitive failure proves the provider did not deliver. Refund exactly
    // the slot this attempt reserved; a quota rejection has no reservation and
    // an ambiguous/unknown outcome keeps its slot consumed.
    if (definitive && outcome.reservation) {
      try {
        await releaseSendQuota(outcome.reservation.accountId, outcome.reservation.quotaDate, db);
      } catch {
        // Keeping the slot consumed is safe: a retry may be rate-limited until
        // the next UTC day rather than exceeding the configured cap.
        warnClaimCleanupFailed("mail.send.quota_refund_failed");
      }
    }

    try {
      if (definitive) {
        await releaseDraftSendClaim(draftId, input.idempotencyKey, db);
      } else {
        await markDraftSendClaimUnknown(draftId, input.idempotencyKey, { now, db });
      }
    } catch {
      // Keeping the claim is the safe failure: a retry will be told the
      // outcome is unknown instead of sending again.
      warnClaimCleanupFailed("mail.send.claim_cleanup_failed");
    }
  }
  return result;
}

export const __test = {
  ERROR_STATUS,
  providerFailure,
  // Keep the union checked if a future route maps statuses itself.
  codes: MAIL_SEND_ERROR_CODES,
};
