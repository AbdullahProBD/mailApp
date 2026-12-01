import "server-only";

import { SyncProviderError } from "@/lib/mail/sync";
import type { MailSyncProvider } from "@/lib/mail/sync";
import {
  assessAuthentication,
  toAuthenticationResult,
  type AuthenticationSummary,
} from "@/lib/mail/authentication";
import { createImageProxyPath } from "@/lib/mail/image-proxy";
import { createLinkConfirmationPath } from "@/lib/mail/link-token";
import type { ReaderBodyResponse } from "@/lib/mail/reader";
import {
  buildReaderDocument,
  estimateReaderHeight,
  sanitizeMessageHtml,
  textMessageToHtml,
  type SanitizedMessageBody,
} from "@/lib/mail/sanitize";
import { getDb, type DbExecutor } from "@/lib/db/client";
import { getServerEnv } from "@/lib/env";
import { getMailAccount } from "@/server/repositories/mail-accounts.repository";
import { getOwnerProfile } from "@/server/repositories/owner-profile.repository";
import {
  deleteExpiredMessageBodies,
  getMessageBody,
  upsertMessageBody,
} from "@/server/repositories/message-bodies.repository";
import {
  getReaderMessage,
  isSenderImageAllowed,
  type ReaderMessage,
} from "@/server/repositories/reader.repository";
import { SyncConfigurationError } from "@/server/services/mail-sync/imap.provider";
import { createProviderForAccount } from "@/server/services/mail-sync/sync.service";

export type ReaderBodyErrorCode =
  "not-found" | "auth" | "unavailable" | "too-large" | "unsupported";

export class ReaderBodyError extends Error {
  constructor(
    message: string,
    readonly code: ReaderBodyErrorCode,
  ) {
    super(message);
    this.name = "ReaderBodyError";
  }
}

export type ReaderBodyView = ReaderBodyResponse;

export interface ReaderBodyOptions {
  /** The owner chose "Load images" for this view only. */
  allowImagesOnce?: boolean;
  now?: Date;
  db?: DbExecutor;
  provider?: MailSyncProvider;
  fetchImpl?: typeof fetch;
}

const CACHE_TTL_SECONDS = 60 * 60;

function mapProviderError(error: unknown): ReaderBodyError {
  if (error instanceof ReaderBodyError) return error;
  if (error instanceof SyncConfigurationError) {
    return new ReaderBodyError(error.message, "auth");
  }
  if (error instanceof SyncProviderError) {
    if (error.code === "auth") return new ReaderBodyError(error.message, "auth");
    if (error.message.toLowerCase().includes("too large")) {
      return new ReaderBodyError(error.message, "too-large");
    }
    return new ReaderBodyError(error.message, "unavailable");
  }
  return new ReaderBodyError(
    "The message could not be loaded from the mail server. Try again.",
    "unavailable",
  );
}

function summaryFor(message: ReaderMessage): AuthenticationSummary {
  return {
    spf: toAuthenticationResult(message.spfResult),
    dkim: toAuthenticationResult(message.dkimResult),
    dmarc: toAuthenticationResult(message.dmarcResult),
  };
}

/**
 * Loads the raw (unsanitised) body for a synced message, using the encrypted
 * cache first and the account's provider on a miss. The reader and the reply
 * composer share this path so a body fetched by either is cached once.
 */
export async function loadRawMessageBody(
  message: ReaderMessage,
  options: ReaderBodyOptions,
  db: DbExecutor = getDb(),
): Promise<{ html: string | null; text: string | null }> {
  const now = options.now ?? new Date();
  const cached = await getMessageBody(message.id, now, db);
  if (cached) {
    return { html: cached.bodyHtml, text: cached.bodyText };
  }

  let provider = options.provider;
  if (!provider) {
    const account = await getMailAccount(message.accountId, db);
    if (!account || account.providerType !== message.accountProviderType) {
      throw new ReaderBodyError("This message's account is no longer available.", "not-found");
    }
    provider = await createProviderForAccount(account, {
      now,
      db,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  }
  if (!provider.fetchBody) {
    throw new ReaderBodyError("This account cannot load message bodies.", "unsupported");
  }

  let body: { html: string | null; text: string | null };
  try {
    body = await provider.fetchBody({
      providerMessageId: message.providerMessageId,
      folderProviderId: message.folderProviderId,
    });
  } catch (error) {
    throw mapProviderError(error);
  }

  await upsertMessageBody(
    {
      messageId: message.id,
      ...(body.html !== null ? { bodyHtml: body.html } : {}),
      ...(body.text !== null ? { bodyText: body.text } : {}),
      ttlSeconds: CACHE_TTL_SECONDS,
    },
    db,
  );

  return body;
}

/**
 * Loads a message body, caches the raw provider result encrypted with a TTL,
 * then sanitises it for the sandboxed reader. Nothing from the provider is
 * returned to the browser without passing through the sanitizer.
 */
export async function getReaderBody(
  messageId: string,
  options: ReaderBodyOptions = {},
): Promise<ReaderBodyView> {
  const db = options.db ?? getDb();
  const message = await getReaderMessage(messageId, db);
  if (!message) {
    throw new ReaderBodyError("This message no longer exists.", "not-found");
  }

  const [profile, senderAllowed, body] = await Promise.all([
    getOwnerProfile(db),
    isSenderImageAllowed(message.fromAddress, db),
    loadRawMessageBody(message, options, db),
  ]);

  const authentication = summaryFor(message);
  const assessment = assessAuthentication(authentication, message.isPhishing);
  const policy = profile?.remoteImagePolicy ?? "block";
  // A failed authentication result overrides a remembered sender: images stay
  // blocked until the owner explicitly loads them for this one view.
  const allowImages =
    options.allowImagesOnce === true ||
    (assessment.risk !== "danger" && (policy === "always" || senderAllowed));

  const linkUrl = (raw: string): string | null => createLinkConfirmationPath(raw, message.id);

  let sanitized: SanitizedMessageBody;
  if (body.html) {
    sanitized = sanitizeMessageHtml(body.html, {
      loadImages: allowImages,
      imageUrl: createImageProxyPath,
      linkUrl,
    });
  } else if (body.text) {
    sanitized = {
      html: textMessageToHtml(body.text, linkUrl),
      imageCount: 0,
      blockedImageCount: 0,
      remoteHosts: [],
    };
  } else {
    sanitized = { html: "", imageCount: 0, blockedImageCount: 0, remoteHosts: [] };
  }

  const appOrigin = new URL(getServerEnv().APP_URL).origin;
  return {
    document: buildReaderDocument(sanitized.html, appOrigin),
    senderAddress: message.fromAddress,
    suggestedHeight: estimateReaderHeight(sanitized.html),
    imageCount: sanitized.imageCount,
    remoteHosts: sanitized.remoteHosts,
    allowImages,
    senderAllowed,
    remoteImagePolicy: policy,
    empty: sanitized.html.trim().length === 0,
    authentication,
    assessment,
  };
}

/** Deletes expired cached bodies; the scheduler runs this on every tick. */
export async function cleanupExpiredMessageBodies(
  now: Date = new Date(),
  db?: DbExecutor,
): Promise<number> {
  return deleteExpiredMessageBodies(now, db);
}
