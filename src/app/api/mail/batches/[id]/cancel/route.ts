import {
  authorizeBatchRequest,
  batchActionResponse,
  batchError,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { cancelDripBatchRemaining } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Cancels every remaining `scheduled` row in one batch and removes its private
 * drafts. Sent and failed rows are untouched. A row already claimed by the
 * dispatcher stays `sending` and may finish.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const result = await cancelDripBatchRemaining(batchId, { actor: auth.ownerId });
  return batchActionResponse(result);
}
