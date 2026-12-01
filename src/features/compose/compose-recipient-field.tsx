"use client";

import { useEffect, useId, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";

import { Icon } from "@/components/icons/icon";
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

/**
 * Recipient tokens with paste support. Invalid fragments stay in the input so
 * the owner can correct them; valid addresses never duplicate another field.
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
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusOnMount) inputRef.current?.focus();
  }, [focusOnMount]);

  function addRecipients(recipients: readonly DraftRecipient[]): void {
    const next = [...value];
    const blocked = new Set(
      [...taken, ...value.map((recipient) => recipient.address)].map((address) =>
        address.toLowerCase(),
      ),
    );
    let duplicate: string | null = null;
    for (const recipient of recipients) {
      const key = recipient.address.toLowerCase();
      if (blocked.has(key)) {
        duplicate ??= recipient.address;
        continue;
      }
      blocked.add(key);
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
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commit(draft);
    } else if (event.key === "Backspace" && !draft && value.length > 0) {
      event.preventDefault();
      onChange(value.slice(0, -1));
      setError(null);
    } else if (event.key === "Escape") {
      setError(null);
      setDraft("");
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
            "flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-1 rounded-md border bg-surface px-1.5 py-1 transition-colors",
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
            inputMode="email"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="next"
            value={draft}
            placeholder={
              value.length === 0 ? (placeholder ?? `${label.toLowerCase()}@example.com`) : ""
            }
            aria-invalid={error ? true : undefined}
            aria-describedby={`${hintId}${error ? ` ${errorId}` : ""}`}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onBlur={() => {
              if (draft.trim()) commit(draft);
            }}
            className="min-w-24 flex-1 bg-transparent px-1 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
      </div>
      <p id={hintId} className="sr-only">
        Press Enter or comma to add a recipient. Paste several addresses separated by commas,
        semicolons or new lines.
      </p>
      <p id={errorId} role="alert" className="ms-12 mt-1 min-h-4 text-xs text-danger">
        {error}
      </p>
    </div>
  );
}
