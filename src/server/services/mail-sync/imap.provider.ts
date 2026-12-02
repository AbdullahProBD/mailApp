import "server-only";

import { ImapFlow, type ListResponse } from "imapflow";
import { simpleParser } from "mailparser";
import { z } from "zod";

import { getProviderPreset } from "@/lib/mail/providers";
import { MAX_RECEIVED_ATTACHMENT_BYTES, normalizeAttachmentMimeType } from "@/lib/mail/attachments";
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
  type SyncAttachment,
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
  part?: string | null;
  type?: string | null;
  parameters?: Record<string, string> | null;
  disposition?: string | null;
  dispositionParameters?: Record<string, string> | null;
  size?: number | null;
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

export function createImapClient(server: ImapServer, user: string, password: string): ImapFlow {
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

/** Only real body-part ids reach an IMAP FETCH command. */
function imapPartId(value: string | null | undefined): string | null {
  if (!value) return null;
  const segments = value.split(".");
  if (segments.length === 0 || segments.length > 10) return null;
  return segments.every((segment) => /^\d{1,10}$/u.test(segment)) ? value : null;
}

function collectImapAttachments(structure: BodyStructure, result: SyncAttachment[]): void {
  const disposition = structure.disposition?.toLowerCase() ?? null;
  const filename = (
    structure.dispositionParameters?.filename ??
    structure.parameters?.name ??
    structure.filename ??
    ""
  ).trim();
  const part = imapPartId(structure.part);
  if (part && filename.length > 0 && disposition !== "inline") {
    const size = structure.size;
    result.push({
      providerAttachmentId: part,
      filename,
      mimeType: normalizeAttachmentMimeType(structure.type),
      sizeBytes: typeof size === "number" && size > 0 ? Math.floor(size) : 0,
    });
  }
  for (const child of structure.childNodes ?? []) collectImapAttachments(child, result);
}

/** Exported for tests: walks a parsed BODYSTRUCTURE and keeps attachment parts. */
export function imapAttachmentsFromStructure(structure: BodyStructure): SyncAttachment[] {
  const result: SyncAttachment[] = [];
  collectImapAttachments(structure, result);
  return result;
}

function requireImapCredentials(
  account: ImapProviderAccount,
  missingMessage: string,
): { credentials: Record<string, unknown>; user: string; password: string } {
  const credentials = account.credentials;
  const password = typeof credentials?.password === "string" ? credentials.password : null;
  const user =
    typeof credentials?.user === "string" && credentials.user.length > 0
      ? credentials.user
      : account.address;
  if (!credentials || !password) {
    throw new SyncConfigurationError(missingMessage, "credentials-missing");
  }
  return { credentials, user, password };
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
  highestUid?: number | undefined;
  oldestPendingUid?: number | undefined;
  /** UIDVALIDITY of the INBOX the cursor belongs to. */
  uidValidity?: number | undefined;
  /** HIGHESTMODSEQ at the end of the previous run, for QRESYNC. */
  highestModseq?: string | undefined;
  /** Flag changes reported by QRESYNC that did not fit in one run. */
  pendingFlagUids?: number[] | undefined;
  /** QRESYNC expunges that did not fit in one run. */
  pendingRemovedUids?: number[] | undefined;
}

const cursorSchema = z.object({
  highestUid: z.int().min(0).max(4_294_967_295).optional(),
  oldestPendingUid: z.int().min(1).max(4_294_967_295).optional(),
  uidValidity: z.int().min(0).max(4_294_967_295).optional(),
  highestModseq: z.string().regex(/^\d+$/u).max(30).optional(),
  pendingFlagUids: z.array(z.int().min(1).max(4_294_967_295)).max(2000).optional(),
  pendingRemovedUids: z.array(z.int().min(1).max(4_294_967_295)).max(2000).optional(),
});

function readCursor(value: Record<string, unknown>): ImapCursor {
  const parsed = cursorSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}

const MAX_PENDING_UIDS = 2000;

export type ImapClientFactory = (
  server: { host: string; port: number; secure: boolean },
  user: string,
  password: string,
) => ImapFlow;

export interface ImapProviderOptions {
  /** Test seam; production always creates a real ImapFlow client. */
  clientFactory?: ImapClientFactory;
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
export function createImapProvider(
  account: ImapProviderAccount,
  options: ImapProviderOptions = {},
): MailSyncProvider {
  const createClient = options.clientFactory ?? createImapClient;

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

      const client = createClient(server, user, password);
      const changedByQresync = new Set<number>();
      const expungedByQresync = new Set<number>();

      // QRESYNC reports changes during SELECT, so the listeners must exist
      // before mailboxOpen resolves.
      client.on("flags", (event) => {
        if (event.uid) changedByQresync.add(event.uid);
      });
      client.on("expunge", (event) => {
        if (event.vanished && event.uid) expungedByQresync.add(event.uid);
      });

      try {
        await client.connect();
        const list = await client.list({ statusQuery: { messages: true, unseen: true } });
        const syncFolders = syncFoldersFromMailboxes(list);
        const inbox = syncFolders.find((folder) => folder.kind === "inbox");
        if (!inbox) throw new Error("The server did not expose an INBOX.");

        const cursor = readCursor(input.cursor);
        const mailbox = await client.mailboxOpen(
          inbox.providerId,
          cursor.uidValidity !== undefined && cursor.highestModseq
            ? { changedSince: cursor.highestModseq, uidValidity: cursor.uidValidity }
            : undefined,
        );
        const uidValidity = Number(mailbox.uidValidity);
        const sameValidity = cursor.uidValidity !== undefined && cursor.uidValidity === uidValidity;
        const resetFolder = cursor.uidValidity !== undefined && !sameValidity;
        const initial = !sameValidity || cursor.highestUid === undefined;
        const uidNext = mailbox.uidNext;

        // A UIDVALIDITY change invalidates every stored UID: discard queued
        // changes and ask persistence to clear the folder before resyncing.
        const removedQueue = sameValidity
          ? [...new Set([...(cursor.pendingRemovedUids ?? []), ...expungedByQresync])]
          : [];
        const selectedRemovals = removedQueue.slice(0, MAX_PENDING_UIDS);
        const remainingRemovals = removedQueue.slice(MAX_PENDING_UIDS);
        const selectedRemovalSet = new Set(selectedRemovals);

        const flagQueue = (
          sameValidity ? [...new Set([...(cursor.pendingFlagUids ?? []), ...changedByQresync])] : []
        ).filter((uid) => !selectedRemovalSet.has(uid));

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
        const newUidSet = new Set(newUids);

        const selectedNew = newUids.slice(-input.limit);
        let oldestPending = initial ? undefined : cursor.oldestPendingUid;
        if (initial && newUids.length > selectedNew.length) {
          const remaining = newUids.slice(0, newUids.length - selectedNew.length);
          oldestPending = Math.min(...remaining);
        }

        let capacity = input.limit - selectedNew.length;
        const selectedFlagUids = flagQueue.filter((uid) => !newUidSet.has(uid)).slice(0, capacity);
        const selectedFlagSet = new Set(selectedFlagUids);
        const remainingFlags = flagQueue.filter(
          (uid) => !newUidSet.has(uid) && !selectedFlagSet.has(uid),
        );
        capacity -= selectedFlagUids.length;

        let selectedBackfill: number[] = [];
        if (capacity > 0 && oldestPending !== undefined && oldestPending > 1) {
          const olderRaw = await client.search(
            { uid: `1:${String(oldestPending)}` },
            { uid: true },
          );
          const older = (olderRaw || []).slice().sort((left, right) => left - right);
          selectedBackfill = older.slice(-capacity);
          oldestPending =
            older.length > selectedBackfill.length ? Math.min(...selectedBackfill) - 1 : undefined;
        }

        const selected = [...selectedBackfill, ...selectedFlagUids, ...selectedNew];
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

        const highestUid = Math.max(
          initial ? 0 : (cursor.highestUid ?? 0),
          ...newUids,
          ...selectedFlagUids,
          ...selectedBackfill,
        );
        const nextCursor: Record<string, unknown> = {
          highestUid,
          uidValidity,
          lastSyncedAt: input.now.toISOString(),
          uidNext,
        };
        if (mailbox.highestModseq !== undefined && !mailbox.noModseq) {
          nextCursor.highestModseq = mailbox.highestModseq.toString();
        }
        if (oldestPending !== undefined) nextCursor.oldestPendingUid = oldestPending;
        if (remainingFlags.length > 0) {
          nextCursor.pendingFlagUids = remainingFlags.slice(0, MAX_PENDING_UIDS);
        }
        if (remainingRemovals.length > 0) {
          nextCursor.pendingRemovedUids = remainingRemovals.slice(0, MAX_PENDING_UIDS);
        }

        return {
          folders: syncFolders,
          messages: syncMessages,
          ...(selectedRemovals.length > 0
            ? { removedMessageIds: selectedRemovals.map(String) }
            : {}),
          ...(resetFolder ? { resetFolderProviderIds: [inbox.providerId] } : {}),
          cursor: nextCursor,
        };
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
      const client = createClient(server, user, password);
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
    async fetchAttachments(target) {
      const { credentials, user, password } = requireImapCredentials(
        account,
        "This account needs an app password to list attachments.",
      );
      if (!target.folderProviderId) {
        throw new SyncProviderError("This message's folder is no longer available.", "unknown");
      }
      const uid = messageUid(target.providerMessageId);
      if (!uid) {
        throw new SyncProviderError("This message's attachments cannot be listed.", "unknown");
      }

      const server = resolveServer(account, credentials);
      const client = createClient(server, user, password);
      try {
        await client.connect();
        await client.mailboxOpen(target.folderProviderId);
        const message = await client.fetchOne(
          String(uid),
          { uid: true, bodyStructure: true },
          { uid: true },
        );
        if (!message || !message.bodyStructure) {
          throw new SyncProviderError(
            "This message's attachments are no longer on the mail server.",
            "unknown",
          );
        }
        return imapAttachmentsFromStructure(message.bodyStructure as unknown as BodyStructure);
      } finally {
        await client.logout().catch(() => undefined);
      }
    },
    async fetchAttachment(target, attachment) {
      const { credentials, user, password } = requireImapCredentials(
        account,
        "This account needs an app password to download attachments.",
      );
      if (!target.folderProviderId) {
        throw new SyncProviderError("This message's folder is no longer available.", "unknown");
      }
      const uid = messageUid(target.providerMessageId);
      const part = imapPartId(attachment.providerAttachmentId);
      if (!uid || !part) {
        throw new SyncProviderError("This attachment cannot be downloaded.", "unknown");
      }

      const server = resolveServer(account, credentials);
      const client = createClient(server, user, password);
      try {
        await client.connect();
        await client.mailboxOpen(target.folderProviderId);
        const download = await client.download(String(uid), part, {
          uid: true,
          maxBytes: MAX_RECEIVED_ATTACHMENT_BYTES + 1,
        });
        if (!download.content) {
          throw new SyncProviderError(
            "This attachment is no longer on the mail server.",
            "unknown",
          );
        }
        if (
          typeof download.meta.expectedSize === "number" &&
          download.meta.expectedSize > MAX_RECEIVED_ATTACHMENT_BYTES
        ) {
          throw new SyncProviderError("This attachment is too large to download here.", "unknown");
        }

        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of download.content) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          total += bytes.length;
          if (total > MAX_RECEIVED_ATTACHMENT_BYTES) {
            throw new SyncProviderError(
              "This attachment is too large to download here.",
              "unknown",
            );
          }
          chunks.push(bytes);
        }
        return Buffer.concat(chunks);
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
      const client = createClient(server, user, password);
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
export const __test = {
  mapMessage,
  hasAttachment,
  addressesOf,
  headerValue,
  imapAttachmentsFromStructure,
};

export { MAX_SYNC_MESSAGES_PER_RUN };
