import "server-only";

import type { DbExecutor } from "@/lib/db/client";
import { deleteExpiredAttachmentBodies } from "@/server/repositories/attachments.repository";
import { deleteExpiredActionUndos } from "@/server/repositories/mail-actions.repository";
import { listAccountsDueForSync } from "@/server/repositories/mail-accounts.repository";
import { deleteExpiredMessageBodies } from "@/server/repositories/message-bodies.repository";
import { syncMailAccount } from "./sync.service";

export const DEFAULT_SCHEDULED_SYNC_ACCOUNTS = 5;
/** Leaves headroom inside a 60-second serverless limit. */
export const DEFAULT_SCHEDULED_SYNC_BUDGET_MS = 45_000;

export interface ScheduledSyncSummary {
  /** Accounts that were due when the tick started. */
  considered: number;
  attempted: number;
  succeeded: number;
  failed: number;
  /** Due accounts left for the next tick because the time budget ran out. */
  skipped: number;
  /** Expired reader-body cache rows removed by this tick. */
  expiredBodies: number;
  /** Expired attachment byte caches cleared by this tick. */
  expiredAttachments: number;
  /** Expired action-undo records removed by this tick. */
  expiredUndos: number;
  durationMs: number;
}

export interface RunScheduledSyncOptions {
  now?: Date;
  limit?: number;
  maxDurationMs?: number;
  /** Database override used by tests; production uses the shared client. */
  db?: DbExecutor;
  /** Test seam: production always uses the real sync service. */
  syncAccount?: (accountId: string, now: Date) => Promise<{ ok: boolean }>;
}

/**
 * One scheduler tick.
 *
 * Accounts are processed one at a time so a slow provider cannot starve the
 * rest, and the tick stops opening new syncs once the time budget is spent.
 * Each sync keeps its own database lease, so an overlapping tick is harmless.
 */
export async function runScheduledMailSync(
  options: RunScheduledSyncOptions = {},
): Promise<ScheduledSyncSummary> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? DEFAULT_SCHEDULED_SYNC_ACCOUNTS;
  const maxDurationMs = options.maxDurationMs ?? DEFAULT_SCHEDULED_SYNC_BUDGET_MS;
  const syncAccount =
    options.syncAccount ??
    ((accountId: string, tick: Date) =>
      syncMailAccount(accountId, { now: tick, ...(options.db ? { db: options.db } : {}) }));

  const startedAt = Date.now();
  const [expiredBodies, expiredUndos, expiredAttachments] = await Promise.all([
    deleteExpiredMessageBodies(now, options.db),
    deleteExpiredActionUndos(now, options.db),
    deleteExpiredAttachmentBodies(now, options.db),
  ]);
  const due = await listAccountsDueForSync(now, limit, options.db);
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;

  for (const account of due) {
    if (attempted > 0 && Date.now() - startedAt >= maxDurationMs) break;
    attempted += 1;
    try {
      const result = await syncAccount(account.id, now);
      if (result.ok) {
        succeeded += 1;
      } else {
        failed += 1;
      }
    } catch {
      // The sync service stores friendly failures itself; an unexpected throw
      // must not abort the tick for the remaining accounts.
      failed += 1;
    }
  }

  return {
    considered: due.length,
    attempted,
    succeeded,
    failed,
    skipped: due.length - attempted,
    expiredBodies,
    expiredUndos,
    expiredAttachments,
    durationMs: Date.now() - startedAt,
  };
}
