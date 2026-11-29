"use client";

import type { ReactNode } from "react";

import { cn } from "@/lib/utils/cn";

export type ToggleVariant = "solid" | "outline" | "ghost";
export type ToggleSize = "sm" | "md";

const VARIANTS: Record<ToggleVariant, string> = {
  solid: "bg-accent-soft text-accent-soft-foreground hover:bg-accent-soft",
  outline: "border border-border bg-surface hover:bg-surface-2 hover:border-border-strong",
  ghost: "bg-transparent hover:bg-surface-2",
};

const SIZES: Record<ToggleSize, string> = {
  sm: "h-7 gap-1.5 px-2 text-xs",
  md: "h-[var(--control-h-md)] gap-2 px-[var(--control-px)] text-sm",
};

export interface ToggleProps {
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
  children?: ReactNode;
  id?: string;
  /** Accessible name when the toggle has no visible text. */
  "aria-label"?: string;
  variant?: ToggleVariant;
  size?: ToggleSize;
  leadingIcon?: ReactNode;
  disabled?: boolean;
  className?: string;
}

/**
 * A pressable toggle button. State is exposed with `aria-pressed`, so assistive
 * technology announces it as a toggle and Enter/Space work natively.
 */
export function Toggle({
  pressed,
  onPressedChange,
  children,
  id,
  "aria-label": ariaLabel,
  variant = "outline",
  size = "md",
  leadingIcon,
  disabled = false,
  className,
}: ToggleProps) {
  return (
    <button
      id={id}
      type="button"
      aria-pressed={pressed}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => {
        onPressedChange(!pressed);
      }}
      className={cn(
        "inline-flex select-none items-center justify-center rounded-md font-medium transition-colors",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
        "disabled:cursor-not-allowed disabled:opacity-55",
        pressed
          ? "border border-accent bg-accent-soft text-accent-soft-foreground"
          : VARIANTS[variant],
        SIZES[size],
        className,
      )}
    >
      {leadingIcon ? <span aria-hidden="true">{leadingIcon}</span> : null}
      {children}
    </button>
  );
}
