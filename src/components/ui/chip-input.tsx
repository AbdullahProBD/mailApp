"use client";

import { useId, useState, type KeyboardEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { cn } from "@/lib/utils/cn";

export interface ChipInputProps {
  value: string[];
  onChange: (value: string[]) => void;
  label: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  validate?: (value: string) => boolean;
}

/** Editable tag list supporting Enter/comma to add and Backspace to remove. */
export function ChipInput({
  value,
  onChange,
  label,
  placeholder = "Add a tag…",
  disabled = false,
  className,
  validate,
}: ChipInputProps) {
  const [draft, setDraft] = useState("");
  const id = useId();

  function add(raw: string) {
    const next = raw.trim().replace(/,$/u, "").trim();
    if (!next || value.some((item) => item.toLocaleLowerCase() === next.toLocaleLowerCase())) {
      setDraft("");
      return;
    }
    if (validate && !validate(next)) return;
    onChange([...value, next]);
    setDraft("");
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      add(draft);
    } else if (event.key === "Backspace" && !draft && value.length > 0) {
      event.preventDefault();
      onChange(value.slice(0, -1));
    }
  }

  return (
    <div
      role="group"
      aria-label={label}
      className={cn(
        "flex min-h-[var(--control-h-md)] flex-wrap items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1.5 shadow-xs transition-colors",
        "focus-within:border-accent focus-within:ring-2 focus-within:ring-[var(--accent-ring)]",
        disabled && "cursor-not-allowed opacity-55",
        className,
      )}
    >
      <ul aria-label={`${label} tags`} className="contents">
        {value.map((item, index) => (
          <li
            key={`${item}-${String(index)}`}
            className="inline-flex h-6 items-center gap-1 rounded-full bg-accent-soft px-2 text-xs font-medium text-accent-soft-foreground"
          >
            <span>{item}</span>
            <button
              type="button"
              aria-label={`Remove ${item}`}
              disabled={disabled}
              onClick={() => {
                onChange(value.filter((_, itemIndex) => itemIndex !== index));
              }}
              className="rounded-full hover:text-danger focus-visible:outline-2 focus-visible:outline-[var(--ring)] disabled:cursor-not-allowed"
            >
              <Icon name="x" size={12} />
            </button>
          </li>
        ))}
      </ul>
      <input
        id={id}
        aria-label={label}
        aria-describedby={`${id}-hint`}
        disabled={disabled}
        value={draft}
        placeholder={value.length ? "Add…" : placeholder}
        onChange={(event) => {
          setDraft(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (draft.trim()) add(draft);
        }}
        className="min-w-24 flex-1 bg-transparent px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
      />
      <span id={`${id}-hint`} className="sr-only">
        Press Enter or comma to add a tag. Press Backspace in the empty field to remove the last
        tag.
      </span>
    </div>
  );
}
