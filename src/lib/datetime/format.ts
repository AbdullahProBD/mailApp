/**
 * The only way UI code renders times.
 *
 * The product rule is that screens show hours and minutes, never seconds
 * (a drip batch can send several messages inside the same minute, so seconds
 * would mislead and are resolved by batch position, not display). Every value
 * is an instant in UTC; the caller supplies the zone to display it in.
 *
 * This module is intentionally dependency-free and safe to import from client
 * components. `tests/unit/format.test.ts` asserts the output can never contain
 * seconds, and an ESLint rule forbids `Intl.DateTimeFormat` in UI source.
 */

export interface TimeFormatOptions {
  /** IANA zone used to render the instant. */
  timeZone: string;
  /** 12 or 24 hour clock. Defaults to 24. */
  hourCycle?: 12 | 24;
  /** BCP 47 locale. Defaults to en-GB. */
  locale?: string;
}

export interface DateFormatOptions {
  timeZone: string;
  /** Defaults to "medium" (e.g. "18 Nov 2026"). */
  dateStyle?: "short" | "medium" | "long" | "full";
  locale?: string;
  /** Explicit day/month/year order, overriding the locale's default order. */
  dateFormat?: "dmy" | "mdy" | "ymd";
}

const DEFAULT_LOCALE = "en-GB";

function clockOptions(options: TimeFormatOptions): Intl.DateTimeFormatOptions {
  const hourCycle = options.hourCycle === 12 ? "h12" : "h23";
  return {
    timeZone: options.timeZone,
    // h23 keeps midnight as 00 rather than 24 in every locale.
    hourCycle,
    hour: hourCycle === "h12" ? "numeric" : "2-digit",
    minute: "2-digit",
  };
}

/** Renders "21:05" or "9:05 PM". Never includes seconds. */
export function formatTime(value: Date | number, options: TimeFormatOptions): string {
  return new Intl.DateTimeFormat(options.locale ?? DEFAULT_LOCALE, clockOptions(options)).format(
    value,
  );
}

/**
 * Renders a date and time, e.g. "18 Nov 2026, 21:05". Never includes seconds.
 *
 * `dateStyle` cannot be combined with time fields in one formatter, so the
 * date and clock are formatted separately by the shared helpers.
 */
export function formatDateTime(
  value: Date | number,
  options: TimeFormatOptions & Pick<DateFormatOptions, "dateStyle">,
): string {
  const dateOptions: DateFormatOptions = {
    timeZone: options.timeZone,
    dateStyle: options.dateStyle ?? "medium",
  };
  if (options.locale !== undefined) dateOptions.locale = options.locale;
  const date = formatDate(value, dateOptions);
  return `${date}, ${formatTime(value, options)}`;
}

/** Renders just the date, e.g. "18 Nov 2026" or an explicit order. */
export function formatDate(value: Date | number, options: DateFormatOptions): string {
  const formatter = new Intl.DateTimeFormat(options.locale ?? DEFAULT_LOCALE, {
    timeZone: options.timeZone,
    ...(options.dateFormat
      ? { day: "numeric", month: "short", year: "numeric" }
      : { dateStyle: options.dateStyle ?? "medium" }),
  });
  const text = formatter.format(value);
  if (!options.dateFormat) return text;

  if (options.dateFormat === "ymd") {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: options.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(value);
  }

  const parts = new Map(
    formatter
      .formatToParts(value)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value] as const),
  );
  const day = parts.get("day") ?? "";
  const month = parts.get("month") ?? "";
  const year = parts.get("year") ?? "";
  if (options.dateFormat === "mdy") return `${month} ${day}, ${year}`;
  return `${day} ${month} ${year}`;
}

/**
 * Compact mailbox timestamp: the clock time for today, otherwise the date.
 *
 * The comparison uses the owner's zone, so a message just after local midnight
 * is not labelled with yesterday's clock time.
 */
export function formatMailboxTimestamp(
  value: Date | number,
  options: TimeFormatOptions & { now?: Date | number },
): string {
  const now = options.now ?? Date.now();
  const dateOptions: DateFormatOptions = { timeZone: options.timeZone };
  if (options.locale !== undefined) dateOptions.locale = options.locale;
  const day = (instant: Date | number): string =>
    formatDate(instant, { ...dateOptions, dateStyle: "medium" });
  if (day(value) === day(now)) {
    return formatTime(value, options);
  }
  return day(value);
}

/**
 * Renders a seconds-free countdown: "due now", "in 4 min", "in 1 hr 20 min".
 *
 * The remaining time is rounded to whole minutes, matching the product rule
 * that no UI screen ever shows seconds. A value less than half a minute away
 * reads "due now" rather than "in 0 min".
 */
export function formatCountdown(
  target: Date | number | string,
  options: { now?: Date | number } = {},
): string {
  const targetMs =
    typeof target === "number"
      ? target
      : target instanceof Date
        ? target.getTime()
        : new Date(target).getTime();
  const nowMs = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now());
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return "due now";

  const minutes = Math.round((targetMs - nowMs) / 60_000);
  if (minutes <= 0) return "due now";
  if (minutes < 60) return minutes === 1 ? "in 1 min" : `in ${String(minutes)} min`;

  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    const hourLabel = hours === 1 ? "1 hr" : `${String(hours)} hr`;
    return remainder === 0 ? `in ${hourLabel}` : `in ${hourLabel} ${String(remainder)} min`;
  }

  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const dayLabel = days === 1 ? "1 day" : `${String(days)} days`;
  return hours === 0 ? `in ${dayLabel}` : `in ${dayLabel} ${String(hours)} hr`;
}

/** Renders just the month name, e.g. "November". */
export function formatMonth(
  value: Date | number,
  timeZone: string,
  locale: string = DEFAULT_LOCALE,
): string {
  return new Intl.DateTimeFormat(locale, { timeZone, month: "long" }).format(value);
}

/** Renders a month heading, e.g. "November 2026". */
export function formatMonthYear(
  value: Date | number,
  timeZone: string,
  locale: string = DEFAULT_LOCALE,
): string {
  return new Intl.DateTimeFormat(locale, { timeZone, month: "long", year: "numeric" }).format(
    value,
  );
}
