import "server-only";

import { ImapFlow, type ListResponse } from "imapflow";
import { simpleParser } from "mailparser";

import { getProviderPreset } from "@/lib/mail/providers";
import {
  INITIAL_SYNC_DAYS,
  MAX_BODY_CHARS,
  MAX_SYNC_MESSAGES_PER_RUN,
  SyncProviderError,
  type MailFolderKind,
  type MailSyncProvider,
  type SyncActionOutcome,
  type SyncActionTarget,
  type SyncAddress,
  type SyncBatch,
  type SyncFolder,
  type SyncInput,
  type SyncMailAction,
  type SyncMessage,
} from "@/lib/mail/sync";

interface ImapServer {
  host: string;
  port: number;
  secure: boolean;
}

export interface ImapProviderAccount {
  address: string;
  providerType: string;
  credentials: Record<string, unknown> | null;
}

export class SyncConfigurationError extends Error {
  constructor(
    message: string,
    readonly reason: "credentials-missing" | "server-missing",
  ) {
    super(message);
    this.name = "SyncConfigurationError";
  }
}

function readServer(value: unknown): ImapServer | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const host = record.host;
  const port = record.port;
  const secure = record.secure;
  if (
    typeof host !== "string" ||
    host.length === 0 ||
    typeof port !== "number" ||
    typeof secure !== "boolean"
  ) {
    return null;
  }
  return { host, port, secure };
}

function resolveServer(
  account: ImapProviderAccount,
  credentials: Record<string, unknown>,
): ImapServer {
  const configured = readServer(credentials.imap);
  if (configured) return configured;

  const preset = getProviderPreset(account.providerType);
  if (preset?.imap) return preset.imap;

  throw new SyncConfigurationError("This account has no IMAP server configured.", "server-missing");
}

interface EnvelopeAddress {
  address?: string | null;
  name?: string | null;
}

interface Envelope {
  from?: EnvelopeAddress[];
  to?: EnvelopeAddress[];
  cc?: EnvelopeAddress[];
  subject?: string | null;
  messageId?: string | null;
  inReplyTo?: string | null;
  date?: Date | null;
}

interface BodyStructure {
  childNodes?: BodyStructure[];
  disposition?: string | null;
  filename?: string | null;
}

interface FetchedMessage {
  uid: number;
  envelope?: Envelope | null;
  flags?: Set<string> | string[];
  internalDate?: Date | string;
  size?: number;
  bodyStructure?: BodyStructure | null;
  headers?: Buffer;
}

const MAX_BODY_BYTES = 20 * 1024 * 1024;

function messageUid(providerMessageId: string): number | null {
  const uid = Number.parseInt(providerMessageId, 10);
  return Number.isSafeInteger(uid) && uid > 0 ? uid : null;
}

function headerValue(headers: Buffer | undefined, name: string): string | null {
  if (!headers) return null;
  const text = headers.toString("utf8").replace(/\r?\n[ \t]+/gu, " ");
  for (const line of text.split(/\r?\n/u)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    if (line.slice(0, separator).trim().toLowerCase() === name.toLowerCase()) {
      return line.slice(separator + 1).trim();
    }
  }
  return null;
}

