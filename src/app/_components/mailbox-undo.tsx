"use client";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icons/icon";

export interface UndoToastProps {
  message: string;
  busy: boolean;
  onUndo: () => void;
  onDismiss: () => void;
}

/** Bottom-of-viewport confirmation with a real undo action. */
export function UndoToast({ message, busy, onUndo, onDismiss }: UndoToastProps) {
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex justify-center px-4">
      <div
        role="group"
        aria-label="Action applied"
        className="pointer-events-auto flex w-full max-w-md items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3 shadow-lg"
      >
        <Icon name="check-circle" size={18} className="shrink-0 text-success" />
        <p className="min-w-0 flex-1 text-sm text-foreground">{message}</p>
        <Button
          size="sm"
          variant="ghost"
          loading={busy}
          disabled={busy}
          onClick={onUndo}
          className="shrink-0 font-semibold"
        >
          Undo
        </Button>
        <button
          type="button"
          aria-label="Dismiss"
          disabled={busy}
          onClick={onDismiss}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)] disabled:opacity-50"
        >
          <Icon name="x" size={15} />
        </button>
      </div>
    </div>
  );
}
