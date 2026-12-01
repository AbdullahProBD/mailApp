import { NextResponse } from "next/server";
import { z } from "zod";

import { createDraftSchema } from "@/lib/mail/compose";
import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { createDraft, listDrafts } from "@/server/repositories/drafts.repository";

export const dynamic = "force-dynamic";

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function sameOrigin(request: Request): boolean {
  try {
    assertSameOrigin(request.headers);
    return true;
  } catch {
    return false;
  }
}

async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > 1_000_000) return null;
  const text = await request.text();
  if (text.length > 1_000_000) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Owner-only list of locally authored drafts. */
export async function GET(request: Request) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }
  const url = new URL(request.url);
  const accountId = url.searchParams.get("accountId") ?? undefined;
  if (accountId && !z.uuid().safeParse(accountId).success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }
  const drafts = await listDrafts(accountId ? { accountId } : {});
  return NextResponse.json({ ok: true, drafts }, { headers: HEADERS });
}

/** Creates an empty draft for the composer. */
export async function POST(request: Request) {
  if (!sameOrigin(request)) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 403, headers: HEADERS });
  }
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }
  const parsed = createDraftSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }
  const result = await createDraft(parsed.data);
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.error === "account-not-found" ? 404 : 422, headers: HEADERS },
    );
  }
  return NextResponse.json({ ok: true, draft: result.draft }, { status: 201, headers: HEADERS });
}
