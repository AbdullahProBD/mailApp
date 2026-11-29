"use client";

import type { HTMLAttributes } from "react";

import { cn } from "@/lib/utils/cn";

export interface ScrollAreaProps extends HTMLAttributes<HTMLDivElement> {
  /** Accessible name for the scrollable region. */
  label: string;
}

/**
 * A themed scroll region: thin auto-hiding overlay scrollbar (see the
 * `.scrollbar-thin` utility) that is reachable by keyboard so arrow, Page and
 * Home/End keys scroll it without a pointer.
 */
export function ScrollArea({
  label,
  className,
  tabIndex = 0,
  children,
  ...props
}: ScrollAreaProps) {
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={tabIndex}
      className={cn(
        "scrollbar-thin overflow-y-auto overscroll-contain rounded-lg border border-border bg-surface p-4 text-sm",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}
