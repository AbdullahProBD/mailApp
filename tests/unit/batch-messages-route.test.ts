import { beforeEach, describe, expect, it, vi } from "vitest";

type MessagesResult =
  | {
      ok: true;
      state: string;
      totalCount: number;
      intervalSeconds: number;
      messages: {
        id: string;
        position: number;
        sendAtUtc: Date;
        timeZone: string;
        recipient: { address: string; name: string | null } | null;
        subject: string;
      }[];
    }
  | { ok: false; error: string; status: number };

type MutationResult =
  | {
      ok: true;
      state: string;
      intervalSeconds: number;
      remainingCount: number;
      nextSendAtUtc: Date | null;
      lastSendAtUtc: Date | null;
      removedCount: number;
    }
  | { ok: false; error: string; status: number };

interface HoistedState {
  authenticated: boolean;
  rateAllowed: boolean;
  rateThrows: boolean;
  messagesResult: MessagesResult | null;
  mutationResult: MutationResult | null;
  lastAction: string | null;
  lastId: string | null;
  lastActor: string | null;
  lastInput: unknown;
  lastRateKey: string | null;
}

const state = vi.hoisted((): HoistedState => ({
  authenticated: true,
  rateAllowed: true,
  rateThrows: false,
  messagesResult: null,
  mutationResult: null,
  lastAction: null,
  lastId: null,
  lastActor: null,
  lastInput: null,
  lastRateKey: null,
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
  listDripBatchMessages: (id: string) => {
    state.lastAction = "messages";
    state.lastId = id;
    state.lastInput = null;
    return Promise.resolve(state.messagesResult);
  },
  reorderDripBatchMessages: (id: string, input: unknown, options?: { actor?: string }) => {
    state.lastAction = "reorder";
    state.lastId = id;
    state.lastInput = input;
    state.lastActor = options?.actor ?? null;
    return Promise.resolve(state.mutationResult);
  },
  removeDripBatchMessage: (id: string, input: unknown, options?: { actor?: string }) => {
    state.lastAction = "remove";
    state.lastId = id;
    state.lastInput = input;
    state.lastActor = options?.actor ?? null;
    return Promise.resolve(state.mutationResult);
  },
}));

import { GET as messages } from "@/app/api/mail/batches/[id]/messages/route";
import { POST as remove } from "@/app/api/mail/batches/[id]/remove/route";
import { POST as reorder } from "@/app/api/mail/batches/[id]/reorder/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const BATCH_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const MESSAGE_A = "1b0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c11";
const MESSAGE_B = "2b0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c12";

function request(
  path: string,
  options: {
    method?: "GET" | "POST";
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
  const init: RequestInit = { method: options.method ?? "POST", headers };
  const body =
    options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (body !== undefined) init.body = body;
  return new Request(`https://mail.example.com${path}`, init);
}

function params(id = BATCH_ID): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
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

const MESSAGES_SUCCESS: MessagesResult = {
  ok: true,
  state: "scheduled",
  totalCount: 3,
  intervalSeconds: 20,
  messages: [
    {
      id: MESSAGE_A,
      position: 1,
      sendAtUtc: new Date("2026-03-10T15:00:20.000Z"),
      timeZone: "Asia/Karachi",
      recipient: { address: "ada@example.com", name: "Ada" },
      subject: "A private note",
    },
  ],
};

const MUTATION_SUCCESS: MutationResult = {
  ok: true,
  state: "scheduled",
  intervalSeconds: 20,
  remainingCount: 2,
  nextSendAtUtc: new Date("2026-03-10T15:00:00.000Z"),
  lastSendAtUtc: new Date("2026-03-10T15:00:20.000Z"),
  removedCount: 0,
};

beforeEach(() => {
  state.authenticated = true;
  state.rateAllowed = true;
  state.rateThrows = false;
  state.messagesResult = MESSAGES_SUCCESS;
  state.mutationResult = MUTATION_SUCCESS;
  state.lastAction = null;
  state.lastId = null;
  state.lastActor = null;
  state.lastInput = null;
  state.lastRateKey = null;
});

describe("GET /api/mail/batches/[id]/messages", () => {
  it("returns only the waiting metadata with ISO instants", async () => {
    const response = await messages(request(`/api/mail/batches/${BATCH_ID}/messages`), params());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      state: "scheduled",
      totalCount: 3,
      intervalSeconds: 20,
      messages: [
        {
          id: MESSAGE_A,
          position: 1,
          sendAtUtc: "2026-03-10T15:00:20.000Z",
          recipient: { address: "ada@example.com", name: "Ada" },
          subject: "A private note",
        },
      ],
    });
    expect(state.lastAction).toBe("messages");
    expect(state.lastId).toBe(BATCH_ID);
    // A read consumes no action rate-limit slot.
    expect(state.lastRateKey).toBeNull();
    expectHardeningHeaders(response);
  });

  it("requires authentication and a UUID, and maps service failures", async () => {
    state.authenticated = false;
    const unauthenticated = await messages(
      request(`/api/mail/batches/${BATCH_ID}/messages`),
      params(),
    );
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toEqual({ ok: false, error: "unauthorized" });
    expect(state.lastAction).toBeNull();
    expectHardeningHeaders(unauthenticated);

    state.authenticated = true;
    const malformed = await messages(
      request("/api/mail/batches/not-a-uuid/messages"),
      params("not-a-uuid"),
    );
    expect(malformed.status).toBe(404);
    expect(await malformed.json()).toEqual({ ok: false, error: "not-found" });
    expect(state.lastAction).toBeNull();

    state.messagesResult = { ok: false, error: "conflict", status: 409 };
    const conflict = await messages(request(`/api/mail/batches/${BATCH_ID}/messages`), params());
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ ok: false, error: "conflict" });
    expectHardeningHeaders(conflict);

    state.messagesResult = { ok: false, error: "not-found", status: 404 };
    const missing = await messages(request(`/api/mail/batches/${BATCH_ID}/messages`), params());
    expect(missing.status).toBe(404);
    expectHardeningHeaders(missing);
  });
});

