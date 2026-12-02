import "server-only";

import { z } from "zod";

import {
  INITIAL_SYNC_DAYS,
  MAX_BODY_CHARS,
  SyncProviderError,
  type MailActionDestination,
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
import { MAX_RECEIVED_ATTACHMENT_BYTES, normalizeAttachmentMimeType } from "@/lib/mail/attachments";

const GRAPH_API = "https://graph.microsoft.com/v1.0";
const OVERLAP_MS = 15 * 60_000;
const MAX_FOLDER_REQUESTS = 20;
/** Change-tracked folders per account; the rest stay backfill-only. */
const DELTA_FOLDER_LIMIT = 8;
/** Delta page requests per sync run, leaving room for backfill and bodies. */
const DELTA_REQUESTS_PER_RUN = 3;
/** Removed ids re-fetched per run before the rest wait in the cursor. */
const DELTA_REMOVALS_PER_RUN = 100;
/** Parallel destination lookups; each is a bounded metadata request. */
const REMOVAL_CONCURRENCY = 5;
/** Cursor guard; the schema accepts the same number. */
const MAX_PENDING_REMOVALS = 2000;

/** Graph accepts well-known folder names as move destinations. */
const GRAPH_DESTINATIONS: Partial<Record<MailFolderKind, MailActionDestination>> = {
  inbox: { providerId: "inbox", name: "Inbox", kind: "inbox" },
  archive: { providerId: "archive", name: "Archive", kind: "archive" },
  sent: { providerId: "sentitems", name: "Sent Items", kind: "sent" },
  drafts: { providerId: "drafts", name: "Drafts", kind: "drafts" },
  spam: { providerId: "junkemail", name: "Junk Email", kind: "spam" },
  trash: { providerId: "deleteditems", name: "Deleted Items", kind: "trash" },
};

function graphDestination(kind: MailFolderKind): MailActionDestination | null {
  const destination = GRAPH_DESTINATIONS[kind];
  return destination ? { ...destination } : null;
}

const MESSAGE_SELECT = [
  "id",
  "internetMessageId",
  "parentFolderId",
  "subject",
  "bodyPreview",
  "from",
  "toRecipients",
  "ccRecipients",
  "receivedDateTime",
  "isRead",
  "isDraft",
  "flag",
  "hasAttachments",
  "internetMessageHeaders",
  "size",
].join(",");

const emailAddressSchema = z.object({
  address: z.string().min(1),
  name: z.string().nullish(),
});

const recipientSchema = z.object({ emailAddress: emailAddressSchema });

const folderSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  parentFolderId: z.string().nullish(),
  wellKnownName: z.string().nullish(),
  totalItemCount: z.number().optional(),
  unreadItemCount: z.number().optional(),
  childFolderCount: z.number().optional(),
});

const folderPageSchema = z.object({
  value: z.array(folderSchema),
  "@odata.nextLink": z.url().optional(),
});

const headerSchema = z.object({ name: z.string(), value: z.string() });

const graphMessageSchema = z.object({
  id: z.string().min(1),
  internetMessageId: z.string().nullish(),
  parentFolderId: z.string().nullish(),
  subject: z.string().nullish(),
  bodyPreview: z.string().nullish(),
  from: recipientSchema.nullish(),
  toRecipients: z.array(recipientSchema).optional(),
  ccRecipients: z.array(recipientSchema).optional(),
  receivedDateTime: z.string(),
  isRead: z.boolean().optional(),
  isDraft: z.boolean().optional(),
  flag: z.object({ flagStatus: z.string().nullish() }).nullish(),
  hasAttachments: z.boolean().optional(),
  internetMessageHeaders: z.array(headerSchema).nullish(),
  size: z.number().nullish(),
});

const messagePageSchema = z.object({
  value: z.array(graphMessageSchema),
  "@odata.nextLink": z.url().optional(),
});

