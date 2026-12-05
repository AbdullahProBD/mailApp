import "server-only";

import type { DbExecutor } from "@/lib/db/client";
import { logger } from "@/lib/logger";
import { completeScheduleBatchIfFinished } from "@/server/repositories/schedule-batches.repository";

/**
 * Best-effort drained-batch completion.
 *
 * A batch can drain without a successful send: every remaining row may be
 * cancelled individually or dead-lettered as failed. The caller's outcome is
 * already durable at this point, so a failure to flip the batch to `completed`
 * is logged and never changes that outcome.
 */
export async function safeCompleteScheduleBatchIfFinished(
  batchId: string | null,
  db: DbExecutor,
): Promise<void> {
  if (batchId === null) return;
  try {
    await completeScheduleBatchIfFinished(batchId, db);
  } catch {
    logger.warn(
      { event: "mail.schedule.batch_complete_failed", batchId },
      "Could not complete drained drip batch",
    );
  }
}
