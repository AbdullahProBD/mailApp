import { NextResponse } from "next/server";
import { z } from "zod";

import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { createForwardDraft } from "@/server/services/mail-forward.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

function sameOrigin(request: Request): boolean {
  try {
    assertSameOrigin(request.headers);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a forward draft from a synced message.
 *
 * A forward has no recipients yet, so this route takes no request body. The
 * response exposes only the new draft id; quoted text and provider errors are
 * never returned.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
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

  const { id } = await params;
  if (!z.uuid().safeParse(id).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }

  const result = await createForwardDraft(id);
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.status, headers: HEADERS },
    );
  }
  return NextResponse.json(
    { ok: true, draftId: result.draft.id },
    { status: 201, headers: HEADERS },
  );
}
