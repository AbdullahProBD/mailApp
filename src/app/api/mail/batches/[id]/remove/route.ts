import {
  authorizeBatchRequest,
  batchError,
  batchMessageMutationResponse,
  readBatchJson,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { removeBatchMessageSchema } from "@/lib/mail/batch";
import { removeDripBatchMessage } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The body is one UUID plus the gap choice; anything larger is not valid. */
const MAX_REMOVE_BODY_BYTES = 2 * 1024;

/**
 * Removes one waiting message and its private draft.
 *
 * `gap` defaults to `close`: the remaining messages are re-timed from the
 * earliest waiting instant at the stored spacing. `keep` leaves their instants
 * untouched so the removed slot stays a timing hole.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const body = await readBatchJson(request, MAX_REMOVE_BODY_BYTES);
  if (!body.ok) return batchError("invalid", 400);

  const parsed = removeBatchMessageSchema.safeParse(body.value);
  if (!parsed.success) return batchError("invalid", 400);

  const result = await removeDripBatchMessage(batchId, parsed.data, { actor: auth.ownerId });
  return batchMessageMutationResponse(result);
}
