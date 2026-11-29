"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";

import { Icon } from "@/components/icons/icon";
import { cn } from "@/lib/utils/cn";
import { IconButton } from "./icon-button";

export interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}

/**
 * A bottom sheet for mobile-style action panels, built on the native <dialog>
 * element so focus trapping, Escape and the top layer come from the platform.
 */
export function Sheet({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
}: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const previouslyFocused = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      previouslyFocused.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
      previouslyFocused.current?.focus();
      previouslyFocused.current = null;
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className={cn(
        "fixed inset-x-0 bottom-0 top-auto m-0 w-full max-w-none rounded-t-2xl border border-border bg-surface p-0 text-foreground shadow-xl",
        "backdrop:bg-[oklch(0.2_0.01_260_/_0.5)] backdrop:backdrop-blur-sm",
        "open:animate-[sheet-in_var(--motion-base)_var(--ease-out)]",
        className,
      )}
      onCancel={(event) => {
        event.preventDefault();
        onOpenChange(false);
      }}
      onClick={(event) => {
        if (event.target === ref.current) onOpenChange(false);
      }}
    >
      <div aria-hidden="true" className="mx-auto mt-2 h-1 w-10 rounded-full bg-border-strong" />
      <div className="flex items-start justify-between gap-4 px-5 pt-3">
        <div className="min-w-0">
          <h2 id={titleId} className="text-base font-semibold tracking-tight">
            {title}
          </h2>
          {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
        </div>
        <IconButton
          label="Close"
          size="sm"
          onClick={() => {
            onOpenChange(false);
          }}
        >
          <Icon name="x" size={16} />
        </IconButton>
      </div>
      <div className="max-h-[60vh] overflow-y-auto scrollbar-thin px-5 py-4 text-sm">
        {children}
      </div>
      {footer ? (
        <div className="flex justify-end gap-2 border-t border-border px-5 py-4">{footer}</div>
      ) : null}
    </dialog>
  );
}
