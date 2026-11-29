"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  READING_PANE_POSITIONS,
  REMOTE_IMAGE_POLICIES,
  type ReadingPanePosition,
  type ReadingPreferences,
  type RemoteImagePolicy,
} from "@/lib/settings/preferences";
import { updateReadingSettingsAction } from "../actions";

const POLICY_LABELS: Record<RemoteImagePolicy, string> = {
  block: "Block remote images",
  ask: "Ask before loading images",
  always: "Always load images",
};

const PANE_LABELS: Record<ReadingPanePosition, string> = {
  right: "Right of the list",
  bottom: "Below the list",
  off: "No reading pane",
};

const selectClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

export function ReadingSettingsForm({ initial }: { initial: ReadingPreferences }) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  function save() {
    setMessage("");
    const attempted = values;
    startTransition(async () => {
      const result = await updateReadingSettingsAction(attempted);
      if (!result.ok) {
        setValues(saved);
        setMessage("Could not save these settings. The previous values were restored.");
        return;
      }
      setSaved(attempted);
      setMessage("Reading settings saved.");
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
        <h2 className="text-lg font-semibold">Reading</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          How messages open, how threads are grouped and when they are marked as read.
        </p>
      </div>

      <label className="block max-w-sm text-sm font-medium">
        Remote images
        <select
          className={selectClass}
          value={values.remoteImagePolicy}
          onChange={(event) => {
            setValues({ ...values, remoteImagePolicy: event.target.value as RemoteImagePolicy });
          }}
        >
          {REMOTE_IMAGE_POLICIES.map((policy) => (
            <option key={policy} value={policy}>
              {POLICY_LABELS[policy]}
            </option>
          ))}
        </select>
      </label>

      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">Conversation view</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Group replies into one thread instead of listing every message.
          </p>
        </div>
        <Switch
          checked={values.conversationView}
          onCheckedChange={(checked) => {
            setValues({ ...values, conversationView: checked });
          }}
          aria-label="Conversation view"
        />
      </div>

      <label className="block max-w-sm text-sm font-medium">
        Mark as read after (seconds)
        <input
          type="number"
          min={0}
          max={60}
          required
          className={selectClass}
          value={values.markReadDelaySeconds}
          onChange={(event) => {
            setValues({ ...values, markReadDelaySeconds: Number(event.target.value) });
          }}
        />
        <span className="mt-1 block text-xs font-normal text-muted-foreground">
          0 marks the message as soon as it opens.
        </span>
      </label>

      <label className="block max-w-sm text-sm font-medium">
        Reading pane
        <select
          className={selectClass}
          value={values.readingPanePosition}
          onChange={(event) => {
            setValues({
              ...values,
              readingPanePosition: event.target.value as ReadingPanePosition,
            });
          }}
        >
          {READING_PANE_POSITIONS.map((position) => (
            <option key={position} value={position}>
              {PANE_LABELS[position]}
            </option>
          ))}
        </select>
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