describe("POST /api/mail/batches/[id]/reorder", () => {
  it("passes the ordered ids through and returns timing only", async () => {
    const response = await reorder(
      request(`/api/mail/batches/${BATCH_ID}/reorder`, {
        body: { messageIds: [MESSAGE_B, MESSAGE_A] },
      }),
      params(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      state: "scheduled",
      intervalSeconds: 20,
      remainingCount: 2,
      nextSendAtUtc: "2026-03-10T15:00:00.000Z",
      lastSendAtUtc: "2026-03-10T15:00:20.000Z",
      removedCount: 0,
    });
    expect(state.lastAction).toBe("reorder");
    expect(state.lastId).toBe(BATCH_ID);
    expect(state.lastInput).toEqual({ messageIds: [MESSAGE_B, MESSAGE_A] });
    expect(state.lastActor).toBe("owner");
    expect(state.lastRateKey).toBe("batch:action:owner");
    expectHardeningHeaders(response);
  });

  it.each([
    ["a missing body", { rawBody: "" }],
    ["malformed JSON", { rawBody: '{"messageIds":' }],
    ["a non-array list", { body: { messageIds: MESSAGE_A } }],
    ["an empty list", { body: { messageIds: [] } }],
    ["a non-UUID id", { body: { messageIds: ["not-a-uuid"] } }],
    ["an unknown field", { body: { messageIds: [MESSAGE_A], extra: true } }],
    ["invalid UTF-8", { rawBody: String.fromCharCode(0xff) }],
  ])("rejects %s with a stable 400", async (_label, options) => {
    const response = await reorder(
      request(`/api/mail/batches/${BATCH_ID}/reorder`, options),
      params(),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.lastAction).toBeNull();
    expectHardeningHeaders(response);
  });

  it("rejects an oversized body before parsing it", async () => {
    const response = await reorder(
      request(`/api/mail/batches/${BATCH_ID}/reorder`, {
        rawBody: JSON.stringify({ messageIds: [MESSAGE_A], padding: "x".repeat(40_000) }),
      }),
      params(),
    );

    expect(response.status).toBe(400);
    expect(state.lastAction).toBeNull();
  });

  it("maps a stale set to 409 without echoing ids", async () => {
    state.mutationResult = { ok: false, error: "conflict", status: 409 };
    const response = await reorder(
      request(`/api/mail/batches/${BATCH_ID}/reorder`, {
        body: { messageIds: [MESSAGE_A, MESSAGE_B] },
      }),
      params(),
    );

    expect(response.status).toBe(409);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "conflict" });
    expect(text).not.toContain(MESSAGE_A);
    expectHardeningHeaders(response);
  });
});

