"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { Select } from "@/components/ui/select";
import { buildMonthGrid, isDateKey, parseDateKey, toDateKey } from "@/lib/datetime/calendar";
import { formatDate, formatMonth } from "@/lib/datetime/format";
import { cn } from "@/lib/utils/cn";

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;

export interface CalendarProps {
  /** Selected day as YYYY-MM-DD in the target zone, or null. */
  value: string | null;
  onChange: (value: string) => void;
  /** Earliest selectable day (YYYY-MM-DD), inclusive. */
  min?: string | undefined;
  /** Latest selectable day (YYYY-MM-DD), inclusive. */
  max?: string | undefined;
  className?: string;
}

function toDate(key: string): Date {
  const parts = parseDateKey(key);
  if (!parts) return new Date();
  return new Date(Date.UTC(parts.year, parts.month, parts.day));
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function addDays(date: Date, delta: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + delta));
}

function addMonths(date: Date, delta: number): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + delta;
  const day = Math.min(date.getUTCDate(), daysInMonth(year, month));
  return new Date(Date.UTC(year, month, day));
}

/**
 * A month grid with a month/year quick switch and a roving tab stop: arrows
 * move by day and week, Home/End jump to the week edges and Page Up/Down move
 * by month (Shift for a year), matching the ARIA date-picker pattern.
 */
