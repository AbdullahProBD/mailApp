import { NextResponse } from "next/server";

import {
  BATCH_RESPONSE_HEADERS,
  batchError,
  consumeBatchCreateRateLimit,
  isSameOriginRequest,
  readBatchJson,
} from "@/app/api/mail/batches/route-support";
import { MAX_BATCH_BODY_BYTES, createDripBatchSchema } from "@/lib/mail/batch";
import { listScheduleBatchSummaries } from "@/server/repositories/schedule-batches.repository";
import { getOwner } from "@/server/services/auth.service";
import { createDripBatch } from "@/server/services/mail-send/batch.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Owner-only batch progress list, newest first and capped at 100.
 *
 * Each row carries the account label, state, timing, spacing and queue counts.
 * Recipient addresses, subjects, bodies, draft ids and provider data never
 * appear here.
 */
export async function GET() {
  const authenticated = await getOwner();
  if (!authenticated) return batchError("unauthorized", 401);

  const items = await listScheduleBatchSummaries();
  return NextResponse.json({ ok: true, items }, { headers: BATCH_RESPONSE_HEADERS });
}

/**
 * Creates a drip batch from one saved draft and an ordered recipient list.
 *
 * The response deliberately carries only the batch id, count and first/last
 * instants. Recipient addresses, subjects and bodies never appear here.
 */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) return batchError("invalid", 403);

  const authenticated = await getOwner();
  if (!authenticated) return batchError("unauthorized", 401);

  // Creation fans out up to 500 drafts and queue rows, so it is limited before
  // the body is read. A rate-limited request creates nothing.
  const rateLimited = await consumeBatchCreateRateLimit(authenticated.owner.id);
  if (rateLimited) return rateLimited;

  const body = await readBatchJson(request, MAX_BATCH_BODY_BYTES);
  if (!body.ok) return batchError("invalid", 400);

  const parsed = createDripBatchSchema.safeParse(body.value);
  if (!parsed.success) return batchError("invalid", 400);

  const result = await createDripBatch(parsed.data, { actor: authenticated.owner.id });
  if (!result.ok) return batchError(result.error, result.status);

  return NextResponse.json(
    {
      ok: true,
      batchId: result.batchId,
      total: result.total,
      startAtUtc: result.startAtUtc.toISOString(),
      lastSendAtUtc: result.lastSendAtUtc.toISOString(),
    },
    { headers: BATCH_RESPONSE_HEADERS },
  );
}
