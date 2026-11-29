"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { groupComboboxOptions, type ComboboxOption } from "@/components/ui/combobox";
import { cn } from "@/lib/utils/cn";

export interface MultiSelectProps {
  value: string[];
  onChange: (value: string[]) => void;
  options: ComboboxOption[];
  label: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

/** Searchable multi-select with removable chips and a keyboard-operated listbox. */
export function MultiSelect({
  value,
  onChange,
  options,
  label,
  placeholder = "Search…",
  disabled = false,
  className,
}: MultiSelectProps) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const filtered = options.filter((option) => {
    const normalized = query.trim().toLocaleLowerCase();
    return (
      !normalized ||
      option.label.toLocaleLowerCase().includes(normalized) ||
      option.keywords?.some((keyword) => keyword.toLocaleLowerCase().includes(normalized))
    );
  });

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  function toggle(option: ComboboxOption) {
    if (option.disabled) return;
    onChange(
      value.includes(option.value)
        ? value.filter((item) => item !== option.value)
        : [...value, option.value],
    );
  }

  const firstEnabledIndex = filtered.findIndex((option) => !option.disabled);
  const activeOption = filtered[activeIndex];
  const activeIndexIsEnabled = activeOption !== undefined && !activeOption.disabled;
  const currentActiveIndex = activeIndexIsEnabled ? activeIndex : firstEnabledIndex;
  const active = filtered[currentActiveIndex];
  const groups = groupComboboxOptions(filtered);

  function moveActive(direction: 1 | -1) {
    const enabledIndices = filtered.flatMap((option, index) => (option.disabled ? [] : [index]));
    if (enabledIndices.length === 0) {
      return;
    }
    const currentPosition = enabledIndices.indexOf(currentActiveIndex);
    const nextPosition =
      (currentPosition + direction + enabledIndices.length) % enabledIndices.length;
    setActiveIndex(enabledIndices[nextPosition] ?? enabledIndices[0] ?? 0);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setActiveIndex(firstEnabledIndex);
        setOpen(true);
      } else {
        moveActive(1);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        const lastEnabledIndex = filtered.findLastIndex((option) => !option.disabled);
        setActiveIndex(lastEnabledIndex);
        setOpen(true);
      } else {
        moveActive(-1);
      }
    } else if (event.key === "Enter" && open) {
      event.preventDefault();
      const option = filtered[currentActiveIndex];
      if (option) toggle(option);
    } else if (event.key === "Escape" || event.key === "Tab") {
      setOpen(false);
    } else if (event.key === "Backspace" && !query && value.length > 0) {
      event.preventDefault();
      onChange(value.slice(0, -1));
    }
  }
  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <div
        className={cn(
          "flex min-h-[var(--control-h-md)] flex-wrap items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1.5 shadow-xs",
          "focus-within:border-accent focus-within:ring-2 focus-within:ring-[var(--accent-ring)]",
          disabled && "cursor-not-allowed opacity-55",
        )}
      >
        <ul aria-label={`${label} selected`} className="contents">
          {value.map((item) => {
            const option = options.find((candidate) => candidate.value === item);
            const text = option?.label ?? item;
            return (
              <li
                key={item}
                className="inline-flex h-6 items-center gap-1 rounded-full bg-accent-soft px-2 text-xs font-medium text-accent-soft-foreground"
              >
                {option?.icon ? <Icon name={option.icon} size={12} /> : null}
                {text}
                <button
                  type="button"
                  aria-label={`Remove ${text}`}
                  disabled={disabled}
                  onClick={() => {
                    onChange(value.filter((selected) => selected !== item));
                  }}
                  className="rounded-full hover:text-danger focus-visible:outline-2 focus-visible:outline-[var(--ring)]"
                >
                  <Icon name="x" size={12} />
                </button>
              </li>
            );
          })}
        </ul>
        <input
          ref={inputRef}
          role="combobox"
          aria-label={label}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? `${id}-listbox` : undefined}
          aria-activedescendant={
            open && active ? `${id}-option-${String(currentActiveIndex)}` : undefined
          }
          aria-autocomplete="list"
          disabled={disabled}
          value={query}
          placeholder={value.length ? "Add…" : placeholder}
          onFocus={() => {
            if (!disabled) setOpen(true);
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
            setOpen(true);
          }}
          onKeyDown={onKeyDown}
          className="min-w-24 flex-1 bg-transparent px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
      </div>
      {open ? (
        <div
          id={`${id}-listbox`}
          role="listbox"
          aria-label={label}
          aria-multiselectable="true"
          className="absolute z-[var(--z-dropdown)] mt-1 max-h-64 w-full overflow-y-auto scrollbar-thin rounded-lg border border-border bg-surface p-1.5 shadow-lg"
        >
          {filtered.length === 0 ? (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">No results</p>
          ) : (
            groups.map((group) => {
              const entries = group.entries.map(({ option, index }) => (
                <div
                  key={option.value}
                  id={`${id}-option-${String(index)}`}
                  role="option"
                  aria-selected={value.includes(option.value)}
                  aria-disabled={option.disabled || undefined}
                  onPointerMove={() => {
                    setActiveIndex(index);
                  }}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    toggle(option);
                  }}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors",
                    currentActiveIndex === index && "bg-surface-2",
                    option.disabled && "cursor-not-allowed opacity-50",
                  )}
                >
                  {option.icon ? <Icon name={option.icon} size={16} /> : null}
                  <span className="flex-1">{option.label}</span>
                  {value.includes(option.value) ? <Icon name="check" size={16} /> : null}
                </div>
              ));
              if (!group.name) return entries;
              return (
                <div key={group.name} role="group" aria-label={group.name}>
                  <p className="px-2 py-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {group.name}
                  </p>
                  {entries}
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}
