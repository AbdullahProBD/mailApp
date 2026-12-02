import "server-only";

import addressparser, { type Address } from "nodemailer/lib/addressparser";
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

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const MESSAGE_FETCH_CONCURRENCY = 8;
const METADATA_HEADERS = [
  "From",
  "To",
  "Cc",
  "Subject",
  "Message-ID",
  "In-Reply-To",
  "References",
  "Date",
  "Authentication-Results",
] as const;

/** Standard Gmail labels used before the local folder cache catches up. */
const GMAIL_DESTINATIONS: Partial<Record<MailFolderKind, MailActionDestination>> = {
  inbox: { providerId: "INBOX", name: "Inbox", kind: "inbox" },
  archive: { providerId: "ALL", name: "All Mail", kind: "archive" },
  sent: { providerId: "SENT", name: "Sent", kind: "sent" },
  drafts: { providerId: "DRAFT", name: "Drafts", kind: "drafts" },
  spam: { providerId: "SPAM", name: "Spam", kind: "spam" },
  trash: { providerId: "TRASH", name: "Trash", kind: "trash" },
};

function gmailDestination(kind: MailFolderKind): MailActionDestination | null {
  const destination = GMAIL_DESTINATIONS[kind];
  return destination ? { ...destination } : null;
}

function gmailLabelChanges(action: SyncMailAction): {
  addLabelIds: string[];
  removeLabelIds: string[];
} {
  switch (action.kind) {
    case "read":
      return { addLabelIds: [], removeLabelIds: ["UNREAD"] };
    case "unread":
      return { addLabelIds: ["UNREAD"], removeLabelIds: [] };
    case "star":
      return { addLabelIds: ["STARRED"], removeLabelIds: [] };
    case "unstar":
      return { addLabelIds: [], removeLabelIds: ["STARRED"] };
    case "archive":
      return { addLabelIds: [], removeLabelIds: ["INBOX", "SPAM", "TRASH"] };
    case "trash":
      return { addLabelIds: ["TRASH"], removeLabelIds: ["INBOX", "SPAM"] };
    case "spam":
      return { addLabelIds: ["SPAM"], removeLabelIds: ["INBOX", "TRASH"] };
    case "not-spam":
      return { addLabelIds: ["INBOX"], removeLabelIds: ["SPAM"] };
    case "move": {
      const destinationId = action.destination.providerId;
      return {
        // "ALL" is implicit in Gmail and cannot be added explicitly.
        addLabelIds: action.destination.kind === "archive" ? [] : [destinationId],
        removeLabelIds: ["INBOX", "SPAM", "TRASH"].filter((id) => id !== destinationId),
      };
    }
  }
}

const profileSchema = z.object({
  historyId: z.string().min(1),
  emailAddress: z.string().optional(),
  messagesTotal: z.number().optional(),
});

const labelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().optional(),
  messagesTotal: z.number().optional(),
  messagesUnread: z.number().optional(),
});

const labelsSchema = z.object({ labels: z.array(labelSchema) });

const messageRefSchema = z.object({ id: z.string().min(1), threadId: z.string().optional() });

const listSchema = z.object({
  messages: z.array(messageRefSchema).optional(),
  nextPageToken: z.string().optional(),
});

const historyEntrySchema = z.object({ message: messageRefSchema });

const historySchema = z.object({
  historyId: z.string().min(1),
  nextPageToken: z.string().optional(),
  history: z
    .array(
      z.object({
        messagesAdded: z.array(historyEntrySchema).optional(),
        messagesDeleted: z.array(historyEntrySchema).optional(),
        labelsAdded: z
          .array(historyEntrySchema.extend({ labelIds: z.array(z.string()).optional() }))
          .optional(),
        labelsRemoved: z
          .array(historyEntrySchema.extend({ labelIds: z.array(z.string()).optional() }))
          .optional(),
      }),
    )
    .optional(),
});

interface GmailPart {
  filename?: string | null | undefined;
  mimeType?: string | null | undefined;
  contentId?: string | null | undefined;
  headers?: { name: string; value: string }[] | undefined;
  body?:
    | {
        attachmentId?: string | null | undefined;
        data?: string | null | undefined;
        size?: number | null | undefined;
      }
    | null
    | undefined;
  parts?: GmailPart[] | undefined;
}

const headerPairSchema = z.object({ name: z.string(), value: z.string() });

