import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_BATCH_BODY_BYTES, MIN_BATCH_INTERVAL_SECONDS } from "@/lib/mail/batch";

type MockResult =
  | {
      ok: true;
      batchId: string;
      total: number;
      startAtUtc: Date;
      lastSendAtUtc: Date;
    }
  | { ok: false; error: string; status: number };

interface BatchLike {
  draftId?: unknown;
  version?: unknown;
  intervalSeconds?: unknown;
  recipients?: unknown;
}

interface BatchOptionsLike {
  actor?: unknown;
}

const state = vi.hoisted(() => ({
  authenticated: true,
  rateAllowed: true,
  rateThrows: false,
  result: null as MockResult | null,
  calls: 0,
  lastInput: null as BatchLike | null,
  lastOptions: null as BatchOptionsLike | null,
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/rate-limit.service", () => ({
  consumeDistributedRateLimit: () => {
    if (state.rateThrows) return Promise.reject(new Error("limiter unavailable"));
    return Promise.resolve({
      allowed: state.rateAllowed,
      limit: 10,
      remaining: state.rateAllowed ? 9 : 0,
      resetAt: new Date("2026-03-10T10:01:00Z"),
    });
  },
}));

vi.mock("@/server/services/mail-send/batch.service", () => ({
  createDripBatch: (input: BatchLike, options?: BatchOptionsLike) => {
    state.calls += 1;
    state.lastInput = input;
    state.lastOptions = options ?? null;
    const result = state.result;
    if (!result) throw new Error("Batch route test result was not set");
    return Promise.resolve(result);
  },
}));

import { POST } from "@/app/api/mail/batches/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;
const DRAFT_ID = "8f0a9d9d-7f8f-4e3f-9f7f-4a6a2f6f9c10";
const KEY = "11111111-1111-4111-8111-111111111111";

const BODY = {
  draftId: DRAFT_ID,
  version: 4,
  idempotencyKey: KEY,
  timeZone: "Asia/Karachi",
  localDate: "2026-03-10",
  localTime: "20:00",
  intervalSeconds: 20,
  recipients: [{ address: "ada@example.com", name: "Ada" }],
};

function request(
  body: unknown,
  options: { origin?: string | null; rawBody?: string; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    ...options.headers,
  };
  if (options.origin !== null) headers.origin = options.origin ?? APP_ORIGIN;
  return new Request("https://mail.example.com/api/mail/batches", {
    method: "POST",
    headers,
    body: options.rawBody ?? JSON.stringify(body),
  });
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
  state.result = {
    ok: true,
    batchId: "batch-id",
    total: 30,
    startAtUtc: new Date("2026-03-10T15:00:00.000Z"),
    lastSendAtUtc: new Date("2026-03-10T15:09:40.000Z"),
  };
  state.calls = 0;
  state.lastInput = null;
  state.lastOptions = null;
});

