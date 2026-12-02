import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as AttachmentService from "@/server/services/mail-attachment.service";

interface FakeFailure {
  code: AttachmentService.ReaderAttachmentErrorCode;
  message: string;
}

const state = vi.hoisted(() => ({
  authenticated: true,
  list: [
    {
      id: "1b2c3d4e-5f60-4712-8a9b-0c1d2e3f4a5b",
      filename: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 12,
    },
  ],
  listError: null as FakeFailure | null,
  attachment: {
    id: "1b2c3d4e-5f60-4712-8a9b-0c1d2e3f4a5b",
    filename: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 18,
  },
  bytes: "attachment payload",
  downloadError: null as FakeFailure | null,
  listCalls: [] as string[],
  downloadCalls: [] as { messageId: string; attachmentId: string }[],
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/mail-attachment.service", async (importOriginal) => {
  const actual = await importOriginal<typeof AttachmentService>();
  return {
    ...actual,
    listReaderAttachments: (messageId: string) => {
      state.listCalls.push(messageId);
      if (state.listError) {
        return Promise.reject(
          new actual.ReaderAttachmentError(state.listError.message, state.listError.code),
        );
      }
      return Promise.resolve(state.list);
    },
    getReaderAttachment: (messageId: string, attachmentId: string) => {
      state.downloadCalls.push({ messageId, attachmentId });
      if (state.downloadError) {
        return Promise.reject(
          new actual.ReaderAttachmentError(state.downloadError.message, state.downloadError.code),
        );
      }
      return Promise.resolve({
        attachment: state.attachment,
        bytes: Buffer.from(state.bytes),
      });
    },
  };
});

import { GET as listGET } from "@/app/api/mail/messages/[id]/attachments/route";
import { GET as downloadGET } from "@/app/api/mail/messages/[id]/attachments/[attachmentId]/route";

const MESSAGE_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const ATTACHMENT_ID = "1b2c3d4e-5f60-4712-8a9b-0c1d2e3f4a5b";

function listParams(id = MESSAGE_ID): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

function downloadParams(
  id = MESSAGE_ID,
  attachmentId = ATTACHMENT_ID,
): { params: Promise<{ id: string; attachmentId: string }> } {
  return { params: Promise.resolve({ id, attachmentId }) };
}

const request = () =>
  new Request(`https://mail.example.com/api/mail/messages/${MESSAGE_ID}/attachments`);

const ERROR_STATUS: Record<AttachmentService.ReaderAttachmentErrorCode, number> = {
  "not-found": 404,
  auth: 409,
  unavailable: 502,
  "too-large": 413,
  unsupported: 422,
};

beforeEach(() => {
  state.authenticated = true;
  state.listError = null;
  state.downloadError = null;
  state.listCalls = [];
  state.downloadCalls = [];
  state.attachment = {
    id: ATTACHMENT_ID,
    filename: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 18,
  };
  state.bytes = "attachment payload";
});

describe("attachment metadata route", () => {
  it("returns only metadata with no-store hardening headers", async () => {
    const response = await listGET(request(), listParams());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, attachments: state.list });
    expect(state.listCalls).toEqual([MESSAGE_ID]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("rejects an anonymous caller and malformed ids before the service", async () => {
    state.authenticated = false;
    const anonymous = await listGET(request(), listParams());
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ ok: false, error: "unauthorized" });

    state.authenticated = true;
    const malformed = await listGET(request(), listParams("not-a-uuid"));
    expect(malformed.status).toBe(404);
    expect(await malformed.json()).toEqual({ ok: false, error: "not-found" });
    expect(state.listCalls).toHaveLength(0);
  });

  it("maps every stable failure code without leaking provider text", async () => {
    const cases = Object.entries(ERROR_STATUS) as [
      AttachmentService.ReaderAttachmentErrorCode,
      number,
    ][];
    for (const [code, status] of cases) {
      state.listError = { code, message: "A safe explanation." };
      const response = await listGET(request(), listParams());
      expect(response.status).toBe(status);
      const payload = (await response.json()) as Record<string, unknown>;
      expect(payload).toEqual({ ok: false, error: code, message: "A safe explanation." });
    }
  });
});

describe("attachment download route", () => {
  it("serves forced-download headers and the exact bytes", async () => {
    const response = await downloadGET(request(), downloadParams());

    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).toString("utf8")).toBe("attachment payload");
    expect(state.downloadCalls).toEqual([{ messageId: MESSAGE_ID, attachmentId: ATTACHMENT_ID }]);

    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain("attachment; ");
    expect(response.headers.get("content-disposition")).toContain('filename="report.pdf"');
    expect(response.headers.get("content-disposition")).toContain("filename*=UTF-8''report.pdf");
    expect(response.headers.get("content-length")).toBe("18");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("sanitizes names and normalizes unsafe content types", async () => {
    state.attachment = {
      id: ATTACHMENT_ID,
      filename: "../../etc/passwd",
      mimeType: "text/html; charset=utf-8",
      sizeBytes: 18,
    };

    const response = await downloadGET(request(), downloadParams());
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toContain('filename="passwd"');
    expect(disposition).not.toContain("..");
    expect(disposition).not.toContain("/");
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("encodes a Unicode filename for RFC 5987 clients", async () => {
    state.attachment = {
      id: ATTACHMENT_ID,
      filename: "résumé final.pdf",
      mimeType: "application/pdf",
      sizeBytes: 18,
    };

    const response = await downloadGET(request(), downloadParams());
    expect(response.headers.get("content-disposition")).toContain(
      "filename*=UTF-8''r%C3%A9sum%C3%A9%20final.pdf",
    );
  });

  it("rejects an anonymous caller, malformed ids and cross-message ids", async () => {
    state.authenticated = false;
    expect((await downloadGET(request(), downloadParams())).status).toBe(401);
    expect(state.downloadCalls).toHaveLength(0);

    state.authenticated = true;
    expect((await downloadGET(request(), downloadParams("not-a-uuid"))).status).toBe(404);
    expect((await downloadGET(request(), downloadParams(MESSAGE_ID, "not-a-uuid"))).status).toBe(
      404,
    );
    expect(state.downloadCalls).toHaveLength(0);
  });

  it("maps every stable failure code", async () => {
    const cases = Object.entries(ERROR_STATUS) as [
      AttachmentService.ReaderAttachmentErrorCode,
      number,
    ][];
    for (const [code, status] of cases) {
      state.downloadError = { code, message: "A safe explanation." };
      const response = await downloadGET(request(), downloadParams());
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        ok: false,
        error: code,
        message: "A safe explanation.",
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
});
