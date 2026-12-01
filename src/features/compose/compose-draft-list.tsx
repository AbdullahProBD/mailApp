"use client";

import { useEffect } from "react";

import { Icon } from "@/components/icons/icon";
import { cn } from "@/lib/utils/cn";
import { useCompose } from "./compose-provider";

function updatedLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = Date.now();
  const delta = now - date.getTime();
  if (delta < 60_000) return "Just now";
  if (delta < 3_600_000) return `${String(Math.floor(delta / 60_000))} min ago`;
  if (delta < 86_400_000) return `${String(Math.floor(delta / 3_600_000))} h ago`;
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

/**
 * Local drafts that have not been sent. They sit above the synced Drafts
 * mailbox because a draft can exist before the provider has a copy.
 */
export function ComposeDraftList({
  accountId,
  visible,
}: {
  accountId: string | null;
  visible: boolean;
}) {
  const { drafts, openDraft, refreshDrafts } = useCompose();
  const visibleDrafts = accountId
    ? drafts.filter((draft) => draft.accountId === accountId)
    : drafts;

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => {
      void refreshDrafts();
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [refreshDrafts, visible]);

  if (!visible || visibleDrafts.length === 0) return null;

  return (
    <section aria-labelledby="local-drafts-heading" className="mb-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2
          id="local-drafts-heading"
          className="text-2xs font-semibold uppercase tracking-[0.16em] text-muted-foreground"
        >
          Drafts on this device · {String(visibleDrafts.length)}
        </h2>
      </div>
      <ul className="divide-y overflow-hidden rounded-xl border border-border bg-surface">
        {visibleDrafts.map((draft) => (
          <li key={draft.id}>
            <button
              type="button"
              onClick={() => {
                void openDraft(draft.id);
              }}
              className={cn(
                "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors",
                "hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ring)]",
              )}
            >
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: draft.accountColor ?? "var(--accent)" }}
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="truncate text-sm font-medium text-foreground" dir="auto">
                    {draft.subject}
                  </span>
                  <span data-draft-time className="ms-auto shrink-0 text-2xs text-muted-foreground">
                    {updatedLabel(draft.updatedAt)}
                  </span>
                </span>
                <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                  <Icon name="edit" size={12} className="shrink-0" />
                  <span className="truncate">
                    {draft.recipients.length > 0
                      ? `To ${draft.recipients.join(", ")}`
                      : "No recipients yet"}
                  </span>
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
