"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { formatDate, formatTime } from "@/lib/datetime/format";
import { TimezoneSelect } from "@/components/ui/timezone-select";
import { updateTimeFormatsAction } from "../actions";

export type DateOrder = "dmy" | "mdy" | "ymd";

export interface TimeFormatValues {
  timezone: string;
  hourCycle: 12 | 24;
  dateFormat: DateOrder;
  weekStartsOn: number;
}

const DATE_ORDERS: ReadonlyArray<{ value: DateOrder; label: string }> = [
  { value: "dmy", label: "Day, month, year" },
  { value: "mdy", label: "Month, day, year" },
  { value: "ymd", label: "Year, month, day" },
];

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function TimeFormatsForm({
  initial,
  locale,
  nowIso,
}: {
  initial: TimeFormatValues;
  locale: string;
  nowIso: string;
}) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  const now = new Date(nowIso);
  const preview = `${formatDate(now, {
    timeZone: values.timezone,
    dateFormat: values.dateFormat,
    locale,
  })} · ${formatTime(now, {
    timeZone: values.timezone,
    hourCycle: values.hourCycle,
    locale,
  })} · ${values.timezone}`;

  function save() {
    setMessage("");
    const attempted = values;
    startTransition(async () => {
      const result = await updateTimeFormatsAction(attempted);
      if (!result.ok) {
        // Roll back the optimistic local change to the last saved values.
        setValues(saved);
        setMessage("Could not save these settings. The previous values were restored.");
        return;
      }
      setSaved(attempted);
      setMessage("Time and format settings saved.");
      router.refresh();
    });
  }

  function update<Key extends keyof TimeFormatValues>(key: Key, value: TimeFormatValues[Key]) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  return (
    <form
      className="space-y-6 rounded-xl border border-border bg-surface p-6"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div>
        <h2 className="text-lg font-semibold">Time zone and formats</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Dates and times are stored as UTC instants and displayed in the zone you choose here.
        </p>
      </div>

      <div>
        <p className="text-sm font-medium">Default time zone</p>
        <div className="mt-2 max-w-sm">
          <TimezoneSelect
            value={values.timezone}
            onChange={(zone) => {
              update("timezone", zone);
            }}
          />
        </div>
      </div>

      <fieldset>
        <legend className="text-sm font-medium">Clock</legend>
        <div className="mt-2 flex flex-wrap gap-4">
          {([24, 12] as const).map((cycle) => (
            <label key={cycle} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="hour-cycle"
                value={cycle}
                checked={values.hourCycle === cycle}
                onChange={() => {
                  update("hourCycle", cycle);
                }}
                className="size-4 accent-accent"
              />
              {cycle === 24 ? "24-hour (21:05)" : "12-hour (9:05 PM)"}
            </label>
          ))}
        </div>
      </fieldset>

      <label className="block max-w-sm text-sm font-medium">
        Date order
        <select
          className="mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]"
          value={values.dateFormat}
          onChange={(event) => {
            update("dateFormat", event.target.value as DateOrder);
          }}
        >
          {DATE_ORDERS.map((order) => (
            <option key={order.value} value={order.value}>
              {order.label}
            </option>
          ))}
        </select>
      </label>

      <label className="block max-w-sm text-sm font-medium">
        First day of the week
        <select
          className="mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]"
          value={values.weekStartsOn}
          onChange={(event) => {
            update("weekStartsOn", Number(event.target.value));
          }}
        >
          {WEEKDAYS.map((day, index) => (
            <option key={day} value={index}>
              {day}
            </option>
          ))}
        </select>
      </label>

      <div className="rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm text-muted-foreground">
        Preview: <span className="text-foreground">{preview}</span>
      </div>

      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" loading={pending}>
          Save changes
        </Button>
        {message ? (
          <p role="status" className="text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
      </div>
    </form>
  );
}
