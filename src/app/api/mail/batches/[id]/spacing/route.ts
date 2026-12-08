import { updateBatchSpacingSchema } from "@/lib/mail/batch";
import {
  authorizeBatchRequest,
  batchError,
  readBatchJson,
  remainderResponse,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { changeDripBatchSpacing } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Body is one bounded integer; anything larger is rejected before parsing. */
const MAX_SPACING_BODY_BYTES = 2 * 1024;

/**
 * Changes the spacing of the not-yet-claimed remainder.
 *
 * Sent, failed, cancelled and already-claimed rows are immutable. The server
 * re-computes every remaining instant; the client never supplies one.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const body = await readBatchJson(request, MAX_SPACING_BODY_BYTES);
  if (!body.ok) return batchError("invalid", 400);

  const parsed = updateBatchSpacingSchema.safeParse(body.value);
  if (!parsed.success) return batchError("invalid", 400);

  const result = await changeDripBatchSpacing(batchId, parsed.data, { actor: auth.ownerId });
  return remainderResponse(result);
}