export function Calendar({ value, onChange, min, max, className }: CalendarProps) {
  const now = new Date();
  const requestedInitialKey =
    value && isDateKey(value)
      ? value
      : toDateKey(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const validMin = min && isDateKey(min) ? min : undefined;
  const validMax = max && isDateKey(max) ? max : undefined;
  const boundsAreValid = !validMin || !validMax || validMin <= validMax;
  const initialKey = boundsAreValid
    ? validMin && requestedInitialKey < validMin
      ? validMin
      : validMax && requestedInitialKey > validMax
        ? validMax
        : requestedInitialKey
    : requestedInitialKey;
  const initial = toDate(initialKey);
  const [view, setView] = useState({
    year: initial.getUTCFullYear(),
    month: initial.getUTCMonth(),
  });
  const [focusedKey, setFocusedKey] = useState(initialKey);

  const dayRefs = useRef(new Map<string, HTMLButtonElement>());
  const shouldFocus = useRef(false);

  const cells = useMemo(() => buildMonthGrid(view.year, view.month), [view]);

  function isDisabled(key: string): boolean {
    if (min && key < min) return true;
    if (max && key > max) return true;
    return false;
  }

  const inMonth = cells.filter((key): key is string => key !== null);
  const tabbableKey =
    inMonth.includes(focusedKey) && !isDisabled(focusedKey)
      ? focusedKey
      : (inMonth.find((key) => !isDisabled(key)) ?? inMonth[0] ?? focusedKey);

  useEffect(() => {
    if (!shouldFocus.current) return;
    shouldFocus.current = false;
    dayRefs.current.get(focusedKey)?.focus();
  }, [focusedKey, view]);

  const monthOptions = useMemo(
    () =>
      Array.from({ length: 12 }, (_, month) => {
        const label = formatMonth(Date.UTC(view.year, month, 1), "UTC");
        return { value: String(month), label, searchText: label };
      }),
    [view.year],
  );

  const yearOptions = useMemo(() => {
    const minYear = min ? Number(min.slice(0, 4)) : view.year - 10;
    const maxYear = max ? Number(max.slice(0, 4)) : view.year + 10;
    const from = Math.min(minYear, view.year);
    const to = Math.max(maxYear, view.year);
    return Array.from({ length: to - from + 1 }, (_, index) => {
      const year = from + index;
      return { value: String(year), label: String(year), searchText: String(year) };
    });
  }, [max, min, view.year]);

  function shiftMonth(delta: number) {
    const next = new Date(Date.UTC(view.year, view.month + delta, 1));
    setView({ year: next.getUTCFullYear(), month: next.getUTCMonth() });
  }

  function changeMonth(month: number) {
    setView((current) => ({ ...current, month }));
    const parts = parseDateKey(focusedKey);
    const day = parts ? Math.min(parts.day, daysInMonth(view.year, month)) : 1;
    setFocusedKey(toDateKey(view.year, month, day));
  }

  function changeYear(year: number) {
    setView((current) => ({ ...current, year }));
    const parts = parseDateKey(focusedKey);
    const day = parts ? Math.min(parts.day, daysInMonth(year, view.month)) : 1;
    setFocusedKey(toDateKey(year, view.month, day));
  }

  function focusDay(next: Date) {
    const key = toDateKey(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate());
    if (isDisabled(key)) return;
    const parts = parseDateKey(key);
    if (!parts) return;
    shouldFocus.current = true;
    setFocusedKey(key);
    if (parts.year !== view.year || parts.month !== view.month) {
      setView({ year: parts.year, month: parts.month });
    }
  }

  function onGridKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const key = (event.target as HTMLElement).closest<HTMLElement>("[data-day]")?.dataset["day"];
    if (!key) return;
    const parts = parseDateKey(key);
    if (!parts) return;
    const base = new Date(Date.UTC(parts.year, parts.month, parts.day));
    const weekStart = (base.getUTCDay() + 6) % 7;

    switch (event.key) {
      case "ArrowLeft":
        focusDay(addDays(base, -1));
        break;
      case "ArrowRight":
        focusDay(addDays(base, 1));
        break;
      case "ArrowUp":
        focusDay(addDays(base, -7));
        break;
      case "ArrowDown":
        focusDay(addDays(base, 7));
        break;
      case "Home":
        focusDay(addDays(base, -weekStart));
        break;
      case "End":
        focusDay(addDays(base, 6 - weekStart));
        break;
      case "PageUp":
        focusDay(addMonths(base, event.shiftKey ? -12 : -1));
        break;
      case "PageDown":
        focusDay(addMonths(base, event.shiftKey ? 12 : 1));
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  return (
    <div className={cn("w-full", className)}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Select
            className="w-[7.5rem]"
            label="Month"
            value={String(view.month)}
            onValueChange={(next) => {
              changeMonth(Number(next));
            }}
            options={monthOptions}
          />
          <Select
            className="w-[5.75rem]"
            label="Year"
            value={String(view.year)}
            onValueChange={(next) => {
              changeYear(Number(next));
            }}
            options={yearOptions}
          />
        </div>
        <div className="flex gap-1">
          <button
            type="button"
            aria-label="Previous month"
            onClick={() => {
              shiftMonth(-1);
            }}
            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
          >
            <Icon name="chevron-left" size={16} />
          </button>
          <button
            type="button"
            aria-label="Next month"
            onClick={() => {
              shiftMonth(1);
            }}
            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
          >
            <Icon name="chevron-right" size={16} />
          </button>
        </div>
      </div>
      <div
        role="group"
        aria-label="Calendar days"
        className="mt-3 grid grid-cols-7 gap-1"
        onKeyDown={onGridKeyDown}
      >
        {WEEKDAYS.map((day) => (
          <span
            key={day}
            aria-hidden="true"
            className="pb-1 text-center text-2xs font-medium uppercase text-muted-foreground"
          >
            {day}
          </span>
        ))}
        {cells.map((key, index) => {
          if (!key) return <span key={`empty-${String(index)}`} aria-hidden="true" />;
          const day = Number(key.slice(8));
          const selected = key === value;
          const disabled = isDisabled(key);
          const parts = parseDateKey(key);
          // The accessible name has to contain the visible day number as a
          // word; a raw ISO key ("2026-03-01") hides it behind "01".
          const label = parts
            ? formatDate(Date.UTC(parts.year, parts.month, parts.day), { timeZone: "UTC" })
            : key;
          return (
            <button
              key={key}
              ref={(node) => {
                if (node) dayRefs.current.set(key, node);
                else dayRefs.current.delete(key);
              }}
              type="button"
              data-day={key}
              tabIndex={key === tabbableKey ? 0 : -1}
              disabled={disabled}
              aria-label={label}
              aria-pressed={selected}
              onFocus={() => {
                setFocusedKey(key);
              }}
              onClick={() => {
                setFocusedKey(key);
                onChange(key);
              }}
              className={cn(
                "flex h-9 items-center justify-center rounded-md text-sm transition-colors",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
                "disabled:cursor-not-allowed disabled:opacity-40",
                selected
                  ? "bg-accent font-semibold text-accent-foreground"
                  : "text-foreground hover:bg-surface-2",
              )}
            >
              {day}
            </button>
          );
        })}
      </div>
    </div>
  );
}
