import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { messages } from "@/lib/db/schema";
import { SyncProviderError } from "@/lib/mail/sync";
import {
  createMailAccount,
  getMailAccountCredentials,
  type MailAccount,
} from "@/server/repositories/mail-accounts.repository";
import { createGmailProvider } from "@/server/services/mail-sync/gmail.provider";
import { createGraphProvider } from "@/server/services/mail-sync/graph.provider";
import { syncMailAccount } from "@/server/services/mail-sync/sync.service";
import { getFreshOAuthAccessToken } from "@/server/services/mail-oauth-tokens.service";
import { createTestDatabase, type TestDatabase } from "../helpers/test-database";

let database: TestDatabase;
const now = new Date("2026-03-02T12:00:00Z");

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function scriptedFetch(responses: Response[]): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = ((input: RequestInfo | URL): Promise<Response> => {
    calls.push(input instanceof Request ? input.url : String(input));
    const response = responses.shift();
    return response
      ? Promise.resolve(response)
      : Promise.reject(
          new Error(`unexpected fetch: ${input instanceof Request ? input.url : String(input)}`),
        );
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function oauthAccount(
  address: string,
  tokens: Record<string, unknown>,
  providerType: "gmail" | "microsoft" = "gmail",
): Promise<MailAccount> {
  return createMailAccount(
    { providerType, address, displayName: address, oauthTokens: tokens },
    database.db,
  );
}

describe("OAuth token refresh", () => {
  const client = { clientId: "client-id", clientSecret: "client-secret" };

  it("returns a still-valid access token without a network call", async () => {
    const account = await oauthAccount("valid@example.com", {
      accessToken: "still-valid",
      refreshToken: "refresh",
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
      tokenType: "Bearer",
    });
    const fetchImpl = (() => {
      throw new Error("should not fetch");
    }) as typeof fetch;

    await expect(
      getFreshOAuthAccessToken(account.id, "gmail", {
        now,
        db: database.db,
        fetchImpl,
        client,
      }),
    ).resolves.toBe("still-valid");
  });

  it("rotates an expired token and persists the rotated refresh token", async () => {
    const account = await oauthAccount("expired@example.com", {
      accessToken: "expired",
      refreshToken: "old-refresh",
      expiresAt: new Date(now.getTime() - 5_000).toISOString(),
      scope: "mail",
      tokenType: "Bearer",
    });
    let body = "";
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      body = init?.body instanceof URLSearchParams ? init.body.toString() : "";
      return Promise.resolve(
        json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }),
      );
    }) as typeof fetch;

    const accessToken = await getFreshOAuthAccessToken(account.id, "gmail", {
      now,
      db: database.db,
      fetchImpl,
      client,
    });
    expect(accessToken).toBe("new-access");
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain("refresh_token=old-refresh");

    const stored = await getMailAccountCredentials(account.id, database.db);
    expect(stored.oauthTokens).toMatchObject({
      accessToken: "new-access",
      refreshToken: "new-refresh",
      tokenType: "Bearer",
    });
    const expiresAt = new Date(String(stored.oauthTokens?.expiresAt));
    expect(expiresAt.getTime()).toBe(now.getTime() + 3_600_000);
  });

  it("reports invalid_grant as an authentication failure", async () => {
    const account = await oauthAccount("revoked@example.com", {
      accessToken: "expired",
      refreshToken: "revoked-refresh",
      expiresAt: new Date(now.getTime() - 5_000).toISOString(),
    });
    const fetchImpl = (() =>
      Promise.resolve(json({ error: "invalid_grant" }, 400))) as typeof fetch;

    await expect(
      getFreshOAuthAccessToken(account.id, "gmail", {
        now,
        db: database.db,
        fetchImpl,
        client,
      }),
    ).rejects.toMatchObject({ code: "auth" });
  });

  it("refreshes without a refresh token fails closed", async () => {
    const account = await oauthAccount("no-refresh@example.com", {
      accessToken: "expired",
      expiresAt: new Date(now.getTime() - 5_000).toISOString(),
    });

    await expect(
      getFreshOAuthAccessToken(account.id, "gmail", {
        now,
        db: database.db,
        client,
      }),
    ).rejects.toMatchObject({ code: "auth" });
  });
});

