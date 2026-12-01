import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import {
  SyncProviderError,
  type MailActionDestination,
  type MailActionKind,
  type MailFolderKind,
  type MailSyncProvider,
  type SyncMailAction,
} from "@/lib/mail/sync";
import {
  createActionUndo,
  deleteActionUndo,
  ensureActionFolder,
  findActionFolder,
  getActionFolder,
  getActionThread,
  getActionUndo,
  recomputeThreadAggregates,
  setMessageFlags,
  setMessageLocation,
  type ActionFolder,
  type ActionMessage,
  type ActionThread,
  type UndoState,
} from "@/server/repositories/mail-actions.repository";
import {
  getMailAccount,
  setMailAccountStatus,
  type MailAccount,
} from "@/server/repositories/mail-accounts.repository";
import {
  listMailboxNavigation,
  type MailboxNavigation,
} from "@/server/repositories/mailbox.repository";
import { classifyConnectionError } from "@/server/services/mail-connection.service";
import { SyncConfigurationError } from "@/server/services/mail-sync/imap.provider";
import { createProviderForAccount } from "@/server/services/mail-sync/sync.service";

export const UNDO_WINDOW_MS = 30 * 60_000;

export interface MailActionInput {
  kind: MailActionKind;
  folderId?: string | null;
  /** Current mailbox scope, used to refresh the matching navigation counts. */
  scopeAccountId?: string | null;
}

export interface MailActionOptions {
  now?: Date;
  db?: DbExecutor;
  /** Test seam: production builds the provider from the stored account. */
  provider?: MailSyncProvider;
  fetchImpl?: typeof fetch;
}

export type MailActionErrorCode =
  "not-found" | "invalid" | "unsupported" | "auth" | "provider" | "expired";

export type MailActionResult =
  | { ok: true; threadId: string; undoId: string; navigation: MailboxNavigation }
  | { ok: false; code: MailActionErrorCode; message: string; status: number };

function failure(code: MailActionErrorCode, message: string, status: number): MailActionResult {
  return { ok: false, code, message, status };
}

function isMoveAction(
  kind: MailActionKind,
): kind is "archive" | "trash" | "spam" | "not-spam" | "move" {
  return (
    kind === "archive" ||
    kind === "trash" ||
    kind === "spam" ||
    kind === "not-spam" ||
    kind === "move"
  );
}

function standardFolder(kind: MailActionKind): MailFolderKind | null {
  switch (kind) {
    case "archive":
      return "archive";
    case "trash":
      return "trash";
    case "spam":
      return "spam";
    case "not-spam":
      return "inbox";
    default:
      return null;
  }
}

async function resolveDestination(
  thread: ActionThread,
  provider: MailSyncProvider,
  input: MailActionInput,
  db: DbExecutor,
): Promise<ActionFolder | null> {
  if (input.kind === "move") {
    if (!input.folderId) return null;
    return getActionFolder(thread.accountId, input.folderId, db);
  }
  const kind = standardFolder(input.kind);
  if (!kind) return null;
  const cached = await findActionFolder(thread.accountId, kind, db);
  if (cached) return cached;
  const fallback = provider.actionDestination?.(kind);
  return fallback ? ensureActionFolder(thread.accountId, fallback, db) : null;
}

function actionForMessage(
  message: ActionMessage,
  kind: MailActionKind,
  destination: ActionFolder | null,
): SyncMailAction | null {
  switch (kind) {
    case "read":
      return message.isRead ? null : { kind };
    case "unread":
      return message.isRead ? { kind } : null;
    case "star":
      return message.isStarred ? null : { kind };
    case "unstar":
      return message.isStarred ? { kind } : null;
    default:
      break;
  }
  if (!destination || message.folderId === destination.id) return null;
  const target: MailActionDestination = {
    providerId: destination.providerFolderId,
    name: destination.name,
    kind: destination.kind,
  };
  return { kind, destination: target };
}