/** Delta entries are either a full message or an `@removed` tombstone. */
const deltaEntrySchema = z.looseObject({
  id: z.string().min(1),
  "@removed": z.object({ reason: z.string().optional() }).optional(),
});

const deltaPageSchema = z.object({
  value: z.array(deltaEntrySchema),
  "@odata.nextLink": z.url().optional(),
  "@odata.deltaLink": z.url().optional(),
});

const messageBodySchema = z.object({
  body: z.object({
    contentType: z.string(),
    content: z.string().nullish(),
  }),
});

const graphAttachmentSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullish(),
  contentType: z.string().nullish(),
  size: z.number().nullish(),
  isInline: z.boolean().nullish(),
});

const attachmentPageSchema = z.object({
  value: z.array(graphAttachmentSchema),
  "@odata.nextLink": z.url().optional(),
});

type GraphFolder = z.infer<typeof folderSchema>;
type GraphMessage = z.infer<typeof graphMessageSchema>;
type MessagePage = z.infer<typeof messagePageSchema>;
type GraphAttachment = z.infer<typeof graphAttachmentSchema>;
type AttachmentPage = z.infer<typeof attachmentPageSchema>;
type GraphPhase = "backfill" | "catchup" | "incremental";

interface GraphCursor {
  phase?: GraphPhase | undefined;
  nextLink?: string | undefined;
  deltaSince?: string | undefined;
  catchUpSince?: string | undefined;
  /** When delta tracking started; every folder's first delta is filtered from here. */
  deltaStartedAt?: string | undefined;
  /** Folder id → nextLink or deltaLink for incremental change tracking. */
  deltaLinks?: Record<string, string> | undefined;
  /** Round-robin position across folders that already have a delta link. */
  deltaIndex?: number | undefined;
  /** Removed ids waiting for a destination lookup on the next run. */
  pendingRemovedIds?: string[] | undefined;
}

const cursorSchema = z.object({
  phase: z.enum(["backfill", "catchup", "incremental"]).optional(),
  nextLink: z.url().optional(),
  deltaSince: z.string().min(1).optional(),
  catchUpSince: z.string().min(1).optional(),
  deltaStartedAt: z.string().min(1).optional(),
  deltaLinks: z.record(z.string().min(1), z.url()).optional(),
  deltaIndex: z.int().min(0).max(10_000).optional(),
  pendingRemovedIds: z.array(z.string().min(1)).max(2000).optional(),
});

export interface GraphProviderAccount {
  address: string;
  accessToken: string;
}

export interface GraphProviderOptions {
  fetchImpl?: typeof fetch;
}

function validInstant(value: string | undefined): string | undefined {
  return value && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function readCursor(value: Record<string, unknown>): GraphCursor {
  const parsed = cursorSchema.safeParse(value);
  if (!parsed.success) return {};
  return {
    ...(parsed.data.phase ? { phase: parsed.data.phase } : {}),
    ...(parsed.data.nextLink ? { nextLink: parsed.data.nextLink } : {}),
    ...(validInstant(parsed.data.deltaSince) ? { deltaSince: parsed.data.deltaSince } : {}),
    ...(validInstant(parsed.data.catchUpSince) ? { catchUpSince: parsed.data.catchUpSince } : {}),
    ...(validInstant(parsed.data.deltaStartedAt)
      ? { deltaStartedAt: parsed.data.deltaStartedAt }
      : {}),
    ...(parsed.data.deltaLinks ? { deltaLinks: parsed.data.deltaLinks } : {}),
    ...(parsed.data.deltaIndex !== undefined ? { deltaIndex: parsed.data.deltaIndex } : {}),
    ...(parsed.data.pendingRemovedIds ? { pendingRemovedIds: parsed.data.pendingRemovedIds } : {}),
  };
}

/** Maps Graph well-known folder names to app folder kinds. */
export function graphFolderKind(wellKnownName: string | null | undefined): MailFolderKind {
  switch (wellKnownName) {
    case "inbox":
      return "inbox";
    case "sentitems":
      return "sent";
    case "drafts":
      return "drafts";
    case "archive":
      return "archive";
    case "junkemail":
      return "spam";
    case "deleteditems":
      return "trash";
    default:
      return "custom";
  }
}

function folderQuery(): string {
  return new URLSearchParams({
    $top: "100",
    $select:
      "id,displayName,parentFolderId,wellKnownName,totalItemCount,unreadItemCount,childFolderCount",
  }).toString();
}

function toSyncFolder(folder: GraphFolder): SyncFolder {
  return {
    providerId: folder.id,
    name: folder.displayName,
    kind: graphFolderKind(folder.wellKnownName),
    parentProviderId: folder.parentFolderId ?? null,
    unreadCount: folder.unreadItemCount ?? 0,
    totalCount: folder.totalItemCount ?? 0,
  };
}

function safeGraphUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SyncProviderError("Microsoft returned an invalid continuation link.", "unknown");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "graph.microsoft.com" ||
    !url.pathname.startsWith("/v1.0/")
  ) {
    throw new SyncProviderError("Microsoft returned an unsafe continuation link.", "unknown");
  }
  return url.toString();
}

