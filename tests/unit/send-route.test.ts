import { beforeEach, describe, expect, it, vi } from "vitest";

type MockResult =
  | { ok: true; messageId: string; draftRetained?: boolean }
  | { ok: false; error: string; status: number };

const state = vi.hoisted(() => ({
  authenticated: true,
  result: null as MockResult | null,
  lastDraftId: null as string | null,
  lastInput: null as { version: number; idempotencyKey: string } | null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/mail-send/send.service", () => ({
  sendDraft: (draftId: string, input: { version: number; idempotencyKey: string }) => {
    state.lastDraftId = draftId;
    state.lastInput = input;
    const result = state.result;
    if (!result) throw new Error("Send route test result was not set");
    return Promise.resolve(result);
  },
}));

import { POST } from "@/app/api/mail/drafts/[draftId]/send/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const DRAFT_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const KEY = "11111111-1111-4111-8111-111111111111";

function request(
  body: unknown,
  options: { origin?: string | null; rawBody?: string; draftId?: string } = {},
): Request {
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  return new Request(
    `https://mail.example.com/api/mail/drafts/${options.draftId ?? DRAFT_ID}/send`,
    {
      method: "POST",
      headers,
      body: options.rawBody ?? JSON.stringify(body),
    },
  );
}

function params(draftId = DRAFT_ID): { params: Promise<{ draftId: string }> } {
  return { params: Promise.resolve({ draftId }) };
}

beforeEach(() => {
  state.authenticated = true;
  state.lastDraftId = null;
  state.lastInput = null;
  state.result = { ok: true, messageId: "<sent@example.com>" };
});

describe("send route", () => {
  it("requires a uuid idempotency key and passes it to the service", async () => {
    const response = await POST(request({ version: 2, idempotencyKey: KEY }), params());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, messageId: "<sent@example.com>" });
    expect(state.lastDraftId).toBe(DRAFT_ID);
    expect(state.lastInput).toEqual({ version: 2, idempotencyKey: KEY });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("returns draftRetained on a version-advanced success", async () => {
    state.result = { ok: true, messageId: "<sent@example.com>", draftRetained: true };
    const response = await POST(request({ version: 2, idempotencyKey: KEY }), params());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      messageId: "<sent@example.com>",
      draftRetained: true,
    });
  });

  it("rejects a missing or malformed key before calling the service", async () => {
    for (const body of [
      { version: 2 },
      { version: 2, idempotencyKey: "not-a-uuid" },
      { version: 2, idempotencyKey: KEY, extra: true },
    ]) {
      const response = await POST(request(body), params());
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    }
    expect(state.lastInput).toBeNull();
  });

  it("rejects a body over the 4 KB limit", async () => {
    const response = await POST(
      request(null, {
        rawBody: JSON.stringify({ version: 2, idempotencyKey: KEY, padding: "x".repeat(5_000) }),
      }),
      params(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
  });

  it("maps send-in-progress and send-unknown to 409", async () => {
    for (const error of ["send-in-progress", "send-unknown"]) {
      state.result = { ok: false, error, status: 409 };
      const response = await POST(request({ version: 2, idempotencyKey: KEY }), params());
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ ok: false, error });
    }
  });

  it("maps the owner-wide pause to 423 Locked", async () => {
    state.result = { ok: false, error: "send-paused", status: 423 };
    const response = await POST(request({ version: 2, idempotencyKey: KEY }), params());
    expect(response.status).toBe(423);
    expect(await response.json()).toEqual({ ok: false, error: "send-paused" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps origin, owner and draft-id guards", async () => {
    const crossOrigin = await POST(
      request({ version: 2, idempotencyKey: KEY }, { origin: "https://evil.example" }),
      params(),
    );
    expect(crossOrigin.status).toBe(403);

    const missingOrigin = await POST(
      request({ version: 2, idempotencyKey: KEY }, { origin: null }),
      params(),
    );
    expect(missingOrigin.status).toBe(403);

    state.authenticated = false;
    const unauthorized = await POST(request({ version: 2, idempotencyKey: KEY }), params());
    expect(unauthorized.status).toBe(401);

    state.authenticated = true;
    const badDraft = await POST(
      request({ version: 2, idempotencyKey: KEY }, { draftId: "not-a-uuid" }),
      params("not-a-uuid"),
    );
    expect(badDraft.status).toBe(404);
    expect(await badDraft.json()).toEqual({ ok: false, error: "not-found" });
  });
});
