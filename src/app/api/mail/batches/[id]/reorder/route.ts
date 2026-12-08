import {
  authorizeBatchRequest,
  batchError,
  batchMessageMutationResponse,
  readBatchJson,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { reorderBatchMessagesSchema } from "@/lib/mail/batch";
import { reorderDripBatchMessages } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** 500 UUIDs plus JSON punctuation stay well inside this bound. */
const MAX_REORDER_BODY_BYTES = 32 * 1024;

/**
 * Reorders the complete waiting remainder.
 *
 * The client sends the full ordered id list, never individual times. The server
 * locks the batch and every waiting row, rejects a stale set, recomputes the
 * timeline in one transaction and writes one audit entry.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const body = await readBatchJson(request, MAX_REORDER_BODY_BYTES);
  if (!body.ok) return batchError("invalid", 400);

  const parsed = reorderBatchMessagesSchema.safeParse(body.value);
  if (!parsed.success) return batchError("invalid", 400);

  const result = await reorderDripBatchMessages(batchId, parsed.data, { actor: auth.ownerId });
  return batchMessageMutationResponse(result);
}
