import { beforeEach, describe, expect, it, vi } from "vitest";

type RemainderResult =
  | {
      ok: true;
      state: string;
      intervalSeconds: number;
      remainingCount: number;
      nextSendAtUtc: Date;
      lastSendAtUtc: Date;
    }
  | { ok: false; error: string; status: number };

interface HoistedState {
  authenticated: boolean;
  rateAllowed: boolean;
  rateThrows: boolean;
  result: RemainderResult | null;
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
  result: null,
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
  changeDripBatchSpacing: (id: string, input: unknown, options?: { actor?: string }) => {
    state.lastAction = "spacing";
    state.lastId = id;
    state.lastInput = input;
    state.lastActor = options?.actor ?? null;
    return Promise.resolve(state.result);
  },
  shiftDripBatchRemainder: (id: string, input: unknown, options?: { actor?: string }) => {
    state.lastAction = "shift";
    state.lastId = id;
    state.lastInput = input;
    state.lastActor = options?.actor ?? null;
    return Promise.resolve(state.result);
  },
  sendNextDripBatchMessage: (id: string, options?: { actor?: string }) => {
    state.lastAction = "send-next";
    state.lastId = id;
    state.lastInput = null;
    state.lastActor = options?.actor ?? null;
    return Promise.resolve(state.result);
  },
}));

import { POST as sendNext } from "@/app/api/mail/batches/[id]/send-next/route";
import { POST as shift } from "@/app/api/mail/batches/[id]/shift/route";
import { POST as spacing } from "@/app/api/mail/batches/[id]/spacing/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const BATCH_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";

function post(
  path: string,
  options: { origin?: string | null; rawBody?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  if (options.body !== undefined || options.rawBody !== undefined) {
    headers["content-type"] = "application/json";
  }
  const init: RequestInit = { method: "POST", headers };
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

const SUCCESS = {
  ok: true,
  state: "scheduled",
  intervalSeconds: 45,
  remainingCount: 12,
  nextSendAtUtc: new Date("2026-03-11T04:00:00.000Z"),
  lastSendAtUtc: new Date("2026-03-11T04:08:15.000Z"),
} satisfies RemainderResult;

beforeEach(() => {
  state.authenticated = true;
  state.rateAllowed = true;
  state.rateThrows = false;
  state.result = SUCCESS;
  state.lastAction = null;
  state.lastId = null;
  state.lastActor = null;
  state.lastInput = null;
  state.lastRateKey = null;
});

describe("POST /api/mail/batches/[id]/spacing", () => {
  it("validates the body, threads the actor and returns timing only", async () => {
    const response = await spacing(
      post(`/api/mail/batches/${BATCH_ID}/spacing`, { body: { intervalSeconds: 45 } }),
      params(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      state: "scheduled",
      intervalSeconds: 45,
      remainingCount: 12,
      nextSendAtUtc: "2026-03-11T04:00:00.000Z",
      lastSendAtUtc: "2026-03-11T04:08:15.000Z",
    });
    expect(state.lastAction).toBe("spacing");
    expect(state.lastId).toBe(BATCH_ID);
    expect(state.lastInput).toEqual({ intervalSeconds: 45 });
    expect(state.lastActor).toBe("owner");
    expect(state.lastRateKey).toBe("batch:action:owner");
    expectHardeningHeaders(response);
  });

  it.each([
    ["a missing body", { rawBody: "" }],
    ["malformed JSON", { rawBody: '{"intervalSeconds":' }],
    ["a non-object body", { body: [45] }],
    ["a below-floor interval", { body: { intervalSeconds: 4 } }],
    ["an above-ceiling interval", { body: { intervalSeconds: 3_601 } }],
    ["a fractional interval", { body: { intervalSeconds: 20.5 } }],
    ["an unknown field", { body: { intervalSeconds: 45, extra: true } }],
  ])("rejects %s with a stable 400", async (_label, options) => {
    const response = await spacing(
      post(`/api/mail/batches/${BATCH_ID}/spacing`, options),
      params(),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.lastAction).toBeNull();
    expectHardeningHeaders(response);
  });

  it("rejects an oversized body before parsing it", async () => {
    const response = await spacing(
      post(`/api/mail/batches/${BATCH_ID}/spacing`, {
        rawBody: JSON.stringify({ intervalSeconds: 45, padding: "x".repeat(3_000) }),
      }),
      params(),
    );

    expect(response.status).toBe(400);
    expect(state.lastAction).toBeNull();
  });
});

describe("POST /api/mail/batches/[id]/shift", () => {
  it("passes the strict wall-clock body through and returns timing only", async () => {
    const body = { timeZone: "Asia/Karachi", localDate: "2026-03-11", localTime: "09:00" };
    const response = await shift(post(`/api/mail/batches/${BATCH_ID}/shift`, { body }), params());

    expect(response.status).toBe(200);
    expect(state.lastAction).toBe("shift");
    expect(state.lastInput).toEqual(body);
    expect(state.lastActor).toBe("owner");
    expectHardeningHeaders(response);
  });

  it.each([
    ["a loose time", { timeZone: "Asia/Karachi", localDate: "2026-03-11", localTime: "9:00" }],
    [
      "an extra field",
      { timeZone: "Asia/Karachi", localDate: "2026-03-11", localTime: "09:00", x: 1 },
    ],
  ])("rejects %s at the boundary", async (_label, body) => {
    const response = await shift(post(`/api/mail/batches/${BATCH_ID}/shift`, { body }), params());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.lastAction).toBeNull();
  });

  it.each([
    ["an unknown zone", { timeZone: "Mars/Olympus", localDate: "2026-03-11", localTime: "09:00" }],
    [
      "an impossible date",
      { timeZone: "Asia/Karachi", localDate: "2026-02-30", localTime: "09:00" },
    ],
  ])("forwards %s to the service, which owns semantic resolution", async (_label, body) => {
    const response = await shift(post(`/api/mail/batches/${BATCH_ID}/shift`, { body }), params());

    expect(response.status).toBe(200);
    expect(state.lastAction).toBe("shift");
    expect(state.lastInput).toEqual(body);
  });

  it("maps a bounds failure from the service to 422 without echoing input", async () => {
    state.result = { ok: false, error: "invalid", status: 422 };
    const response = await shift(
      post(`/api/mail/batches/${BATCH_ID}/shift`, {
        body: { timeZone: "Asia/Karachi", localDate: "2026-03-10", localTime: "16:00" },
      }),
      params(),
    );

    expect(response.status).toBe(422);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "invalid" });
    expect(text).not.toContain("Asia/Karachi");
    expectHardeningHeaders(response);
  });
});

