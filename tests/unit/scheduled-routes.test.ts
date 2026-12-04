import { beforeEach, describe, expect, it, vi } from "vitest";

type ActionResult = { ok: true } | { ok: false; error: string; status: number };
type RescheduleResult =
  { ok: true; sendAtUtc: Date } | { ok: false; error: string; status: number };

const state = vi.hoisted(() => ({
  authenticated: true,
  items: [] as unknown[],
  result: null as ActionResult | null,
  rescheduleResult: null as RescheduleResult | null,
  lastCancelId: null as string | null,
  lastSendNowId: null as string | null,
  lastRescheduleId: null as string | null,
  lastRescheduleInput: null as Record<string, unknown> | null,
  lastActor: null as string | null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/repositories/scheduled-emails.repository", () => ({
  listActiveScheduledEmails: () => Promise.resolve(state.items),
}));

vi.mock("@/server/services/mail-send/scheduled-actions.service", () => ({
  cancelScheduledSend: (id: string, options?: { actor?: string }) => {
    state.lastCancelId = id;
    state.lastActor = options?.actor ?? null;
    if (!state.result) throw new Error("Scheduled action result was not set");
    return Promise.resolve(state.result);
  },
  sendScheduledSendNow: (id: string, options?: { actor?: string }) => {
    state.lastSendNowId = id;
    state.lastActor = options?.actor ?? null;
    if (!state.result) throw new Error("Scheduled action result was not set");
    return Promise.resolve(state.result);
  },
  rescheduleScheduledSend: (
    id: string,
    input: Record<string, unknown>,
    options?: { actor?: string },
  ) => {
    state.lastRescheduleId = id;
    state.lastRescheduleInput = input;
    state.lastActor = options?.actor ?? null;
    if (!state.rescheduleResult) throw new Error("Reschedule result was not set");
    return Promise.resolve(state.rescheduleResult);
  },
}));

import { GET } from "@/app/api/mail/scheduled/route";
import { POST as cancel } from "@/app/api/mail/scheduled/[id]/cancel/route";
import { POST as reschedule } from "@/app/api/mail/scheduled/[id]/reschedule/route";
import { POST as sendNow } from "@/app/api/mail/scheduled/[id]/send-now/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const EMAIL_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const RESCHEDULE_AT = new Date("2026-03-11T04:15:00.000Z");
const WALL_CLOCK = {
  timeZone: "Asia/Karachi",
  localDate: "2026-03-11",
  localTime: "09:15",
};

const ITEM = {
  id: EMAIL_ID,
  state: "scheduled" as const,
  draftId: "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c11",
  sendAtUtc: "2026-03-10T12:30:00.000Z",
  timeZone: "Asia/Karachi",
  subject: "Quarterly update",
  recipients: ["ada@example.com"],
  accountName: "Scheduler",
  accountAddress: "scheduled@example.com",
  accountColor: "#16a34a",
};

function post(
  path: string,
  options: {
    origin?: string | null;
    method?: string;
    body?: unknown;
    rawBody?: string;
  } = {},
): Request {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  if (options.body !== undefined || options.rawBody !== undefined) {
    headers["content-type"] = "application/json";
  }
  const init: RequestInit = { method: options.method ?? "POST", headers };
  if (options.rawBody !== undefined) init.body = options.rawBody;
  else if (options.body !== undefined) init.body = JSON.stringify(options.body);
  return new Request(`https://mail.example.com${path}`, init);
}

function params(id = EMAIL_ID): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  state.authenticated = true;
  state.items = [ITEM];
  state.result = { ok: true };
  state.rescheduleResult = { ok: true, sendAtUtc: RESCHEDULE_AT };
  state.lastCancelId = null;
  state.lastSendNowId = null;
  state.lastRescheduleId = null;
  state.lastRescheduleInput = null;
  state.lastActor = null;
});

