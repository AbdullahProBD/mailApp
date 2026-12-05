import "server-only";

import { getDb, type DbExecutor } from "@/lib/db/client";
import { logger } from "@/lib/logger";
import type { SchedulingPreferences } from "@/lib/settings/preferences";
import { schedulingPreferencesSchema } from "@/lib/settings/preferences";
import { appendAuditEntry, type AuditEntryInput } from "@/server/repositories/audit-log.repository";
import {
  getOwnerProfile,
  updateOwnerProfile,
} from "@/server/repositories/owner-profile.repository";

/** Test seam for the best-effort pause/resume audit append. */
export type SendPauseAuditWriter = (entry: AuditEntryInput) => Promise<void>;

/**
 * Reads the owner-wide emergency stop.
 *
 * A missing owner profile (an unclaimed installation) means "not paused": the
 * normal bootstrap path must still work. Any database error should propagate so
 * callers can fail closed instead of sending while the flag cannot be read.
 */
export async function isSendPaused(db: DbExecutor = getDb()): Promise<boolean> {
  const owner = await getOwnerProfile(db);
  return owner?.sendPaused ?? false;
}

/**
 * Saves the Scheduling settings, including the global pause.
 *
 * `mail.send.pause` / `mail.send.resume` is appended only when the flag actually
 * changes. The entry is deliberately content-free and best effort: a failed
 * audit write is logged with a fixed event name and never rolls back the pause
 * or turns an emergency stop into a form error.
 */
export async function updateSchedulingSettings(
  ownerId: string,
  input: SchedulingPreferences,
  options: { db?: DbExecutor; audit?: SendPauseAuditWriter } = {},
): Promise<void> {
  const db = options.db ?? getDb();
  const settings = schedulingPreferencesSchema.parse(input);
  const owner = await getOwnerProfile(db);
  if (!owner || owner.id !== ownerId) {
    throw new Error("Owner profile not found");
  }

  const pauseChanged = settings.sendPaused !== owner.sendPaused;
  await updateOwnerProfile(
    ownerId,
    {
      dripIntervalSeconds: settings.dripIntervalSeconds,
      // The settings form names the value after the stored owner-wide cap.
      defaultDailySendCap: settings.dailySendCap,
      lateSendThresholdMinutes: settings.lateSendThresholdMinutes,
      maxBatchSize: settings.maxBatchSize,
      sendPaused: settings.sendPaused,
    },
    db,
  );

  if (!pauseChanged) return;

  const entry: AuditEntryInput = {
    action: settings.sendPaused ? "mail.send.pause" : "mail.send.resume",
    actor: "owner",
    targetType: "owner_profile",
    targetId: ownerId,
    metadata: {},
  };
  try {
    await (options.audit ?? ((value) => appendAuditEntry(value, db)))(entry);
  } catch {
    logger.warn(
      { event: "mail.send.pause_audit_failed", paused: settings.sendPaused },
      "Could not append send pause audit entry",
    );
  }
}
