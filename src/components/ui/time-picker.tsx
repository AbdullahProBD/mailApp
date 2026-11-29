"use client";

import { Select, type SelectOption } from "@/components/ui/select";
import { cn } from "@/lib/utils/cn";

export interface TimePickerProps {
  /** "HH:MM" in 24-hour form. */
  value: string;
  onChange: (value: string) => void;
  hour12?: boolean;
  minuteStep?: number;
  className?: string;
  id?: string;
  disabled?: boolean;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function parse(value: string): { hours: number; minutes: number } {
  const [rawHours, rawMinutes] = value.split(":");
  return {
    hours: Math.min(23, Math.max(0, Number(rawHours ?? "0") || 0)),
    minutes: Math.min(59, Math.max(0, Number(rawMinutes ?? "0") || 0)),
  };
}

export function TimePicker({
  value,
  onChange,
  hour12 = false,
  minuteStep = 1,
  className,
  id,
  disabled = false,
}: TimePickerProps) {
  const { hours, minutes } = parse(value);
  const period: "am" | "pm" = hours >= 12 ? "pm" : "am";
  const displayHour = hour12 ? hours % 12 || 12 : hours;
  const step = Number.isInteger(minuteStep) && minuteStep > 0 ? Math.min(minuteStep, 60) : 1;
  const minuteValues = new Set<number>();
  for (let minute = 0; minute < 60; minute += step) minuteValues.add(minute);
  minuteValues.add(minutes);

  const hourOptions: SelectOption[] = Array.from({ length: hour12 ? 12 : 24 }, (_, index) => {
    const hour = hour12 ? index + 1 : index;
    const label = pad(hour);
    return { value: String(hour), label, searchText: label };
  });
  const minuteOptions: SelectOption[] = [...minuteValues]
    .sort((left, right) => left - right)
    .map((minute) => {
      const label = pad(minute);
      return { value: String(minute), label, searchText: label };
    });

  function setHour(nextHour: string) {
    const selectedHour = Number(nextHour);
    const normalized = hour12 ? (selectedHour % 12) + (period === "pm" ? 12 : 0) : selectedHour;
    onChange(`${pad(normalized)}:${pad(minutes)}`);
  }

  function setPeriodAndHour(nextPeriod: "am" | "pm") {
    const base = hours % 12;
    const normalized = nextPeriod === "pm" ? base + 12 : base;
    onChange(`${pad(normalized)}:${pad(minutes)}`);
  }

  return (
    <div className={cn("flex items-center gap-2", className)}>
      <div className="flex items-center gap-1.5">
        <div className="w-[4.5rem]">
          <Select
            {...(id ? { id } : {})}
            label="Hour"
            value={String(displayHour)}
            onValueChange={setHour}
            options={hourOptions}
            disabled={disabled}
          />
        </div>
        <span aria-hidden="true" className="text-sm font-medium text-muted-foreground">
          :
        </span>
        <div className="w-[4.5rem]">
          <Select
            label="Minute"
            value={String(minutes)}
            onValueChange={(nextMinute) => {
              onChange(`${pad(hours)}:${pad(Number(nextMinute))}`);
            }}
            options={minuteOptions}
            disabled={disabled}
          />
        </div>
      </div>
      {hour12 ? (
        <div
          role="group"
          aria-label="AM/PM"
          className="flex overflow-hidden rounded-md border border-border"
        >
          {(["am", "pm"] as const).map((option) => (
            <button
              key={option}
              type="button"
              disabled={disabled}
              aria-pressed={period === option}
              onClick={() => {
                setPeriodAndHour(option);
              }}
              className={cn(
                "h-[var(--control-h-md)] px-3 text-xs font-semibold uppercase transition-colors",
                period === option
                  ? "bg-accent text-accent-foreground"
                  : "bg-surface text-muted-foreground hover:bg-surface-2",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
                "disabled:cursor-not-allowed disabled:opacity-55",
              )}
            >
              {option}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
