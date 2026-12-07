import {
  batchError,
  batchMessagesResponse,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { getOwner } from "@/server/services/auth.service";
import { listDripBatchMessages } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Lists the waiting messages for the owner-only reorder/remove editor.
 *
 * This is a read, so it requires owner authentication but no origin check or
 * rate-limit slot. It returns only the recipient and subject needed to identify
 * a message; bodies, Cc/Bcc, draft ids and provider data never cross this
 * boundary. Claimed `sending` rows are excluded because they are immutable.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const authenticated = await getOwner();
  if (!authenticated) return batchError("unauthorized", 401);

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  return batchMessagesResponse(await listDripBatchMessages(batchId));
}
