import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  authorized: true,
  pushFailure: false,
  push: {
    considered: 4,
    created: 2,
    renewed: 1,
    failed: 1,
    skipped: 0,
    durationMs: 5,
  },
}));

vi.mock("@/server/services/cron-auth.service", () => ({
  isCronRequestAuthorized: () => state.authorized,
}));

vi.mock("@/server/services/mail-sync/cron.service", () => ({
  runScheduledMailSync: () =>
    Promise.resolve({
      considered: 3,
      attempted: 2,
      succeeded: 1,
      failed: 1,
      skipped: 1,
      expiredBodies: 2,
      expiredUndos: 1,
      expiredAttachments: 3,
    }),
}));

vi.mock("@/server/services/mail-push/push.service", () => ({
  runPushMaintenance: () =>
    state.pushFailure
      ? Promise.reject(new Error("push maintenance failed"))
      : Promise.resolve(state.push),
}));

import { GET, POST } from "@/app/api/cron/sync/route";

beforeEach(() => {
  state.authorized = true;
  state.pushFailure = false;
});

const request = () =>
  new Request("https://mail.example.com/api/cron/sync", {
    method: "POST",
    headers: { authorization: "Bearer cron-secret-for-unit-tests-0000000000000" },
  });

describe("cron sync route", () => {
  it("reports mail and push counts for both providers", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);

    expect(await response.json()).toEqual({
      ok: true,
      considered: 3,
      attempted: 2,
      succeeded: 1,
      failed: 1,
      skipped: 1,
      expiredBodies: 2,
      expiredUndos: 1,
      expiredAttachments: 3,
      push: {
        considered: 4,
        created: 2,
        renewed: 1,
        failed: 1,
        skipped: 0,
      },
    });
  });

  it("does not fail the sync response when push maintenance fails", async () => {
    state.pushFailure = true;
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, push: null });
  });

  it("rejects an unauthorized caller without a body", async () => {
    state.authorized = false;
    const response = await POST(request());
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
  });
});
