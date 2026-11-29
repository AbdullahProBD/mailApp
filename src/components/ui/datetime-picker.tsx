"use client";

import { Button } from "@/components/ui/button";
import {
  isDateTimePresetWithinBounds,
  resolveDateTimePreset,
  type DateTimePreset,
} from "@/lib/datetime/presets";
import { Calendar } from "./calendar";
import { TimePicker } from "./time-picker";
import { TimezoneSelect } from "./timezone-select";
import {
  dateKeyInZone,
  dateTimePartsInZone,
  type DateTimeParts,
  type DateTimeValue,
  zonedTimeToUtc,
} from "@/lib/datetime/timezone";

export interface DateTimePickerProps {
  /** The resolved UTC instant and the IANA zone used to interpret/display it. */
  value: DateTimeValue;
  onChange: (value: DateTimeValue) => void;
  hour12?: boolean;
  minuteStep?: number;
  minDate?: string;
  maxDate?: string;
  /** Override current time for deterministic presets and tests. */
  now?: Date;
  className?: string;
}

function resolve(parts: DateTimeParts, timeZone: string): DateTimeValue {
  return {
    instant: zonedTimeToUtc({ ...parts, second: 0 }, timeZone),
    timeZone,
  };
}

/**
 * An instant-first date/time picker. Every edit resolves the selected wall time
 * in its IANA zone and reports the resulting UTC instant together with that zone.
 */
export function DateTimePicker({
  value,
  onChange,
  hour12 = false,
  minuteStep = 5,
  minDate,
  maxDate,
  now,
  className,
}: DateTimePickerProps) {
  const parts = dateTimePartsInZone(value.instant, value.timeZone);
  const date = dateKeyInZone(value.instant, value.timeZone);
  const presetNow = now ?? new Date();
  const presetDisabled = (preset: DateTimePreset) =>
    !isDateTimePresetWithinBounds(preset, value.timeZone, presetNow, minDate, maxDate);

  function update(nextParts: DateTimeParts, timeZone = value.timeZone) {
    onChange(resolve({ ...nextParts, second: 0 }, timeZone));
  }

  function applyPreset(preset: DateTimePreset) {
    const currentTime = now ?? new Date();
    if (!isDateTimePresetWithinBounds(preset, value.timeZone, currentTime, minDate, maxDate))
      return;
    onChange(resolveDateTimePreset(preset, value.timeZone, currentTime));
  }

  return (
    <div className={className}>
      <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Date and time presets">
        <Button
          variant="secondary"
          size="sm"
          disabled={presetDisabled("later-today")}
          onClick={() => {
            applyPreset("later-today");
          }}
        >
          Later today
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={presetDisabled("tomorrow-morning")}
          onClick={() => {
            applyPreset("tomorrow-morning");
          }}
        >
          Tomorrow morning
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={presetDisabled("next-monday")}
          onClick={() => {
            applyPreset("next-monday");
          }}
        >
          Next Monday
        </Button>
      </div>
      <div className="rounded-xl border border-border bg-surface p-4">
        <Calendar
          value={date}
          onChange={(nextDate) => {
            const [year, month, day] = nextDate.split("-").map(Number);
            update({
              ...parts,
              year: year ?? parts.year,
              month: month ?? parts.month,
              day: day ?? parts.day,
            });
          }}
          min={minDate}
          max={maxDate}
        />
      </div>
      <div className="mt-4 flex flex-wrap items-end gap-4">
        <div>
          <p className="mb-1.5 text-sm font-medium">Time</p>
          <TimePicker
            value={`${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`}
            onChange={(nextTime) => {
              const [hour, minute] = nextTime.split(":").map(Number);
              update({
                ...parts,
                hour: hour ?? parts.hour,
                minute: minute ?? parts.minute,
                second: 0,
              });
            }}
            hour12={hour12}
            minuteStep={minuteStep}
          />
        </div>
        <div className="min-w-56 flex-1">
          <p className="mb-1.5 text-sm font-medium">Time zone</p>
          <TimezoneSelect
            value={value.timeZone}
            onChange={(nextTimeZone) => {
              update(parts, nextTimeZone);
            }}
          />
        </div>
      </div>
    </div>
  );
}