const partSchema: z.ZodType<GmailPart> = z.lazy(() =>
  z.object({
    filename: z.string().nullish(),
    mimeType: z.string().nullish(),
    contentId: z.string().nullish(),
    headers: z.array(headerPairSchema).optional(),
    body: z
      .object({
        attachmentId: z.string().nullish(),
        data: z.string().nullish(),
        size: z.number().nullish(),
      })
      .nullish(),
    parts: z.array(partSchema).optional(),
  }),
);

const messageSchema = z.object({
  id: z.string().min(1),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().nullish(),
  internalDate: z.string().nullish(),
  sizeEstimate: z.number().nullish(),
  payload: z
    .object({
      filename: z.string().nullish(),
      mimeType: z.string().nullish(),
      contentId: z.string().nullish(),
      body: z
        .object({
          attachmentId: z.string().nullish(),
          data: z.string().nullish(),
          size: z.number().nullish(),
        })
        .nullish(),
      headers: z.array(headerPairSchema).optional(),
      parts: z.array(partSchema).optional(),
    })
    .nullish(),
});

type GmailLabel = z.infer<typeof labelSchema>;
type GmailMessage = z.infer<typeof messageSchema>;
type GmailList = z.infer<typeof listSchema>;
type GmailHistory = z.infer<typeof historySchema>;

interface GmailCursor {
  historyId?: string | undefined;
  backfillPageToken?: string | undefined;
  historyPageToken?: string | undefined;
  pendingMessageIds?: string[] | undefined;
  pendingRemovalIds?: string[] | undefined;
}

const cursorSchema = z.object({
  historyId: z.string().min(1).optional(),
  backfillPageToken: z.string().min(1).optional(),
  historyPageToken: z.string().min(1).optional(),
  pendingMessageIds: z.array(z.string().min(1)).max(2000).optional(),
  pendingRemovalIds: z.array(z.string().min(1)).max(2000).optional(),
});

export interface GmailProviderAccount {
  address: string;
  accessToken: string;
}

export interface GmailProviderOptions {
  fetchImpl?: typeof fetch;
}

function readCursor(value: Record<string, unknown>): GmailCursor {
  const parsed = cursorSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}

/** Maps Gmail system labels to app folders; unsupported labels are skipped. */
export function gmailLabelKind(label: Pick<GmailLabel, "id" | "type">): MailFolderKind | null {
  switch (label.id) {
    case "INBOX":
      return "inbox";
    case "SENT":
      return "sent";
    case "DRAFT":
      return "drafts";
    case "SPAM":
      return "spam";
    case "TRASH":
      return "trash";
    case "ALL":
      // All Mail is where Gmail keeps archived conversations. It is chosen
      // only when no Inbox/Sent/Draft/Spam/Trash label applies.
      return "archive";
    default:
      break;
  }
  if (label.type === "user") return "custom";
  return null;
}

function foldersFromLabels(labels: readonly GmailLabel[]): SyncFolder[] {
  const folders: SyncFolder[] = [];
  for (const label of labels) {
    const kind = gmailLabelKind(label);
    if (!kind) continue;
    folders.push({
      providerId: label.id,
      name: label.name,
      kind,
      parentProviderId: null,
      unreadCount: label.messagesUnread ?? 0,
      totalCount: label.messagesTotal ?? 0,
    });
  }
  return folders;
}

function headerMap(message: GmailMessage): Map<string, string> {
  const map = new Map<string, string>();
  for (const header of message.payload?.headers ?? []) {
    const name = header.name.toLowerCase();
    // Providers add their own headers at the top; keep the first value so a
    // forged duplicate inside the message cannot replace it.
    if (!map.has(name)) map.set(name, header.value);
  }
  return map;
}

function parseAddressList(value: string | null): SyncAddress[] {
  if (!value) return [];
  try {
    const parsed = addressparser(value, { flatten: true });
    return parsed.flatMap((entry: Address) => {
      if (!("address" in entry) || !entry.address) return [];
      return [{ address: entry.address.trim(), name: entry.name.trim() || null }];
    });
  } catch {
    return [];
  }
}

function splitReferences(value: string | null): string[] {
  return (value?.match(/<[^<>]+>/gu) ?? []).slice(0, 50);
}

function partHasAttachment(part: GmailPart | undefined): boolean {
  if (!part) return false;
  if (part.filename && part.filename.length > 0) return true;
  if (part.body?.attachmentId) return true;
  return (part.parts ?? []).some(partHasAttachment);
}

function hasAttachments(message: GmailMessage): boolean {
  if (partHasAttachment(message.payload ?? undefined)) return true;
  return false;
}

