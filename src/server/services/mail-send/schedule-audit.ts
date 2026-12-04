import "server-only";

import type { DbExecutor } from "@/lib/db/client";
import { logger } from "@/lib/logger";
import { appendAuditEntry, type AuditEntryInput } from "@/server/repositories/audit-log.repository";

export type ScheduleAuditAction =
  | "mail.schedule.create"
  | "mail.schedule.reschedule"
  | "mail.schedule.send_now"
  | "mail.schedule.cancel";

/** Test seam for the best-effort audit append. */
export type ScheduleAuditWriter = (entry: AuditEntryInput) => Promise<void>;

export interface ScheduleAuditInput {
  action: ScheduleAuditAction;
  /** Authenticated owner id (or the existing `owner` service default). */
  actor: string;
  scheduledEmailId: string;
  /** Only the IANA zone; addresses, subjects, bodies and provider text stay out. */
  timeZone?: string;
}

/**
 * Appends one scheduled-send audit entry without blocking the queue action.
 *
 * The metadata contract is intentionally tiny: the zone for create/reschedule
 * and nothing for actions whose timing already lives on the row. A failed audit
 * write is logged with a fixed event name and never exposes the row or draft.
 */
export async function appendScheduleAudit(
  input: ScheduleAuditInput,
  db: DbExecutor,
  writer?: ScheduleAuditWriter,
): Promise<void> {
  const entry: AuditEntryInput = {
    action: input.action,
    actor: input.actor,
    targetType: "scheduled_email",
    targetId: input.scheduledEmailId,
    metadata: input.timeZone ? { timeZone: input.timeZone } : {},
  };

  try {
    await (writer ?? ((value) => appendAuditEntry(value, db)))(entry);
  } catch {
    logger.warn(
      { event: "mail.schedule.audit_failed", action: input.action },
      "Could not append scheduled-send audit entry",
    );
  }
}
