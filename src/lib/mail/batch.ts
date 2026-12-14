import { z } from "zod";

import {
  MAX_DRAFT_BODY_CHARS,
  MAX_DRAFT_SUBJECT_CHARS,
  MAX_RECIPIENT_NAME_CHARS,
} from "@/lib/mail/compose";
import { LOCAL_DATE_PATTERN, LOCAL_TIME_PATTERN } from "@/lib/mail/schedule";

/**
 * Drip-batch creation contract.
 *
 * The owner saves the content once as a draft and supplies an ordered list of
 * recipients. The server renders one private draft and one queue row per
 * recipient, so no address ever appears in another recipient's message.
 */

/** Server-side bounds for the spacing between two messages in a batch. */
export const MIN_BATCH_INTERVAL_SECONDS = 5;
export const MAX_BATCH_INTERVAL_SECONDS = 3600;
/** Absolute request bound; the owner's `maxBatchSize` can be lower. */
export const MAX_BATCH_RECIPIENTS = 500;
/** Active batches across the installation (`scheduled`/`running`/`paused`). */
export const MAX_ACTIVE_BATCHES = 10;
/** Batches above this recipient count need a fresh owner step-up. */
export const BATCH_STEP_UP_THRESHOLD_DEFAULT = 50;
/** Request body ceiling for the creation route. */
// 500 recipients at the schema maxima (320-char address + 120-char name) plus
// JSON escaping and request fields stay well under this; the route enforces the
// actual text length and the schema still bounds every field independently.
export const MAX_BATCH_BODY_BYTES = 512 * 1024;

const batchRecipientSchema = z
  .object({
    address: z.email().max(320),
    name: z.string().trim().max(MAX_RECIPIENT_NAME_CHARS).nullable().optional(),
  })
  .strict();

export const createDripBatchSchema = z
  .object({
    draftId: z.uuid(),
    version: z.int().min(1),
    idempotencyKey: z.uuid(),
    timeZone: z.string().min(1).max(64),
    localDate: z.string().regex(LOCAL_DATE_PATTERN),
    localTime: z.string().regex(LOCAL_TIME_PATTERN),
    intervalSeconds: z.int().min(MIN_BATCH_INTERVAL_SECONDS).max(MAX_BATCH_INTERVAL_SECONDS),
    recipients: z.array(batchRecipientSchema).min(1).max(MAX_BATCH_RECIPIENTS),
    /**
     * The owner confirmed that a batch larger than today's remaining daily
     * quota should continue on the next UTC day. Without it, the server rejects
     * an overflowing batch so the warning cannot be bypassed.
     */
    acknowledgeDailyOverflow: z.boolean().default(false),
  })
  .strict();

/** Strict body accepted by `POST /api/mail/batches/[id]/spacing`. */
export const updateBatchSpacingSchema = z
  .object({
    intervalSeconds: z.int().min(MIN_BATCH_INTERVAL_SECONDS).max(MAX_BATCH_INTERVAL_SECONDS),
  })
  .strict();

/** Removed slots either leave their timing hole or close it. Default: close. */
export const BATCH_REMOVE_GAPS = ["close", "keep"] as const;
export type BatchRemoveGap = (typeof BATCH_REMOVE_GAPS)[number];

/**
 * Strict body accepted by `POST /api/mail/batches/[id]/reorder`.
 *
 * The list is the complete new order of the still-`scheduled` rows. The server
 * rejects a stale set rather than silently dropping or duplicating a message.
 */
export const reorderBatchMessagesSchema = z
  .object({
    messageIds: z.array(z.uuid()).min(1).max(MAX_BATCH_RECIPIENTS),
  })
  .strict();

/** Strict body accepted by `POST /api/mail/batches/[id]/remove`. */
export const removeBatchMessageSchema = z
  .object({
    messageId: z.uuid(),
    gap: z.enum(BATCH_REMOVE_GAPS).default("close"),
  })
  .strict();

/**
 * Strict body accepted by `POST /api/mail/batches/[id]/messages/{messageId}`.
 *
 * Only the content changes; the recipient, account and queue placement stay
 * fixed. `version` is the draft version the editor loaded, so a concurrent
 * change is a stable conflict instead of an overwrite.
 */
export const updateBatchMessageContentSchema = z
  .object({
    subject: z.string().max(MAX_DRAFT_SUBJECT_CHARS),
    bodyHtml: z.string().max(MAX_DRAFT_BODY_CHARS),
    bodyText: z.string().max(MAX_DRAFT_BODY_CHARS),
    version: z.int().min(1),
  })
  .strict();

export type UpdateBatchSpacingInput = z.input<typeof updateBatchSpacingSchema>;
export type ReorderBatchMessagesInput = z.infer<typeof reorderBatchMessagesSchema>;
export type RemoveBatchMessageInput = z.input<typeof removeBatchMessageSchema>;
export type UpdateBatchMessageContentInput = z.input<typeof updateBatchMessageContentSchema>;

export type CreateDripBatchInput = z.input<typeof createDripBatchSchema>;
export type CreateDripBatchRequest = z.infer<typeof createDripBatchSchema>;
export type BatchRecipientInput = z.infer<typeof batchRecipientSchema>;

/** The exact per-position timeline shared by creation and tests. */
export function batchTimeline(
  startAtUtc: Date,
  startLocalTime: Date,
  intervalSeconds: number,
  total: number,
): { sendAtUtc: Date; localSendTime: Date }[] {
  return Array.from({ length: total }, (_, position) => {
    const offsetMs = position * intervalSeconds * 1_000;
    return {
      sendAtUtc: new Date(startAtUtc.getTime() + offsetMs),
      localSendTime: new Date(startLocalTime.getTime() + offsetMs),
    };
  });
}