function gmailMessage(
  id: string,
  labelIds: string[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    labelIds,
    snippet: `Snippet ${id}`,
    internalDate: String(Date.parse("2026-03-01T10:00:00Z")),
    sizeEstimate: 2048,
    payload: {
      headers: [
        { name: "From", value: "Alice Example <alice@example.com>" },
        { name: "To", value: "Owner <owner@example.com>, Bob <bob@example.com>" },
        { name: "Subject", value: "Hello" },
        { name: "Message-ID", value: `<${id}@example.com>` },
        { name: "References", value: "<root@example.com> <parent@example.com>" },
        {
          name: "Authentication-Results",
          value: "mx.google.com; spf=pass; dkim=pass; dmarc=pass",
        },
      ],
      parts: [
        { filename: "report.pdf", mimeType: "application/pdf", body: { attachmentId: "a1" } },
      ],
    },
    ...overrides,
  };
}

function gmailFetch(historyStatus = 200): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = ((input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url.toString());
    if (url.pathname.endsWith("/labels")) {
      return Promise.resolve(
        json({
          labels: [
            { id: "INBOX", name: "INBOX", type: "system", messagesTotal: 2, messagesUnread: 1 },
            { id: "SENT", name: "SENT", type: "system", messagesTotal: 1, messagesUnread: 0 },
            { id: "STARRED", name: "STARRED", type: "system" },
            { id: "Label_1", name: "Projects", type: "user", messagesTotal: 1, messagesUnread: 0 },
          ],
        }),
      );
    }
    if (url.pathname.endsWith("/profile")) {
      return Promise.resolve(json({ historyId: "100", emailAddress: "me@example.com" }));
    }
    if (url.pathname.endsWith("/history")) {
      if (historyStatus !== 200) return Promise.resolve(json({ error: "expired" }, historyStatus));
      return Promise.resolve(
        json({
          historyId: "105",
          history: [{ messagesAdded: [{ message: { id: "m4", threadId: "t4" } }] }],
        }),
      );
    }
    if (url.pathname.endsWith("/messages")) {
      return Promise.resolve(
        json({
          messages: [
            { id: "m1", threadId: "t1" },
            { id: "m2", threadId: "t2" },
          ],
          nextPageToken: "page-2",
        }),
      );
    }
    if (url.pathname.includes("/messages/")) {
      const id = url.pathname.split("/").at(-1) ?? "m1";
      if (id === "m4") {
        return Promise.resolve(
          json(gmailMessage("m4", ["INBOX", "STARRED"], { snippet: "New reply" })),
        );
      }
      if (id === "m2") {
        return Promise.resolve(
          json(gmailMessage("m2", ["Label_1", "STARRED"], { snippet: "Project note" })),
        );
      }
      return Promise.resolve(json(gmailMessage("m1", ["INBOX", "UNREAD"])));
    }
    return Promise.resolve(json({}, 404));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("Gmail sync provider", () => {
  it("lists folders, maps headers and keeps a backfill cursor", async () => {
    const { fetchImpl, calls } = gmailFetch();
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      {
        fetchImpl,
      },
    );

    const batch = await provider.sync({ cursor: {}, now, limit: 10 });

    expect(batch.folders.map((folder) => [folder.providerId, folder.kind])).toEqual([
      ["INBOX", "inbox"],
      ["SENT", "sent"],
      ["Label_1", "custom"],
    ]);
    expect(batch.messages).toHaveLength(2);
    const first = batch.messages[0];
    expect(first).toMatchObject({
      providerMessageId: "m1",
      folderProviderId: "INBOX",
      messageIdHeader: "<m1@example.com>",
      subject: "Hello",
      isRead: false,
      isStarred: false,
      isDraft: false,
      hasAttachments: true,
      sizeBytes: 2048,
    });
    expect(first?.from).toEqual({ address: "alice@example.com", name: "Alice Example" });
    expect(first?.to).toHaveLength(2);
    expect(first?.references).toEqual(["<root@example.com>", "<parent@example.com>"]);
    expect(first?.authenticationResults).toContain("spf=pass");
    expect(first?.receivedAt.toISOString()).toBe("2026-03-01T10:00:00.000Z");

    const second = batch.messages[1];
    expect(second).toMatchObject({
      folderProviderId: "Label_1",
      isRead: true,
      isStarred: true,
    });
    expect(batch.cursor).toEqual({ historyId: "100", backfillPageToken: "page-2" });
    expect(
      calls.some((call) => call.includes("newer_than%3A30d") || call.includes("newer_than:30d")),
    ).toBe(true);
  });

  it("uses history for incremental sync", async () => {
    const { fetchImpl } = gmailFetch();
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      {
        fetchImpl,
      },
    );

    const batch = await provider.sync({
      cursor: { historyId: "100" },
      now,
      limit: 10,
    });

    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["m4"]);
    expect(batch.messages[0]?.isStarred).toBe(true);
    expect(batch.cursor).toEqual({ historyId: "105" });
  });

  it("resets an expired history checkpoint to a fresh recent listing", async () => {
    const { fetchImpl } = gmailFetch(404);
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      {
        fetchImpl,
      },
    );

    const batch = await provider.sync({
      cursor: { historyId: "1" },
      now,
      limit: 10,
    });

    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["m1", "m2"]);
    expect(batch.cursor).toEqual({ historyId: "100", backfillPageToken: "page-2" });
  });

  it("fetches a full HTML body without exposing attachment data", async () => {
    const html = Buffer.from("<p>Hello <strong>reader</strong></p>").toString("base64url");
    const text = Buffer.from("Hello reader").toString("base64url");
    const { fetchImpl, calls } = scriptedFetch([
      json({
        id: "m1",
        payload: {
          mimeType: "multipart/alternative",
          parts: [
            { mimeType: "text/plain", body: { data: text } },
            { mimeType: "text/html", body: { data: html } },
          ],
        },
      }),
    ]);
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    await expect(
      provider.fetchBody?.({ providerMessageId: "m1", folderProviderId: "INBOX" }),
    ).resolves.toEqual({ html: "<p>Hello <strong>reader</strong></p>", text: "Hello reader" });
    expect(calls[0]).toContain("/messages/m1");
    expect(calls[0]).toContain("format=full");
  });

  it("drains a pending queue one page at a time", async () => {
    const { fetchImpl } = gmailFetch();
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      {
        fetchImpl,
      },
    );

    const batch = await provider.sync({
      cursor: { historyId: "100", pendingMessageIds: ["m1", "m2"] },
      now,
      limit: 1,
    });

    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["m1"]);
    expect(batch.cursor).toEqual({ historyId: "100", pendingMessageIds: ["m2"] });
  });

  it("re-fetches label changes and tombstones permanent deletes", async () => {
    const { fetchImpl } = scriptedFetch([
      json({
        labels: [
          { id: "INBOX", name: "INBOX", type: "system" },
          { id: "ALL", name: "All Mail", type: "system" },
          { id: "Label_1", name: "Projects", type: "user" },
        ],
      }),
      json({
        historyId: "106",
        history: [
          {
            labelsRemoved: [{ message: { id: "m1", threadId: "t1" }, labelIds: ["INBOX"] }],
          },
          { messagesDeleted: [{ message: { id: "m2", threadId: "t2" } }] },
        ],
      }),
      json(gmailMessage("m1", ["Label_1", "STARRED"], { snippet: "Archived note" })),
    ]);
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({ cursor: { historyId: "100" }, now, limit: 10 });

    expect(batch.messages).toHaveLength(1);
    expect(batch.messages[0]).toMatchObject({
      providerMessageId: "m1",
      folderProviderId: "Label_1",
      isStarred: true,
    });
    expect(batch.removedMessageIds).toEqual(["m2"]);
    expect(batch.cursor).toEqual({ historyId: "106" });
  });

  it("treats a 404 on a changed message as a deletion", async () => {
    const { fetchImpl } = scriptedFetch([
      json({ labels: [{ id: "INBOX", name: "INBOX", type: "system" }] }),
      json({
        historyId: "106",
        history: [
          { labelsAdded: [{ message: { id: "m1", threadId: "t1" }, labelIds: ["STARRED"] }] },
        ],
      }),
      json({ error: "not found" }, 404),
    ]);
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({ cursor: { historyId: "100" }, now, limit: 10 });

    expect(batch.messages).toEqual([]);
    expect(batch.removedMessageIds).toEqual(["m1"]);
    expect(batch.cursor).toEqual({ historyId: "106" });
  });

  it("drains queued removals before opening more history", async () => {
    const { fetchImpl, calls } = scriptedFetch([
      json({ labels: [{ id: "INBOX", name: "INBOX", type: "system" }] }),
    ]);
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({
      cursor: {
        historyId: "100",
        pendingMessageIds: ["m1"],
        pendingRemovalIds: ["m9"],
      },
      now,
      limit: 1,
    });

    expect(batch.messages).toEqual([]);
    expect(batch.removedMessageIds).toEqual(["m9"]);
    expect(batch.cursor).toEqual({ historyId: "100", pendingMessageIds: ["m1"] });
    expect(calls).toHaveLength(1);
  });

  it("lets a later delete win over an earlier add in the same history page", async () => {
    const { fetchImpl } = scriptedFetch([
      json({ labels: [{ id: "INBOX", name: "INBOX", type: "system" }] }),
      json({
        historyId: "106",
        history: [
          { messagesAdded: [{ message: { id: "m1", threadId: "t1" } }] },
          { messagesDeleted: [{ message: { id: "m1", threadId: "t1" } }] },
        ],
      }),
    ]);
    const provider = createGmailProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({ cursor: { historyId: "100" }, now, limit: 10 });

    expect(batch.messages).toEqual([]);
    expect(batch.removedMessageIds).toEqual(["m1"]);
  });
});