function pickFolder(
  labelIds: readonly string[],
  folderIdByLabel: ReadonlyMap<string, string>,
): string | null {
  for (const id of ["INBOX", "SENT", "DRAFT", "SPAM", "TRASH"]) {
    if (labelIds.includes(id) && folderIdByLabel.has(id)) return id;
  }
  for (const id of labelIds) {
    if (folderIdByLabel.has(id)) return id;
  }
  // Gmail may omit the implicit All Mail label from a message. Any message with
  // no Inbox/Sent/Draft/Spam/Trash or user label is archived.
  return folderIdByLabel.get("ALL") ?? null;
}

function mapMessage(
  message: GmailMessage,
  folderIdByLabel: ReadonlyMap<string, string>,
): SyncMessage | null {
  const headers = headerMap(message);
  const from = parseAddressList(headers.get("from") ?? null)[0];
  if (!from) return null;

  const labelIds = message.labelIds ?? [];
  const folderProviderId = pickFolder(labelIds, folderIdByLabel);
  if (!folderProviderId) return null;
  const internalDate = message.internalDate ? Number.parseInt(message.internalDate, 10) : NaN;
  const headerDate = headers.get("date") ? new Date(headers.get("date") ?? "") : null;
  const receivedAt = Number.isFinite(internalDate)
    ? new Date(internalDate)
    : headerDate && !Number.isNaN(headerDate.getTime())
      ? headerDate
      : new Date();

  return {
    providerMessageId: message.id,
    folderProviderId,
    messageIdHeader: headers.get("message-id") ?? null,
    authenticationResults: headers.get("authentication-results") ?? null,
    inReplyTo: headers.get("in-reply-to") ?? null,
    references: splitReferences(headers.get("references") ?? null),
    from,
    to: parseAddressList(headers.get("to") ?? null),
    cc: parseAddressList(headers.get("cc") ?? null),
    subject: headers.get("subject") ?? null,
    snippet: message.snippet?.trim() || null,
    receivedAt: Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt,
    sizeBytes: typeof message.sizeEstimate === "number" ? message.sizeEstimate : null,
    isRead: !labelIds.includes("UNREAD"),
    isStarred: labelIds.includes("STARRED"),
    isFlagged: labelIds.includes("STARRED"),
    isDraft: labelIds.includes("DRAFT"),
    hasAttachments: hasAttachments(message),
  };
}

function decodeGmailBody(data: string | null | undefined): string | null {
  if (!data) return null;
  if (data.length > MAX_BODY_CHARS * 2) return null;
  try {
    const decoded = Buffer.from(data, "base64url").toString("utf8");
    return decoded.length <= MAX_BODY_CHARS ? decoded : null;
  } catch {
    return null;
  }
}

function collectGmailBody(
  part: GmailPart | null | undefined,
  result: { html: string | null; text: string | null },
): void {
  if (!part || part.filename) return;
  const mimeType = part.mimeType?.toLowerCase();
  if (!part.body?.attachmentId) {
    if (mimeType === "text/html") result.html ??= decodeGmailBody(part.body?.data);
    if (mimeType === "text/plain") result.text ??= decodeGmailBody(part.body?.data);
  }
  for (const child of part.parts ?? []) collectGmailBody(child, result);
}

/** Exported for tests: prefers the HTML alternative, falls back to text. */
export function gmailBodyFromMessage(message: GmailMessage): {
  html: string | null;
  text: string | null;
} {
  const result: { html: string | null; text: string | null } = { html: null, text: null };
  collectGmailBody(message.payload ?? undefined, result);
  return result;
}

function gmailPartIsInline(part: GmailPart): boolean {
  const disposition = part.headers?.find(
    (header) => header.name.toLowerCase() === "content-disposition",
  )?.value;
  return (disposition ?? "").trim().toLowerCase().startsWith("inline");
}

function collectGmailAttachments(
  part: GmailPart | null | undefined,
  result: SyncAttachment[],
): void {
  if (!part) return;
  const filename = part.filename?.trim();
  const attachmentId = part.body?.attachmentId?.trim();
  if (filename && filename.length > 0 && attachmentId && attachmentId.length > 0) {
    if (!gmailPartIsInline(part)) {
      const size = part.body?.size;
      result.push({
        providerAttachmentId: attachmentId,
        filename,
        mimeType: normalizeAttachmentMimeType(part.mimeType),
        sizeBytes: typeof size === "number" && size > 0 ? Math.floor(size) : 0,
      });
    }
  }
  for (const child of part.parts ?? []) collectGmailAttachments(child, result);
}

