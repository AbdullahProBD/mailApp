import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { rescheduleScheduledEmailSchema, resolveScheduledSend } from "@/lib/mail/schedule";
import {
  cancelScheduledEmail,
  findScheduledEmailById,
  markScheduledEmailSendNow,
  rescheduleScheduledEmail,
} from "@/server/repositories/scheduled-emails.repository";
import { safeCompleteScheduleBatchIfFinished } from "@/server/services/mail-send/batch-completion";
import {
  appendScheduleAudit,
  type ScheduleAuditWriter,
} from "@/server/services/mail-send/schedule-audit";

export type ScheduledActionError = "not-found" | "conflict";

export type ScheduledActionResult =
  { ok: true } | { ok: false; error: ScheduledActionError; status: number };

export type RescheduleScheduledSendError = "invalid" | ScheduledActionError;

export type RescheduleScheduledSendResult =
  | { ok: true; sendAtUtc: Date }
  | { ok: false; error: RescheduleScheduledSendError; status: number };

const ERROR_STATUS: Record<ScheduledActionError, number> = {
  "not-found": 404,
  conflict: 409,
};

const RESCHEDULE_ERROR_STATUS: Record<RescheduleScheduledSendError, number> = {
  invalid: 422,
  "not-found": 404,
  conflict: 409,
};

export interface ScheduledActionOptions {
  /** Fixed clock for deterministic tests. */
  now?: Date;
  db?: DbExecutor;
  /** Authenticated owner recorded on the audit entry. */
  actor?: string;
  /** Test seam for the best-effort audit append. */
  audit?: ScheduleAuditWriter;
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
 *
 * The row's batch id is read before the guarded update. When this cancel drains
 * the last scheduled/claimed row, the batch is completed best-effort; a failed
 * completion write never undoes the cancel.
 */
export async function cancelScheduledSend(
  emailId: string,
  options: Pick<ScheduledActionOptions, "db" | "actor" | "audit"> = {},
): Promise<ScheduledActionResult> {
  const db = options.db ?? getDb();
  const row = await findScheduledEmailById(emailId, db);
  if (await cancelScheduledEmail(emailId, db)) {
    await safeCompleteScheduleBatchIfFinished(row?.batchId ?? null, db);
    await appendScheduleAudit(
      {
        action: "mail.schedule.cancel",
        actor: options.actor ?? "owner",
        scheduledEmailId: emailId,
      },
      db,
      options.audit,
    );
    return { ok: true };
  }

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
  if (await markScheduledEmailSendNow(emailId, now, db)) {
    await appendScheduleAudit(
      {
        action: "mail.schedule.send_now",
        actor: options.actor ?? "owner",
        scheduledEmailId: emailId,
      },
      db,
      options.audit,
    );
    return { ok: true };
  }

  const row = await findScheduledEmailById(emailId, db);
  return failure(row ? "conflict" : "not-found");
}

/**
 * Moves one active scheduled send to a new wall-clock time.
 *
 * The client sends only the IANA zone and `YYYY-MM-DD` / `HH:mm`; the server
 * resolves the instant with the same DST and one-minute/366-day policy as
 * creation. Only a `scheduled` row may move. A `sending` or terminal row is a
 * stable `conflict`; a missing row is `not-found`.
 */
export async function rescheduleScheduledSend(
  emailId: string,
  input: unknown,
  options: ScheduledActionOptions = {},
): Promise<RescheduleScheduledSendResult> {
  const parsed = rescheduleScheduledEmailSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "invalid", status: RESCHEDULE_ERROR_STATUS.invalid };
  }

  const now = options.now ?? new Date();
  const resolved = resolveScheduledSend(parsed.data, now);
  if (!resolved.ok) {
    return { ok: false, error: "invalid", status: RESCHEDULE_ERROR_STATUS.invalid };
  }

  const db = options.db ?? getDb();
  const sendAtUtc = await rescheduleScheduledEmail(
    emailId,
    {
      sendAtUtc: resolved.sendAtUtc,
      timeZone: parsed.data.timeZone,
      localSendTime: resolved.localSendTime,
    },
    now,
    db,
  );
  if (sendAtUtc) {
    await appendScheduleAudit(
      {
        action: "mail.schedule.reschedule",
        actor: options.actor ?? "owner",
        scheduledEmailId: emailId,
        timeZone: parsed.data.timeZone,
      },
      db,
      options.audit,
    );
    return { ok: true, sendAtUtc };
  }

  const row = await findScheduledEmailById(emailId, db);
  const error: ScheduledActionError = row ? "conflict" : "not-found";
  return { ok: false, error, status: RESCHEDULE_ERROR_STATUS[error] };
}