function inverseAction(message: ActionMessage, kind: MailActionKind): SyncMailAction | null {
  switch (kind) {
    case "read":
      return { kind: "unread" };
    case "unread":
      return { kind: "read" };
    case "star":
      return { kind: "unstar" };
    case "unstar":
      return { kind: "star" };
    default:
      break;
  }
  if (!message.folderProviderId) return null;
  const previous: MailActionDestination = {
    providerId: message.folderProviderId,
    name: message.folderKind ?? "Previous folder",
    kind: message.folderKind ?? "custom",
  };
  return { kind: "move", destination: previous };
}

function undoActionForMessage(
  state: UndoState["messages"][number],
  destination: ActionFolder | null,
  kind: MailActionKind,
): SyncMailAction | null {
  switch (kind) {
    case "read":
    case "unread":
      return state.isRead ? { kind: "read" } : { kind: "unread" };
    case "star":
    case "unstar":
      return state.isStarred ? { kind: "star" } : { kind: "unstar" };
    default:
      break;
  }
  if (!destination) return null;
  return {
    kind: "move",
    destination: {
      providerId: destination.providerFolderId,
      name: destination.name,
      kind: destination.kind,
    },
  };
}

function locationInput(
  folderId: string,
  providerMessageId: string | undefined,
): { folderId: string; providerMessageId?: string } {
  return providerMessageId ? { folderId, providerMessageId } : { folderId };
}

async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof SyncProviderError &&
      (error.code === "network" || error.code === "timeout")
    ) {
      return run();
    }
    throw error;
  }
}

async function withLocalTransaction<T>(
  db: DbExecutor,
  run: (tx: DbExecutor) => Promise<T>,
): Promise<T> {
  // A plain database client opens a transaction; a caller that already passed
  // a transaction simply reuses it.
  if ("transaction" in db) {
    return db.transaction(async (tx) => run(tx));
  }
  return run(db);
}

async function applyOne(
  provider: MailSyncProvider,
  message: ActionMessage,
  action: SyncMailAction,
): Promise<string> {
  const applyAction = provider.applyAction?.bind(provider);
  if (!applyAction) {
    throw new SyncProviderError("This account cannot change messages yet.", "unknown");
  }
  const outcome = await withRetry(() =>
    applyAction(
      {
        providerMessageId: message.providerMessageId,
        folderProviderId: message.folderProviderId,
      },
      action,
    ),
  );
  return outcome.providerMessageId ?? message.providerMessageId;
}

async function bestEffortInverse(
  provider: MailSyncProvider,
  message: ActionMessage,
  providerMessageId: string,
  kind: MailActionKind,
): Promise<void> {
  const inverse = inverseAction(message, kind);
  if (!inverse) return;
  await applyOne(provider, { ...message, providerMessageId }, inverse).catch(() => undefined);
}

function providerFailure(code: "auth" | "provider", message: string): MailActionResult {
  return failure(code, message, code === "auth" ? 409 : 502);
}

async function providerForThread(
  thread: ActionThread,
  options: MailActionOptions,
  db: DbExecutor,
): Promise<{ provider: MailSyncProvider; account: MailAccount } | MailActionResult> {
  if (options.provider) {
    const account = await getMailAccount(thread.accountId, db);
    if (!account) return failure("not-found", "That account no longer exists.", 404);
    return { provider: options.provider, account };
  }
  const account = await getMailAccount(thread.accountId, db);
  if (!account) return failure("not-found", "That account no longer exists.", 404);
  try {
    const providerOptions = {
      ...(options.now ? { now: options.now } : {}),
      db,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    };
    const provider = await createProviderForAccount(account, providerOptions);
    return { provider, account };
  } catch (error) {
    if (error instanceof SyncConfigurationError) {
      await setMailAccountStatus(account.id, "needs_reauth", db);
      return providerFailure("auth", error.message);
    }
    const classified = classifyConnectionError(error);
    return providerFailure(
      classified === "auth" ? "auth" : "provider",
      classified === "auth"
        ? "The mail server rejected this connection. Reconnect the account."
        : "Could not reach the mail server. Try again shortly.",
    );
  }
}