function graphFolder(
  id: string,
  displayName: string,
  wellKnownName: string | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    displayName,
    parentFolderId: null,
    wellKnownName,
    totalItemCount: 1,
    unreadItemCount: 0,
    childFolderCount: 0,
    ...overrides,
  };
}

function graphMessage(
  id: string,
  receivedAt: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    internetMessageId: `<${id}@example.com>`,
    parentFolderId: "f-inbox",
    subject: "Graph subject",
    bodyPreview: "Graph preview",
    from: { emailAddress: { address: "alice@example.com", name: "Alice" } },
    toRecipients: [{ emailAddress: { address: "owner@example.com", name: "Owner" } }],
    ccRecipients: [],
    receivedDateTime: receivedAt,
    isRead: false,
    isDraft: false,
    flag: { flagStatus: "flagged" },
    hasAttachments: true,
    internetMessageHeaders: [
      {
        name: "Authentication-Results",
        value: "spf=pass smtp.mailfrom=example.com; dkim=pass; dmarc=pass",
      },
      { name: "References", value: "<root@example.com>" },
      { name: "In-Reply-To", value: "<root@example.com>" },
    ],
    size: 1234,
    ...overrides,
  };
}

function inboxOnlyFolderResponse(): Response {
  return json({ value: [graphFolder("f-inbox", "Inbox", "inbox")] });
}