function graphStatusError(status: number): never {
  if (status === 401 || status === 403) {
    throw new SyncProviderError(
      "Microsoft rejected this connection. Reconnect the account.",
      "auth",
      status,
    );
  }
  if (status === 429) {
    throw new SyncProviderError(
      "Microsoft is limiting requests. Try again shortly.",
      "network",
      status,
    );
  }
  throw new SyncProviderError(
    "Microsoft mail is temporarily unavailable. Try again shortly.",
    "network",
    status,
  );
}

async function graphRequest<T>(
  pathOrUrl: string,
  schema: z.ZodType<T>,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<T> {
  const url = pathOrUrl.startsWith("https://")
    ? safeGraphUrl(pathOrUrl)
    : `${GRAPH_API}${pathOrUrl}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Microsoft mail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Microsoft mail. Try again shortly.", "network");
  }

  if (!response.ok) graphStatusError(response.status);

  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new SyncProviderError("Microsoft returned an unexpected response.", "unknown");
  }
  return parsed.data;
}

async function graphBinary(
  path: string,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetchImpl(`${GRAPH_API}${path}`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/octet-stream" },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Microsoft mail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Microsoft mail. Try again shortly.", "network");
  }

  if (!response.ok) graphStatusError(response.status);

  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RECEIVED_ATTACHMENT_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new SyncProviderError("This attachment is too large to download here.", "unknown");
  }

  const body = response.body;
  if (!body) return Buffer.alloc(0);

  // Stream the body so a missing or lying content-length cannot make us buffer
  // an unbounded response. The reader is cancelled as soon as the cap is hit.
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RECEIVED_ATTACHMENT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new SyncProviderError("This attachment is too large to download here.", "unknown");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof SyncProviderError) throw error;
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Microsoft mail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Microsoft mail. Try again shortly.", "network");
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks);
}

async function graphMutation<T>(
  path: string,
  method: "PATCH" | "POST",
  body: Record<string, unknown>,
  schema: z.ZodType<T>,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(`${GRAPH_API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Microsoft mail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Microsoft mail. Try again shortly.", "network");
  }

  if (!response.ok) graphStatusError(response.status);

  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new SyncProviderError("Microsoft returned an unexpected response.", "unknown");
  }
  return parsed.data;
}

