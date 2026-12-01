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
  type SyncBatch,
  type SyncFolder,
  type SyncInput,
  type SyncMailAction,
  type SyncMessage,
} from "@/lib/mail/sync";

const GRAPH_API = "https://graph.microsoft.com/v1.0";
const OVERLAP_MS = 15 * 60_000;
const MAX_FOLDER_REQUESTS = 20;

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

const messageBodySchema = z.object({
  body: z.object({
    contentType: z.string(),
    content: z.string().nullish(),
  }),
});

type GraphFolder = z.infer<typeof folderSchema>;
type GraphMessage = z.infer<typeof graphMessageSchema>;
type MessagePage = z.infer<typeof messagePageSchema>;
type GraphPhase = "backfill" | "catchup" | "incremental";

interface GraphCursor {
  phase?: GraphPhase | undefined;
  nextLink?: string | undefined;
  deltaSince?: string | undefined;
  catchUpSince?: string | undefined;
}

const cursorSchema = z.object({
  phase: z.enum(["backfill", "catchup", "incremental"]).optional(),
  nextLink: z.url().optional(),
  deltaSince: z.string().min(1).optional(),
  catchUpSince: z.string().min(1).optional(),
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
      const currentPhase = cursor.phase ?? "incremental";
      let phase: GraphPhase = currentPhase;
      let catchUpSince = cursor.catchUpSince;
      let deltaSince = cursor.deltaSince;
      let page: MessagePage;

      if (cursor.nextLink) {
        page = await graphRequest(
          cursor.nextLink,
          messagePageSchema,
          account.accessToken,
          fetchImpl,
        );
      } else if (currentPhase === "catchup" && catchUpSince) {
        page = await graphRequest(
          messagesPath(catchUpSince, input.limit),
          messagePageSchema,
          account.accessToken,
          fetchImpl,
        );
      } else if (currentPhase === "incremental" && deltaSince) {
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
        const since = new Date(input.now.getTime() - INITIAL_SYNC_DAYS * 86_400_000).toISOString();
        phase = "backfill";
        catchUpSince = startedAt;
        page = await graphRequest(
          messagesPath(since, input.limit),
          messagePageSchema,
          account.accessToken,
          fetchImpl,
        );
      }

      const messages = page.value
        .map((message) => mapMessage(message, defaultFolderId))
        .filter((message): message is SyncMessage => message !== null)
        .filter((message) => message.folderProviderId.length > 0);

      deltaSince = maxReceivedAt(messages, deltaSince);
      const nextLink = page["@odata.nextLink"];

      if (phase === "backfill") {
        if (nextLink) {
          phase = "backfill";
        } else {
          phase = "catchup";
        }
      } else if (phase === "catchup") {
        if (nextLink) {
          phase = "catchup";
        } else {
          phase = "incremental";
          if (!deltaSince) deltaSince = catchUpSince;
          catchUpSince = undefined;
        }
      } else {
        phase = "incremental";
      }

      if (phase === "incremental" && !deltaSince) {
        deltaSince = input.now.toISOString();
      }

      const nextCursor: GraphCursor = { phase };
      if (nextLink) nextCursor.nextLink = nextLink;
      if (deltaSince) nextCursor.deltaSince = deltaSince;
      if (phase !== "incremental" && catchUpSince) nextCursor.catchUpSince = catchUpSince;

      return { folders, messages, cursor: { ...nextCursor } };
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
export const __test = { mapMessage, recipients, splitReferences, graphFolderKind };
