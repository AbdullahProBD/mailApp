import { z } from "zod";

import { isSupportedTimeZone, zonedTimeToUtc } from "@/lib/datetime/timezone";

/**
 * "Send later" request contract and wall-clock resolution.
 *
 * The client sends the owner's chosen wall-clock date and time plus the IANA
 * zone. The server resolves the instant; a client-supplied instant is never
 * trusted. Conversion uses `zonedTimeToUtc`, which applies this documented
 * policy:
 *
 *   - a normal wall time has exactly one instant;
 *   - a DST fall-back overlap resolves to the earlier occurrence;
 *   - a DST spring-forward gap moves forward to the first valid instant.
 */

export const MIN_SCHEDULE_LEAD_MS = 60_000;
export const MAX_SCHEDULE_AHEAD_DAYS = 366;
export const MAX_SCHEDULE_AHEAD_MS = MAX_SCHEDULE_AHEAD_DAYS * 24 * 60 * 60_000;

export const LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
export const LOCAL_TIME_PATTERN = /^(\d{2}):(\d{2})$/u;

/** Strict body accepted by `POST /api/mail/drafts/[draftId]/schedule`. */
export const scheduleDraftSchema = z
  .object({
    version: z.int().min(1),
    idempotencyKey: z.uuid(),
    timeZone: z.string().min(1).max(64),
    localDate: z.string().regex(LOCAL_DATE_PATTERN),
    localTime: z.string().regex(LOCAL_TIME_PATTERN),
  })
  .strict();

export type ScheduleDraftInput = z.input<typeof scheduleDraftSchema>;

/**
 * Strict body accepted by `POST /api/mail/scheduled/[id]/reschedule`.
 *
 * A reschedule identifies the target row in the path and carries only the new
 * wall clock, so there is no draft version or idempotency key to replay: the
 * same row is updated in place.
 */
export const rescheduleScheduledEmailSchema = z
  .object({
    timeZone: z.string().min(1).max(64),
    localDate: z.string().regex(LOCAL_DATE_PATTERN),
    localTime: z.string().regex(LOCAL_TIME_PATTERN),
  })
  .strict();

export type RescheduleScheduledEmailInput = z.input<typeof rescheduleScheduledEmailSchema>;

export interface LocalScheduleDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/**
 * Parses `YYYY-MM-DD` and `HH:mm` exactly. The date must exist in the
 * proleptic Gregorian calendar, so `2026-02-30` and `2025-02-29` are rejected.
 */
export function parseLocalScheduleDateTime(
  localDate: string,
  localTime: string,
): LocalScheduleDateTime | null {
  const date = LOCAL_DATE_PATTERN.exec(localDate);
  const time = LOCAL_TIME_PATTERN.exec(localTime);
  if (!date || !time) return null;

  const year = Number(date[1]);
  const month = Number(date[2]);
  const day = Number(date[3]);
  const hour = Number(time[1]);
  const minute = Number(time[2]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59) return null;

  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day, hour, minute };
}

export type ScheduleBoundsError = "too-soon" | "too-far";

/** Applies the future bound to an already-resolved instant. */
export function scheduleBoundsError(instant: Date, now: Date): ScheduleBoundsError | null {
  const aheadMs = instant.getTime() - now.getTime();
  if (aheadMs < MIN_SCHEDULE_LEAD_MS) return "too-soon";
  if (aheadMs > MAX_SCHEDULE_AHEAD_MS) return "too-far";
  return null;
}

export type ResolveScheduledSendResult =
  | { ok: true; sendAtUtc: Date; localSendTime: Date }
  | { ok: false; error: "invalid"; reason: ScheduleBoundsError | "invalid-wall-time" };

/**
 * Resolves a strict wall-clock request to the instant the dispatcher will use.
 * `localSendTime` is the same wall clock stored zone-free for display/history.
 */
export function resolveScheduledSend(
  input: Pick<ScheduleDraftInput, "timeZone" | "localDate" | "localTime">,
  now: Date,
): ResolveScheduledSendResult {
  if (!isSupportedTimeZone(input.timeZone)) {
    return { ok: false, error: "invalid", reason: "invalid-wall-time" };
  }

  const parsed = parseLocalScheduleDateTime(input.localDate, input.localTime);
  if (!parsed) {
    return { ok: false, error: "invalid", reason: "invalid-wall-time" };
  }

  const sendAtUtc = zonedTimeToUtc({ ...parsed, second: 0 }, input.timeZone);
  const bounds = scheduleBoundsError(sendAtUtc, now);
  if (bounds) return { ok: false, error: "invalid", reason: bounds };

  return {
    ok: true,
    sendAtUtc,
    localSendTime: new Date(
      Date.UTC(parsed.year, parsed.month - 1, parsed.day, parsed.hour, parsed.minute, 0),
    ),
  };
}
