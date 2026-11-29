"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import {
  REPLY_BEHAVIORS,
  type ComposingPreferences,
  type ReplyBehavior,
} from "@/lib/settings/preferences";
import { updateComposingSettingsAction } from "../actions";

const REPLY_LABELS: Record<ReplyBehavior, string> = {
  reply: "Reply to the sender",
  reply_all: "Reply to everyone",
};

const selectClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

export function ComposingSettingsForm({ initial }: { initial: ComposingPreferences }) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  function save() {
    setMessage("");
    const attempted = values;
    startTransition(async () => {
      const result = await updateComposingSettingsAction(attempted);
      if (!result.ok) {
        setValues(saved);
        setMessage("Could not save these settings. The previous values were restored.");
        return;
      }
      setSaved(attempted);
      setMessage("Composing settings saved.");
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
        <h2 className="text-lg font-semibold">Composing</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Defaults for replies and the window in which a sent message can be undone.
        </p>
      </div>

      <label className="block max-w-sm text-sm font-medium">
        Reply action
        <select
          className={selectClass}
          value={values.replyBehavior}
          onChange={(event) => {
            setValues({ ...values, replyBehavior: event.target.value as ReplyBehavior });
          }}
        >
          {REPLY_BEHAVIORS.map((behavior) => (
            <option key={behavior} value={behavior}>
              {REPLY_LABELS[behavior]}
            </option>
          ))}
        </select>
      </label>

      <label className="block max-w-sm text-sm font-medium">
        Undo send window (seconds)
        <input
          type="number"
          min={5}
          max={30}
          required
          className={selectClass}
          value={values.undoSendSeconds}
          onChange={(event) => {
            setValues({ ...values, undoSendSeconds: Number(event.target.value) });
          }}
        />
        <span className="mt-1 block text-xs font-normal text-muted-foreground">
          Between 5 and 30 seconds. A longer window delays delivery by that amount.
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
