import { NextResponse } from "next/server";
import { z } from "zod";

import { sendDraftSchema } from "@/lib/mail/send";
import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { sendDraft } from "@/server/services/mail-send/send.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

const MAX_BODY_BYTES = 4_096;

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
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Sends one saved draft. The request carries a client-generated idempotency
 * key; the draft is deleted only after the provider accepted the message, and
 * an unknown provider outcome is never resent automatically.
 */
export async function POST(request: Request, { params }: { params: Promise<{ draftId: string }> }) {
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

  const parsed = sendDraftSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }

  const result = await sendDraft(draftId, parsed.data);
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.status, headers: HEADERS },
    );
  }
  return NextResponse.json(
    {
      ok: true,
      messageId: result.messageId,
      ...(result.draftRetained ? { draftRetained: true } : {}),
    },
    { headers: HEADERS },
  );
}
