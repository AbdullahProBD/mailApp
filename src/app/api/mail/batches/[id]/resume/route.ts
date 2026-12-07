import {
  authorizeBatchRequest,
  batchActionResponse,
  batchError,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { resumeDripBatch } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Resumes one paused batch. Stored row times are not rewritten; the dispatcher
 * re-paces an overdue remainder after its first send.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const result = await resumeDripBatch(batchId, { actor: auth.ownerId });
  return batchActionResponse(result);
}
