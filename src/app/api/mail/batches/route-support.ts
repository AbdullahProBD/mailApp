import { NextResponse } from "next/server";
import { z } from "zod";

import { assertSameOrigin } from "@/lib/security/request-context";
import type {
  BatchActionResult,
  BatchMessageContentResult,
  BatchMessageMutationResult,
  BatchMessagesResult,
  BatchRemainderResult,
  EditBatchMessageResult,
} from "@/server/services/mail-send/batch-actions.service";
import { getOwner } from "@/server/services/auth.service";
import { consumeDistributedRateLimit } from "@/server/services/rate-limit.service";

/**
 * Shared boundary for the owner-only batch routes.
 *
 * Every response carries the same hardening headers. Authentication is checked
 * before body parsing, and the origin check runs before both so a cross-site
 * request cannot consume a body or a rate-limit slot.
 */

export const BATCH_RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

export function isSameOriginRequest(request: Request): boolean {
  try {
    assertSameOrigin(request.headers);
    return true;
  } catch {
    return false;
  }
}

export function batchError(error: string, status: number): NextResponse {
  return NextResponse.json({ ok: false, error }, { status, headers: BATCH_RESPONSE_HEADERS });
}

function rateLimited(): NextResponse {
  return NextResponse.json(
    { ok: false, error: "rate-limited" },
    { status: 429, headers: { ...BATCH_RESPONSE_HEADERS, "retry-after": "60" } },
  );
}

export type BatchRouteAuth = { ok: true; ownerId: string } | { ok: false; response: NextResponse };

/** Same-origin, owner authentication, then the action rate limit. */
export async function authorizeBatchRequest(request: Request): Promise<BatchRouteAuth> {
  if (!isSameOriginRequest(request)) {
    return { ok: false, response: batchError("invalid", 403) };
  }
  const authenticated = await getOwner();
  if (!authenticated) {
    return { ok: false, response: batchError("unauthorized", 401) };
  }

  // Batch edits are rare; this only stops a runaway retry loop or a stolen
  // session from hammering the queue. The key is the owner, never an address.
  try {
    const limit = await consumeDistributedRateLimit({
      key: `batch:action:${authenticated.owner.id}`,
      limit: 30,
      windowSeconds: 60,
    });
    if (!limit.allowed) return { ok: false, response: rateLimited() };
  } catch {
    // Fail closed: an unthrottled state change is not an acceptable fallback.
    return { ok: false, response: batchError("unavailable", 503) };
  }

  return { ok: true, ownerId: authenticated.owner.id };
}

/**
 * Reads and parses a JSON body with a hard streaming byte bound; never echoes
 * it. Checking after `request.text()` would still buffer an attacker-controlled
 * body before rejecting it, so this reader stops as soon as the cap is crossed.
 */
export async function readBatchJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false };

  const body = request.body;
  if (body === null) return { ok: false };
  const reader = body.getReader();

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes <= maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false };
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false };
  }

  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** A malformed batch id is a missing batch, never a 400 that distinguishes it. */
export function validBatchId(params: { id: string }): string | null {
  return z.uuid().safeParse(params.id).success ? params.id : null;
}

/** The pause/resume/cancel response: state and counts only. */
export function batchActionResponse(result: BatchActionResult): NextResponse {
  if (!result.ok) return batchError(result.error, result.status);
  return NextResponse.json(
    {
      ok: true,
      state: result.state,
      cancelledCount: result.cancelledCount,
      remainingCount: result.remainingCount,
    },
    { headers: BATCH_RESPONSE_HEADERS },
  );
}

/**
 * One response shape for spacing, shift and send-next. Only timing and counts
 * cross the boundary; the batch's recipient, subject, body and draft ids never
 * do.
 */
export function remainderResponse(result: BatchRemainderResult): NextResponse {
  if (!result.ok) return batchError(result.error, result.status);
  return NextResponse.json(
    {
      ok: true,
      state: result.state,
      intervalSeconds: result.intervalSeconds,
      remainingCount: result.remainingCount,
      nextSendAtUtc: result.nextSendAtUtc.toISOString(),
      lastSendAtUtc: result.lastSendAtUtc.toISOString(),
    },
    { headers: BATCH_RESPONSE_HEADERS },
  );
}

/** The owner-only waiting-message list used by the reorder/remove editor. */
export function batchMessagesResponse(result: BatchMessagesResult): NextResponse {
  if (!result.ok) return batchError(result.error, result.status);
  return NextResponse.json(
    {
      ok: true,
      state: result.state,
      totalCount: result.totalCount,
      intervalSeconds: result.intervalSeconds,
      messages: result.messages.map((message) => ({
        id: message.id,
        position: message.position,
        sendAtUtc: message.sendAtUtc.toISOString(),
        recipient: message.recipient,
        subject: message.subject,
      })),
    },
    { headers: BATCH_RESPONSE_HEADERS },
  );
}

/** Reorder/remove response. Null timing means no message is waiting. */
export function batchMessageMutationResponse(result: BatchMessageMutationResult): NextResponse {
  if (!result.ok) return batchError(result.error, result.status);
  return NextResponse.json(
    {
      ok: true,
      state: result.state,
      intervalSeconds: result.intervalSeconds,
      remainingCount: result.remainingCount,
      nextSendAtUtc: result.nextSendAtUtc?.toISOString() ?? null,
      lastSendAtUtc: result.lastSendAtUtc?.toISOString() ?? null,
      removedCount: result.removedCount,
    },
    { headers: BATCH_RESPONSE_HEADERS },
  );
}

/** Content for the owner-only per-message editor. */
export function batchMessageContentResponse(result: BatchMessageContentResult): NextResponse {
  if (!result.ok) return batchError(result.error, result.status);
  return NextResponse.json(
    {
      ok: true,
      state: result.state,
      totalCount: result.totalCount,
      message: {
        id: result.message.id,
        sendAtUtc: result.message.sendAtUtc.toISOString(),
        recipient: result.message.recipient,
        subject: result.message.subject,
        bodyHtml: result.message.bodyHtml,
        bodyText: result.message.bodyText,
        version: result.message.version,
      },
    },
    { headers: BATCH_RESPONSE_HEADERS },
  );
}

/** One edited message; only the new version and counts cross the boundary. */
export function batchMessageEditResponse(result: EditBatchMessageResult): NextResponse {
  if (!result.ok) return batchError(result.error, result.status);
  return NextResponse.json(
    {
      ok: true,
      state: result.state,
      remainingCount: result.remainingCount,
      version: result.version,
    },
    { headers: BATCH_RESPONSE_HEADERS },
  );
}

/** Creation gets the tightest batch limit because it fans out many rows. */
export const BATCH_CREATE_RATE_LIMIT = { limit: 10, windowSeconds: 60 } as const;

export async function consumeBatchCreateRateLimit(ownerId: string): Promise<NextResponse | null> {
  try {
    const limit = await consumeDistributedRateLimit({
      key: `batch:create:${ownerId}`,
      ...BATCH_CREATE_RATE_LIMIT,
    });
    return limit.allowed ? null : rateLimited();
  } catch {
    return batchError("unavailable", 503);
  }
}
