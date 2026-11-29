"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { NotificationPreferences } from "@/lib/settings/preferences";
import { updateNotificationSettingsAction } from "../actions";

const timeClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)] disabled:cursor-not-allowed disabled:opacity-55";

export function NotificationSettingsForm({ initial }: { initial: NotificationPreferences }) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  function save() {
    setMessage("");
    const attempted = values;
    startTransition(async () => {
      const result = await updateNotificationSettingsAction(attempted);
      if (!result.ok) {
        setValues(saved);
        setMessage("Could not save these settings. The previous values were restored.");
        return;
      }
      setSaved(attempted);
      setMessage("Notification settings saved.");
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
        <h2 className="text-lg font-semibold">Notifications</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose how MailApp tells you about new mail and reminders.
        </p>
      </div>

      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">In-app notifications</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Show a notice inside MailApp when new mail arrives.
          </p>
        </div>
        <Switch
          checked={values.inApp}
          onCheckedChange={(checked) => {
            setValues({ ...values, inApp: checked });
          }}
          aria-label="In-app notifications"
        />
      </div>

      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">Browser push</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Ask the browser for permission and show desktop notifications.
          </p>
        </div>
        <Switch
          checked={values.browserPush}
          onCheckedChange={(checked) => {
            setValues({ ...values, browserPush: checked });
          }}
          aria-label="Browser push notifications"
        />
      </div>

      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm font-medium">Quiet hours</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Pause non-urgent notifications during this window.
          </p>
        </div>
        <Switch
          checked={values.quietHoursEnabled}
          onCheckedChange={(checked) => {
            setValues({ ...values, quietHoursEnabled: checked });
          }}
          aria-label="Quiet hours"
        />
      </div>

      <div className="grid max-w-md grid-cols-2 gap-4">
        <label className="block text-sm font-medium">
          Quiet hours start
          <input
            type="time"
            required
            disabled={!values.quietHoursEnabled}
            className={timeClass}
            value={values.quietHoursStart}
            onChange={(event) => {
              setValues({ ...values, quietHoursStart: event.target.value });
            }}
          />
        </label>
        <label className="block text-sm font-medium">
          Quiet hours end
          <input
            type="time"
            required
            disabled={!values.quietHoursEnabled}
            className={timeClass}
            value={values.quietHoursEnd}
            onChange={(event) => {
              setValues({ ...values, quietHoursEnd: event.target.value });
            }}
          />
        </label>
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