describe("batch creation route", () => {
  it("returns only the batch summary and hardening headers", async () => {
    const response = await POST(request(BODY));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      batchId: "batch-id",
      total: 30,
      startAtUtc: "2026-03-10T15:00:00.000Z",
      lastSendAtUtc: "2026-03-10T15:09:40.000Z",
    });
    expectHardeningHeaders(response);
    expect(state.calls).toBe(1);
    expect(state.lastInput).toMatchObject({
      draftId: DRAFT_ID,
      version: 4,
      intervalSeconds: 20,
      recipients: [{ address: "ada@example.com", name: "Ada" }],
    });
    expect(state.lastOptions).toEqual({ actor: "owner" });
  });

  it("accepts a maximal 500-recipient body and rejects one over the 512 KB bound", async () => {
    const domain = `${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(63)}`;
    const recipients = Array.from({ length: 500 }, (_, index) => ({
      address: `u${String(index).padStart(3, "0")}${"a".repeat(60)}@${domain}`,
      name: "N".repeat(120),
    }));
    // Every field is at its schema maximum; the serialized request must fit.
    const maximal = { ...BODY, recipients };
    const serialized = JSON.stringify(maximal);
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThan(MAX_BATCH_BODY_BYTES);

    const accepted = await POST(request(null, { rawBody: serialized }));
    expect(accepted.status).toBe(200);
    expect(state.calls).toBe(1);

    const oversized = await POST(
      request(null, {
        rawBody: JSON.stringify({ ...maximal, padding: "x".repeat(MAX_BATCH_BODY_BYTES) }),
      }),
    );
    expect(oversized.status).toBe(400);
    expect(state.calls).toBe(1);
  });

  it("rejects a missing session before reading the body", async () => {
    state.authenticated = false;
    const response = await POST(request(BODY));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
    expectHardeningHeaders(response);
    expect(state.calls).toBe(0);
  });

  it("rejects a cross-origin request before authentication", async () => {
    const response = await POST(request(BODY, { origin: "https://evil.example" }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expectHardeningHeaders(response);
    expect(state.calls).toBe(0);
  });

  it("rate limits creation per owner and fails closed when the limiter is down", async () => {
    state.rateAllowed = false;
    const limited = await POST(request(BODY));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ ok: false, error: "rate-limited" });
    expect(limited.headers.get("retry-after")).toBe("60");
    expectHardeningHeaders(limited);
    expect(state.calls).toBe(0);

    state.rateAllowed = true;
    state.rateThrows = true;
    const unavailable = await POST(request(BODY));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ ok: false, error: "unavailable" });
    expectHardeningHeaders(unavailable);
    expect(state.calls).toBe(0);
  });

  it.each([
    ["an interval below the floor", { ...BODY, intervalSeconds: MIN_BATCH_INTERVAL_SECONDS - 1 }],
    ["an interval above the ceiling", { ...BODY, intervalSeconds: 3_601 }],
    ["an unknown field", { ...BODY, extra: true }],
    ["an empty recipient list", { ...BODY, recipients: [] }],
    ["a malformed address", { ...BODY, recipients: [{ address: "nope" }] }],
    ["a malformed uuid", { ...BODY, idempotencyKey: "not-a-uuid" }],
    ["a malformed wall-clock time", { ...BODY, localTime: "8:00 PM" }],
  ])("rejects %s with a stable 400", async (_label, body) => {
    const response = await POST(request(body));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expectHardeningHeaders(response);
    expect(state.calls).toBe(0);
  });

  it("rejects malformed JSON", async () => {
    const response = await POST(request(null, { rawBody: '{"draftId":' }));
    expect(response.status).toBe(400);
    expect(state.calls).toBe(0);
  });

  it("rejects a declared body over the limit without calling the service", async () => {
    const response = await POST(
      request(BODY, {
        headers: { "content-length": String(MAX_BATCH_BODY_BYTES + 1) },
      }),
    );
    expect(response.status).toBe(400);
    expect(state.calls).toBe(0);
  });

  it("rejects an unstamped body over the limit", async () => {
    const response = await POST(
      request(null, {
        rawBody: JSON.stringify({ ...BODY, padding: "x".repeat(MAX_BATCH_BODY_BYTES) }),
      }),
    );
    expect(response.status).toBe(400);
    expect(state.calls).toBe(0);
  });

  it.each([
    ["not-found", 404],
    ["conflict", 409],
    ["recipients-required", 422],
    ["account-unavailable", 409],
    ["cap-exceeded", 422],
    ["invalid", 422],
    ["send-paused", 423],
  ])("maps the stable %s error to %i", async (error, status) => {
    state.result = { ok: false, error, status };
    const response = await POST(request(BODY));

    expect(response.status).toBe(status);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error });
    expectHardeningHeaders(response);
    // No address, subject or body can appear in a failure payload.
    expect(text).not.toContain("ada@example.com");
  });
});
