"use client";

import type { ReactNode } from "react";

import { Icon } from "@/components/icons/icon";
import { Button, type ButtonSize, type ButtonVariant } from "@/components/ui/button";
import { DropdownMenu, type MenuEntry } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils/cn";

export interface SplitButtonProps {
  label: string;
  onClick: () => void;
  menuLabel: string;
  items: MenuEntry[];
  variant?: ButtonVariant;
  size?: ButtonSize;
  leadingIcon?: ReactNode;
  disabled?: boolean;
  className?: string;
}

/** A primary action paired with a menu of related alternative actions. */
export function SplitButton({
  label,
  onClick,
  menuLabel,
  items,
  variant = "primary",
  size = "md",
  leadingIcon,
  disabled = false,
  className,
}: SplitButtonProps) {
  const triggerClassName = cn(
    "inline-flex h-[var(--control-h-md)] items-center justify-center rounded-r-md px-2 text-accent-foreground transition-colors",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
    variant === "primary" && "bg-accent hover:bg-accent-hover",
    variant === "secondary" &&
      "border border-l-0 border-border bg-surface text-foreground hover:bg-surface-2",
    variant === "ghost" && "text-foreground hover:bg-surface-2",
    variant === "danger" && "bg-danger text-danger-foreground hover:brightness-110",
    size === "sm" && "h-[var(--control-h-sm)]",
    size === "lg" && "h-[var(--control-h-lg)]",
  );

  return (
    <div role="group" aria-label={label} className={cn("inline-flex items-stretch", className)}>
      <Button
        variant={variant}
        size={size}
        leadingIcon={leadingIcon}
        disabled={disabled}
        className="rounded-r-none border-r border-r-white/20"
        onClick={onClick}
      >
        {label}
      </Button>
      {disabled ? (
        <span aria-hidden="true" className={cn(triggerClassName, "cursor-not-allowed opacity-55")}>
          <Icon name="chevron-down" size={16} />
        </span>
      ) : (
        <DropdownMenu
          trigger={<Icon name="chevron-down" size={16} />}
          triggerLabel={menuLabel}
          items={items}
          triggerClassName={triggerClassName}
        />
      )}
    </div>
  );
}
