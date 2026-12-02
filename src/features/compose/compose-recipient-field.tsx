"use client";

import { useEffect, useId, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { MAX_CONTACT_SUGGESTIONS, type ContactSuggestion } from "@/lib/mail/contacts";
import { parseRecipient, parseRecipientList, type DraftRecipient } from "@/lib/mail/compose";
import { cn } from "@/lib/utils/cn";

export interface RecipientFieldProps {
  label: string;
  value: DraftRecipient[];
  onChange: (value: DraftRecipient[]) => void;
  /** Addresses already used by another recipient field. */
  taken?: readonly string[];
  focusOnMount?: boolean;
  placeholder?: string;
}

const SUGGESTION_DELAY_MS = 180;

function readSuggestions(value: unknown): ContactSuggestion[] {
  if (!Array.isArray(value)) return [];
  const suggestions: ContactSuggestion[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const address = (entry as { address?: unknown }).address;
    const name = (entry as { name?: unknown }).name;
    if (typeof address !== "string") continue;
    suggestions.push({ address, name: typeof name === "string" ? name : null });
  }
  return suggestions;
}

/**
 * Recipient tokens with paste support and suggestions from past
 * correspondence. Invalid fragments stay in the input so the owner can correct
 * them; valid addresses never duplicate another field.
 */
export function RecipientField({
  label,
  value,
  onChange,
  taken = [],
  focusOnMount = false,
  placeholder,
}: RecipientFieldProps) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const listboxId = `${id}-suggestions`;
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusOnMount) inputRef.current?.focus();
  }, [focusOnMount]);

  useEffect(() => {
    const term = draft.trim();
    if (!term) return;

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetch(`/api/mail/contacts?q=${encodeURIComponent(term)}`, {
        headers: { accept: "application/json" },
        signal: controller.signal,
      })
        .then(async (response) => (response.ok ? ((await response.json()) as unknown) : null))
        .then((payload) => {
          if (controller.signal.aborted || !payload || typeof payload !== "object") return;
          const record = payload as { ok?: unknown; contacts?: unknown };
          if (record.ok !== true) return;
          const next = readSuggestions(record.contacts).slice(0, MAX_CONTACT_SUGGESTIONS);
          setSuggestions(next);
          setSuggestOpen(next.length > 0);
          setActiveIndex(-1);
        })
        .catch(() => {
          // Suggestions are an enhancement; a failed lookup stays silent.
        });
    }, SUGGESTION_DELAY_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [draft]);

  // Hide anyone already chosen here or in another field without refetching, and
  // never show suggestions for a term the owner has already typed past.
  const term = draft.trim().toLowerCase();
  const blocked = new Set(
    [...taken, ...value.map((recipient) => recipient.address)].map((address) =>
      address.toLowerCase(),
    ),
  );
  const visible = term
    ? suggestions
        .filter(
          (suggestion) =>
            !blocked.has(suggestion.address.toLowerCase()) &&
            (suggestion.address.toLowerCase().includes(term) ||
              (suggestion.name?.toLowerCase().includes(term) ?? false)),
        )
        .slice(0, MAX_CONTACT_SUGGESTIONS)
    : [];
  const active = activeIndex >= 0 && activeIndex < visible.length ? activeIndex : -1;
  const isOpen = suggestOpen && visible.length > 0;

  function addRecipients(recipients: readonly DraftRecipient[]): void {
    const next = [...value];
    const blockedAddresses = new Set(
      [...taken, ...value.map((recipient) => recipient.address)].map((address) =>
        address.toLowerCase(),
      ),
    );
    let duplicate: string | null = null;
    for (const recipient of recipients) {
      const key = recipient.address.toLowerCase();
      if (blockedAddresses.has(key)) {
        duplicate ??= recipient.address;
        continue;
      }
      blockedAddresses.add(key);
      next.push(recipient);
    }
    onChange(next);
    setError(duplicate ? `${duplicate} is already a recipient.` : null);
  }

  function commit(raw: string): void {
    const trimmed = raw
      .trim()
      .replace(/[;,]+$/u, "")
      .trim();
    if (!trimmed) {
      setDraft("");
      return;
    }
    const parsed = parseRecipient(trimmed);
    if (!parsed) {
      setError("Enter a valid email address.");
      return;
    }
    addRecipients([parsed]);
    setDraft("");
  }

  function choose(suggestion: ContactSuggestion): void {
    addRecipients([{ address: suggestion.address, name: suggestion.name }]);
    setDraft("");
    setSuggestions([]);
    setSuggestOpen(false);
    setActiveIndex(-1);
    inputRef.current?.focus();
  }

  function onPaste(event: ClipboardEvent<HTMLInputElement>): void {
    const text = event.clipboardData.getData("text");
    if (!text) return;
    event.preventDefault();
    const parsed = parseRecipientList(text);
    if (parsed.recipients.length > 0) addRecipients(parsed.recipients);
    if (parsed.invalid.length > 0) {
      setDraft(parsed.invalid.join(", "));
      setError(
        parsed.invalid.length === 1
          ? `“${parsed.invalid[0] ?? ""}” is not a valid address.`
          : `${String(parsed.invalid.length)} addresses could not be read.`,
      );
    } else if (parsed.recipients.length > 0) {
      setDraft("");
      setError(null);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowDown") {
      if (visible.length === 0) return;
      event.preventDefault();
      if (!isOpen) {
        setSuggestOpen(true);
        setActiveIndex(0);
      } else {
        setActiveIndex((current) => (current + 1) % visible.length);
      }
    } else if (event.key === "ArrowUp") {
      if (visible.length === 0) return;
      event.preventDefault();
      if (!isOpen) {
        setSuggestOpen(true);
        setActiveIndex(visible.length - 1);
      } else {
        setActiveIndex((current) => (current <= 0 ? visible.length - 1 : current - 1));
      }
    } else if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      const suggestion = event.key === "Enter" && isOpen && active >= 0 ? visible[active] : null;
      if (suggestion) {
        choose(suggestion);
      } else {
        commit(draft);
      }
    } else if (event.key === "Escape") {
      if (isOpen) {
        event.preventDefault();
        setSuggestOpen(false);
        setActiveIndex(-1);
        return;
      }
      setError(null);
      setDraft("");
    } else if (event.key === "Backspace" && !draft && value.length > 0) {
      event.preventDefault();
      onChange(value.slice(0, -1));
      setError(null);
    }
  }

  return (
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-start gap-2">
        <label
          htmlFor={id}
          className="mt-1.5 w-10 shrink-0 text-xs font-medium text-muted-foreground"
        >
          {label}
        </label>
        <div
          className={cn(
            "relative flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-1 rounded-md border bg-surface px-1.5 py-1 transition-colors",
            "focus-within:border-accent focus-within:ring-2 focus-within:ring-[var(--accent-ring)]",
            error ? "border-danger" : "border-border",
          )}
        >
          <ul className="contents">
            {value.map((recipient, index) => (
              <li
                key={`${recipient.address}-${String(index)}`}
                className="inline-flex max-w-full items-center gap-1 rounded-full bg-accent-soft py-0.5 pe-1 ps-2 text-xs text-accent-soft-foreground"
              >
                <span className="truncate" title={recipient.address} dir="auto">
                  {recipient.name ? `${recipient.name} (${recipient.address})` : recipient.address}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${recipient.address}`}
                  onClick={() => {
                    onChange(value.filter((_, itemIndex) => itemIndex !== index));
                    setError(null);
                  }}
                  className="rounded-full p-0.5 hover:bg-surface/50 hover:text-danger focus-visible:outline-2 focus-visible:outline-[var(--ring)]"
                >
                  <Icon name="x" size={11} />
                </button>
              </li>
            ))}
          </ul>
          <input
            id={id}
            ref={inputRef}
            type="text"
            role="combobox"
            inputMode="email"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="next"
            value={draft}
            placeholder={
              value.length === 0 ? (placeholder ?? `${label.toLowerCase()}@example.com`) : ""
            }
            aria-expanded={isOpen}
            aria-controls={isOpen ? listboxId : undefined}
            aria-activedescendant={
              isOpen && active >= 0 ? `${listboxId}-option-${String(active)}` : undefined
            }
            aria-autocomplete="list"
            aria-invalid={error ? true : undefined}
            aria-describedby={`${hintId}${error ? ` ${errorId}` : ""}`}
            onChange={(event) => {
              setDraft(event.target.value);
              setActiveIndex(-1);
              setError(null);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onBlur={() => {
              setSuggestOpen(false);
              setActiveIndex(-1);
              if (draft.trim()) commit(draft);
            }}
            className="min-w-24 flex-1 bg-transparent px-1 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
          {isOpen ? (
            <ul
              id={listboxId}
              role="listbox"
              aria-label={`${label} suggestions`}
              className="absolute inset-x-0 top-full z-30 mt-1 max-h-64 overflow-auto rounded-md border border-border bg-surface p-1 shadow-lg"
            >
              {visible.map((suggestion, index) => (
                <li
                  key={suggestion.address}
                  id={`${listboxId}-option-${String(index)}`}
                  role="option"
                  aria-selected={index === active}
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onMouseEnter={() => {
                    setActiveIndex(index);
                  }}
                  onClick={() => {
                    choose(suggestion);
                  }}
                  className={cn(
                    "flex cursor-pointer flex-col rounded px-2 py-1.5 text-sm",
                    index === active
                      ? "bg-accent-soft text-accent-soft-foreground"
                      : "hover:bg-surface-2",
                  )}
                >
                  <span className="truncate" dir="auto">
                    {suggestion.name ?? suggestion.address}
                  </span>
                  {suggestion.name ? (
                    <span className="truncate text-xs text-muted-foreground" dir="auto">
                      {suggestion.address}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
      <p id={hintId} className="sr-only">
        Press Enter or comma to add a recipient. Paste several addresses separated by commas,
        semicolons or new lines. Suggestions come from people you have corresponded with.
      </p>
      <p id={errorId} role="alert" className="ms-12 mt-1 min-h-4 text-xs text-danger">
        {error}
      </p>
    </div>
  );
}