/**
 * Applies one conversation action to every message in the thread.
 *
 * Provider calls happen first; if any fails, the changes already made are
 * reversed on a best-effort basis and the local database is left untouched.
 * Only a fully successful provider run updates the mailbox and stores an undo
 * record.
 */
export async function applyMailAction(
  threadId: string,
  input: MailActionInput,
  options: MailActionOptions = {},
): Promise<MailActionResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const thread = await getActionThread(threadId, db);
  if (!thread || thread.messages.length === 0) {
    return failure("not-found", "That conversation no longer exists.", 404);
  }
  if (thread.messages.length > 200) {
    return failure("invalid", "This conversation is too large to change at once.", 400);
  }

  const built = await providerForThread(thread, options, db);
  if (!("provider" in built)) return built;
  const { provider, account } = built;

  if (!provider.applyAction) {
    return failure("unsupported", "This account cannot change messages yet.", 409);
  }

  let destination: ActionFolder | null = null;
  if (isMoveAction(input.kind)) {
    destination = await resolveDestination(thread, provider, input, db);
    if (!destination) {
      return failure(
        "unsupported",
        input.kind === "move"
          ? "That folder is not available in this account."
          : "This account has no folder for that action yet. Sync it and try again.",
        409,
      );
    }
  }

  const completed: Array<{ message: ActionMessage; providerMessageId: string }> = [];
  const providerMessageIds = new Map<string, string>();

  try {
    for (const message of thread.messages) {
      const action = actionForMessage(message, input.kind, destination);
      if (!action) {
        providerMessageIds.set(message.id, message.providerMessageId);
        continue;
      }
      const providerMessageId = await applyOne(provider, message, action);
      providerMessageIds.set(message.id, providerMessageId);
      completed.push({ message, providerMessageId });
    }
  } catch (error) {
    for (const item of completed.reverse()) {
      await bestEffortInverse(provider, item.message, item.providerMessageId, input.kind);
    }
    if (error instanceof SyncProviderError) {
      if (error.code === "auth") {
        await setMailAccountStatus(account.id, "needs_reauth", db);
        return providerFailure("auth", error.message);
      }
      return providerFailure("provider", error.message);
    }
    const classified = classifyConnectionError(error);
    if (classified === "auth") {
      await setMailAccountStatus(account.id, "needs_reauth", db);
      return providerFailure(
        "auth",
        "The mail server rejected this connection. Reconnect the account.",
      );
    }
    return providerFailure("provider", "Could not change this conversation. Try again shortly.");
  }

  const state: UndoState = {
    scopeAccountId: input.scopeAccountId ?? null,
    messages: thread.messages.map((message) => ({
      id: message.id,
      providerMessageId: providerMessageIds.get(message.id) ?? message.providerMessageId,
      folderId: message.folderId,
      isRead: message.isRead,
      isStarred: message.isStarred,
    })),
  };

  let undoId: string;
  try {
    undoId = await withLocalTransaction(db, async (tx) => {
      if (isMoveAction(input.kind) && destination) {
        for (const message of thread.messages) {
          await setMessageLocation(
            message.id,
            locationInput(destination.id, providerMessageIds.get(message.id)),
            now,
            tx,
          );
        }
      } else {
        await setMessageFlags(
          thread.messages.map((message) => message.id),
          {
            ...(input.kind === "read" || input.kind === "unread"
              ? { isRead: input.kind === "read" }
              : {}),
            ...(input.kind === "star" || input.kind === "unstar"
              ? { isStarred: input.kind === "star" }
              : {}),
          },
          now,
          tx,
        );
      }

      await recomputeThreadAggregates([thread.id], now, tx);
      return createActionUndo(
        {
          threadId: thread.id,
          kind: input.kind,
          state,
          expiresAt: new Date(now.getTime() + UNDO_WINDOW_MS),
        },
        tx,
      );
    });
  } catch {
    for (const item of completed.reverse()) {
      await bestEffortInverse(provider, item.message, item.providerMessageId, input.kind);
    }
    return providerFailure(
      "provider",
      "The mail server changed, but MailApp could not save it. Sync this account and try again.",
    );
  }

  const navigation = await listMailboxNavigation(input.scopeAccountId ?? undefined, db);

  return { ok: true, threadId: thread.id, undoId, navigation };
}

