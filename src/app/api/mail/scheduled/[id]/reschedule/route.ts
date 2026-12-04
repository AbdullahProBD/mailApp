import { NextResponse } from "next/server";
import { z } from "zod";

import { rescheduleScheduledEmailSchema } from "@/lib/mail/schedule";
import { assertSameOrigin } from "@/lib/security/request-context";
import { getOwner } from "@/server/services/auth.service";
import { rescheduleScheduledSend } from "@/server/services/mail-send/scheduled-actions.service";

export const dynamic = "force-dynamic";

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
 * Moves one scheduled send to a new wall-clock time.
 *
 * The body carries only the IANA zone and a `YYYY-MM-DD` / `HH:mm` wall clock;
 * the server resolves the instant and enforces the same future bounds as
 * creation. Only a `scheduled` row may move. The response contains only the
 * new instant.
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

  const parsed = rescheduleScheduledEmailSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 422, headers: HEADERS });
  }

  const result = await rescheduleScheduledSend(id, parsed.data, { actor: authenticated.owner.id });
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.status, headers: HEADERS },
    );
  }

  return NextResponse.json(
    { ok: true, sendAtUtc: result.sendAtUtc.toISOString() },
    { headers: HEADERS },
  );
}
