import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AttachmentErrorCode } from "@/lib/mail/attachments";

type AddResult =
  { ok: true; attachment: Record<string, unknown> } | { ok: false; error: AttachmentErrorCode };

const state = vi.hoisted(() => ({
  authenticated: true,
  addResult: null as AddResult | null,
  deleted: true,
  addCalls: [] as {
    draftId: string;
    filename: string;
    mimeType: string | null;
    length: number;
  }[],
  deleteCalls: [] as { draftId: string; attachmentId: string }[],
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/repositories/draft-attachments.repository", () => ({
  addDraftAttachment: (input: {
    draftId: string;
    filename: string;
    mimeType: string | null;
    content: Buffer;
  }) => {
    state.addCalls.push({
      draftId: input.draftId,
      filename: input.filename,
      mimeType: input.mimeType,
      length: input.content.length,
    });
    const result = state.addResult;
    if (!result) throw new Error("Attachment route test result was not set");
    return Promise.resolve(result);
  },
  deleteDraftAttachment: (draftId: string, attachmentId: string) => {
    state.deleteCalls.push({ draftId, attachmentId });
    return Promise.resolve(state.deleted);
  },
}));

import { POST } from "@/app/api/mail/drafts/[draftId]/attachments/route";
import { DELETE } from "@/app/api/mail/drafts/[draftId]/attachments/[attachmentId]/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const DRAFT_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const ATTACHMENT_ID = "1b2c3d4e-5f60-4712-8a9b-0c1d2e3f4a5b";
const ATTACHMENT = {
  id: ATTACHMENT_ID,
  filename: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
};

function uploadRequest(
  file: File | string | null,
  options: { origin?: string | null; contentLength?: string } = {},
): Request {
  const form = new FormData();
  if (file instanceof File) form.append("file", file, file.name);
  else if (file !== null) form.append("file", file);

  const headers: Record<string, string> = { "sec-fetch-site": "same-origin" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  if (options.contentLength) headers["content-length"] = options.contentLength;
  return new Request(`https://mail.example.com/api/mail/drafts/${DRAFT_ID}/attachments`, {
    method: "POST",
    headers,
    body: form,
  });
}

function deleteRequest(
  options: { origin?: string | null } = {},
  draftId = DRAFT_ID,
  attachmentId = ATTACHMENT_ID,
): Request {
  const headers: Record<string, string> = { "sec-fetch-site": "same-origin" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  return new Request(
    `https://mail.example.com/api/mail/drafts/${draftId}/attachments/${attachmentId}`,
    { method: "DELETE", headers },
  );
}

function params(draftId = DRAFT_ID): { params: Promise<{ draftId: string }> } {
  return { params: Promise.resolve({ draftId }) };
}

function attachmentParams(
  draftId = DRAFT_ID,
  attachmentId = ATTACHMENT_ID,
): { params: Promise<{ draftId: string; attachmentId: string }> } {
  return { params: Promise.resolve({ draftId, attachmentId }) };
}

beforeEach(() => {
  state.authenticated = true;
  state.deleted = true;
  state.addCalls = [];
  state.deleteCalls = [];
  state.addResult = { ok: true, attachment: ATTACHMENT };
});

describe("draft attachment upload route", () => {
  it("returns only attachment metadata and hardening headers", async () => {
    const file = new File([Buffer.from("hello")], "notes.txt", { type: "text/plain" });
    const response = await POST(uploadRequest(file), params());

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, attachment: ATTACHMENT });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(state.addCalls).toEqual([
      { draftId: DRAFT_ID, filename: "notes.txt", mimeType: "text/plain", length: 5 },
    ]);
  });

  it("rejects cross-origin and unauthenticated requests before reading the file", async () => {
    const file = new File([Buffer.from("hello")], "notes.txt", { type: "text/plain" });

    const crossOrigin = await POST(
      uploadRequest(file, { origin: "https://evil.example" }),
      params(),
    );
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toEqual({ ok: false, error: "invalid" });

    const missingOrigin = await POST(uploadRequest(file, { origin: null }), params());
    expect(missingOrigin.status).toBe(403);

    state.authenticated = false;
    const anonymous = await POST(uploadRequest(file), params());
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(state.addCalls).toHaveLength(0);
  });

  it("rejects malformed draft ids", async () => {
    const file = new File([Buffer.from("hello")], "notes.txt", { type: "text/plain" });
    const response = await POST(uploadRequest(file), params("not-a-uuid"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not-found" });
    expect(state.addCalls).toHaveLength(0);
  });

  it("rejects requests whose declared size exceeds the upload cap", async () => {
    const file = new File([Buffer.from("hello")], "notes.txt", { type: "text/plain" });
    const response = await POST(
      uploadRequest(file, { contentLength: String(30 * 1024 * 1024) }),
      params(),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ ok: false, error: "too-large" });
    expect(state.addCalls).toHaveLength(0);
  });

  it("rejects a missing, non-file or empty field", async () => {
    const missing = await POST(uploadRequest(null), params());
    expect(missing.status).toBe(422);
    expect(await missing.json()).toEqual({ ok: false, error: "invalid" });

    const field = await POST(uploadRequest("not-a-file"), params());
    expect(field.status).toBe(422);

    const empty = new File([], "empty.txt", { type: "text/plain" });
    const emptyResponse = await POST(uploadRequest(empty), params());
    expect(emptyResponse.status).toBe(422);
    expect(state.addCalls).toHaveLength(0);
  });

  it("maps repository limits to stable codes without leaking content", async () => {
    const file = new File([Buffer.from("hello")], "notes.txt", { type: "text/plain" });
    const cases: { error: AttachmentErrorCode; status: number }[] = [
      { error: "too-large", status: 413 },
      { error: "too-many", status: 422 },
      { error: "invalid", status: 422 },
      { error: "not-found", status: 404 },
    ];

    for (const entry of cases) {
      state.addResult = { ok: false, error: entry.error };
      const response = await POST(uploadRequest(file), params());
      expect(response.status).toBe(entry.status);
      const payload = (await response.json()) as Record<string, unknown>;
      expect(payload).toEqual({ ok: false, error: entry.error });
      expect(JSON.stringify(payload)).not.toContain("hello");
      expect(JSON.stringify(payload)).not.toContain("aesgcm");
    }
  });
});

describe("draft attachment delete route", () => {
  it("removes the attachment and returns only ok", async () => {
    const response = await DELETE(deleteRequest(), attachmentParams());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(state.deleteCalls).toEqual([{ draftId: DRAFT_ID, attachmentId: ATTACHMENT_ID }]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("rejects cross-origin and unauthenticated requests", async () => {
    const crossOrigin = await DELETE(
      deleteRequest({ origin: "https://evil.example" }),
      attachmentParams(),
    );
    expect(crossOrigin.status).toBe(403);

    state.authenticated = false;
    const anonymous = await DELETE(deleteRequest(), attachmentParams());
    expect(anonymous.status).toBe(401);
    expect(state.deleteCalls).toHaveLength(0);
  });

  it("returns not-found for malformed ids or a missing row", async () => {
    const badDraft = await DELETE(deleteRequest(), attachmentParams("not-a-uuid"));
    expect(badDraft.status).toBe(404);

    const badAttachment = await DELETE(deleteRequest(), attachmentParams(DRAFT_ID, "not-a-uuid"));
    expect(badAttachment.status).toBe(404);

    state.deleted = false;
    const missing = await DELETE(deleteRequest(), attachmentParams());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ ok: false, error: "not-found" });
  });
});
