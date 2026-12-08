import {
  authorizeBatchRequest,
  batchError,
  batchMessageContentResponse,
  batchMessageEditResponse,
  readBatchJson,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { updateBatchMessageContentSchema } from "@/lib/mail/batch";
import { getOwner } from "@/server/services/auth.service";
import {
  getDripBatchMessageContent,
  updateDripBatchMessageContent,
} from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Two 500,000-character bodies at UTF-8's maximum width plus JSON overhead. */
const MAX_EDIT_BODY_BYTES = 4 * 1024 * 1024 + 16 * 1024;

/** Owner-only editor load for one waiting message. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; messageId: string }> },
) {
  const authenticated = await getOwner();
  if (!authenticated) return batchError("unauthorized", 401);

  const { id, messageId } = await params;
  const batchId = validBatchId({ id });
  const rowId = validBatchId({ id: messageId });
  if (!batchId || !rowId) return batchError("not-found", 404);

  return batchMessageContentResponse(await getDripBatchMessageContent(batchId, rowId));
}

/** Updates only the content of a still-waiting message using optimistic versioning. */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; messageId: string }> },
) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id, messageId } = await params;
  const batchId = validBatchId({ id });
  const rowId = validBatchId({ id: messageId });
  if (!batchId || !rowId) return batchError("not-found", 404);

  const body = await readBatchJson(request, MAX_EDIT_BODY_BYTES);
  if (!body.ok) return batchError("invalid", 400);

  const parsed = updateBatchMessageContentSchema.safeParse(body.value);
  if (!parsed.success) return batchError("invalid", 400);

  return batchMessageEditResponse(
    await updateDripBatchMessageContent(batchId, rowId, parsed.data, { actor: auth.ownerId }),
  );
}