function folderResponses(): Response[] {
  return [
    json({
      value: [
        graphFolder("f-inbox", "Inbox", "inbox", { childFolderCount: 1 }),
        graphFolder("f-sent", "Sent Items", "sentitems"),
      ],
    }),
    json({
      value: [
        graphFolder("f-projects", "Projects", null, {
          parentFolderId: "f-inbox",
          childFolderCount: 0,
        }),
      ],
    }),
  ];
}

describe("Microsoft Graph sync provider", () => {
  it("backfills a page and then transitions through catch-up to incremental", async () => {
    const first = scriptedFetch([
      ...folderResponses(),
      json({
        value: [graphMessage("g1", "2026-03-02T10:00:00Z")],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next",
      }),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl: first.fetchImpl },
    );

    const initial = await provider.sync({ cursor: {}, now, limit: 1 });
    expect(initial.folders.map((folder) => [folder.providerId, folder.kind])).toEqual([
      ["f-inbox", "inbox"],
      ["f-sent", "sent"],
      ["f-projects", "custom"],
    ]);
    expect(initial.folders[2]?.parentProviderId).toBe("f-inbox");
    expect(initial.messages).toHaveLength(1);
    expect(initial.messages[0]).toMatchObject({
      providerMessageId: "g1",
      folderProviderId: "f-inbox",
      isRead: false,
      isStarred: true,
      isFlagged: true,
      hasAttachments: true,
      sizeBytes: 1234,
    });
    expect(initial.messages[0]?.references).toEqual(["<root@example.com>"]);
    expect(initial.messages[0]?.authenticationResults).toContain("dmarc=pass");
    expect(initial.cursor).toMatchObject({
      phase: "backfill",
      nextLink: "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next",
    });
    expect(String(initial.cursor.catchUpSince)).toBe(now.toISOString());
    expect(String(initial.cursor.deltaSince)).toBe("2026-03-02T10:00:00.000Z");

    const second = scriptedFetch([
      ...folderResponses(),
      json({ value: [graphMessage("g2", "2026-03-01T10:00:00Z")] }),
    ]);
    const resumed = await createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl: second.fetchImpl },
    ).sync({ cursor: initial.cursor, now, limit: 1 });
    expect(resumed.messages.map((message) => message.providerMessageId)).toEqual(["g2"]);
    expect(resumed.cursor.phase).toBe("catchup");
    expect(resumed.cursor.nextLink).toBeUndefined();
    expect(resumed.cursor.catchUpSince).toBe(now.toISOString());

    const third = scriptedFetch([
      ...folderResponses(),
      json({ value: [graphMessage("g3", "2026-03-02T11:00:00Z")] }),
    ]);
    const caughtUp = await createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl: third.fetchImpl },
    ).sync({ cursor: resumed.cursor, now, limit: 1 });
    expect(caughtUp.messages.map((message) => message.providerMessageId)).toEqual(["g3"]);
    expect(caughtUp.cursor).toMatchObject({
      phase: "incremental",
      deltaSince: "2026-03-02T11:00:00.000Z",
    });
    expect(caughtUp.cursor.catchUpSince).toBeUndefined();
    expect(third.calls.some((call) => call.includes("receivedDateTime+ge+2026-03-02T12"))).toBe(
      true,
    );
  });

  it("starts per-folder delta tracking after one final poll", async () => {
    const deltaLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=one";
    const { fetchImpl, calls } = scriptedFetch([
      inboxOnlyFolderResponse(),
      json({ value: [graphMessage("g4", "2026-03-02T11:30:00Z")] }),
      json({
        value: [{ id: "gone", "@removed": { reason: "deleted" } }],
        "@odata.deltaLink": deltaLink,
      }),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({
      cursor: { phase: "incremental", deltaSince: "2026-03-02T11:00:00.000Z" },
      now,
      limit: 10,
    });

    expect(batch.messages.map((message) => message.providerMessageId)).toEqual(["g4"]);
    expect(batch.cursor).toMatchObject({
      phase: "incremental",
      deltaStartedAt: now.toISOString(),
      deltaLinks: { "f-inbox": deltaLink },
      deltaIndex: 0,
      pendingRemovedIds: ["gone"],
    });
    expect(
      calls.some((call) =>
        decodeURIComponent(call)
          .replaceAll("+", " ")
          .includes("receivedDateTime ge 2026-03-02T10:45"),
      ),
    ).toBe(true);
    expect(calls[2]).toContain("/mailFolders/f-inbox/messages/delta");
  });

  it("applies delta updates and tombstones a deleted message", async () => {
    const oldLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=one";
    const newLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=two";
    const { fetchImpl, calls } = scriptedFetch([
      inboxOnlyFolderResponse(),
      json({
        value: [
          graphMessage("g1", "2026-03-01T10:00:00Z", {
            isRead: true,
            flag: { flagStatus: "notFlagged" },
          }),
          { id: "g2", "@removed": { reason: "deleted" } },
        ],
        "@odata.deltaLink": newLink,
      }),
      json({ error: "not found" }, 404),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({
      cursor: {
        phase: "incremental",
        deltaStartedAt: now.toISOString(),
        deltaSince: "2026-03-01T10:00:00.000Z",
        deltaLinks: { "f-inbox": oldLink },
      },
      now,
      limit: 10,
    });

    expect(batch.messages).toHaveLength(1);
    expect(batch.messages[0]).toMatchObject({
      providerMessageId: "g1",
      isRead: true,
      isStarred: false,
    });
    expect(batch.removedMessageIds).toEqual(["g2"]);
    expect(batch.cursor).toMatchObject({ deltaLinks: { "f-inbox": newLink } });
    expect(batch.cursor.pendingRemovedIds).toBeUndefined();
    expect(calls.some((call) => call.includes("/me/messages/g2"))).toBe(true);
  });

  it("keeps a removed message that still exists in another folder", async () => {
    const oldLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=one";
    const newLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=two";
    const { fetchImpl } = scriptedFetch([
      inboxOnlyFolderResponse(),
      json({
        value: [{ id: "g2", "@removed": { reason: "deleted" } }],
        "@odata.deltaLink": newLink,
      }),
      json(graphMessage("g2", "2026-03-01T10:00:00Z", { parentFolderId: "f-archive" })),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({
      cursor: {
        phase: "incremental",
        deltaStartedAt: now.toISOString(),
        deltaLinks: { "f-inbox": oldLink },
      },
      now,
      limit: 10,
    });

    expect(batch.messages).toHaveLength(1);
    expect(batch.messages[0]).toMatchObject({
      providerMessageId: "g2",
      folderProviderId: "f-archive",
    });
    expect(batch.removedMessageIds).toEqual([]);
  });

  it("restarts an expired delta link from a fresh filter", async () => {
    const expiredLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=old";
    const freshLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=fresh";
    const { fetchImpl, calls } = scriptedFetch([
      inboxOnlyFolderResponse(),
      json({ error: "gone" }, 410),
      json({ value: [], "@odata.deltaLink": freshLink }),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({
      cursor: {
        phase: "incremental",
        deltaStartedAt: now.toISOString(),
        deltaLinks: { "f-inbox": expiredLink },
      },
      now,
      limit: 10,
    });

    expect(batch.messages).toEqual([]);
    expect(batch.cursor).toMatchObject({ deltaLinks: { "f-inbox": freshLink } });
    expect(calls[1]).toBe(expiredLink);
    expect(calls[2]).toContain("/mailFolders/f-inbox/messages/delta");
  });

  it("drains pending removals before accepting new delta pages", async () => {
    const oldLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=one";
    const newLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/f-inbox/messages/delta?$deltatoken=two";
    const { fetchImpl } = scriptedFetch([
      inboxOnlyFolderResponse(),
      json({ value: [], "@odata.deltaLink": newLink }),
      json({ error: "not found" }, 404),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    const batch = await provider.sync({
      cursor: {
        phase: "incremental",
        deltaStartedAt: now.toISOString(),
        deltaLinks: { "f-inbox": oldLink },
        pendingRemovedIds: ["g9"],
      },
      now,
      limit: 10,
    });

    expect(batch.removedMessageIds).toEqual(["g9"]);
    expect(batch.cursor).toMatchObject({ deltaLinks: { "f-inbox": newLink } });
    expect(batch.cursor.pendingRemovedIds).toBeUndefined();
  });

  it("fetches a Graph HTML body", async () => {
    const { fetchImpl, calls } = scriptedFetch([
      json({ body: { contentType: "html", content: "<p>Graph body</p>" } }),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    await expect(
      provider.fetchBody?.({ providerMessageId: "g1", folderProviderId: "f-inbox" }),
    ).resolves.toEqual({ html: "<p>Graph body</p>", text: null });
    expect(calls[0]).toContain("/me/messages/g1");
    expect(calls[0]).toContain("$select=body");
  });

  it("runs through the sync service for a Gmail account", async () => {
    const account = await oauthAccount("gmail-service@example.com", {
      accessToken: "valid-access",
      refreshToken: "refresh",
      expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
      tokenType: "Bearer",
    });
    const { fetchImpl } = gmailFetch();

    const result = await syncMailAccount(account.id, {
      db: database.db,
      now,
      fetchImpl,
    });
    expect(result.ok).toBe(true);

    const rows = await database.db
      .select()
      .from(messages)
      .where(eq(messages.accountId, account.id));
    expect(rows.map((row) => row.providerMessageId).sort()).toEqual(["m1", "m2"]);
    expect(rows.find((row) => row.providerMessageId === "m1")?.subject).toBe("Hello");
    expect(rows.find((row) => row.providerMessageId === "m1")?.spfResult).toBe("pass");
    expect(rows.find((row) => row.providerMessageId === "m1")?.dmarcResult).toBe("pass");
  });

  it("runs through the sync service for a Microsoft account", async () => {
    const account = await oauthAccount(
      "graph-service@example.com",
      {
        accessToken: "valid-access",
        refreshToken: "refresh",
        expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
        tokenType: "Bearer",
      },
      "microsoft",
    );
    const { fetchImpl } = scriptedFetch([
      ...folderResponses(),
      json({ value: [graphMessage("g-service", "2026-03-02T10:00:00Z")] }),
    ]);

    const result = await syncMailAccount(account.id, {
      db: database.db,
      now,
      fetchImpl,
    });
    expect(result.ok).toBe(true);

    const rows = await database.db
      .select()
      .from(messages)
      .where(eq(messages.accountId, account.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.providerMessageId).toBe("g-service");
    expect(rows[0]?.spfResult).toBe("pass");
    expect(rows[0]?.dkimResult).toBe("pass");
  });

  it("rejects a continuation link outside the Graph host", async () => {
    const { fetchImpl } = scriptedFetch([
      ...folderResponses(),
      json({
        value: [],
        "@odata.nextLink": "https://evil.example.com/v1.0/me/messages",
      }),
    ]);
    const provider = createGraphProvider(
      { address: "me@example.com", accessToken: "access" },
      { fetchImpl },
    );

    await expect(provider.sync({ cursor: {}, now, limit: 1 })).resolves.toMatchObject({
      cursor: { nextLink: "https://evil.example.com/v1.0/me/messages" },
    });
    // The unsafe link is only rejected when followed on the next run.
    const next = scriptedFetch([...folderResponses()]);
    await expect(
      createGraphProvider(
        { address: "me@example.com", accessToken: "access" },
        { fetchImpl: next.fetchImpl },
      ).sync({
        cursor: {
          phase: "backfill",
          nextLink: "https://evil.example.com/v1.0/me/messages",
        },
        now,
        limit: 1,
      }),
    ).rejects.toBeInstanceOf(SyncProviderError);
  });
});
