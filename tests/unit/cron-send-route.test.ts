import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  failure: false,
  summary: {
    paused: false,
    considered: 3,
    attempted: 2,
    sent: 1,
    retried: 1,
    deferred: 0,
    failed: 0,
    skipped: 1,
    held: 0,
    durationMs: 12,
    autoPauseReason: null as string | null,
  },
}));

vi.mock("@/server/services/mail-send/scheduled-send.service", () => ({
  runScheduledSendTick: () =>
    state.failure ? Promise.reject(new Error("queue exploded")) : Promise.resolve(state.summary),
}));

import { GET, POST } from "@/app/api/cron/send/route";

beforeEach(() => {
  state.failure = false;
  state.summary = {
    paused: false,
    considered: 3,
    attempted: 2,
    sent: 1,
    retried: 1,
    deferred: 0,
    failed: 0,
    skipped: 1,
    held: 0,
    durationMs: 12,
    autoPauseReason: null as string | null,
  };
});

const SECRET = process.env.CRON_SECRET ?? "";

function request(method: "GET" | "POST", authorization?: string): Request {
  return new Request("https://mail.example.com/api/cron/send", {
    method,
    ...(authorization ? { headers: { authorization } } : {}),
  });
}

describe("cron send route", () => {
  it("runs the dispatcher for both methods with the exact bearer secret", async () => {
    for (const method of ["POST", "GET"] as const) {
      const response = await (method === "POST" ? POST : GET)(request(method, `Bearer ${SECRET}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ ok: true, ...state.summary });
    }
  });

  it("returns a paused summary from the dispatcher", async () => {
    state.summary = {
      paused: true,
      considered: 0,
      attempted: 0,
      sent: 0,
      retried: 0,
      deferred: 0,
      failed: 0,
      skipped: 0,
      held: 0,
      durationMs: 4,
      autoPauseReason: "repeated-failures",
    };
    const response = await POST(request("POST", `Bearer ${SECRET}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ...state.summary });
  });

  it("rejects a missing, malformed or wrong secret without a body", async () => {
    for (const authorization of [undefined, SECRET, "Bearer wrong-secret", "Bearer "]) {
      const response = await POST(request("POST", authorization));
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("");
    }
  });

  it("rejects a browser-initiated request even with the right secret", async () => {
    const response = await POST(
      new Request("https://mail.example.com/api/cron/send", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}`, "sec-fetch-site": "same-origin" },
      }),
    );
    expect(response.status).toBe(401);
  });

  it("returns no details when the dispatcher throws", async () => {
    state.failure = true;
    const response = await POST(request("POST", `Bearer ${SECRET}`));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
  });
});