/** Exported for tests: non-inline parts with a filename and an attachment id. */
export function gmailAttachmentsFromMessage(message: GmailMessage): SyncAttachment[] {
  const result: SyncAttachment[] = [];
  collectGmailAttachments(message.payload ?? undefined, result);
  return result;
}

const attachmentDataSchema = z.object({
  size: z.number().nullish(),
  data: z.string().nullish(),
});

function gmailStatusError(status: number): never {
  if (status === 401 || status === 403) {
    throw new SyncProviderError(
      "Gmail rejected this connection. Reconnect the account.",
      "auth",
      status,
    );
  }
  if (status === 429) {
    throw new SyncProviderError(
      "Gmail is limiting requests. Try again shortly.",
      "network",
      status,
    );
  }
  throw new SyncProviderError(
    "Gmail is temporarily unavailable. Try again shortly.",
    "network",
    status,
  );
}

async function gmailRequest<T>(
  path: string,
  params: Readonly<Record<string, string | readonly string[]>> | undefined,
  schema: z.ZodType<T>,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<T> {
  const url = new URL(`${GMAIL_API}/${path}`);
  for (const [key, value] of Object.entries(params ?? {})) {
    if (typeof value === "string") {
      url.searchParams.set(key, value);
    } else {
      for (const item of value) url.searchParams.append(key, item);
    }
  }

  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new SyncProviderError("Gmail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Gmail. Try again shortly.", "network");
  }

  if (!response.ok) gmailStatusError(response.status);

  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new SyncProviderError("Gmail returned an unexpected response.", "unknown");
  }
  return parsed.data;
}

async function gmailMutation(
  path: string,
  body: Record<string, unknown>,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(`${GMAIL_API}/${path}`, {
      method: "POST",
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
      throw new SyncProviderError("Gmail took too long to respond.", "timeout");
    }
    throw new SyncProviderError("Could not reach Gmail. Try again shortly.", "network");
  }

  if (!response.ok) gmailStatusError(response.status);
}

interface GmailHistoryChanges {
  /** Messages whose folder, flags or labels changed and must be re-fetched. */
  changedIds: string[];
  /** Messages Gmail reports as permanently deleted. */
  removedIds: string[];
}

/**
 * Gmail history is chronological, so the last event for an id wins. An id that
 * was added and later deleted must not be re-fetched; an id restored after a
 * delete must not be tombstoned.
 */
function historyChanges(page: GmailHistory): GmailHistoryChanges {
  const state = new Map<string, "changed" | "removed">();
  for (const record of page.history ?? []) {
    for (const entry of record.messagesAdded ?? []) state.set(entry.message.id, "changed");
    for (const entry of record.labelsAdded ?? []) state.set(entry.message.id, "changed");
    for (const entry of record.labelsRemoved ?? []) state.set(entry.message.id, "changed");
    for (const entry of record.messagesDeleted ?? []) state.set(entry.message.id, "removed");
  }

  const changedIds: string[] = [];
  const removedIds: string[] = [];
  for (const [id, action] of state) {
    (action === "removed" ? removedIds : changedIds).push(id);
  }
  return { changedIds, removedIds };
}

/**
 * Gmail API provider.
 *
 * The first run lists the newest 30 days and keeps the page token so older mail
 * backfills across ticks. After that, the Gmail history API returns only newly
 * added message ids; each id is fetched in metadata format so bodies never
 * leave Google. An expired history cursor falls back to a fresh recent list.
 */
