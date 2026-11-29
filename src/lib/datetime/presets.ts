import { dateKeyInZone, dateTimePartsInZone, type DateTimeValue, zonedTimeToUtc } from "./timezone";

export type DateTimePreset = "later-today" | "tomorrow-morning" | "next-monday";

function dateFromKey(key: string): Date {
  return new Date(`${key}T12:00:00.000Z`);
}

function addCalendarDays(key: string, days: number): Date {
  const date = dateFromKey(key);
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

/** Resolve a named scheduling preset as an instant in the chosen IANA zone. */
export function resolveDateTimePreset(
  preset: DateTimePreset,
  timeZone: string,
  now: Date = new Date(),
): DateTimeValue {
  const todayKey = dateKeyInZone(now, timeZone);
  let targetDate: Date;
  let hour: number;

  if (preset === "later-today") {
    const today = dateTimePartsInZone(now, timeZone);
    const candidate = zonedTimeToUtc({ ...today, hour: 17, minute: 0, second: 0 }, timeZone);
    if (candidate.getTime() > now.getTime()) {
      return { instant: candidate, timeZone };
    }
    targetDate = addCalendarDays(todayKey, 1);
    hour = 9;
  } else if (preset === "tomorrow-morning") {
    targetDate = addCalendarDays(todayKey, 1);
    hour = 9;
  } else {
    const today = dateFromKey(todayKey);
    const daysUntilMonday = (8 - today.getUTCDay()) % 7 || 7;
    targetDate = addCalendarDays(todayKey, daysUntilMonday);
    hour = 9;
  }

  const targetParts = {
    year: targetDate.getUTCFullYear(),
    month: targetDate.getUTCMonth() + 1,
    day: targetDate.getUTCDate(),
    hour,
    minute: 0,
    second: 0,
  };
  return { instant: zonedTimeToUtc(targetParts, timeZone), timeZone };
}

/** True when a resolved preset date fits the date picker's inclusive bounds. */
export function isDateTimePresetWithinBounds(
  preset: DateTimePreset,
  timeZone: string,
  now: Date,
  minDate?: string,
  maxDate?: string,
): boolean {
  const date = dateKeyInZone(resolveDateTimePreset(preset, timeZone, now).instant, timeZone);
  return (!minDate || date >= minDate) && (!maxDate || date <= maxDate);
}