async function listFolders(accessToken: string, fetchImpl: typeof fetch): Promise<SyncFolder[]> {
  const result: SyncFolder[] = [];
  const queue: string[] = [`/me/mailFolders?${folderQuery()}`];
  let requests = 0;

  while (queue.length > 0 && requests < MAX_FOLDER_REQUESTS) {
    const next = queue.shift();
    if (!next) break;
    requests += 1;
    const page = await graphRequest(next, folderPageSchema, accessToken, fetchImpl);
    for (const folder of page.value) {
      result.push(toSyncFolder(folder));
      if ((folder.childFolderCount ?? 0) > 0) {
        queue.push(
          `/me/mailFolders/${encodeURIComponent(folder.id)}/childFolders?${folderQuery()}`,
        );
      }
    }
    if (page["@odata.nextLink"]) queue.push(page["@odata.nextLink"]);
  }

  return result;
}

function headerMap(message: GraphMessage): Map<string, string> {
  const map = new Map<string, string>();
  for (const header of message.internetMessageHeaders ?? []) {
    const name = header.name.toLowerCase();
    // Keep the receiving provider's first header value, not a forged duplicate.
    if (!map.has(name)) map.set(name, header.value);
  }
  return map;
}

function toAddress(
  value: z.infer<typeof emailAddressSchema> | null | undefined,
): SyncAddress | null {
  if (!value) return null;
  const address = value.address.trim();
  if (!address) return null;
  return { address, name: value.name?.trim() || null };
}

function recipients(
  value: readonly { emailAddress: z.infer<typeof emailAddressSchema> }[],
): SyncAddress[] {
  return value.flatMap((recipient) => {
    const address = toAddress(recipient.emailAddress);
    return address ? [address] : [];
  });
}

function splitReferences(value: string | null): string[] {
  return (value?.match(/<[^<>]+>/gu) ?? []).slice(0, 50);
}

function mapMessage(message: GraphMessage, defaultFolderId: string | null): SyncMessage | null {
  const from = toAddress(message.from?.emailAddress);
  if (!from) return null;

  const headers = headerMap(message);
  const receivedAt = new Date(message.receivedDateTime);
  const flagged = message.flag?.flagStatus === "flagged";

  return {
    providerMessageId: message.id,
    folderProviderId: message.parentFolderId ?? defaultFolderId ?? "",
    messageIdHeader: headers.get("message-id") ?? message.internetMessageId ?? null,
    authenticationResults: headers.get("authentication-results") ?? null,
    inReplyTo: headers.get("in-reply-to") ?? null,
    references: splitReferences(headers.get("references") ?? null),
    from,
    to: recipients(message.toRecipients ?? []),
    cc: recipients(message.ccRecipients ?? []),
    subject: message.subject ?? null,
    snippet: message.bodyPreview?.trim() || null,
    receivedAt: Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt,
    sizeBytes: typeof message.size === "number" ? message.size : null,
    isRead: message.isRead ?? false,
    isStarred: flagged,
    isFlagged: flagged,
    isDraft: message.isDraft ?? false,
    hasAttachments: message.hasAttachments ?? false,
  };
}

function messagesPath(since: string, limit: number): string {
  const params = new URLSearchParams({
    $select: MESSAGE_SELECT,
    $filter: `receivedDateTime ge ${since}`,
    $top: String(Math.min(Math.max(limit, 1), 100)),
  });
  return `/me/messages?${params.toString()}`;
}

function maxReceivedAt(
  messages: readonly SyncMessage[],
  fallback: string | undefined,
): string | undefined {
  let newest = fallback;
  for (const message of messages) {
    if (!newest || message.receivedAt.toISOString() > newest) {
      newest = message.receivedAt.toISOString();
    }
  }
  return newest;
}

const DELTA_KIND_RANK: Record<MailFolderKind, number> = {
  inbox: 0,
  sent: 1,
  drafts: 2,
  archive: 3,
  spam: 4,
  trash: 5,
  custom: 6,
};

/**
 * The folders worth tracking for incremental changes. Inbox is first so new
 * mail is never delayed; the rest keep a stable order and a bounded count.
 */
