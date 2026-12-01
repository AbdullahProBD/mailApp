import { beforeEach, describe, expect, it, vi } from "vitest";

type MockResult =
  { ok: true; draft: Record<string, unknown> } | { ok: false; error: string; status: number };

const state = vi.hoisted(() => ({
  authenticated: true,
  result: null as MockResult | null,
  lastArgs: null as { messageId: string; mode: unknown } | null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/mail-reply.service", () => ({
  createReplyDraft: (_messageId: string, _input: unknown) => {
    state.lastArgs = { messageId: _messageId, mode: _input };
    const result = state.result;
    if (!result) throw new Error("Reply route test result was not set");
    return Promise.resolve(result);
  },
}));

import { POST } from "@/app/api/mail/messages/[messageId]/reply/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const MESSAGE_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";

function request(
  body: string,
  options: { origin?: string | null; method?: string; contentType?: string } = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": options.contentType ?? "application/json",
    "sec-fetch-site": "same-origin",
  };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  return new Request(`https://mail.example.com/api/mail/messages/${MESSAGE_ID}/reply`, {
    method: options.method ?? "POST",
    headers,
    body,
  });
}

function params(messageId = MESSAGE_ID): { params: Promise<{ messageId: string }> } {
  return { params: Promise.resolve({ messageId }) };
}

beforeEach(() => {
  state.authenticated = true;
  state.lastArgs = null;
  state.result = {
    ok: true,
    draft: {
      id: "c2f0a9d9-7f8f-4e3f-9f7f-4a6a2f6f9c11",
      accountId: "15f0a9d9-7f8f-4e3f-9f7f-4a6a2f6f9c12",
      kind: "reply",
      inReplyToMessageId: MESSAGE_ID,
      fromAliasId: null,
      to: [{ address: "ada@example.com", name: "Ada" }],
      cc: [],
      bcc: [],
      subject: "Re: Hello",
      bodyHtml: "<p></p><blockquote>secret quote</blockquote>",
      bodyText: "secret quote",
      version: 1,
      updatedAt: "2026-03-10T12:00:00.000Z",
    },
  };
});

describe("reply route", () => {
  it("returns only the created draft id and hardening headers", async () => {
    const response = await POST(request(JSON.stringify({ mode: "reply" })), params());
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
    expect(state.lastArgs?.messageId).toBe(MESSAGE_ID);
    expect(state.lastArgs?.mode).toEqual({ mode: "reply" });
  });

  it("rejects cross-origin requests before authentication", async () => {
    const response = await POST(
      request(JSON.stringify({ mode: "reply" }), { origin: "https://evil.example" }),
      params(),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.lastArgs).toBeNull();
  });

  it("rejects missing Origin headers", async () => {
    const response = await POST(
      request(JSON.stringify({ mode: "reply" }), { origin: null }),
      params(),
    );
    expect(response.status).toBe(403);
  });

  it("requires an authenticated owner", async () => {
    state.authenticated = false;
    const response = await POST(request(JSON.stringify({ mode: "reply-all" })), params());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it("rejects a malformed message id before reading the body", async () => {
    const response = await POST(request(JSON.stringify({ mode: "reply" })), params("not-a-uuid"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not-found" });
  });

  it("rejects malformed, extra and oversized JSON bodies", async () => {
    const malformed = await POST(request("{"), params());
    expect(malformed.status).toBe(400);

    const extra = await POST(
      request(JSON.stringify({ mode: "reply", body: "not allowed" })),
      params(),
    );
    expect(extra.status).toBe(400);

    const wrongMode = await POST(request(JSON.stringify({ mode: "forward" })), params());
    expect(wrongMode.status).toBe(400);

    const oversized = await POST(
      request(JSON.stringify({ mode: "reply", pad: "x".repeat(600) })),
      params(),
    );
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toEqual({ ok: false, error: "invalid" });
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
      const response = await POST(request(JSON.stringify({ mode: "reply" })), params());
      expect(response.status).toBe(entry.status);
      const payload = (await response.json()) as Record<string, unknown>;
      expect(payload).toEqual({ ok: false, error: entry.error });
      expect(JSON.stringify(payload)).not.toContain("ada@example.com");
      expect(JSON.stringify(payload)).not.toContain("secret quote");
    }
  });
});
