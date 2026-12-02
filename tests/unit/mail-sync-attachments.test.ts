import type { ImapFlow } from "imapflow";
import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { MAX_RECEIVED_ATTACHMENT_BYTES } from "@/lib/mail/attachments";
import { SyncProviderError } from "@/lib/mail/sync";
import {
  createGmailProvider,
  __test as gmailTest,
} from "@/server/services/mail-sync/gmail.provider";
import { createGraphProvider } from "@/server/services/mail-sync/graph.provider";
import { createImapProvider } from "@/server/services/mail-sync/imap.provider";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (input instanceof URL) return input.toString();
  if (typeof input === "string") return input;
  return input.url;
}

const gmailMessage = {
  id: "gmail-message",
  payload: {
    mimeType: "multipart/mixed",
    parts: [
      {
        mimeType: "text/plain",
        body: { data: Buffer.from("body").toString("base64url") },
      },
      {
        mimeType: "image/png",
        filename: "logo.png",
        headers: [{ name: "Content-Disposition", value: "inline; filename=logo.png" }],
        body: { attachmentId: "inline-image", size: 4 },
      },
      {
        mimeType: "application/pdf",
        filename: "report.pdf",
        headers: [{ name: "Content-Disposition", value: "attachment; filename=report.pdf" }],
        body: { attachmentId: "gmail-attachment", size: 12 },
      },
    ],
  },
};

describe("Gmail attachments", () => {
  it("maps non-inline parts and downloads bytes", async () => {
    const calls: string[] = [];
    const provider = createGmailProvider(
      { address: "gmail@example.com", accessToken: "token" },
      {
        fetchImpl: (input) => {
          const url = requestUrl(input);
          calls.push(url);
          if (url.includes("/attachments/gmail-attachment")) {
            return Promise.resolve(
              jsonResponse({
                size: 12,
                data: Buffer.from("hello report").toString("base64url"),
              }),
            );
          }
          return Promise.resolve(jsonResponse(gmailMessage));
        },
      },
    );

    const attachments = await provider.fetchAttachments?.({
      providerMessageId: "gmail-message",
      folderProviderId: "INBOX",
    });

    expect(attachments).toEqual([
      {
        providerAttachmentId: "gmail-attachment",
        filename: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
      },
    ]);

    const bytes = await provider.fetchAttachment?.(
      { providerMessageId: "gmail-message", folderProviderId: "INBOX" },
      { providerAttachmentId: "gmail-attachment" },
    );
    expect(bytes?.toString("utf8")).toBe("hello report");
    expect(calls.some((url) => url.includes("format=full"))).toBe(true);
  });

  it("rejects an oversized attachment before decoding", async () => {
    const provider = createGmailProvider(
      { address: "gmail@example.com", accessToken: "token" },
      {
        fetchImpl: () =>
          Promise.resolve(
            jsonResponse({
              size: MAX_RECEIVED_ATTACHMENT_BYTES + 1,
              data: Buffer.from("x").toString("base64url"),
            }),
          ),
      },
    );

    await expect(
      provider.fetchAttachment?.(
        { providerMessageId: "gmail-message", folderProviderId: "INBOX" },
        { providerAttachmentId: "gmail-attachment" },
      ),
    ).rejects.toMatchObject({ name: "SyncProviderError", code: "unknown" });
  });

  it("maps a provider authentication failure without leaking API text", async () => {
    const provider = createGmailProvider(
      { address: "gmail@example.com", accessToken: "token" },
      {
        fetchImpl: () => Promise.resolve(new Response("raw provider text", { status: 401 })),
      },
    );

    await expect(
      provider.fetchAttachments?.({
        providerMessageId: "gmail-message",
        folderProviderId: "INBOX",
      }),
    ).rejects.toMatchObject({ name: "SyncProviderError", code: "auth" });
  });

  it("skips inline and unnamed parts", () => {
    const attachments = gmailTest.gmailAttachmentsFromMessage({
      id: "gmail-message",
      payload: {
        parts: [
          {
            mimeType: "image/png",
            filename: "logo.png",
            headers: [{ name: "Content-Disposition", value: "inline" }],
            body: { attachmentId: "inline", size: 1 },
          },
          {
            mimeType: "application/pdf",
            filename: "   ",
            body: { attachmentId: "unnamed", size: 1 },
          },
        ],
      },
    });
    expect(attachments).toEqual([]);
  });
});

const graphAttachments = {
  value: [
    { id: "inline-1", name: "logo.png", contentType: "image/png", size: 4, isInline: true },
    { id: "graph-attachment", name: "doc.pdf", contentType: "application/pdf", size: 12 },
  ],
};