function trackedDeltaFolders(folders: readonly SyncFolder[]): SyncFolder[] {
  return [...folders]
    .sort((left, right) => {
      const rank = DELTA_KIND_RANK[left.kind] - DELTA_KIND_RANK[right.kind];
      return rank !== 0 ? rank : left.name.localeCompare(right.name);
    })
    .slice(0, DELTA_FOLDER_LIMIT);
}

function deltaPath(folderId: string, since: string, limit: number): string {
  const params = new URLSearchParams({
    $select: MESSAGE_SELECT,
    $filter: `receivedDateTime ge ${since}`,
    $top: String(Math.min(Math.max(limit, 1), 100)),
  });
  return `/me/mailFolders/${encodeURIComponent(folderId)}/messages/delta?${params.toString()}`;
}

function messagePath(providerMessageId: string): string {
  return `/me/messages/${encodeURIComponent(providerMessageId)}?$select=${MESSAGE_SELECT}`;
}

/** Keeps non-inline attachments with a usable name; metadata is never invented. */
export function mapGraphAttachments(items: readonly GraphAttachment[]): SyncAttachment[] {
  return items.flatMap((item) => {
    const filename = item.name?.trim() ?? "";
    if (item.isInline === true || filename.length === 0) return [];
    return [
      {
        providerAttachmentId: item.id,
        filename,
        mimeType: normalizeAttachmentMimeType(item.contentType),
        sizeBytes: typeof item.size === "number" && item.size > 0 ? Math.floor(item.size) : 0,
      },
    ];
  });
}

const ATTACHMENT_PAGE_LIMIT = 10;