function createImapClient(server: ImapServer, user: string, password: string): ImapFlow {
  return new ImapFlow({
    host: server.host,
    port: server.port,
    secure: server.secure,
    auth: { user, pass: password },
    logger: false,
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

function addressOf(value: EnvelopeAddress | undefined): SyncAddress | null {
  if (!value?.address) return null;
  return { address: value.address, name: value.name ?? null };
}

function addressesOf(values: EnvelopeAddress[] | undefined): SyncAddress[] {
  return (values ?? []).flatMap((value) => {
    const address = addressOf(value);
    return address ? [address] : [];
  });
}

function hasAttachment(structure: BodyStructure | null | undefined): boolean {
  if (!structure) return false;
  if (structure.disposition?.toLowerCase() === "attachment") return true;
  return (structure.childNodes ?? []).some(hasAttachment);
}

/** Maps IMAP special-use flags and common folder names to app kinds. */
export function folderKind(path: string, specialUse?: string | null): MailFolderKind {
  const normalized = `${specialUse ?? ""} ${path}`.toLowerCase();
  if (normalized.includes("\\inbox") || path.toUpperCase() === "INBOX") return "inbox";
  if (normalized.includes("\\sent") || /(^|[/.])(sent|sent items|sent mail)$/u.test(normalized)) {
    return "sent";
  }
  if (normalized.includes("\\drafts") || /(^|[/.])drafts?$/u.test(normalized)) return "drafts";
  if (normalized.includes("\\archive") || /(^|[/.])archive$/u.test(normalized)) return "archive";
  if (normalized.includes("\\junk") || /(^|[/.])(junk|spam)$/u.test(normalized)) return "spam";
  if (normalized.includes("\\trash") || /(^|[/.])(trash|deleted items|bin)$/u.test(normalized)) {
    return "trash";
  }
  return "custom";
}

interface ImapCursor {
  highestUid?: number;
  oldestPendingUid?: number;
}

function readCursor(value: Record<string, unknown>): ImapCursor {
  const highestUid = typeof value.highestUid === "number" ? value.highestUid : undefined;
  const oldestPendingUid =
    typeof value.oldestPendingUid === "number" ? value.oldestPendingUid : undefined;
  const cursor: ImapCursor = {};
  if (highestUid !== undefined) cursor.highestUid = highestUid;
  if (oldestPendingUid !== undefined) cursor.oldestPendingUid = oldestPendingUid;
  return cursor;
}

function mapMessage(message: FetchedMessage, folderId: string): SyncMessage | null {
  const envelope = message.envelope;
  const from = addressOf(envelope?.from?.[0]);
  if (!from) return null;

  const flags = message.flags instanceof Set ? message.flags : new Set(message.flags ?? []);
  const receivedAt =
    message.internalDate instanceof Date
      ? message.internalDate
      : typeof message.internalDate === "string"
        ? new Date(message.internalDate)
        : (envelope?.date ?? new Date());

  return {
    providerMessageId: String(message.uid),
    folderProviderId: folderId,
    messageIdHeader: envelope?.messageId ?? null,
    authenticationResults: headerValue(message.headers, "Authentication-Results"),
    inReplyTo: envelope?.inReplyTo ?? null,
    references: [],
    from,
    to: addressesOf(envelope?.to),
    cc: addressesOf(envelope?.cc),
    subject: envelope?.subject ?? null,
    snippet: null,
    receivedAt: Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt,
    sizeBytes: typeof message.size === "number" ? message.size : null,
    isRead: flags.has("\\Seen"),
    isStarred: flags.has("\\Flagged"),
    isFlagged: flags.has("\\Flagged"),
    isDraft: flags.has("\\Draft"),
    hasAttachments: hasAttachment(message.bodyStructure),
  };
}

function syncFoldersFromMailboxes(mailboxes: Iterable<ListResponse>): SyncFolder[] {
  const result: SyncFolder[] = [];
  for (const mailbox of mailboxes) {
    const path = mailbox.path;
    if (!path) continue;
    result.push({
      providerId: path,
      name: mailbox.name,
      kind: folderKind(path, mailbox.specialUse),
      parentProviderId: mailbox.parentPath ? mailbox.parentPath : null,
      unreadCount: mailbox.status?.unseen ?? 0,
      totalCount: mailbox.status?.messages ?? 0,
    });
  }
  return result;
}

/**
 * Generic IMAP provider. It syncs INBOX headers newest-first, then backfills
 * older UIDs in bounded chunks, so a single invocation always stays small.
 */
export function createImapProvider(account: ImapProviderAccount): MailSyncProvider {
  return {
    providerId: "imap",
    async sync(input: SyncInput): Promise<SyncBatch> {
      const credentials = account.credentials;
      const password = typeof credentials?.password === "string" ? credentials.password : null;
      const user =
        typeof credentials?.user === "string" && credentials.user.length > 0
          ? credentials.user
          : account.address;
      if (!credentials || !password) {
        throw new SyncConfigurationError(
          "This account needs an app password to sync over IMAP.",
          "credentials-missing",
        );
      }
      const server = resolveServer(account, credentials);

      const client = createImapClient(server, user, password);

      try {
        await client.connect();
        const list = await client.list({ statusQuery: { messages: true, unseen: true } });
        const syncFolders = syncFoldersFromMailboxes(list);
        const inbox = syncFolders.find((folder) => folder.kind === "inbox");
        if (!inbox) throw new Error("The server did not expose an INBOX.");

        await client.mailboxOpen(inbox.providerId);
        const mailbox = client.mailbox;
        const uidNext = typeof mailbox === "object" ? mailbox.uidNext : null;
        const cursor = readCursor(input.cursor);
        const initial = cursor.highestUid === undefined;

        const newUidsRaw = initial
          ? await client.search(
              { since: new Date(input.now.getTime() - INITIAL_SYNC_DAYS * 86_400_000) },
              { uid: true },
            )
          : await client.search(
              { uid: `${String((cursor.highestUid ?? 0) + 1)}:*` },
              { uid: true },
            );
        const newUids = (newUidsRaw || []).slice().sort((left, right) => left - right);

        let selected = newUids.slice(-input.limit);
        let oldestPending = cursor.oldestPendingUid;
        if (initial && newUids.length > selected.length) {
          const remaining = newUids.slice(0, newUids.length - selected.length);
          oldestPending = Math.min(...remaining);
        }

        const capacity = input.limit - selected.length;
        if (capacity > 0 && oldestPending !== undefined && oldestPending > 1) {
          const olderRaw = await client.search(
            { uid: `1:${String(oldestPending)}` },
            { uid: true },
          );
          const older = (olderRaw || []).slice().sort((left, right) => left - right);
          const take = older.slice(-capacity);
          selected = [...take, ...selected];
          oldestPending = older.length > take.length ? Math.min(...take) - 1 : undefined;
        }

        const syncMessages: SyncMessage[] = [];
        const chunkSize = 100;
        for (let start = 0; start < selected.length; start += chunkSize) {
          const chunk = selected.slice(start, start + chunkSize);
          for await (const item of client.fetch(
            chunk.join(","),
            {
              uid: true,
              envelope: true,
              flags: true,
              internalDate: true,
              size: true,
              bodyStructure: true,
              headers: ["Authentication-Results"],
            },
            { uid: true },
          )) {
            const message = mapMessage(item as unknown as FetchedMessage, inbox.providerId);
            if (message) syncMessages.push(message);
          }
        }

        const highestUid = Math.max(cursor.highestUid ?? 0, ...newUids, ...selected);
        const nextCursor: Record<string, unknown> = {
          highestUid,
          lastSyncedAt: input.now.toISOString(),
          uidNext: uidNext ?? highestUid + 1,
        };
        if (oldestPending !== undefined) nextCursor.oldestPendingUid = oldestPending;

        return { folders: syncFolders, messages: syncMessages, cursor: nextCursor };
      } finally {
        await client.logout().catch(() => undefined);
      }
    },
    async fetchBody(target) {
      const credentials = account.credentials;
      const password = typeof credentials?.password === "string" ? credentials.password : null;
      const user =
        typeof credentials?.user === "string" && credentials.user.length > 0
          ? credentials.user
          : account.address;
      if (!credentials || !password) {
        throw new SyncConfigurationError(
          "This account needs an app password to open messages.",
          "credentials-missing",
        );
      }
      if (!target.folderProviderId) {
        throw new SyncProviderError("This message's folder is no longer available.", "unknown");
      }
      const uid = messageUid(target.providerMessageId);
      if (!uid) {
        throw new SyncProviderError("This message cannot be opened.", "unknown");
      }

      const server = resolveServer(account, credentials);
      const client = createImapClient(server, user, password);
      try {
        await client.connect();
        await client.mailboxOpen(target.folderProviderId);
        const message = await client.fetchOne(
          String(uid),
          { uid: true, size: true, source: { maxLength: MAX_BODY_BYTES } },
          { uid: true },
        );
        if (!message || !message.source) {
          throw new SyncProviderError("This message is no longer on the mail server.", "unknown");
        }
        if (typeof message.size === "number" && message.size > MAX_BODY_BYTES) {
          throw new SyncProviderError("This message is too large to open here.", "unknown");
        }
        const parsed = await simpleParser(message.source);
        const html = parsed.html || null;
        const text = parsed.text || null;
        if ((html?.length ?? 0) > MAX_BODY_CHARS || (text?.length ?? 0) > MAX_BODY_CHARS) {
          throw new SyncProviderError("This message is too large to open here.", "unknown");
        }
        return { html, text };
      } finally {
        await client.logout().catch(() => undefined);
      }
    },
    async applyAction(
      target: SyncActionTarget,
      action: SyncMailAction,
    ): Promise<SyncActionOutcome> {
      const credentials = account.credentials;
      const password = typeof credentials?.password === "string" ? credentials.password : null;
      const user =
        typeof credentials?.user === "string" && credentials.user.length > 0
          ? credentials.user
          : account.address;
      if (!credentials || !password) {
        throw new SyncConfigurationError(
          "This account needs an app password to change messages.",
          "credentials-missing",
        );
      }
      if (!target.folderProviderId) {
        throw new SyncProviderError("This message's folder is no longer available.", "unknown");
      }
      const uid = messageUid(target.providerMessageId);
      if (!uid) {
        throw new SyncProviderError("This message cannot be changed.", "unknown");
      }
      if ("destination" in action && action.destination.providerId === target.folderProviderId) {
        return {};
      }

      const server = resolveServer(account, credentials);
      const client = createImapClient(server, user, password);
      try {
        await client.connect();
        await client.mailboxOpen(target.folderProviderId);

        if (action.kind === "read" || action.kind === "unread") {
          const updated =
            action.kind === "read"
              ? await client.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true })
              : await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
          if (!updated) {
            throw new SyncProviderError("The mail server did not accept this change.", "unknown");
          }
          return {};
        }
        if (action.kind === "star" || action.kind === "unstar") {
          const updated =
            action.kind === "star"
              ? await client.messageFlagsAdd(String(uid), ["\\Flagged"], { uid: true })
              : await client.messageFlagsRemove(String(uid), ["\\Flagged"], { uid: true });
          if (!updated) {
            throw new SyncProviderError("The mail server did not accept this change.", "unknown");
          }
          return {};
        }

        if (!("destination" in action)) {
          throw new SyncProviderError("This action is not supported.", "unknown");
        }
        const moved = await client.messageMove(String(uid), action.destination.providerId, {
          uid: true,
        });
        if (!moved) {
          throw new SyncProviderError("The mail server did not move this message.", "unknown");
        }
        const newUid = moved.uidMap?.get(uid);
        return newUid ? { providerMessageId: String(newUid) } : {};
      } finally {
        await client.logout().catch(() => undefined);
      }
    },
  };
}

/** Exported for tests without opening a socket. */
export const __test = { mapMessage, hasAttachment, addressesOf, headerValue };

export { MAX_SYNC_MESSAGES_PER_RUN };
