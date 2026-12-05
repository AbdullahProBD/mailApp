"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useToast } from "@/components/ui/toast";
import { Icon } from "@/components/icons/icon";
import type { ComposeBootstrap, DraftRecord, DraftSummary } from "@/lib/mail/compose";
import { ComposeWindow } from "./compose-window";

interface ComposeContextValue {
  bootstrap: ComposeBootstrap;
  canCompose: boolean;
  creating: boolean;
  drafts: DraftSummary[];
  openNew: (accountId?: string) => Promise<void>;
  openDraft: (draftId: string) => Promise<void>;
  refreshDrafts: () => Promise<void>;
}

const ComposeContext = createContext<ComposeContextValue | null>(null);

export function useCompose(): ComposeContextValue {
  const context = useContext(ComposeContext);
  if (!context) throw new Error("useCompose must be used within ComposeProvider");
  return context;
}

interface DraftListResponse {
  ok: boolean;
  drafts?: DraftSummary[];
}

/**
 * Owns the open composer windows and the local draft list. The server remains
 * the source of truth; this is only the browser's working set.
 */
export function ComposeProvider({
  bootstrap,
  children,
}: {
  bootstrap: ComposeBootstrap;
  children: ReactNode;
}) {
  const { toast } = useToast();
  const [windows, setWindows] = useState<DraftRecord[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [creating, setCreating] = useState(false);
  const refreshTimer = useRef<number | null>(null);

  const refreshDrafts = useCallback(async () => {
    try {
      const response = await fetch("/api/mail/drafts", {
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      const payload = (await response.json().catch(() => null)) as DraftListResponse | null;
      if (response.ok && payload?.ok) setDrafts(payload.drafts ?? []);
    } catch {
      // The list is an enhancement; composing still works while offline.
    }
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void refreshDrafts();
    }, 1_500);
  }, [refreshDrafts]);

  useEffect(() => {
    return () => {
      if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    };
  }, []);

  const updateWindowDraft = useCallback(
    (draft: DraftRecord) => {
      setWindows((current) =>
        current.map((candidate) => (candidate.id === draft.id ? draft : candidate)),
      );
      const account = bootstrap.accounts.find((candidate) => candidate.id === draft.accountId);
      const summary: DraftSummary = {
        id: draft.id,
        accountId: draft.accountId,
        accountName: account?.displayName ?? "Mail account",
        accountAddress: account?.address ?? "",
        accountColor: account?.iconColor ?? null,
        kind: draft.kind,
        subject: draft.subject.trim() || "(no subject)",
        recipients: [...draft.to, ...draft.cc, ...draft.bcc].map((recipient) => recipient.address),
        updatedAt: draft.updatedAt,
      };
      setDrafts((current) => {
        const index = current.findIndex((candidate) => candidate.id === draft.id);
        if (index === -1) return [summary, ...current];
        return current.map((candidate) => (candidate.id === draft.id ? summary : candidate));
      });
    },
    [bootstrap.accounts],
  );

  const openNew = useCallback(
    async (accountId?: string) => {
      if (creating) return;
      const account =
        bootstrap.accounts.find((candidate) => candidate.id === accountId) ??
        bootstrap.accounts.find((candidate) => candidate.isDefaultSender) ??
        bootstrap.accounts[0];
      if (!account) {
        toast({
          title: "Connect a mail account first",
          description: "Add an account in Settings before composing a message.",
          tone: "danger",
        });
        return;
      }
      setCreating(true);
      try {
        const response = await fetch("/api/mail/drafts", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ accountId: account.id, kind: "new" }),
        });
        const payload = (await response.json().catch(() => null)) as {
          ok: boolean;
          draft?: DraftRecord;
          error?: string;
        } | null;
        if (!response.ok || !payload?.ok || !payload.draft) {
          throw new Error(payload?.error ?? "request-failed");
        }
        const draft = payload.draft;
        setWindows((current) => [...current, draft]);
        setActiveId(draft.id);
        updateWindowDraft(draft);
        scheduleRefresh();
      } catch {
        toast({
          title: "Could not start a new message",
          description: "Check your connection and try again.",
          tone: "danger",
        });
      } finally {
        setCreating(false);
      }
    },
    [bootstrap.accounts, creating, scheduleRefresh, toast, updateWindowDraft],
  );

  const openDraft = useCallback(
    async (draftId: string) => {
      const existing = windows.find((draft) => draft.id === draftId);
      if (existing) {
        setActiveId(existing.id);
        return;
      }
      try {
        const response = await fetch(`/api/mail/drafts/${draftId}`, {
          cache: "no-store",
          headers: { accept: "application/json" },
        });
        const payload = (await response.json().catch(() => null)) as {
          ok: boolean;
          draft?: DraftRecord;
        } | null;
        if (!response.ok || !payload?.ok || !payload.draft) {
          throw new Error("not-found");
        }
        const draft = payload.draft;
        setWindows((current) => [...current, draft]);
        setActiveId(draft.id);
        updateWindowDraft(draft);
      } catch {
        toast({
          title: "Could not open this draft",
          description: "It may have been sent or discarded already.",
          tone: "danger",
        });
        void refreshDrafts();
      }
    },
    [refreshDrafts, toast, updateWindowDraft, windows],
  );

  const closeWindow = useCallback(
    (draftId: string) => {
      setWindows((current) => current.filter((draft) => draft.id !== draftId));
      setActiveId((current) => {
        if (current !== draftId) return current;
        return windows.find((draft) => draft.id !== draftId)?.id ?? null;
      });
    },
    [windows],
  );

  /** The one draft-delete path used by Discard and batch template cleanup. */
  const deleteDraft = useCallback(async (draftId: string) => {
    const response = await fetch(`/api/mail/drafts/${draftId}`, {
      method: "DELETE",
      headers: { accept: "application/json" },
    });
    // A draft that is already gone has the same outcome as a successful delete.
    if (!response.ok && response.status !== 404) {
      throw new Error("delete-failed");
    }
  }, []);

  const handleSaved = useCallback(
    (saved: DraftRecord) => {
      updateWindowDraft(saved);
      scheduleRefresh();
    },
    [scheduleRefresh, updateWindowDraft],
  );

  const minimised = windows.filter((draft) => draft.id !== activeId);

  const contextValue: ComposeContextValue = {
    bootstrap,
    canCompose: bootstrap.accounts.length > 0,
    creating,
    drafts,
    openNew,
    openDraft,
    refreshDrafts,
  };

  return (
    <ComposeContext.Provider value={contextValue}>
      {children}
      {windows.map((draft) => (
        <ComposeWindow
          key={draft.id}
          initialDraft={draft}
          bootstrap={bootstrap}
          active={activeId === draft.id}
          onActivate={() => {
            setActiveId(draft.id);
          }}
          onMinimize={() => {
            setActiveId(null);
          }}
          onClose={() => {
            closeWindow(draft.id);
            scheduleRefresh();
          }}
          onDiscard={async () => {
            await deleteDraft(draft.id);
            closeWindow(draft.id);
            await refreshDrafts();
          }}
          onSaved={handleSaved}
          onSent={() => {
            closeWindow(draft.id);
            void refreshDrafts();
          }}
          onScheduled={() => {
            // The draft stays on the server for the dispatcher; only this
            // browser window goes away. Refreshing removes it from Drafts.
            closeWindow(draft.id);
            void refreshDrafts();
          }}
          onBatchCreated={async () => {
            // The server cloned the template into private per-recipient
            // drafts. Close this window first, then delete the source draft so
            // it does not linger in Drafts. A failed delete is non-blocking:
            // the batch and its scheduled copies already exist.
            closeWindow(draft.id);
            try {
              await deleteDraft(draft.id);
            } catch {
              toast({
                title: "Template draft was not removed",
                description:
                  "The batch was created, but its template is still in Drafts. Delete it there.",
                tone: "default",
              });
            } finally {
              await refreshDrafts();
            }
          }}
        />
      ))}
      {minimised.length > 0 ? (
        <div className="fixed bottom-4 left-4 z-[var(--z-overlay)] flex max-w-[calc(100vw-2rem)] gap-2 overflow-x-auto">
          {minimised.map((draft) => (
            <button
              key={draft.id}
              type="button"
              onClick={() => {
                setActiveId(draft.id);
              }}
              className="inline-flex h-9 max-w-56 shrink-0 items-center gap-2 rounded-md border border-border bg-surface px-3 text-xs font-medium text-foreground shadow-md transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
            >
              <Icon name="edit" size={13} className="shrink-0 text-muted-foreground" />
              <span className="truncate">{draft.subject.trim() || "New message"}</span>
            </button>
          ))}
        </div>
      ) : null}
    </ComposeContext.Provider>
  );
}
