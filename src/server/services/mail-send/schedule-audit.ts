import "server-only";

import type { DbExecutor } from "@/lib/db/client";
import { logger } from "@/lib/logger";
import { appendAuditEntry, type AuditEntryInput } from "@/server/repositories/audit-log.repository";

export type ScheduleAuditAction =
  | "mail.schedule.create"
  | "mail.schedule.reschedule"
  | "mail.schedule.send_now"
  | "mail.schedule.cancel"
  | "mail.schedule.batch_create"
  | "mail.schedule.batch_pause"
  | "mail.schedule.batch_resume"
  | "mail.schedule.batch_cancel";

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

export interface ScheduleBatchAuditInput {
  /** Authenticated owner id (or the existing `owner` service default). */
  actor: string;
  batchId: string;
  total: number;
  intervalSeconds: number;
  /** Only the IANA zone; addresses, subjects, bodies and provider text stay out. */
  timeZone: string;
  /** True when a large batch was created after a fresh owner step-up. */
  stepUpVerified?: boolean;
  /** True when the owner accepted that the remainder continues the next day. */
  dailyOverflowAcknowledged?: boolean;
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

/**
 * Appends one batch-creation audit entry after the creation transaction.
 *
 * Metadata is limited to the count, spacing and zone. The actor is the
 * authenticated owner, and a failed audit write is logged without failing the
 * already-committed batch.
 */
export async function appendScheduleBatchAudit(
  input: ScheduleBatchAuditInput,
  db: DbExecutor,
  writer?: ScheduleAuditWriter,
): Promise<void> {
  const entry: AuditEntryInput = {
    action: "mail.schedule.batch_create",
    actor: input.actor,
    targetType: "schedule_batch",
    targetId: input.batchId,
    metadata: {
      total: input.total,
      intervalSeconds: input.intervalSeconds,
      timeZone: input.timeZone,
      ...(input.stepUpVerified ? { stepUpVerified: true } : {}),
      ...(input.dailyOverflowAcknowledged ? { dailyOverflowAcknowledged: true } : {}),
    },
  };

  try {
    await (writer ?? ((value) => appendAuditEntry(value, db)))(entry);
  } catch {
    logger.warn(
      { event: "mail.schedule.batch_audit_failed", action: entry.action },
      "Could not append drip-batch audit entry",
    );
  }
}

export type ScheduleBatchActionAuditAction =
  | "mail.schedule.batch_pause"
  | "mail.schedule.batch_resume"
  | "mail.schedule.batch_cancel"
  | "mail.schedule.batch_spacing"
  | "mail.schedule.batch_shift"
  | "mail.schedule.batch_send_next"
  | "mail.schedule.batch_reorder"
  | "mail.schedule.batch_remove"
  | "mail.schedule.batch_message_edit"
  | "mail.schedule.batch_auto_pause";

export interface ScheduleBatchActionAuditInput {
  action: ScheduleBatchActionAuditAction;
  actor: string;
  batchId: string;
  /** Counts only: no recipient, subject, body, draft id or provider text. */
  total: number;
  remaining: number;
  /** Present only for `batch_cancel`; the rows moved by this action. */
  cancelled?: number;
  /** Present only for `batch_spacing`; the new spacing. */
  intervalSeconds?: number;
  /** Present only for `batch_shift`; the IANA zone the owner chose. */
  timeZone?: string;
  /** Present only for `batch_reorder`; how many waiting rows were reordered. */
  moved?: number;
  /** Present only for `batch_remove`; the one removed waiting row. */
  removed?: number;
  /** Present only for `batch_remove`; whether later instants closed the gap. */
  gap?: "close" | "keep";
  /** Present only for `batch_message_edit`; the one edited waiting row. */
  edited?: number;
  /** Present only for `batch_auto_pause`; the fixed automatic reason. */
  pauseReason?: string;
}

/**
 * Appends one batch-action audit entry after the state change.
 *
 * The metadata is deliberately limited to counts plus the new spacing or zone.
 * A failed write logs the same fixed event used by creation and never rolls back
 * the committed transition.
 */
export async function appendScheduleBatchActionAudit(
  input: ScheduleBatchActionAuditInput,
  db: DbExecutor,
  writer?: ScheduleAuditWriter,
): Promise<void> {
  const entry: AuditEntryInput = {
    action: input.action,
    actor: input.actor,
    targetType: "schedule_batch",
    targetId: input.batchId,
    metadata: {
      total: input.total,
      remaining: input.remaining,
      ...(input.cancelled === undefined ? {} : { cancelled: input.cancelled }),
      ...(input.intervalSeconds === undefined ? {} : { intervalSeconds: input.intervalSeconds }),
      ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
      ...(input.moved === undefined ? {} : { moved: input.moved }),
      ...(input.removed === undefined ? {} : { removed: input.removed }),
      ...(input.gap === undefined ? {} : { gap: input.gap }),
      ...(input.edited === undefined ? {} : { edited: input.edited }),
      ...(input.pauseReason === undefined ? {} : { pauseReason: input.pauseReason }),
    },
  };

  try {
    await (writer ?? ((value) => appendAuditEntry(value, db)))(entry);
  } catch {
    logger.warn(
      { event: "mail.schedule.batch_audit_failed", action: entry.action },
      "Could not append drip-batch action audit entry",
    );
  }
}
