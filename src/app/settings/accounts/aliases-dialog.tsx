"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type SubmitEvent } from "react";

import { Icon } from "@/components/icons/icon";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils/cn";
import {
  createAliasAction,
  deleteAliasAction,
  setDefaultAliasAction,
  updateAliasAction,
} from "./alias-actions";

export interface AliasView {
  id: string;
  address: string;
  displayName: string | null;
  isDefault: boolean;
}

export interface AliasAccountView {
  id: string;
  address: string;
  displayName: string;
  aliases: AliasView[];
}

const inputClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none transition-colors focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

export function AliasesDialog({
  account,
  onClose,
}: {
  account: AliasAccountView;
  onClose: () => void;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<AliasView | null>(null);
  const [address, setAddress] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  function resetForm() {
    setEditing(null);
    setAddress("");
    setDisplayName("");
    setIsDefault(false);
  }

  function edit(alias: AliasView) {
    setEditing(alias);
    setAddress(alias.address);
    setDisplayName(alias.displayName ?? "");
    setIsDefault(alias.isDefault);
    setMessage("");
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const payload = {
      address,
      displayName: displayName.trim() === "" ? null : displayName,
      isDefault,
    };
    startTransition(async () => {
      const result = editing
        ? await updateAliasAction({ id: editing.id, alias: payload })
        : await createAliasAction({ accountId: account.id, alias: payload });
      if (!result.ok) {
        setMessage(result.error ?? "Could not save that alias.");
        return;
      }
      setMessage(editing ? "Alias updated." : "Alias added.");
      resetForm();
      router.refresh();
    });
  }

  function makeDefault(alias: AliasView) {
    startTransition(async () => {
      const result = await setDefaultAliasAction({ id: alias.id });
      if (!result.ok) {
        setMessage(result.error ?? "Could not set the default alias.");
        return;
      }
      setMessage("Default alias updated.");
      router.refresh();
    });
  }

  function remove(alias: AliasView) {
    startTransition(async () => {
      const result = await deleteAliasAction({ id: alias.id });
      if (!result.ok) {
        setMessage(result.error ?? "Could not remove that alias.");
        return;
      }
      if (editing?.id === alias.id) resetForm();
      setMessage("Alias removed.");
      router.refresh();
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
      title="Send-as aliases"
      description={`${account.displayName} <${account.address}>`}
      className="w-[min(42rem,calc(100vw-2rem))]"
    >
      <div className="space-y-5">
        <p className="text-sm text-muted-foreground">
          Aliases let you choose another From address in the composer. Your provider must allow
          sending as each address; verification happens at send time.
        </p>

        {account.aliases.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border-strong p-4 text-center text-sm text-muted-foreground">
            No aliases yet. Add one below.
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {account.aliases.map((alias) => (
              <li key={alias.id} className="flex flex-wrap items-center gap-2 p-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium">{alias.address}</span>
                    {alias.isDefault ? (
                      <span className="rounded-full border border-border px-2 py-0.5 text-2xs uppercase tracking-wide text-muted-foreground">
                        Default
                      </span>
                    ) : null}
                  </div>
                  {alias.displayName ? (
                    <p className="text-xs text-muted-foreground">{alias.displayName}</p>
                  ) : null}
                </div>
                {!alias.isDefault ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      makeDefault(alias);
                    }}
                  >
                    Make default
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => {
                    edit(alias);
                  }}
                >
                  Edit
                </Button>
                <IconButton
                  label={`Remove ${alias.address}`}
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    remove(alias);
                  }}
                >
                  <Icon name="trash" size={15} />
                </IconButton>
              </li>
            ))}
          </ul>
        )}

        <form className="space-y-3 rounded-lg border border-border p-3" onSubmit={submit}>
          <p className="text-sm font-medium">{editing ? "Edit alias" : "Add alias"}</p>
          <label className="block text-sm font-medium">
            Address
            <input
              className={inputClass}
              type="email"
              maxLength={320}
              required
              placeholder="you@example.com"
              value={address}
              onChange={(event) => {
                setAddress(event.target.value);
              }}
            />
          </label>
          <label className="block text-sm font-medium">
            Display name (optional)
            <input
              className={inputClass}
              maxLength={120}
              placeholder="Your name"
              value={displayName}
              onChange={(event) => {
                setDisplayName(event.target.value);
              }}
            />
          </label>
          <label className="flex items-center gap-3 text-sm">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(event) => {
                setIsDefault(event.target.checked);
              }}
            />
            Use as the default From address for this account
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" size="sm" loading={pending}>
              {editing ? "Save alias" : "Add alias"}
            </Button>
            {editing ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={resetForm}
              >
                Cancel edit
              </Button>
            ) : null}
            {message ? (
              <p role="status" className={cn("text-sm text-muted-foreground")}>
                {message}
              </p>
            ) : null}
          </div>
        </form>
      </div>
    </Dialog>
  );
}
