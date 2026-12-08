import { beforeEach, describe, expect, it, vi } from "vitest";

type ContentResult =
  | {
      ok: true;
      state: string;
      totalCount: number;
      message: {
        id: string;
        sendAtUtc: Date;
        recipient: { address: string; name: string | null } | null;
        subject: string;
        bodyHtml: string;
        bodyText: string;
        version: number;
      };
    }
  | { ok: false; error: string; status: number };

type EditResult =
  | { ok: true; state: string; remainingCount: number; version: number }
  | { ok: false; error: string; status: number };

interface HoistedState {
  authenticated: boolean;
  rateAllowed: boolean;
  rateThrows: boolean;
  contentResult: ContentResult | null;
  editResult: EditResult | null;
  lastRateKey: string | null;
  lastAction: string | null;
  lastBatchId: string | null;
  lastMessageId: string | null;
  lastInput: unknown;
  lastActor: string | null;
}

const state = vi.hoisted((): HoistedState => ({
  authenticated: true,
  rateAllowed: true,
  rateThrows: false,
  contentResult: null,
  editResult: null,
  lastRateKey: null,
  lastAction: null,
  lastBatchId: null,
  lastMessageId: null,
  lastInput: null,
  lastActor: null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/rate-limit.service", () => ({
  consumeDistributedRateLimit: (input: { key: string }) => {
    state.lastRateKey = input.key;
    if (state.rateThrows) return Promise.reject(new Error("limiter unavailable"));
    return Promise.resolve({
      allowed: state.rateAllowed,
      limit: 30,
      remaining: state.rateAllowed ? 29 : 0,
      resetAt: new Date("2026-03-10T10:01:00Z"),
    });
  },
}));

vi.mock("@/server/services/mail-send/batch-actions.service", () => ({
  getDripBatchMessageContent: (batchId: string, messageId: string) => {
    state.lastAction = "get";
    state.lastBatchId = batchId;
    state.lastMessageId = messageId;
    return Promise.resolve(state.contentResult);
  },
  updateDripBatchMessageContent: (
    batchId: string,
    messageId: string,
    input: unknown,
    options?: { actor?: string },
  ) => {
    state.lastAction = "patch";
    state.lastBatchId = batchId;
    state.lastMessageId = messageId;
    state.lastInput = input;
    state.lastActor = options?.actor ?? null;
    return Promise.resolve(state.editResult);
  },
}));

import { GET, PATCH } from "@/app/api/mail/batches/[id]/messages/[messageId]/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const BATCH_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const MESSAGE_ID = "1b0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c11";

function request(
  options: {
    method?: "GET" | "PATCH";
    origin?: string | null;
    rawBody?: string;
    body?: unknown;
  } = {},
): Request {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  if (options.body !== undefined || options.rawBody !== undefined) {
    headers["content-type"] = "application/json";
  }
  const init: RequestInit = { method: options.method ?? "GET", headers };
  const body =
    options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (body !== undefined) init.body = body;
  return new Request(
    `https://mail.example.com/api/mail/batches/${BATCH_ID}/messages/${MESSAGE_ID}`,
    init,
  );
}

function params(id = BATCH_ID, messageId = MESSAGE_ID) {
  return { params: Promise.resolve({ id, messageId }) };
}

function expectHardeningHeaders(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'",
  );
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
}

beforeEach(() => {
  state.authenticated = true;
  state.rateAllowed = true;
  state.rateThrows = false;
  state.contentResult = {
    ok: true,
    state: "scheduled",
    totalCount: 2,
    message: {
      id: MESSAGE_ID,
      sendAtUtc: new Date("2026-03-10T15:00:00.000Z"),
      recipient: { address: "ada@example.com", name: "Ada" },
      subject: "Private subject",
      bodyHtml: "<p>Private body</p>",
      bodyText: "Private body",
      version: 3,
    },
  };
  state.editResult = { ok: true, state: "scheduled", remainingCount: 2, version: 4 };
  state.lastRateKey = null;
  state.lastAction = null;
  state.lastBatchId = null;
  state.lastMessageId = null;
  state.lastInput = null;
  state.lastActor = null;
});