describe("POST /api/mail/batches/[id]/remove", () => {
  it("defaults the gap choice to close and returns the new timing", async () => {
    state.mutationResult = {
      ok: true,
      state: "scheduled",
      intervalSeconds: 20,
      remainingCount: 1,
      nextSendAtUtc: new Date("2026-03-10T15:00:00.000Z"),
      lastSendAtUtc: new Date("2026-03-10T15:00:00.000Z"),
      removedCount: 1,
    };
    const response = await remove(
      request(`/api/mail/batches/${BATCH_ID}/remove`, { body: { messageId: MESSAGE_A } }),
      params(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      state: "scheduled",
      intervalSeconds: 20,
      remainingCount: 1,
      nextSendAtUtc: "2026-03-10T15:00:00.000Z",
      lastSendAtUtc: "2026-03-10T15:00:00.000Z",
      removedCount: 1,
    });
    expect(state.lastAction).toBe("remove");
    expect(state.lastInput).toEqual({ messageId: MESSAGE_A, gap: "close" });
    expect(state.lastActor).toBe("owner");
    expect(state.lastRateKey).toBe("batch:action:owner");
    expectHardeningHeaders(response);
  });

  it("passes an explicit keep gap and a null timing for the last message", async () => {
    state.mutationResult = {
      ok: true,
      state: "completed",
      intervalSeconds: 20,
      remainingCount: 0,
      nextSendAtUtc: null,
      lastSendAtUtc: null,
      removedCount: 1,
    };
    const response = await remove(
      request(`/api/mail/batches/${BATCH_ID}/remove`, {
        body: { messageId: MESSAGE_A, gap: "keep" },
      }),
      params(),
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload.nextSendAtUtc).toBeNull();
    expect(payload.lastSendAtUtc).toBeNull();
    expect(state.lastInput).toEqual({ messageId: MESSAGE_A, gap: "keep" });
  });

  it.each([
    ["a missing body", { rawBody: "" }],
    ["a non-UUID id", { body: { messageId: "not-a-uuid" } }],
    ["an unknown gap", { body: { messageId: MESSAGE_A, gap: "sometimes" } }],
    ["an unknown field", { body: { messageId: MESSAGE_A, extra: true } }],
  ])("rejects %s with a stable 400", async (_label, options) => {
    const response = await remove(
      request(`/api/mail/batches/${BATCH_ID}/remove`, options),
      params(),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.lastAction).toBeNull();
    expectHardeningHeaders(response);
  });

  it("rejects an oversized body before parsing it", async () => {
    const response = await remove(
      request(`/api/mail/batches/${BATCH_ID}/remove`, {
        rawBody: JSON.stringify({ messageId: MESSAGE_A, padding: "x".repeat(3_000) }),
      }),
      params(),
    );

    expect(response.status).toBe(400);
    expect(state.lastAction).toBeNull();
  });
});

describe("batch message route guard", () => {
  const routes = [
    { name: "reorder", handler: reorder, body: { messageIds: [MESSAGE_A] } },
    { name: "remove", handler: remove, body: { messageId: MESSAGE_A } },
  ] as const;

  for (const route of routes) {
    it(`${route.name}: rejects cross-origin, missing auth and a malformed id before acting`, async () => {
      const path = `/api/mail/batches/${BATCH_ID}/${route.name}`;

      const crossOrigin = await route.handler(
        request(path, { origin: "https://evil.example", body: route.body }),
        params(),
      );
      expect(crossOrigin.status).toBe(403);
      expect(await crossOrigin.json()).toEqual({ ok: false, error: "invalid" });
      expect(state.lastAction).toBeNull();
      expect(state.lastRateKey).toBeNull();
      expectHardeningHeaders(crossOrigin);

      state.authenticated = false;
      const unauthenticated = await route.handler(request(path, { body: route.body }), params());
      expect(unauthenticated.status).toBe(401);
      expect(await unauthenticated.json()).toEqual({ ok: false, error: "unauthorized" });
      expect(state.lastAction).toBeNull();
      expect(state.lastRateKey).toBeNull();
      expectHardeningHeaders(unauthenticated);

      state.authenticated = true;
      const malformed = await route.handler(
        request(`/api/mail/batches/not-a-uuid/${route.name}`, { body: route.body }),
        params("not-a-uuid"),
      );
      expect(malformed.status).toBe(404);
      expect(await malformed.json()).toEqual({ ok: false, error: "not-found" });
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(malformed);
    });

    it(`${route.name}: rate limits per owner and fails closed when the limiter is down`, async () => {
      const path = `/api/mail/batches/${BATCH_ID}/${route.name}`;

      state.rateAllowed = false;
      const limited = await route.handler(request(path, { body: route.body }), params());
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ ok: false, error: "rate-limited" });
      expect(limited.headers.get("retry-after")).toBe("60");
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(limited);

      state.rateAllowed = true;
      state.rateThrows = true;
      const unavailable = await route.handler(request(path, { body: route.body }), params());
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ ok: false, error: "unavailable" });
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(unavailable);
    });

    it(`${route.name}: maps 422, 404 and 409 without echoing content`, async () => {
      const path = `/api/mail/batches/${BATCH_ID}/${route.name}`;

      state.mutationResult = { ok: false, error: "invalid", status: 422 };
      const invalid = await route.handler(request(path, { body: route.body }), params());
      expect(invalid.status).toBe(422);
      expect(await invalid.json()).toEqual({ ok: false, error: "invalid" });

      state.mutationResult = { ok: false, error: "not-found", status: 404 };
      const missing = await route.handler(request(path, { body: route.body }), params());
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ ok: false, error: "not-found" });

      state.mutationResult = { ok: false, error: "conflict", status: 409 };
      const conflict = await route.handler(request(path, { body: route.body }), params());
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ ok: false, error: "conflict" });

      expectHardeningHeaders(invalid);
      expectHardeningHeaders(missing);
      expectHardeningHeaders(conflict);
    });
  }
});