describe("POST /api/mail/batches/[id]/send-next", () => {
  it("queues the head without reading a body", async () => {
    const response = await sendNext(
      post(`/api/mail/batches/${BATCH_ID}/send-next`, { rawBody: "ignored" }),
      params(),
    );

    expect(response.status).toBe(200);
    expect(state.lastAction).toBe("send-next");
    expect(state.lastId).toBe(BATCH_ID);
    expect(state.lastActor).toBe("owner");
    expectHardeningHeaders(response);
  });
});

describe("batch remainder route guard", () => {
  const routes = [
    { name: "spacing", handler: spacing, body: { intervalSeconds: 45 } },
    {
      name: "shift",
      handler: shift,
      body: { timeZone: "Asia/Karachi", localDate: "2026-03-11", localTime: "09:00" },
    },
    { name: "send-next", handler: sendNext, body: undefined },
  ] as const;

  for (const route of routes) {
    it(`${route.name}: rejects cross-origin, missing auth and a malformed id before acting`, async () => {
      const path = `/api/mail/batches/${BATCH_ID}/${route.name}`;

      const crossOrigin = await route.handler(
        post(path, { origin: "https://evil.example", body: route.body }),
        params(),
      );
      expect(crossOrigin.status).toBe(403);
      expect(await crossOrigin.json()).toEqual({ ok: false, error: "invalid" });
      expect(state.lastAction).toBeNull();
      expect(state.lastRateKey).toBeNull();
      expectHardeningHeaders(crossOrigin);

      state.authenticated = false;
      const unauthenticated = await route.handler(post(path, { body: route.body }), params());
      expect(unauthenticated.status).toBe(401);
      expect(await unauthenticated.json()).toEqual({ ok: false, error: "unauthorized" });
      expect(state.lastAction).toBeNull();
      expect(state.lastRateKey).toBeNull();
      expectHardeningHeaders(unauthenticated);

      state.authenticated = true;
      const malformed = await route.handler(
        post(`/api/mail/batches/not-a-uuid/${route.name}`, { body: route.body }),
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
      const limited = await route.handler(post(path, { body: route.body }), params());
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ ok: false, error: "rate-limited" });
      expect(limited.headers.get("retry-after")).toBe("60");
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(limited);

      state.rateAllowed = true;
      state.rateThrows = true;
      const unavailable = await route.handler(post(path, { body: route.body }), params());
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ ok: false, error: "unavailable" });
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(unavailable);
    });

    it(`${route.name}: maps not-found and conflict without echoing content`, async () => {
      const path = `/api/mail/batches/${BATCH_ID}/${route.name}`;

      state.result = { ok: false, error: "not-found", status: 404 };
      const missing = await route.handler(post(path, { body: route.body }), params());
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ ok: false, error: "not-found" });

      state.result = { ok: false, error: "conflict", status: 409 };
      const conflict = await route.handler(post(path, { body: route.body }), params());
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ ok: false, error: "conflict" });

      expectHardeningHeaders(missing);
      expectHardeningHeaders(conflict);
    });
  }
});
