import {
  authorizeBatchRequest,
  batchError,
  readBatchJson,
  remainderResponse,
  validBatchId,
} from "@/app/api/mail/batches/route-support";
import { rescheduleScheduledEmailSchema } from "@/lib/mail/schedule";
import { shiftDripBatchRemainder } from "@/server/services/mail-send/batch-actions.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The strict wall-clock body is small; anything larger is not a valid shift. */
const MAX_SHIFT_BODY_BYTES = 2 * 1024;

/**
 * Moves the whole remainder to a new wall-clock start, keeping the spacing.
 *
 * The client sends only the IANA zone and `YYYY-MM-DD` / `HH:mm`. The service
 * resolves the instant with the documented DST policy and the one-minute /
 * 366-day bounds, then recomputes every remaining row on the server.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authorizeBatchRequest(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const batchId = validBatchId({ id });
  if (!batchId) return batchError("not-found", 404);

  const body = await readBatchJson(request, MAX_SHIFT_BODY_BYTES);
  if (!body.ok) return batchError("invalid", 400);

  const parsed = rescheduleScheduledEmailSchema.safeParse(body.value);
  if (!parsed.success) return batchError("invalid", 400);

  const result = await shiftDripBatchRemainder(batchId, parsed.data, { actor: auth.ownerId });
  return remainderResponse(result);
}