describe("GET /api/mail/scheduled", () => {
  it("returns the owner's active rows with hardening headers", async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, items: [ITEM] });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("rejects an unauthenticated request without exposing rows", async () => {
    state.authenticated = false;
    const response = await GET();

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("POST /api/mail/scheduled/[id]/cancel", () => {
  it("cancels the requested row and returns only ok", async () => {
    const response = await cancel(post(`/api/mail/scheduled/${EMAIL_ID}/cancel`), params());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(state.lastCancelId).toBe(EMAIL_ID);
    expect(state.lastActor).toBe("owner");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("maps conflict and not-found to stable codes without addresses", async () => {
    for (const [error, status] of [
      ["conflict", 409],
      ["not-found", 404],
    ] as const) {
      state.result = { ok: false, error, status };
      const response = await cancel(post(`/api/mail/scheduled/${EMAIL_ID}/cancel`), params());
      expect(response.status, error).toBe(status);
      const payload = (await response.json()) as { ok: boolean; error: string };
      expect(payload).toEqual({ ok: false, error });
      expect(JSON.stringify(payload)).not.toContain("ada@example.com");
      expect(JSON.stringify(payload)).not.toContain("Quarterly update");
    }
  });
});

describe("POST /api/mail/scheduled/[id]/send-now", () => {
  it("moves the requested row to due now and returns only ok", async () => {
    const response = await sendNow(post(`/api/mail/scheduled/${EMAIL_ID}/send-now`), params());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(state.lastSendNowId).toBe(EMAIL_ID);
    expect(state.lastActor).toBe("owner");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("returns a stable conflict while the row is sending", async () => {
    state.result = { ok: false, error: "conflict", status: 409 };
    const response = await sendNow(post(`/api/mail/scheduled/${EMAIL_ID}/send-now`), params());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: "conflict" });
  });
});

describe("POST /api/mail/scheduled/[id]/reschedule", () => {
  it("passes the strict wall-clock body and returns only the new instant", async () => {
    const response = await reschedule(
      post(`/api/mail/scheduled/${EMAIL_ID}/reschedule`, { body: WALL_CLOCK }),
      params(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, sendAtUtc: RESCHEDULE_AT.toISOString() });
    expect(state.lastRescheduleId).toBe(EMAIL_ID);
    expect(state.lastRescheduleInput).toEqual(WALL_CLOCK);
    expect(state.lastActor).toBe("owner");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("rejects a missing, malformed or extra field with invalid before calling the service", async () => {
    for (const body of [
      {},
      { ...WALL_CLOCK, timeZone: "" },
      { ...WALL_CLOCK, localDate: "2026-3-11" },
      { ...WALL_CLOCK, localTime: "9:15" },
      { ...WALL_CLOCK, localTime: "09:15:00" },
      { ...WALL_CLOCK, extra: true },
    ]) {
      const response = await reschedule(
        post(`/api/mail/scheduled/${EMAIL_ID}/reschedule`, { body }),
        params(),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    }
    expect(state.lastRescheduleInput).toBeNull();
  });

  it("rejects an empty, malformed or oversized body", async () => {
    for (const rawBody of [
      "",
      "{",
      JSON.stringify({ ...WALL_CLOCK, padding: "x".repeat(5_000) }),
    ]) {
      const response = await reschedule(
        post(`/api/mail/scheduled/${EMAIL_ID}/reschedule`, { rawBody }),
        params(),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    }
    expect(state.lastRescheduleInput).toBeNull();
  });

  it("maps stable service failures without exposing addresses or wall-clock fields", async () => {
    for (const [error, status] of [
      ["invalid", 422],
      ["not-found", 404],
      ["conflict", 409],
    ] as const) {
      state.rescheduleResult = { ok: false, error, status };
      const response = await reschedule(
        post(`/api/mail/scheduled/${EMAIL_ID}/reschedule`, { body: WALL_CLOCK }),
        params(),
      );
      expect(response.status, error).toBe(status);
      const payload = (await response.json()) as { ok: boolean; error: string };
      expect(payload, error).toEqual({ ok: false, error });
      expect(JSON.stringify(payload)).not.toContain("ada@example.com");
      expect(JSON.stringify(payload)).not.toContain("Asia/Karachi");
      expect(JSON.stringify(payload)).not.toContain("09:15");
    }
  });

  it("rejects a malformed id before calling the service", async () => {
    const response = await reschedule(
      post("/api/mail/scheduled/not-a-uuid/reschedule", { body: WALL_CLOCK }),
      params("not-a-uuid"),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not-found" });
    expect(state.lastRescheduleInput).toBeNull();
  });
});

describe("scheduled action guards", () => {
  it("rejects cross-origin, missing-origin and unauthenticated mutations", async () => {
    for (const [label, request, authenticated] of [
      [
        "cross-origin",
        post(`/api/mail/scheduled/${EMAIL_ID}/cancel`, { origin: "https://evil.example" }),
        true,
      ],
      ["missing-origin", post(`/api/mail/scheduled/${EMAIL_ID}/cancel`, { origin: null }), true],
      ["unauthenticated", post(`/api/mail/scheduled/${EMAIL_ID}/cancel`), false],
    ] as const) {
      state.authenticated = authenticated;
      const response = await cancel(request, params());
      expect(response.status, label).toBe(authenticated ? 403 : 401);
      expect(response.headers.get("cache-control"), label).toBe("no-store");
    }
    expect(state.lastCancelId).toBeNull();
  });

  it("rejects cross-origin, missing-origin and unauthenticated reschedules", async () => {
    const path = `/api/mail/scheduled/${EMAIL_ID}/reschedule`;
    const crossOrigin = await reschedule(
      post(path, { origin: "https://evil.example", body: WALL_CLOCK }),
      params(),
    );
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.get("cache-control")).toBe("no-store");

    const missingOrigin = await reschedule(
      post(path, { origin: null, body: WALL_CLOCK }),
      params(),
    );
    expect(missingOrigin.status).toBe(403);

    state.authenticated = false;
    const unauthorized = await reschedule(post(path, { body: WALL_CLOCK }), params());
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(state.lastRescheduleInput).toBeNull();
  });

  it("rejects a malformed id before calling the service", async () => {
    const missing = await cancel(
      post("/api/mail/scheduled/not-a-uuid/cancel"),
      params("not-a-uuid"),
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ ok: false, error: "not-found" });

    const send = await sendNow(
      post("/api/mail/scheduled/not-a-uuid/send-now"),
      params("not-a-uuid"),
    );
    expect(send.status).toBe(404);
    expect(await send.json()).toEqual({ ok: false, error: "not-found" });

    expect(state.lastCancelId).toBeNull();
    expect(state.lastSendNowId).toBeNull();
  });
});
