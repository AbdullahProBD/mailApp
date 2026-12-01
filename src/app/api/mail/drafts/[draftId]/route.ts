import { NextResponse } from "next/server";
import { z } from "zod";

import { draftFieldsSchema } from "@/lib/mail/compose";
import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { deleteDraft, getDraft, updateDraft } from "@/server/repositories/drafts.repository";

export const dynamic = "force-dynamic";

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

const updateSchema = draftFieldsSchema.extend({ version: z.int().min(1) });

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

/** Owner-only draft read used when reopening a composer window. */
export async function GET(_request: Request, { params }: { params: Promise<{ draftId: string }> }) {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }
  const { draftId } = await params;
  if (!z.uuid().safeParse(draftId).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }
  const draft = await getDraft(draftId);
  if (!draft) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }
  return NextResponse.json({ ok: true, draft }, { headers: HEADERS });
}

/** Optimistic autosave; a stale version returns the current draft with 409. */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ draftId: string }> },
) {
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
  const { draftId } = await params;
  if (!z.uuid().safeParse(draftId).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }
  const parsed = updateSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }
  const result = await updateDraft(draftId, parsed.data);
  if (!result.ok) {
    if (result.error === "conflict") {
      return NextResponse.json(
        { ok: false, error: "conflict", draft: result.current ?? null },
        { status: 409, headers: HEADERS },
      );
    }
    return NextResponse.json(
      { ok: false, error: result.error },
      {
        status: result.error === "not-found" ? 404 : 422,
        headers: HEADERS,
      },
    );
  }
  return NextResponse.json({ ok: true, draft: result.draft }, { headers: HEADERS });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ draftId: string }> },
) {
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
  const { draftId } = await params;
  if (!z.uuid().safeParse(draftId).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }
  const deleted = await deleteDraft(draftId);
  if (!deleted) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }
  return new NextResponse(null, { status: 204, headers: HEADERS });
}
