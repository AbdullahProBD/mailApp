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

vi.mock("@/server/services/mail-forward.service", () => ({
  createForwardDraft: (messageId: string) => {
    state.lastMessageId = messageId;
    const result = state.result;
    if (!result) throw new Error("Forward route test result was not set");
    return Promise.resolve(result);
  },
}));

import { POST } from "@/app/api/mail/messages/[id]/forward/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const MESSAGE_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";

function request(options: { origin?: string | null; method?: string } = {}): Request {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  return new Request(`https://mail.example.com/api/mail/messages/${MESSAGE_ID}/forward`, {
    method: options.method ?? "POST",
    headers,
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
      kind: "forward",
      inReplyToMessageId: null,
      fromAliasId: null,
      to: [],
      cc: [],
      bcc: [],
      subject: "Fwd: Hello",
      bodyHtml: "<p></p><p>secret quote</p>",
      bodyText: "secret quote",
      version: 1,
      updatedAt: "2026-03-10T12:00:00.000Z",
    },
  };
});

describe("forward route", () => {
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
    expect(state.lastMessageId).toBe(MESSAGE_ID);
  });

  it("rejects a different origin before reading auth", async () => {
    const response = await POST(request({ origin: "https://evil.example" }), params());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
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
  });

  it("rejects a non-uuid message id", async () => {
    const response = await POST(request(), params("not-a-uuid"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not-found" });
  });

  it("maps service failures without leaking internals", async () => {
    state.result = { ok: false, error: "account-unavailable", status: 409 };
    const response = await POST(request(), params());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "account-unavailable" });
  });

  it("ignores a request body and still creates the draft", async () => {
    const response = await POST(
      new Request(`https://mail.example.com/api/mail/messages/${MESSAGE_ID}/forward`, {
        method: "POST",
        headers: { origin: APP_ORIGIN, accept: "application/json" },
        body: "anything",
      }),
      params(),
    );
    expect(response.status).toBe(201);
  });
});
