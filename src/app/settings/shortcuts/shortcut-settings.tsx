"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  SHORTCUTS,
  bindingFromKeyEvent,
  findShortcutConflict,
  formatBinding,
  isReservedBinding,
  type ShortcutActionId,
} from "@/lib/settings/shortcuts";
import { cn } from "@/lib/utils/cn";
import { updateKeyboardShortcutsAction } from "../actions";

type Bindings = Record<ShortcutActionId, string>;

function shortcutLabel(id: ShortcutActionId): string {
  return SHORTCUTS.find((shortcut) => shortcut.id === id)?.label ?? "Another action";
}

const subscribeToPlatform = () => () => {};
const getServerPlatform = () => false;
function getClientPlatform(): boolean {
  return /Mac|iPhone|iPad/u.test(navigator.userAgent);
}

export function ShortcutSettingsForm({ initial }: { initial: Bindings }) {
  const router = useRouter();
  const [values, setValues] = useState<Bindings>(initial);
  const [saved, setSaved] = useState<Bindings>(initial);
  const [recording, setRecording] = useState<ShortcutActionId | null>(null);
  const [message, setMessage] = useState("");
  const [captureMessage, setCaptureMessage] = useState("");
  const mac = useSyncExternalStore(subscribeToPlatform, getClientPlatform, getServerPlatform);
  const [pending, startTransition] = useTransition();

  // Capture the next keystroke while the owner rebinds an action.
  useEffect(() => {
    if (!recording) return;
    const action = recording;

    function onKeyDown(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();

      if (event.key === "Escape") {
        setRecording(null);
        setCaptureMessage("");
        return;
      }

      const binding = bindingFromKeyEvent(event);
      if (!binding) {
        setCaptureMessage("Press a letter, digit or supported key, optionally with modifiers.");
        return;
      }
      if (isReservedBinding(binding)) {
        setCaptureMessage("That combination is reserved by the browser. Choose another.");
        return;
      }

      const next = { ...values, [action]: binding };
      const conflict = findShortcutConflict(next, action);
      if (conflict) {
        setCaptureMessage(`Already used by “${shortcutLabel(conflict)}”. Choose another.`);
        return;
      }

      setValues(next);
      setRecording(null);
      setCaptureMessage("");
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [recording, values]);

  function save() {
    setMessage("");
    const attempted = values;
    startTransition(async () => {
      const result = await updateKeyboardShortcutsAction(attempted);
      if (!result.ok) {
        setValues(saved);
        setMessage(
          result.error === "conflict"
            ? "Two actions share a shortcut. The previous bindings were restored."
            : result.error === "reserved"
              ? "That shortcut is reserved by the browser. The previous bindings were restored."
              : "Could not save these shortcuts. The previous bindings were restored.",
        );
        return;
      }
      setSaved(attempted);
      setMessage("Keyboard shortcuts saved.");
      router.refresh();
    });
  }

  function resetAll() {
    setValues({ ...DEFAULT_SHORTCUT_BINDINGS });
    setRecording(null);
    setCaptureMessage("");
    setMessage("Defaults restored. Save to apply them.");
  }

  const groups: ReadonlyArray<{ name: "Mail" | "Navigation"; title: string }> = [
    { name: "Mail", title: "Mail actions" },
    { name: "Navigation", title: "Navigation" },
  ];

  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <section className="rounded-xl border border-border bg-surface p-6">
        <h2 className="text-lg font-semibold">Keyboard shortcuts</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Shortcuts work anywhere in the mailbox. Choose Change, then press the new combination.
          Single-letter shortcuts pause while you type in a field.
        </p>
        {recording ? (
          <p
            role="status"
            className="mt-4 rounded-lg border border-accent bg-accent-soft px-3 py-2 text-sm text-accent-soft-foreground"
          >
            Recording “{shortcutLabel(recording)}”. Press a combination, or Escape to cancel.
            {captureMessage ? <span className="mt-1 block text-xs">{captureMessage}</span> : null}
          </p>
        ) : message ? (
          <p role="status" className="mt-4 text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
      </section>

      {groups.map((group) => (
        <section key={group.name} className="rounded-xl border border-border bg-surface p-6">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
            {group.title}
          </h3>
          <ul className="mt-3 divide-y divide-border">
            {SHORTCUTS.filter((shortcut) => shortcut.group === group.name).map((shortcut) => {
              const value = values[shortcut.id];
              const isRecording = recording === shortcut.id;
              const changed = value !== DEFAULT_SHORTCUT_BINDINGS[shortcut.id];
              return (
                <li key={shortcut.id} className="flex flex-wrap items-center gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{shortcut.label}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{shortcut.description}</p>
                  </div>
                  <Kbd
                    className={cn(
                      "min-w-12 justify-center",
                      isRecording && "border-accent text-foreground",
                    )}
                  >
                    {isRecording ? "…" : formatBinding(value, mac)}
                  </Kbd>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={pending}
                    onClick={() => {
                      setRecording(shortcut.id);
                      setCaptureMessage("");
                      setMessage("");
                    }}
                  >
                    Change
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending || !changed}
                    onClick={() => {
                      setValues((current) => ({
                        ...current,
                        [shortcut.id]: DEFAULT_SHORTCUT_BINDINGS[shortcut.id],
                      }));
                      setMessage("Default restored. Save to apply it.");
                    }}
                  >
                    Reset
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" loading={pending}>
          Save changes
        </Button>
        <Button type="button" variant="secondary" disabled={pending} onClick={resetAll}>
          Reset all to defaults
        </Button>
      </div>
    </form>
  );
}