describe("GET /api/mail/batches/[id]/messages/[messageId]", () => {
  it("returns only the selected private message content and its version", async () => {
    const response = await GET(request(), params());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      state: "scheduled",
      totalCount: 2,
      message: {
        id: MESSAGE_ID,
        sendAtUtc: "2026-03-10T15:00:00.000Z",
        recipient: { address: "ada@example.com", name: "Ada" },
        subject: "Private subject",
        bodyHtml: "<p>Private body</p>",
        bodyText: "Private body",
        version: 3,
      },
    });
    expect(state.lastAction).toBe("get");
    expect(state.lastBatchId).toBe(BATCH_ID);
    expect(state.lastMessageId).toBe(MESSAGE_ID);
    expect(state.lastRateKey).toBeNull();
    expectHardeningHeaders(response);
  });

  it("requires owner auth and maps malformed ids and service failures", async () => {
    state.authenticated = false;
    const unauthenticated = await GET(request(), params());
    expect(unauthenticated.status).toBe(401);
    expect(state.lastAction).toBeNull();

    state.authenticated = true;
    const malformed = await GET(request(), params("bad", MESSAGE_ID));
    expect(malformed.status).toBe(404);
    expect(state.lastAction).toBeNull();

    state.contentResult = { ok: false, error: "conflict", status: 409 };
    const conflict = await GET(request(), params());
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ ok: false, error: "conflict" });
    expectHardeningHeaders(conflict);
  });
});

describe("PATCH /api/mail/batches/[id]/messages/[messageId]", () => {
  const goodBody = {
    subject: "Edited subject",
    bodyHtml: "<p>Edited body</p>",
    bodyText: "Edited body",
    version: 3,
  };

  it("validates same-origin, owner, actor and versioned content", async () => {
    const response = await PATCH(request({ method: "PATCH", body: goodBody }), params());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      state: "scheduled",
      remainingCount: 2,
      version: 4,
    });
    expect(state.lastAction).toBe("patch");
    expect(state.lastBatchId).toBe(BATCH_ID);
    expect(state.lastMessageId).toBe(MESSAGE_ID);
    expect(state.lastInput).toEqual(goodBody);
    expect(state.lastActor).toBe("owner");
    expect(state.lastRateKey).toBe("batch:action:owner");
    expectHardeningHeaders(response);
  });

  it("rejects cross-origin and unauthenticated requests before action", async () => {
    const crossOrigin = await PATCH(
      request({ method: "PATCH", origin: "https://evil.example", body: goodBody }),
      params(),
    );
    expect(crossOrigin.status).toBe(403);
    expect(state.lastAction).toBeNull();
    expect(state.lastRateKey).toBeNull();

    state.authenticated = false;
    const unauthenticated = await PATCH(request({ method: "PATCH", body: goodBody }), params());
    expect(unauthenticated.status).toBe(401);
    expect(state.lastAction).toBeNull();
    expect(state.lastRateKey).toBeNull();
    expectHardeningHeaders(crossOrigin);
    expectHardeningHeaders(unauthenticated);
  });

  it.each([
    ["malformed JSON", { rawBody: '{"subject":' }],
    ["missing version", { body: { subject: "x", bodyHtml: "", bodyText: "" } }],
    ["extra recipient field", { body: { ...goodBody, to: [{ address: "evil@example.com" }] } }],
    ["oversized subject", { body: { ...goodBody, subject: "x".repeat(901) } }],
    ["unknown field", { body: { ...goodBody, timeZone: "UTC" } }],
  ])("rejects %s before the service", async (_name, options) => {
    const response = await PATCH(request({ method: "PATCH", ...options }), params());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.lastAction).toBeNull();
    expectHardeningHeaders(response);
  });

  it("stops streaming an oversized body at the route's byte limit", async () => {
    let cancelled = false;
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        controller.enqueue(new Uint8Array(3 * 1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const oversized = new Request(
      `https://mail.example.com/api/mail/batches/${BATCH_ID}/messages/${MESSAGE_ID}`,
      {
        method: "PATCH",
        headers: {
          accept: "application/json",
          origin: APP_ORIGIN,
          "content-type": "application/json",
        },
        body,
        duplex: "half",
      } as RequestInit,
    );

    const response = await PATCH(oversized, params());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(cancelled).toBe(true);
    expect(reads).toBeLessThanOrEqual(3);
    expect(state.lastAction).toBeNull();
  });

  it("fails closed on rate-limit outage and maps stale-version conflicts safely", async () => {
    state.rateThrows = true;
    const unavailable = await PATCH(request({ method: "PATCH", body: goodBody }), params());
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ ok: false, error: "unavailable" });
    expect(state.lastAction).toBeNull();

    state.rateThrows = false;
    state.rateAllowed = false;
    const limited = await PATCH(request({ method: "PATCH", body: goodBody }), params());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(state.lastAction).toBeNull();

    state.rateAllowed = true;
    state.editResult = { ok: false, error: "conflict", status: 409 };
    const conflict = await PATCH(request({ method: "PATCH", body: goodBody }), params());
    expect(conflict.status).toBe(409);
    const text = await conflict.text();
    expect(text).toBe('{"ok":false,"error":"conflict"}');
    expect(text).not.toContain("Edited body");
    expectHardeningHeaders(unavailable);
    expectHardeningHeaders(limited);
    expectHardeningHeaders(conflict);
  });
});
