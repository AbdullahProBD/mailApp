"use client";

import { useState } from "react";

import { Icon } from "@/components/icons/icon";
import { Popover } from "@/components/ui/popover";
import { cn } from "@/lib/utils/cn";
import { useCompose } from "./compose-provider";

const TRIGGER_CLASS =
  "inline-flex h-[var(--control-h-sm)] select-none items-center justify-center gap-1.5 rounded-md bg-accent px-[calc(var(--control-px)*0.75)] text-2xs font-medium text-accent-foreground shadow-sm transition-colors duration-[var(--motion-fast)] hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)] disabled:cursor-not-allowed disabled:opacity-55";

/** Header action that starts a new draft and opens its composer window. */
export function ComposeButton() {
  const { bootstrap, canCompose, creating, openNew } = useCompose();
  const [open, setOpen] = useState(false);

  if (bootstrap.accounts.length <= 1) {
    return (
      <button
        type="button"
        disabled={!canCompose || creating}
        title={canCompose ? "Compose a new message" : "Connect a mail account first"}
        onClick={() => {
          void openNew();
        }}
        className={TRIGGER_CLASS}
      >
        <Icon name="edit" size={14} />
        Compose
      </button>
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={
        <span className="inline-flex items-center gap-1.5">
          <Icon name="edit" size={14} />
          Compose
        </span>
      }
      triggerLabel="Choose the account to compose from"
      triggerClassName={TRIGGER_CLASS}
      align="end"
      className="w-72"
    >
      {(close) => (
        <div className="grid gap-0.5 p-1">
          <p className="px-2 pb-1 text-2xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            Compose from
          </p>
          {bootstrap.accounts.map((account) => (
            <button
              key={account.id}
              type="button"
              onClick={() => {
                setOpen(false);
                close();
                void openNew(account.id);
              }}
              className={cn(
                "flex items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors",
                "hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none",
              )}
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: account.iconColor ?? "var(--accent)" }}
              />
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium text-foreground">
                  {account.displayName}
                </span>
                <span className="block truncate text-2xs text-muted-foreground">
                  {account.address}
                </span>
              </span>
              {account.isDefaultSender ? (
                <span className="ms-auto shrink-0 rounded-full bg-surface-3 px-1.5 py-0.5 text-2xs text-muted-foreground">
                  Default
                </span>
              ) : null}
            </button>
          ))}
        </div>
      )}
    </Popover>
  );
}
