import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  authenticated: true,
  query: null as string | null,
  contacts: [] as { address: string; name: string | null }[],
}));

vi.mock("@/server/services/auth.service", () => ({
  getOwner: () =>
    Promise.resolve(
      state.authenticated ? { owner: { id: "owner" }, session: { id: "session" } } : null,
    ),
}));

vi.mock("@/server/services/contacts.service", () => ({
  getContactSuggestions: (query: string) => {
    state.query = query;
    return Promise.resolve(state.contacts);
  },
}));

import { GET } from "@/app/api/mail/contacts/route";

const APP_ORIGIN = new URL(process.env.APP_URL ?? "https://mail.example.com").origin;

function request(query = ""): Request {
  return new Request(`${APP_ORIGIN}/api/mail/contacts${query}`);
}

beforeEach(() => {
  state.authenticated = true;
  state.query = null;
  state.contacts = [{ address: "ada@example.com", name: "Ada Lovelace" }];
});

describe("contacts route", () => {
  it("returns only address and name for the owner", async () => {
    const response = await GET(request("?q=ada"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      contacts: [{ address: "ada@example.com", name: "Ada Lovelace" }],
    });
    expect(state.query).toBe("ada");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("requires the owner", async () => {
    state.authenticated = false;
    const response = await GET(request("?q=ada"));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it("rejects an oversized query without calling the service", async () => {
    const response = await GET(request(`?q=${"a".repeat(121)}`));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid" });
    expect(state.query).toBeNull();
  });

  it("treats a missing query as an empty search", async () => {
    state.contacts = [];
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, contacts: [] });
    expect(state.query).toBe("");
  });
});
