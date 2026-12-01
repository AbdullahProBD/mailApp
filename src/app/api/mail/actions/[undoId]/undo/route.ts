import { NextResponse } from "next/server";
import { z } from "zod";

import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { undoMailAction } from "@/server/services/mail-actions.service";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  scopeAccountId: z.uuid().nullish(),
});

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

/** Reverses one short-lived conversation action. */
export async function POST(request: Request, { params }: { params: Promise<{ undoId: string }> }) {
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

  const { undoId } = await params;
  if (!z.uuid().safeParse(undoId).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }

  const result = await undoMailAction(undoId, {
    scopeAccountId: parsed.data.scopeAccountId ?? null,
  });

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.code, message: result.message },
      { status: result.status, headers: HEADERS },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      threadId: result.threadId,
      navigation: result.navigation,
    },
    { headers: HEADERS },
  );
}
