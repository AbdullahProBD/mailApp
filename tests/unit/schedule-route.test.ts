import { beforeEach, describe, expect, it, vi } from "vitest";

type MockResult =
  | { ok: true; scheduledEmailId: string; sendAtUtc: Date }
  | { ok: false; error: string; status: number };

const state = vi.hoisted(() => ({
  authenticated: true,
  result: null as MockResult | null,
  lastDraftId: null as string | null,
  lastInput: null as {
    version: number;
    idempotencyKey: string;
    timeZone: string;
    localDate: string;
    localTime: string;
  } | null,
  lastActor: null as string | null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/mail-send/schedule.service", () => ({
  scheduleDraft: (
    draftId: string,
    input: {
      version: number;
      idempotencyKey: string;
      timeZone: string;
      localDate: string;
      localTime: string;
    },
    options?: { actor?: string },
  ) => {
    state.lastDraftId = draftId;
    state.lastInput = input;
    state.lastActor = options?.actor ?? null;
    const result = state.result;
    if (!result) throw new Error("Schedule route test result was not set");
    return Promise.resolve(result);
  },
}));

import { POST } from "@/app/api/mail/drafts/[draftId]/schedule/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const DRAFT_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const KEY = "11111111-1111-4111-8111-111111111111";
const SEND_AT = new Date("2026-03-10T12:30:00.000Z");

const BODY = {
  version: 4,
  idempotencyKey: KEY,
  timeZone: "Asia/Karachi",
  localDate: "2026-03-10",
  localTime: "17:30",
};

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
    `https://mail.example.com/api/mail/drafts/${options.draftId ?? DRAFT_ID}/schedule`,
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
  state.lastActor = null;
  state.result = { ok: true, scheduledEmailId: "scheduled-row", sendAtUtc: SEND_AT };
});

describe("schedule route", () => {
  it("passes the strict wall-clock body and returns only the id and instant", async () => {
    const response = await POST(request(BODY), params());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      scheduledEmailId: "scheduled-row",
      sendAtUtc: SEND_AT.toISOString(),
    });
    expect(state.lastDraftId).toBe(DRAFT_ID);
    expect(state.lastInput).toEqual(BODY);
    expect(state.lastActor).toBe("owner");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("rejects a missing, malformed or extra field before calling the service", async () => {
    for (const body of [
      { ...BODY, version: undefined },
      { ...BODY, version: 0 },
      { ...BODY, idempotencyKey: "not-a-uuid" },
      { ...BODY, localDate: "2026-3-10" },
      { ...BODY, localTime: "5pm" },
      { ...BODY, extra: true },
    ]) {
      const response = await POST(request(body), params());
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    }
    expect(state.lastInput).toBeNull();
  });

  it("rejects a body over the 4 KB limit", async () => {
    const response = await POST(
      request(null, { rawBody: JSON.stringify({ ...BODY, padding: "x".repeat(5_000) }) }),
      params(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
  });

  it("maps stable service failures without exposing the request", async () => {
    for (const [error, status] of [
      ["invalid", 422],
      ["not-found", 404],
      ["conflict", 409],
      ["recipients-required", 422],
      ["account-unavailable", 409],
    ] as const) {
      state.result = { ok: false, error, status };
      const response = await POST(request(BODY), params());
      expect(response.status, error).toBe(status);
      const payload = (await response.json()) as { ok: boolean; error: string };
      expect(payload, error).toEqual({ ok: false, error });
      expect(JSON.stringify(payload)).not.toContain("Asia/Karachi");
      expect(JSON.stringify(payload)).not.toContain("17:30");
    }
  });

  it("keeps origin, owner and draft-id guards", async () => {
    const crossOrigin = await POST(request(BODY, { origin: "https://evil.example" }), params());
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.get("cache-control")).toBe("no-store");

    const missingOrigin = await POST(request(BODY, { origin: null }), params());
    expect(missingOrigin.status).toBe(403);

    state.authenticated = false;
    const unauthorized = await POST(request(BODY), params());
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ ok: false, error: "unauthorized" });

    state.authenticated = true;
    const badDraft = await POST(request(BODY, { draftId: "not-a-uuid" }), params("not-a-uuid"));
    expect(badDraft.status).toBe(404);
    expect(await badDraft.json()).toEqual({ ok: false, error: "not-found" });
    expect(state.lastInput).toBeNull();
  });
});
