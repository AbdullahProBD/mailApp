import {
  authorizeBatchRequest,
  batchActionResponse,
  batchError,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { pauseDripBatch } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Pauses one active batch. Only `scheduled`/`running` may move; a second pause
 * or a terminal batch is a stable `conflict`.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const result = await pauseDripBatch(batchId, { actor: auth.ownerId });
  return batchActionResponse(result);
}