export interface UndoMailActionOptions extends MailActionOptions {
  scopeAccountId?: string | null;
}

/**
 * Reverses a previously applied action. The provider is changed first; the
 * local rows and thread aggregates only change after every provider call
 * succeeds.
 */
export async function undoMailAction(
  undoId: string,
  options: UndoMailActionOptions = {},
): Promise<MailActionResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const record = await getActionUndo(undoId, db);
  if (!record) return failure("not-found", "That undo is no longer available.", 404);
  if (record.expiresAt <= now) {
    await deleteActionUndo(undoId, db);
    return failure("expired", "Undo is no longer available for this change.", 410);
  }

  const thread = await getActionThread(record.threadId, db);
  if (!thread) {
    await deleteActionUndo(undoId, db);
    return failure("not-found", "That conversation no longer exists.", 404);
  }

  const built = await providerForThread(thread, options, db);
  if (!("provider" in built)) return built;
  const { provider, account } = built;
  if (!provider.applyAction) {
    return failure("unsupported", "This account cannot change messages yet.", 409);
  }

  const byId = new Map(thread.messages.map((message) => [message.id, message]));
  const completed: Array<{
    message: ActionMessage;
    providerMessageId: string;
    action: SyncMailAction;
  }> = [];
  const nextIds = new Map<string, string>();

  try {
    for (const state of record.state.messages) {
      const message = byId.get(state.id);
      if (!message) continue;
      let destination: ActionFolder | null = null;
      if (isMoveAction(record.kind)) {
        if (!state.folderId) {
          return failure("invalid", "The previous folder is no longer available.", 409);
        }
        destination = await getActionFolder(thread.accountId, state.folderId, db);
        if (!destination) {
          return failure("invalid", "The previous folder is no longer available.", 409);
        }
      }
      const action = undoActionForMessage(state, destination, record.kind);
      if (!action) continue;
      const providerMessageId = await applyOne(provider, message, action);
      nextIds.set(message.id, providerMessageId);
      completed.push({ message, providerMessageId, action });
    }
  } catch (error) {
    // Put back what was already undone so the provider stays consistent.
    for (const item of completed.reverse()) {
      await applyOne(
        provider,
        { ...item.message, providerMessageId: item.providerMessageId },
        item.action,
      ).catch(() => undefined);
    }
    if (error instanceof SyncProviderError) {
      if (error.code === "auth") {
        await setMailAccountStatus(account.id, "needs_reauth", db);
        return providerFailure("auth", error.message);
      }
      return providerFailure("provider", error.message);
    }
    return providerFailure("provider", "Could not undo this change. Try again shortly.");
  }

  try {
    await withLocalTransaction(db, async (tx) => {
      for (const state of record.state.messages) {
        if (isMoveAction(record.kind)) {
          if (!state.folderId) continue;
          await setMessageLocation(
            state.id,
            locationInput(state.folderId, nextIds.get(state.id)),
            now,
            tx,
          );
        }
        await setMessageFlags(
          [state.id],
          { isRead: state.isRead, isStarred: state.isStarred },
          now,
          tx,
        );
      }

      await recomputeThreadAggregates([thread.id], now, tx);
      await deleteActionUndo(undoId, tx);
    });
  } catch {
    return providerFailure(
      "provider",
      "The server change was undone, but MailApp could not save it. Try again.",
    );
  }

  const scopeAccountId = options.scopeAccountId ?? record.state.scopeAccountId;
  const navigation = await listMailboxNavigation(scopeAccountId ?? undefined, db);
  return { ok: true, threadId: thread.id, undoId, navigation };
}
