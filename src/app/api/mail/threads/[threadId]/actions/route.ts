import { NextResponse } from "next/server";
import { z } from "zod";

import { MAIL_ACTION_KINDS } from "@/lib/mail/sync";
import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { applyMailAction } from "@/server/services/mail-actions.service";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  action: z.enum(MAIL_ACTION_KINDS),
  folderId: z.uuid().nullish(),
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

/** Owner-only read/star/archive/trash/spam/move for one conversation. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ threadId: string }> },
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

  const { threadId } = await params;
  if (!z.uuid().safeParse(threadId).success) {
    return NextResponse.json({ ok: false, error: "not-found" }, { status: 404, headers: HEADERS });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }

  const result = await applyMailAction(threadId, {
    kind: parsed.data.action,
    ...(parsed.data.folderId ? { folderId: parsed.data.folderId } : {}),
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
      undoId: result.undoId,
      navigation: result.navigation,
    },
    { headers: HEADERS },
  );
}
