import { NextResponse } from "next/server";

import { MAX_BATCH_BODY_BYTES, createDripBatchSchema } from "@/lib/mail/batch";
import { assertSameOrigin } from "@/lib/security/request-context";
import { listScheduleBatchSummaries } from "@/server/repositories/schedule-batches.repository";
import { getOwner } from "@/server/services/auth.service";
import { createDripBatch } from "@/server/services/mail-send/batch.service";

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

async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BATCH_BODY_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_BATCH_BODY_BYTES) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Owner-only batch progress list, newest first and capped at 100.
 *
 * Each row carries the account label, state, timing, spacing and queue counts.
 * Recipient addresses, subjects, bodies, draft ids and provider data never
 * appear here.
 */
export async function GET() {
  const authenticated = await getOwner();
  if (!authenticated) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: HEADERS },
    );
  }

  const items = await listScheduleBatchSummaries();
  return NextResponse.json({ ok: true, items }, { headers: HEADERS });
}

/**
 * Creates a drip batch from one saved draft and an ordered recipient list.
 *
 * The response deliberately carries only the batch id, count and first/last
 * instants. Recipient addresses, subjects and bodies never appear here.
 */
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

  const parsed = createDripBatchSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: "invalid" }, { status: 400, headers: HEADERS });
  }

  const result = await createDripBatch(parsed.data, { actor: authenticated.owner.id });
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.status, headers: HEADERS },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      batchId: result.batchId,
      total: result.total,
      startAtUtc: result.startAtUtc.toISOString(),
      lastSendAtUtc: result.lastSendAtUtc.toISOString(),
    },
    { headers: HEADERS },
  );
}
