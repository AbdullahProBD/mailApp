"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { DRIP_INTERVAL_PRESETS, type SchedulingPreferences } from "@/lib/settings/preferences";
import { cn } from "@/lib/utils/cn";
import { updateSchedulingSettingsAction } from "../actions";

const inputClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${String(seconds)} s`;
  return `${String(seconds / 60)} min`;
}

export function SchedulingSettingsForm({ initial }: { initial: SchedulingPreferences }) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  function save() {
    setMessage("");
    const attempted = values;
    startTransition(async () => {
      const result = await updateSchedulingSettingsAction(attempted);
      if (!result.ok) {
        setValues(saved);
        setMessage("Could not save these settings. The previous values were restored.");
        return;
      }
      setSaved(attempted);
      setMessage("Scheduling settings saved.");
      router.refresh();
    });
  }

  return (
    <form
      className="space-y-7 rounded-xl border border-border bg-surface p-6"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div>
        <h2 className="text-lg font-semibold">Scheduling defaults</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Used when you create a drip batch or schedule mail. Server-side limits still apply.
        </p>
      </div>

      <div>
        <p className="text-sm font-medium">Default spacing between messages</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {DRIP_INTERVAL_PRESETS.map((seconds) => (
            <button
              key={seconds}
              type="button"
              aria-pressed={values.dripIntervalSeconds === seconds}
              onClick={() => {
                setValues({ ...values, dripIntervalSeconds: seconds });
              }}
              className={cn(
                "rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
                values.dripIntervalSeconds === seconds
                  ? "border-accent bg-accent-soft text-accent-soft-foreground"
                  : "border-border bg-surface text-muted-foreground hover:bg-surface-2 hover:text-foreground",
              )}
            >
              {formatSeconds(seconds)}
            </button>
          ))}
        </div>
        <label className="mt-3 block max-w-xs text-sm font-medium">
          Custom spacing (seconds)
          <input
            type="number"
            min={5}
            max={3600}
            required
            className={inputClass}
            value={values.dripIntervalSeconds}
            onChange={(event) => {
              setValues({ ...values, dripIntervalSeconds: Number(event.target.value) });
            }}
          />
        </label>
      </div>

      <label className="block max-w-xs text-sm font-medium">
        Daily send cap per account
        <input
          type="number"
          min={1}
          max={100000}
          required
          className={inputClass}
          value={values.dailySendCap}
          onChange={(event) => {
            setValues({ ...values, dailySendCap: Number(event.target.value) });
          }}
        />
        <span className="mt-1 block text-xs font-normal text-muted-foreground">
          Applies to every account for the current UTC day; a change takes effect on the next send.
        </span>
      </label>

      <label className="block max-w-xs text-sm font-medium">
        Late-send threshold (minutes)
        <input
          type="number"
          min={0}
          max={1440}
          required
          className={inputClass}
          value={values.lateSendThresholdMinutes}
          onChange={(event) => {
            setValues({ ...values, lateSendThresholdMinutes: Number(event.target.value) });
          }}
        />
        <span className="mt-1 block text-xs font-normal text-muted-foreground">
          Warn when a scheduled time is further in the past than this.
        </span>
      </label>

      <label className="block max-w-xs text-sm font-medium">
        Maximum batch size
        <input
          type="number"
          min={1}
          max={500}
          required
          className={inputClass}
          value={values.maxBatchSize}
          onChange={(event) => {
            setValues({ ...values, maxBatchSize: Number(event.target.value) });
          }}
        />
        <span className="mt-1 block text-xs font-normal text-muted-foreground">
          Never more than 500 messages per batch.
        </span>
      </label>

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
