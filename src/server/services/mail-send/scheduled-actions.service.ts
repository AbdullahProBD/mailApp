import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import {
  cancelScheduledEmail,
  findScheduledEmailById,
  markScheduledEmailSendNow,
} from "@/server/repositories/scheduled-emails.repository";

export type ScheduledActionError = "not-found" | "conflict";

export type ScheduledActionResult =
  { ok: true } | { ok: false; error: ScheduledActionError; status: number };

const ERROR_STATUS: Record<ScheduledActionError, number> = {
  "not-found": 404,
  conflict: 409,
};

export interface ScheduledActionOptions {
  /** Fixed clock for deterministic tests. */
  now?: Date;
  db?: DbExecutor;
}

function failure(error: ScheduledActionError): ScheduledActionResult {
  return { ok: false, error, status: ERROR_STATUS[error] };
}

/**
 * Cancels one active scheduled send.
 *
 * Only `scheduled` moves. A `sending` row is already owned by a dispatcher and
 * an already-cancelled/sent/failed row is terminal, so both are a stable
 * `conflict`. Cancelling makes the draft visible in Drafts again because the
 * Drafts list excludes only `scheduled`/`sending` queue rows.
 */
export async function cancelScheduledSend(
  emailId: string,
  options: Pick<ScheduledActionOptions, "db"> = {},
): Promise<ScheduledActionResult> {
  const db = options.db ?? getDb();
  if (await cancelScheduledEmail(emailId, db)) return { ok: true };

  const row = await findScheduledEmailById(emailId, db);
  return failure(row ? "conflict" : "not-found");
}

/**
 * Moves one scheduled send to "due now" for the dispatcher.
 *
 * The request never sends mail itself. A `sending` row is already claimed, so it
 * returns `conflict`; a missing row is `not-found`.
 */
export async function sendScheduledSendNow(
  emailId: string,
  options: ScheduledActionOptions = {},
): Promise<ScheduledActionResult> {
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  if (await markScheduledEmailSendNow(emailId, now, db)) return { ok: true };

  const row = await findScheduledEmailById(emailId, db);
  return failure(row ? "conflict" : "not-found");
}
