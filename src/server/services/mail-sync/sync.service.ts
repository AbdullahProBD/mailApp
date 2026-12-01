import "server-only";

import { SyncProviderError } from "@/lib/mail/sync";
import type { MailSyncProvider, SyncResultSummary } from "@/lib/mail/sync";
import { MAX_SYNC_MESSAGES_PER_RUN } from "@/lib/mail/sync";
import {
  claimSyncLease,
  completeSyncSuccess,
  getSyncStatus,
  persistSyncBatch,
  recordSyncFailure,
  upsertSyncFolders,
} from "@/server/repositories/mail-sync.repository";
import {
  getMailAccount,
  getMailAccountCredentials,
  recordMailAccountSync,
  setMailAccountStatus,
  type MailAccount,
} from "@/server/repositories/mail-accounts.repository";
import {
  CONNECTION_ERROR_MESSAGES,
  classifyConnectionError,
  type MailConnectionError,
} from "@/server/services/mail-connection.service";
import { createGmailProvider } from "./gmail.provider";
import { createGraphProvider } from "./graph.provider";
import { createImapProvider, SyncConfigurationError } from "./imap.provider";
import { getFreshOAuthAccessToken } from "@/server/services/mail-oauth-tokens.service";
import type { DbExecutor } from "@/lib/db/client";

export type SyncFailureCode =
  | "account-not-found"
  | "locked"
  | "credentials"
  | "oauth"
  | "auth"
  | "tls"
  | "network"
  | "timeout"
  | "unknown";

export type SyncRunResult =
  { ok: true; summary: SyncResultSummary } | { ok: false; error: SyncFailureCode; message: string };

export interface SyncMailAccountOptions {
  now?: Date;
  leaseMs?: number;
  limit?: number;
  provider?: MailSyncProvider;
  db?: DbExecutor;
  /** Test seam for OAuth API providers; production uses the global fetch. */
  fetchImpl?: typeof fetch;
}

const LEASE_MS = 5 * 60_000;

export interface ProviderAccountOptions {
  now?: Date;
  db?: DbExecutor;
  fetchImpl?: typeof fetch;
}

/**
 * Builds the provider for one account. Sync and the reader both use this so
 * token refresh and credential handling cannot diverge between the two paths.
 */
export async function createProviderForAccount(
  account: MailAccount,
  options: ProviderAccountOptions = {},
): Promise<MailSyncProvider> {
  const now = options.now ?? new Date();
  const db = options.db;
  const { credentials, oauthTokens } = await getMailAccountCredentials(account.id, db);

  if (account.providerType === "gmail" || account.providerType === "microsoft") {
    if (!oauthTokens) {
      throw new SyncConfigurationError(
        "Reconnect this account to sign in again.",
        "credentials-missing",
      );
    }
    const accessToken = await getFreshOAuthAccessToken(account.id, account.providerType, {
      now,
      ...(db ? { db } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    return account.providerType === "gmail"
      ? createGmailProvider(
          { address: account.address, accessToken },
          options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
        )
      : createGraphProvider(
          { address: account.address, accessToken },
          options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
        );
  }

  if (!credentials) {
    throw new SyncConfigurationError(
      "This account needs an app password to sync over IMAP.",
      "credentials-missing",
    );
  }
  return createImapProvider({
    address: account.address,
    providerType: account.providerType,
    credentials,
  });
}

function failure(error: MailConnectionError | "unknown"): {
  code: SyncFailureCode;
  message: string;
} {
  if (error === "unknown" || error === "invalid") {
    return { code: "unknown", message: "Sync failed. Try again in a few minutes." };
  }
  return { code: error, message: CONNECTION_ERROR_MESSAGES[error] };
}

/**
 * Runs one bounded sync for an account. A database lease prevents overlapping
 * runs, and every failure is stored as a friendly message plus a backoff time.
 */
export async function syncMailAccount(
  accountId: string,
  options: SyncMailAccountOptions = {},
): Promise<SyncRunResult> {
  const now = options.now ?? new Date();
  const db = options.db;
  const account = await getMailAccount(accountId, db);
  if (!account) {
    return { ok: false, error: "account-not-found", message: "That account no longer exists." };
  }

  const claimed = await claimSyncLease(accountId, options.leaseMs ?? LEASE_MS, now, db);
  if (!claimed) {
    return {
      ok: false,
      error: "locked",
      message: "A sync is already running for this account.",
    };
  }

  const startedAt = Date.now();
  const status = await getSyncStatus(accountId, db);
  const cursor = status?.cursor ?? {};

  try {
    let provider = options.provider;
    if (!provider) {
      provider = await createProviderForAccount(account, {
        now,
        ...(db ? { db } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    }

    const batch = await provider.sync({
      cursor,
      now,
      limit: options.limit ?? MAX_SYNC_MESSAGES_PER_RUN,
    });
    const folderIds = await upsertSyncFolders(accountId, batch.folders, db);
    const persisted = await persistSyncBatch(
      accountId,
      {
        messages: batch.messages,
        removedMessageIds: batch.removedMessageIds ?? [],
        resetFolderProviderIds: batch.resetFolderProviderIds ?? [],
      },
      folderIds,
      db,
    );
    const summary: SyncResultSummary = {
      folders: batch.folders.length,
      messages: persisted.written,
      removed: persisted.removed,
      durationMs: Date.now() - startedAt,
    };

    await completeSyncSuccess(accountId, { cursor: batch.cursor, result: { ...summary }, now }, db);
    await recordMailAccountSync(accountId, now, db);
    await setMailAccountStatus(accountId, "active", db);
    return { ok: true, summary };
  } catch (error) {
    let code: SyncFailureCode;
    let message: string;

    if (error instanceof SyncProviderError) {
      code = error.code;
      message = error.message;
    } else if (error instanceof SyncConfigurationError) {
      code = error.reason === "credentials-missing" ? "oauth" : "credentials";
      message = error.message;
    } else {
      const classified = failure(classifyConnectionError(error));
      code = classified.code;
      message = classified.message;
    }

    await recordSyncFailure(accountId, message, now, db);
    await setMailAccountStatus(
      accountId,
      code === "auth" || code === "oauth" || code === "credentials" ? "needs_reauth" : "error",
      db,
    );
    return { ok: false, error: code, message };
  }
}