async function listAttachments(
  providerMessageId: string,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<SyncAttachment[]> {
  const result: SyncAttachment[] = [];
  let next: string | undefined = `/me/messages/${encodeURIComponent(
    providerMessageId,
  )}/attachments?$select=id,name,contentType,size,isInline`;
  let requests = 0;

  while (next && requests < ATTACHMENT_PAGE_LIMIT) {
    const page: AttachmentPage = await graphRequest(
      next,
      attachmentPageSchema,
      accessToken,
      fetchImpl,
    );
    result.push(...mapGraphAttachments(page.value));
    next = page["@odata.nextLink"];
    requests += 1;
  }

  return result;
}

/**
 * Microsoft Graph provider.
 *
 * Initial sync backfills the last 30 days in pages, then one catch-up pass
 * closes the gap left by pages fetched while new mail was arriving. Incremental
 * runs poll `receivedDateTime` with a 15-minute overlap so clock skew and a
 * message landing during a page cannot be missed; every write is idempotent.
 */
export function createGraphProvider(
  account: GraphProviderAccount,
  options: GraphProviderOptions = {},
): MailSyncProvider {
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    providerId: "microsoft",
    async sync(input: SyncInput): Promise<SyncBatch> {
      const folders = await listFolders(account.accessToken, fetchImpl);
      const defaultFolderId = folders.find((folder) => folder.kind === "inbox")?.providerId ?? null;

      const cursor = readCursor(input.cursor);
      let phase: GraphPhase = cursor.phase ?? "incremental";
      let catchUpSince = cursor.catchUpSince;
      let deltaSince = cursor.deltaSince;
      const messageMap = new Map<string, SyncMessage>();
      const presentIds = new Set<string>();
      const removedCandidates = new Set<string>();

      const fetchDeltaPage = async (path: string) =>
        graphRequest(path, deltaPageSchema, account.accessToken, fetchImpl);

      const collectDeltaPage = (
        page: Awaited<ReturnType<typeof fetchDeltaPage>>,
        fallbackFolderId: string,
      ): void => {
        for (const entry of page.value) {
          if (entry["@removed"]) {
            removedCandidates.add(entry.id);
            continue;
          }
          const parsed = graphMessageSchema.safeParse(entry);
          if (!parsed.success) {
            throw new SyncProviderError("Microsoft returned an unexpected response.", "unknown");
          }
          const message = mapMessage(parsed.data, fallbackFolderId);
          if (!message || message.folderProviderId.length === 0) continue;
          messageMap.set(message.providerMessageId, message);
          presentIds.add(message.providerMessageId);
        }
      };

      if (phase !== "incremental" || !cursor.deltaStartedAt) {
        // Initial backfill, catch-up, or one final poll before delta tracking
        // starts. Every upsert is idempotent.
        let page: MessagePage;
        let setupOnly = false;

        if (cursor.nextLink) {
          page = await graphRequest(
            cursor.nextLink,
            messagePageSchema,
            account.accessToken,
            fetchImpl,
          );
        } else if (phase === "catchup" && catchUpSince) {
          page = await graphRequest(
            messagesPath(catchUpSince, input.limit),
            messagePageSchema,
            account.accessToken,
            fetchImpl,
          );
        } else if (phase === "incremental" && deltaSince) {
          setupOnly = true;
          const anchor = Date.parse(deltaSince);
          const since = new Date(
            (Number.isNaN(anchor) ? input.now.getTime() : anchor) - OVERLAP_MS,
          ).toISOString();
          page = await graphRequest(
            messagesPath(since, input.limit),
            messagePageSchema,
            account.accessToken,
            fetchImpl,
          );
        } else {
          const startedAt = input.now.toISOString();
          const since = new Date(
            input.now.getTime() - INITIAL_SYNC_DAYS * 86_400_000,
          ).toISOString();
          phase = "backfill";
          catchUpSince = startedAt;
          page = await graphRequest(
            messagesPath(since, input.limit),
            messagePageSchema,
            account.accessToken,
            fetchImpl,
          );
        }

        for (const message of page.value
          .map((entry) => mapMessage(entry, defaultFolderId))
          .filter((entry): entry is SyncMessage => entry !== null)
          .filter((entry) => entry.folderProviderId.length > 0)) {
          messageMap.set(message.providerMessageId, message);
          presentIds.add(message.providerMessageId);
        }
        deltaSince = maxReceivedAt([...messageMap.values()], deltaSince);
        const nextLink = page["@odata.nextLink"];

        if (setupOnly) {
          deltaSince ??= input.now.toISOString();
          const deltaStartedAt = input.now.toISOString();
          const deltaLinks: Record<string, string> = {};
          const inbox = trackedDeltaFolders(folders).find((folder) => folder.kind === "inbox");
          if (inbox) {
            const deltaPage = await fetchDeltaPage(
              deltaPath(inbox.providerId, deltaStartedAt, input.limit),
            );
            collectDeltaPage(deltaPage, inbox.providerId);
            const link = deltaPage["@odata.nextLink"] ?? deltaPage["@odata.deltaLink"];
            if (!link) {
              throw new SyncProviderError("Microsoft returned an unexpected response.", "unknown");
            }
            deltaLinks[inbox.providerId] = safeGraphUrl(link);
          }
          deltaSince = maxReceivedAt([...messageMap.values()], deltaSince);
          const setupRemovals = [
            ...new Set([...(cursor.pendingRemovedIds ?? []), ...removedCandidates]),
          ]
            .filter((id) => !presentIds.has(id))
            .slice(0, MAX_PENDING_REMOVALS);
          return {
            folders,
            messages: [...messageMap.values()],
            cursor: {
              phase: "incremental",
              deltaSince,
              deltaStartedAt,
              deltaLinks,
              deltaIndex: 0,
              ...(setupRemovals.length > 0 ? { pendingRemovedIds: setupRemovals } : {}),
            },
          };
        }

        let nextPhase = phase;
        if (phase === "backfill") {
          nextPhase = nextLink ? "backfill" : "catchup";
        } else if (phase === "catchup") {
          if (nextLink) {
            nextPhase = "catchup";
          } else {
            nextPhase = "incremental";
            if (!deltaSince) deltaSince = catchUpSince;
            catchUpSince = undefined;
          }
        }

        if (nextPhase === "incremental" && !deltaSince) {
          deltaSince = input.now.toISOString();
        }

        const nextCursor: GraphCursor = { phase: nextPhase };
        if (nextLink) nextCursor.nextLink = nextLink;
        if (deltaSince) nextCursor.deltaSince = deltaSince;
        if (nextPhase !== "incremental" && catchUpSince) {
          nextCursor.catchUpSince = catchUpSince;
        }

        return { folders, messages: [...messageMap.values()], cursor: { ...nextCursor } };
      }

      const deltaStartedAt = cursor.deltaStartedAt ?? input.now.toISOString();
      const tracked = trackedDeltaFolders(folders);
      const trackedIds = new Set(tracked.map((folder) => folder.providerId));
      const deltaLinks = new Map<string, string>();
      for (const [folderId, link] of Object.entries(cursor.deltaLinks ?? {})) {
        if (trackedIds.has(folderId)) deltaLinks.set(folderId, link);
      }

      let budget = DELTA_REQUESTS_PER_RUN;
      const inbox = tracked.find((folder) => folder.kind === "inbox");
      const others = tracked.filter((folder) => folder.providerId !== inbox?.providerId);
      let deltaIndex = cursor.deltaIndex ?? 0;

      const processLinkedFolder = async (folder: SyncFolder): Promise<void> => {
        const link = deltaLinks.get(folder.providerId);
        if (!link) return;
        let page: Awaited<ReturnType<typeof fetchDeltaPage>>;
        try {
          page = await fetchDeltaPage(link);
        } catch (error) {
          // Expired delta tokens (410) and removed folders (404) restart with
          // a fresh link on a later tick; other failures keep the cursor.
          if (
            error instanceof SyncProviderError &&
            (error.status === 410 || error.status === 404)
          ) {
            deltaLinks.delete(folder.providerId);
            return;
          }
          throw error;
        }
        collectDeltaPage(page, folder.providerId);
        const nextLink = page["@odata.nextLink"] ?? page["@odata.deltaLink"];
        if (!nextLink) {
          throw new SyncProviderError("Microsoft returned an unexpected response.", "unknown");
        }
        deltaLinks.set(folder.providerId, safeGraphUrl(nextLink));
      };

      if (inbox && deltaLinks.has(inbox.providerId) && budget > 0) {
        await processLinkedFolder(inbox);
        budget -= 1;
      }

      const missing = tracked.find((folder) => !deltaLinks.has(folder.providerId));
      if (missing && budget > 0) {
        const deltaPage = await fetchDeltaPage(
          deltaPath(missing.providerId, deltaStartedAt, input.limit),
        );
        collectDeltaPage(deltaPage, missing.providerId);
        const link = deltaPage["@odata.nextLink"] ?? deltaPage["@odata.deltaLink"];
        if (!link) {
          throw new SyncProviderError("Microsoft returned an unexpected response.", "unknown");
        }
        deltaLinks.set(missing.providerId, safeGraphUrl(link));
        budget -= 1;
      }

      if (budget > 0 && others.length > 0) {
        const linked = others.filter((folder) => deltaLinks.has(folder.providerId));
        if (linked.length > 0) {
          const folder = linked[deltaIndex % linked.length];
          if (folder) {
            await processLinkedFolder(folder);
            deltaIndex = (deltaIndex + 1) % linked.length;
          }
        }
      }

      // A removal can be a move: re-fetch the id and keep the message when the
      // provider still has it in another folder. Only a 404 is a tombstone.
      const removalQueue = [
        ...new Set([...(cursor.pendingRemovedIds ?? []), ...removedCandidates]),
      ].filter((id) => !presentIds.has(id));
      const removedMessageIds: string[] = [];
      const selectedRemovals = removalQueue.slice(0, DELTA_REMOVALS_PER_RUN);
      const remainingRemovals = removalQueue.slice(
        DELTA_REMOVALS_PER_RUN,
        DELTA_REMOVALS_PER_RUN + MAX_PENDING_REMOVALS,
      );

      for (let start = 0; start < selectedRemovals.length; start += REMOVAL_CONCURRENCY) {
        const chunk = selectedRemovals.slice(start, start + REMOVAL_CONCURRENCY);
        const resolved = await Promise.all(
          chunk.map(async (id) => {
            try {
              const message = await graphRequest(
                messagePath(id),
                graphMessageSchema,
                account.accessToken,
                fetchImpl,
              );
              return { id, message: mapMessage(message, null) };
            } catch (error) {
              if (error instanceof SyncProviderError && error.status === 404) {
                return { id, message: null };
              }
              throw error;
            }
          }),
        );
        for (const entry of resolved) {
          if (entry.message && entry.message.folderProviderId.length > 0) {
            messageMap.set(entry.message.providerMessageId, entry.message);
          } else {
            removedMessageIds.push(entry.id);
          }
        }
      }

      deltaSince = maxReceivedAt([...messageMap.values()], deltaSince);
      const nextCursor: GraphCursor = {
        phase: "incremental",
        deltaStartedAt,
        deltaLinks: Object.fromEntries(deltaLinks),
        deltaIndex,
      };
      if (deltaSince) nextCursor.deltaSince = deltaSince;
      if (remainingRemovals.length > 0) nextCursor.pendingRemovedIds = remainingRemovals;

      return {
        folders,
        messages: [...messageMap.values()],
        removedMessageIds,
        cursor: { ...nextCursor },
      };
    },
    async fetchBody(target) {
      const message = await graphRequest(
        `/me/messages/${encodeURIComponent(target.providerMessageId)}?$select=body`,
        messageBodySchema,
        account.accessToken,
        fetchImpl,
      );
      const content = message.body.content;
      if (!content || content.length > MAX_BODY_CHARS) {
        return { html: null, text: null };
      }
      const type = message.body.contentType.toLowerCase();
      if (type === "html") return { html: content, text: null };
      if (type === "text") return { html: null, text: content };
      return { html: null, text: null };
    },
    async fetchAttachments(target) {
      return listAttachments(target.providerMessageId, account.accessToken, fetchImpl);
    },
    async fetchAttachment(target, attachment) {
      return graphBinary(
        `/me/messages/${encodeURIComponent(target.providerMessageId)}/attachments/${encodeURIComponent(
          attachment.providerAttachmentId,
        )}/$value`,
        account.accessToken,
        fetchImpl,
      );
    },
    async applyAction(
      target: SyncActionTarget,
      action: SyncMailAction,
    ): Promise<SyncActionOutcome> {
      const messagePath = `/me/messages/${encodeURIComponent(target.providerMessageId)}`;
      switch (action.kind) {
        case "read":
        case "unread":
          await graphMutation(
            messagePath,
            "PATCH",
            { isRead: action.kind === "read" },
            z.unknown(),
            account.accessToken,
            fetchImpl,
          );
          return {};
        case "star":
        case "unstar":
          await graphMutation(
            messagePath,
            "PATCH",
            { flag: { flagStatus: action.kind === "star" ? "flagged" : "notFlagged" } },
            z.unknown(),
            account.accessToken,
            fetchImpl,
          );
          return {};
        case "archive":
        case "trash":
        case "spam":
        case "not-spam":
        case "move": {
          const moved = await graphMutation(
            `${messagePath}/move`,
            "POST",
            { destinationId: action.destination.providerId },
            z.object({ id: z.string().min(1) }),
            account.accessToken,
            fetchImpl,
          );
          return { providerMessageId: moved.id };
        }
      }
    },
    actionDestination: graphDestination,
  };
}

/** Exported for tests without network access. */
export const __test = {
  mapMessage,
  recipients,
  splitReferences,
  graphFolderKind,
  mapGraphAttachments,
};