export function createGmailProvider(
  account: GmailProviderAccount,
  options: GmailProviderOptions = {},
): MailSyncProvider {
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    providerId: "gmail",
    async sync(input: SyncInput): Promise<SyncBatch> {
      const labels = await gmailRequest(
        "labels",
        undefined,
        labelsSchema,
        account.accessToken,
        fetchImpl,
      );
      const folders = foldersFromLabels(labels.labels);
      const folderIdByLabel = new Map(
        folders.map((folder) => [folder.providerId, folder.providerId] as const),
      );

      const cursor = readCursor(input.cursor);
      let historyId = cursor.historyId;
      let historyPageToken = cursor.historyPageToken;
      let backfillPageToken = cursor.backfillPageToken;
      let changedIds: string[] = cursor.pendingMessageIds ?? [];
      let removedIds: string[] = cursor.pendingRemovalIds ?? [];
      const hasPending = changedIds.length > 0 || removedIds.length > 0;

      if (hasPending) {
        // The queues are drained before another history page is opened, so a
        // slow tick never advances the checkpoint past unprocessed ids.
      } else if (historyPageToken && historyId) {
        let page: GmailHistory | null = null;
        try {
          page = await gmailRequest(
            "history",
            {
              startHistoryId: historyId,
              pageToken: historyPageToken,
              maxResults: String(Math.min(input.limit, 500)),
            },
            historySchema,
            account.accessToken,
            fetchImpl,
          );
        } catch (error) {
          // An expired history page token is safe to drop: the saved
          // historyId still establishes the next checkpoint.
          if (!(error instanceof SyncProviderError) || error.status !== 400) throw error;
          historyPageToken = undefined;
        }

        if (page) {
          const changes = historyChanges(page);
          changedIds = changes.changedIds;
          removedIds = changes.removedIds;
          if (page.nextPageToken) {
            historyPageToken = page.nextPageToken;
          } else {
            historyId = page.historyId;
            historyPageToken = undefined;
          }
        }
      } else if (backfillPageToken && historyId) {
        let page: GmailList | null = null;
        try {
          page = await gmailRequest(
            "messages",
            {
              q: `newer_than:${String(INITIAL_SYNC_DAYS)}d`,
              maxResults: String(Math.min(input.limit, 500)),
              pageToken: backfillPageToken,
            },
            listSchema,
            account.accessToken,
            fetchImpl,
          );
        } catch (error) {
          // Expired page tokens are expected after a long pause. Drop the
          // backfill rather than failing every subsequent run.
          if (!(error instanceof SyncProviderError) || error.status !== 400) throw error;
          backfillPageToken = undefined;
        }

        if (page) {
          changedIds = page.messages?.map((message) => message.id) ?? [];
          backfillPageToken = page.nextPageToken;
        }
      } else if (historyId) {
        let page: GmailHistory | null = null;
        try {
          page = await gmailRequest(
            "history",
            {
              startHistoryId: historyId,
              maxResults: String(Math.min(input.limit, 500)),
            },
            historySchema,
            account.accessToken,
            fetchImpl,
          );
        } catch (error) {
          if (!(error instanceof SyncProviderError) || error.status !== 404) throw error;
        }

        if (page) {
          const changes = historyChanges(page);
          changedIds = changes.changedIds;
          removedIds = changes.removedIds;
          if (page.nextPageToken) {
            historyPageToken = page.nextPageToken;
          } else {
            historyId = page.historyId;
          }
        } else {
          // History expired: restart from the recent window with a new
          // checkpoint. Existing messages upsert idempotently.
          const profile = await gmailRequest(
            "profile",
            undefined,
            profileSchema,
            account.accessToken,
            fetchImpl,
          );
          const page = await gmailRequest(
            "messages",
            {
              q: `newer_than:${String(INITIAL_SYNC_DAYS)}d`,
              maxResults: String(Math.min(input.limit, 500)),
            },
            listSchema,
            account.accessToken,
            fetchImpl,
          );
          changedIds = page.messages?.map((message) => message.id) ?? [];
          historyId = profile.historyId;
          backfillPageToken = page.nextPageToken;
        }
      } else {
        const profile = await gmailRequest(
          "profile",
          undefined,
          profileSchema,
          account.accessToken,
          fetchImpl,
        );
        const page = await gmailRequest(
          "messages",
          {
            q: `newer_than:${String(INITIAL_SYNC_DAYS)}d`,
            maxResults: String(Math.min(input.limit, 500)),
          },
          listSchema,
          account.accessToken,
          fetchImpl,
        );
        changedIds = page.messages?.map((message) => message.id) ?? [];
        historyId = profile.historyId;
        backfillPageToken = page.nextPageToken;
      }

      const removalQueue = [...new Set(removedIds)];
      const changedQueue = [...new Set(changedIds)].filter((id) => !removalQueue.includes(id));
      const removalBudget = Math.min(removalQueue.length, input.limit);
      const selectedRemovals = removalQueue.slice(0, removalBudget);
      const remainingRemovals = removalQueue.slice(removalBudget);
      const selectedChanged = changedQueue.slice(0, Math.max(input.limit - removalBudget, 0));
      const remainingChanged = changedQueue.slice(selectedChanged.length);

      const messages: SyncMessage[] = [];
      const deletedDuringFetch: string[] = [];
      for (let start = 0; start < selectedChanged.length; start += MESSAGE_FETCH_CONCURRENCY) {
        const chunk = selectedChanged.slice(start, start + MESSAGE_FETCH_CONCURRENCY);
        const fetched = await Promise.all(
          chunk.map(async (id) => {
            try {
              const message = await gmailRequest(
                `messages/${encodeURIComponent(id)}`,
                {
                  format: "metadata",
                  metadataHeaders: METADATA_HEADERS,
                },
                messageSchema,
                account.accessToken,
                fetchImpl,
              );
              return { id, message: mapMessage(message, folderIdByLabel) };
            } catch (error) {
              // A message deleted between history and fetch is a tombstone,
              // not a sync failure.
              if (error instanceof SyncProviderError && error.status === 404) {
                return { id, message: null, deleted: true };
              }
              throw error;
            }
          }),
        );
        for (const entry of fetched) {
          if (entry.message) messages.push(entry.message);
          if ("deleted" in entry && entry.deleted) deletedDuringFetch.push(entry.id);
        }
      }

      const nextCursor: GmailCursor = {};
      if (historyId) nextCursor.historyId = historyId;
      if (historyPageToken) nextCursor.historyPageToken = historyPageToken;
      if (backfillPageToken) nextCursor.backfillPageToken = backfillPageToken;
      if (remainingChanged.length > 0) nextCursor.pendingMessageIds = remainingChanged;
      if (remainingRemovals.length > 0) nextCursor.pendingRemovalIds = remainingRemovals;

      return {
        folders,
        messages,
        removedMessageIds: [...new Set([...selectedRemovals, ...deletedDuringFetch])],
        cursor: { ...nextCursor },
      };
    },
    async fetchBody(target) {
      const message = await gmailRequest(
        `messages/${encodeURIComponent(target.providerMessageId)}`,
        { format: "full" },
        messageSchema,
        account.accessToken,
        fetchImpl,
      );
      return gmailBodyFromMessage(message);
    },
    async fetchAttachments(target) {
      const message = await gmailRequest(
        `messages/${encodeURIComponent(target.providerMessageId)}`,
        { format: "full" },
        messageSchema,
        account.accessToken,
        fetchImpl,
      );
      return gmailAttachmentsFromMessage(message);
    },
    async fetchAttachment(target, attachment) {
      const result = await gmailRequest(
        `messages/${encodeURIComponent(target.providerMessageId)}/attachments/${encodeURIComponent(attachment.providerAttachmentId)}`,
        undefined,
        attachmentDataSchema,
        account.accessToken,
        fetchImpl,
      );

      // Gmail reports the decoded size, so an oversized file is rejected before
      // the base64url payload is materialised.
      if (typeof result.size === "number" && result.size > MAX_RECEIVED_ATTACHMENT_BYTES) {
        throw new SyncProviderError("This attachment is too large to download here.", "unknown");
      }
      const data = result.data;
      if (!data) {
        throw new SyncProviderError("Gmail returned an unexpected response.", "unknown");
      }
      if (data.length > Math.ceil((MAX_RECEIVED_ATTACHMENT_BYTES * 4) / 3) + 8) {
        throw new SyncProviderError("This attachment is too large to download here.", "unknown");
      }
      if (!/^[A-Za-z0-9_-]+={0,2}$/u.test(data)) {
        throw new SyncProviderError("Gmail returned an unexpected response.", "unknown");
      }

      const bytes = Buffer.from(data, "base64url");
      if (bytes.length > MAX_RECEIVED_ATTACHMENT_BYTES) {
        throw new SyncProviderError("This attachment is too large to download here.", "unknown");
      }
      return bytes;
    },
    async applyAction(
      target: SyncActionTarget,
      action: SyncMailAction,
    ): Promise<SyncActionOutcome> {
      const changes = gmailLabelChanges(action);
      if (changes.addLabelIds.length === 0 && changes.removeLabelIds.length === 0) return {};
      await gmailMutation(
        `messages/${encodeURIComponent(target.providerMessageId)}/modify`,
        changes,
        account.accessToken,
        fetchImpl,
      );
      return {};
    },
    actionDestination: gmailDestination,
  };
}

/** Exported for tests without network access. */
export const __test = {
  mapMessage,
  parseAddressList,
  splitReferences,
  foldersFromLabels,
  gmailBodyFromMessage,
  gmailAttachmentsFromMessage,
  gmailLabelChanges,
};
