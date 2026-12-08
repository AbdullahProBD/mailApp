import {
  authorizeBatchRequest,
  batchError,
  remainderResponse,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { sendNextDripBatchMessage } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Makes the earliest waiting message due now.
 *
 * The request returns before sending; the dispatcher claims the row on its next
 * tick. No body is read, so there is nothing to parse or reflect.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const result = await sendNextDripBatchMessage(batchId, { actor: auth.ownerId });
  return remainderResponse(result);
}