describe("Microsoft Graph attachments", () => {
  it("lists non-inline files and downloads binary content", async () => {
    const provider = createGraphProvider(
      { address: "graph@example.com", accessToken: "token" },
      {
        fetchImpl: (input) => {
          const url = requestUrl(input);
          if (url.includes("/attachments/graph-attachment/$value")) {
            return Promise.resolve(
              new Response(Buffer.from("hello graph"), {
                headers: { "content-type": "application/pdf" },
              }),
            );
          }
          if (url.includes("/attachments?")) return Promise.resolve(jsonResponse(graphAttachments));
          return Promise.reject(new Error(`unexpected URL ${url}`));
        },
      },
    );

    expect(
      await provider.fetchAttachments?.({
        providerMessageId: "graph-message",
        folderProviderId: "inbox",
      }),
    ).toEqual([
      {
        providerAttachmentId: "graph-attachment",
        filename: "doc.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
      },
    ]);

    const bytes = await provider.fetchAttachment?.(
      { providerMessageId: "graph-message", folderProviderId: "inbox" },
      { providerAttachmentId: "graph-attachment" },
    );
    expect(bytes?.toString("utf8")).toBe("hello graph");
  });

  it("enforces the byte cap from the response length", async () => {
    const provider = createGraphProvider(
      { address: "graph@example.com", accessToken: "token" },
      {
        fetchImpl: () =>
          Promise.resolve(
            new Response(Buffer.from("small"), {
              headers: { "content-length": String(MAX_RECEIVED_ATTACHMENT_BYTES + 1) },
            }),
          ),
      },
    );

    await expect(
      provider.fetchAttachment?.(
        { providerMessageId: "graph-message", folderProviderId: "inbox" },
        { providerAttachmentId: "graph-attachment" },
      ),
    ).rejects.toMatchObject({ name: "SyncProviderError", code: "unknown" });
  });

  it("stops a chunked response at the byte cap", async () => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array(MAX_RECEIVED_ATTACHMENT_BYTES));
        } else if (pulls >= 100) {
          // Only reached if the implementation keeps reading past the cap.
          controller.close();
        } else {
          controller.enqueue(new Uint8Array([1]));
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const provider = createGraphProvider(
      { address: "graph@example.com", accessToken: "token" },
      {
        fetchImpl: () =>
          Promise.resolve(new Response(stream, { headers: { "content-type": "application/pdf" } })),
      },
    );

    await expect(
      provider.fetchAttachment?.(
        { providerMessageId: "graph-message", folderProviderId: "inbox" },
        { providerAttachmentId: "graph-attachment" },
      ),
    ).rejects.toMatchObject({ name: "SyncProviderError", code: "unknown" });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(100);
  });
});

class AttachmentImapClient {
  bodyStructure: Record<string, unknown> = {
    childNodes: [
      { part: "1", type: "text/plain", size: 4 },
      {
        part: "2",
        type: "application/pdf",
        size: 12,
        disposition: "attachment",
        dispositionParameters: { filename: "report.pdf" },
      },
      {
        part: "2.1",
        type: "image/png",
        size: 3,
        disposition: "inline",
        dispositionParameters: { filename: "logo.png" },
      },
    ],
  };
  expectedSize = 12;
  downloadedPart: string | undefined;

  connect(): Promise<void> {
    return Promise.resolve();
  }

  logout(): Promise<void> {
    return Promise.resolve();
  }

  mailboxOpen(): Promise<Record<string, unknown>> {
    return Promise.resolve({ path: "INBOX" });
  }

  fetchOne(): Promise<Record<string, unknown>> {
    return Promise.resolve({ uid: 7, bodyStructure: this.bodyStructure });
  }

  download(_range: string, part: string): Promise<Record<string, unknown>> {
    this.downloadedPart = part;
    return Promise.resolve({
      meta: { expectedSize: this.expectedSize },
      content: Readable.from([Buffer.from("hello imap")]),
    });
  }
}

function imapProvider(client: AttachmentImapClient) {
  return createImapProvider(
    {
      address: "imap@example.com",
      providerType: "imap",
      credentials: {
        user: "imap@example.com",
        password: "super-secret",
        imap: { host: "imap.example.com", port: 993, secure: true },
      },
    },
    { clientFactory: () => client as unknown as ImapFlow },
  );
}

describe("IMAP attachments", () => {
  it("maps attachment parts and downloads by part id", async () => {
    const client = new AttachmentImapClient();
    const provider = imapProvider(client);

    expect(
      await provider.fetchAttachments?.({
        providerMessageId: "7",
        folderProviderId: "INBOX",
      }),
    ).toEqual([
      {
        providerAttachmentId: "2",
        filename: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
      },
    ]);

    const bytes = await provider.fetchAttachment?.(
      { providerMessageId: "7", folderProviderId: "INBOX" },
      { providerAttachmentId: "2" },
    );
    expect(bytes?.toString("utf8")).toBe("hello imap");
    expect(client.downloadedPart).toBe("2");
  });

  it("rejects an oversized part before streaming", async () => {
    const client = new AttachmentImapClient();
    client.expectedSize = MAX_RECEIVED_ATTACHMENT_BYTES + 1;
    const provider = imapProvider(client);

    await expect(
      provider.fetchAttachment?.(
        { providerMessageId: "7", folderProviderId: "INBOX" },
        { providerAttachmentId: "2" },
      ),
    ).rejects.toBeInstanceOf(SyncProviderError);
  });

  it("rejects a part id that is not a real body part", async () => {
    const client = new AttachmentImapClient();
    const provider = imapProvider(client);

    await expect(
      provider.fetchAttachment?.(
        { providerMessageId: "7", folderProviderId: "INBOX" },
        { providerAttachmentId: "1;DELETE" },
      ),
    ).rejects.toMatchObject({ name: "SyncProviderError", code: "unknown" });
  });
});
