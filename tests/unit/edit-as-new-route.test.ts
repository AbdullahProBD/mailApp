import { beforeEach, describe, expect, it, vi } from "vitest";

type MockResult =
  { ok: true; draft: Record<string, unknown> } | { ok: false; error: string; status: number };

const state = vi.hoisted(() => ({
  authenticated: true,
  result: null as MockResult | null,
  lastMessageId: null as string | null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/mail-edit.service", () => ({
  createEditDraft: (messageId: string) => {
    state.lastMessageId = messageId;
    const result = state.result;
    if (!result) throw new Error("Edit route test result was not set");
    return Promise.resolve(result);
  },
}));

import { POST } from "@/app/api/mail/messages/[id]/edit/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const MESSAGE_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";

function request(options: { origin?: string | null; body?: string } = {}): Request {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  return new Request(`https://mail.example.com/api/mail/messages/${MESSAGE_ID}/edit`, {
    method: "POST",
    headers,
    ...(options.body ? { body: options.body } : {}),
  });
}

function params(id = MESSAGE_ID): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  state.authenticated = true;
  state.lastMessageId = null;
  state.result = {
    ok: true,
    draft: {
      id: "c2f0a9d9-7f8f-4e3f-9f7f-4a6a2f6f9c11",
      accountId: "15f0a9d9-7f8f-4e3f-9f7f-4a6a2f6f9c12",
      kind: "new",
      inReplyToMessageId: null,
      fromAliasId: null,
      to: [{ address: "ada@example.com", name: "Ada" }],
      cc: [],
      bcc: [],
      subject: "Hello",
      bodyHtml: "<p>secret body</p>",
      bodyText: "secret body",
      version: 1,
      updatedAt: "2026-03-10T12:00:00.000Z",
    },
  };
});

describe("edit-as-new route", () => {
  it("returns only the created draft id and hardening headers", async () => {
    const response = await POST(request(), params());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      ok: true,
      draftId: "c2f0a9d9-7f8f-4e3f-9f7f-4a6a2f6f9c11",
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(state.lastMessageId).toBe(MESSAGE_ID);
  });

  it("rejects cross-origin requests before authentication", async () => {
    const response = await POST(request({ origin: "https://evil.example" }), params());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.lastMessageId).toBeNull();
  });

  it("rejects a missing origin", async () => {
    const response = await POST(request({ origin: null }), params());
    expect(response.status).toBe(403);
  });

  it("requires the owner", async () => {
    state.authenticated = false;
    const response = await POST(request(), params());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(state.lastMessageId).toBeNull();
  });

  it("rejects a non-uuid message id", async () => {
    const response = await POST(request(), params("not-a-uuid"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not-found" });
    expect(state.lastMessageId).toBeNull();
  });

  it("ignores a request body and still creates the draft", async () => {
    const response = await POST(request({ body: "anything" }), params());
    expect(response.status).toBe(201);
  });

  it("maps service failures to safe statuses without leaking details", async () => {
    const cases = [
      { error: "not-found", status: 404 },
      { error: "invalid", status: 422 },
      { error: "account-unavailable", status: 409 },
      { error: "unsupported", status: 422 },
      { error: "body-unavailable", status: 502 },
    ];
    for (const entry of cases) {
      state.result = { ok: false, error: entry.error, status: entry.status };
      const response = await POST(request(), params());
      expect(response.status).toBe(entry.status);
      const payload = (await response.json()) as Record<string, unknown>;
      expect(payload).toEqual({ ok: false, error: entry.error });
      expect(JSON.stringify(payload)).not.toContain("ada@example.com");
      expect(JSON.stringify(payload)).not.toContain("secret body");
    }
  });
});
