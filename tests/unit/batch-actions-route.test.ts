import { beforeEach, describe, expect, it, vi } from "vitest";

type ActionResult =
  | {
      ok: true;
      state: string;
      cancelledCount: number;
      remainingCount: number;
    }
  | { ok: false; error: string; status: number };

const state = vi.hoisted(() => ({
  authenticated: true,
  rateAllowed: true,
  items: [] as unknown[],
  result: null as ActionResult | null,
  lastAction: null as string | null,
  lastId: null as string | null,
  lastActor: null as string | null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/rate-limit.service", () => ({
  consumeDistributedRateLimit: () =>
    Promise.resolve({
      allowed: state.rateAllowed,
      limit: 30,
      remaining: state.rateAllowed ? 29 : 0,
      resetAt: new Date("2026-03-10T10:01:00Z"),
    }),
}));

vi.mock("@/server/repositories/schedule-batches.repository", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listScheduleBatchSummaries: () => Promise.resolve(state.items),
  };
});

vi.mock("@/server/services/mail-send/batch-actions.service", () => ({
  pauseDripBatch: (id: string, options?: { actor?: string }) => {
    state.lastAction = "pause";
    state.lastId = id;
    state.lastActor = options?.actor ?? null;
    if (!state.result) throw new Error("Batch action result was not set");
    return Promise.resolve(state.result);
  },
  resumeDripBatch: (id: string, options?: { actor?: string }) => {
    state.lastAction = "resume";
    state.lastId = id;
    state.lastActor = options?.actor ?? null;
    if (!state.result) throw new Error("Batch action result was not set");
    return Promise.resolve(state.result);
  },
  cancelDripBatchRemaining: (id: string, options?: { actor?: string }) => {
    state.lastAction = "cancel";
    state.lastId = id;
    state.lastActor = options?.actor ?? null;
    if (!state.result) throw new Error("Batch action result was not set");
    return Promise.resolve(state.result);
  },
}));

import { GET } from "@/app/api/mail/batches/route";
import { POST as cancel } from "@/app/api/mail/batches/[id]/cancel/route";
import { POST as pause } from "@/app/api/mail/batches/[id]/pause/route";
import { POST as resume } from "@/app/api/mail/batches/[id]/resume/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const BATCH_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";

const ITEM = {
  id: BATCH_ID,
  state: "scheduled",
  accountName: "Batch owner",
  accountColor: "#16a34a",
  startAtUtc: "2026-03-10T15:00:00.000Z",
  intervalSeconds: 20,
  totalCount: 30,
  sentCount: 12,
  failedCount: 1,
  cancelledCount: 0,
  remainingCount: 17,
  nextSendAtUtc: "2026-03-10T15:04:00.000Z",
};

function post(
  path: string,
  options: { origin?: string | null; method?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method: options.method ?? "POST", headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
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

beforeEach(() => {
  state.authenticated = true;
  state.rateAllowed = true;
  state.items = [ITEM];
  state.result = { ok: true, state: "paused", cancelledCount: 0, remainingCount: 17 };
  state.lastAction = null;
  state.lastId = null;
  state.lastActor = null;
});

describe("GET /api/mail/batches", () => {
  it("returns owner-scoped progress rows with hardening headers", async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, items: [ITEM] });
    expectHardeningHeaders(response);
  });

  it("rejects a missing owner session before reading the list", async () => {
    state.authenticated = false;
    const response = await GET();

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    expectHardeningHeaders(response);
  });
});

describe("POST /api/mail/batches/[id] actions", () => {
  const routes = [
    { name: "pause", handler: pause, expectedState: "paused", action: "pause" },
    { name: "resume", handler: resume, expectedState: "scheduled", action: "resume" },
    { name: "cancel", handler: cancel, expectedState: "cancelled", action: "cancel" },
  ] as const;

  for (const route of routes) {
    it(`${route.name}: rejects cross-origin, missing auth and a malformed id`, async () => {
      const crossOrigin = await route.handler(
        post(`/api/mail/batches/${BATCH_ID}/${route.name}`, { origin: "https://evil.example" }),
        params(),
      );
      expect(crossOrigin.status).toBe(403);
      expect(await crossOrigin.json()).toEqual({ ok: false, error: "invalid" });
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(crossOrigin);

      state.authenticated = false;
      const unauthenticated = await route.handler(
        post(`/api/mail/batches/${BATCH_ID}/${route.name}`),
        params(),
      );
      expect(unauthenticated.status).toBe(401);
      expect(await unauthenticated.json()).toEqual({ ok: false, error: "unauthorized" });
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(unauthenticated);

      state.authenticated = true;
      const malformed = await route.handler(
        post(`/api/mail/batches/not-a-uuid/${route.name}`),
        params("not-a-uuid"),
      );
      expect(malformed.status).toBe(404);
      expect(await malformed.json()).toEqual({ ok: false, error: "not-found" });
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(malformed);
    });

    it(`${route.name}: threads the actor and returns safe counts`, async () => {
      state.result = {
        ok: true,
        state: route.expectedState,
        cancelledCount: route.action === "cancel" ? 4 : 0,
        remainingCount: route.action === "cancel" ? 0 : 17,
      };

      const response = await route.handler(
        post(`/api/mail/batches/${BATCH_ID}/${route.name}`, { body: { ignored: true } }),
        params(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        state: route.expectedState,
        cancelledCount: route.action === "cancel" ? 4 : 0,
        remainingCount: route.action === "cancel" ? 0 : 17,
      });
      expect(state.lastAction).toBe(route.action);
      expect(state.lastId).toBe(BATCH_ID);
      expect(state.lastActor).toBe("owner");
      expectHardeningHeaders(response);
    });

    it(`${route.name}: is rate limited per owner before the action runs`, async () => {
      state.rateAllowed = false;
      const response = await route.handler(
        post(`/api/mail/batches/${BATCH_ID}/${route.name}`),
        params(),
      );

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ ok: false, error: "rate-limited" });
      expect(response.headers.get("retry-after")).toBe("60");
      expect(state.lastAction).toBeNull();
      expectHardeningHeaders(response);
    });

    it(`${route.name}: maps conflict and not-found without echoing content`, async () => {
      state.result = { ok: false, error: "conflict", status: 409 };
      const conflict = await route.handler(
        post(`/api/mail/batches/${BATCH_ID}/${route.name}`),
        params(),
      );
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ ok: false, error: "conflict" });

      state.result = { ok: false, error: "not-found", status: 404 };
      const missing = await route.handler(
        post(`/api/mail/batches/${BATCH_ID}/${route.name}`),
        params(),
      );
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ ok: false, error: "not-found" });
      expectHardeningHeaders(conflict);
      expectHardeningHeaders(missing);
    });
  }
});
