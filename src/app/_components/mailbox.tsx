"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { MailboxRow } from "@/app/_components/mailbox-row";
import { UndoToast } from "@/app/_components/mailbox-undo";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { Skeleton, SkeletonGroup } from "@/components/ui/skeleton";
import { Icon, type IconName } from "@/components/icons/icon";
import { ComposeDraftList } from "@/features/compose/compose-draft-list";
import { useCompose } from "@/features/compose/compose-provider";
import {
  MAILBOX_PAGE_SIZE,
  MAILBOX_VIEW_LABELS,
  type MailboxFolderView,
  type MailboxNavigationView,
  type MailboxPageView,
  type MailboxThreadView,
  type MailboxView,
} from "@/lib/mail/mailbox";
import type { MailActionKind } from "@/lib/mail/sync";
import { MAX_SEARCH_HISTORY, SEARCH_OPERATOR_HELP } from "@/lib/mail/search";
import { cn } from "@/lib/utils/cn";

export interface MailboxAccount {
  id: string;
  displayName: string;
  address: string;
  iconColor: string | null;
}

interface MailboxProps {
  accounts: MailboxAccount[];
  navigation: MailboxNavigationView;
  initialPage: MailboxPageView;
}

interface Selection {
  view: MailboxView;
  folderId: string | null;
}

const VIEW_ICONS: Readonly<Record<MailboxView, IconName>> = {
  all: "mail",
  inbox: "inbox",
  starred: "star",
  sent: "send",
  drafts: "edit",
  archive: "archive",
  spam: "alert-triangle",
  trash: "trash",
};

const FALLBACK_ACCOUNT_COLOR = "var(--accent)";
const SEARCH_HISTORY_KEY = "mailapp.search-history.v1";

interface PageResponse {
  ok: boolean;
  items?: MailboxThreadView[];
  nextCursor?: string | null;
  navigation?: MailboxNavigationView;
  error?: string;
  message?: string;
  warnings?: string[];
}

interface ActionResponse {
  ok: boolean;
  undoId?: string;
  navigation?: MailboxNavigationView;
  error?: string;
  message?: string;
}

interface UndoNotice {
  message: string;
  undoIds: string[];
  page: MailboxPageView;
  navigation: MailboxNavigationView;
  scopeAccountId: string | null;
}

async function requestAction(
  threadId: string,
  kind: MailActionKind,
  scopeAccountId: string | null,
): Promise<ActionResponse> {
  const response = await fetch(`/api/mail/threads/${threadId}/actions`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ action: kind, scopeAccountId }),
  });
  const payload = (await response.json().catch(() => null)) as ActionResponse | null;
  return payload ?? { ok: false, error: "request-failed" };
}

async function requestUndo(undoId: string, scopeAccountId: string | null): Promise<ActionResponse> {
  const response = await fetch(`/api/mail/actions/${undoId}/undo`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ scopeAccountId }),
  });
  const payload = (await response.json().catch(() => null)) as ActionResponse | null;
  return payload ?? { ok: false, error: "request-failed" };
}

async function requestPage(
  accountId: string | null,
  selection: Selection,
  cursor: string | null,
  signal: AbortSignal,
): Promise<{ page: MailboxPageView; navigation?: MailboxNavigationView }> {
  const params = new URLSearchParams({
    view: selection.view,
    limit: String(MAILBOX_PAGE_SIZE),
  });
  if (accountId) params.set("accountId", accountId);
  if (selection.folderId) params.set("folderId", selection.folderId);
  if (cursor) params.set("cursor", cursor);

  const response = await fetch(`/api/mail/threads?${params.toString()}`, {
    cache: "no-store",
    headers: { accept: "application/json" },
    signal,
  });
  const payload = (await response.json().catch(() => null)) as PageResponse | null;
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error ?? "request-failed");
  }
  return {
    page: { items: payload.items ?? [], nextCursor: payload.nextCursor ?? null },
    ...(payload.navigation ? { navigation: payload.navigation } : {}),
  };
}

async function requestSearch(
  accountId: string | null,
  query: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<{ page: MailboxPageView; warnings: string[] }> {
  const params = new URLSearchParams({
    q: query,
    limit: String(MAILBOX_PAGE_SIZE),
  });
  if (accountId) params.set("accountId", accountId);
  if (cursor) params.set("cursor", cursor);

  const response = await fetch(`/api/mail/search?${params.toString()}`, {
    cache: "no-store",
    headers: { accept: "application/json" },
    signal,
  });
  const payload = (await response.json().catch(() => null)) as PageResponse | null;
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.message ?? payload?.error ?? "request-failed");
  }
  return {
    page: { items: payload.items ?? [], nextCursor: payload.nextCursor ?? null },
    warnings: payload.warnings ?? [],
  };
}

/**
 * Unified mailbox: folder rail, account scope and a keyset-paginated list.
 *
 * The server renders the first page, so the inbox is visible without a client
 * round-trip. Changing a filter fetches the first page again; an intersection
 * observer loads older pages and a button stays available as a fallback.
 */
export function Mailbox({ accounts, navigation, initialPage }: MailboxProps) {
  const { drafts: localDrafts } = useCompose();
  const [accountId, setAccountId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>({ view: "inbox", folderId: null });
  const [nav, setNav] = useState(navigation);
  const [page, setPage] = useState(initialPage);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [undoNotice, setUndoNotice] = useState<UndoNotice | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [activeSearch, setActiveSearch] = useState<string | null>(null);
  const [searchHistory, setSearchHistory] = useState<string[]>(() => {
    if (typeof window === "undefined") return [];
    try {
      const stored = window.localStorage.getItem(SEARCH_HISTORY_KEY);
      if (!stored) return [];
      const parsed = JSON.parse(stored) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .slice(0, MAX_SEARCH_HISTORY);
    } catch {
      return [];
    }
  });
  const [searchWarnings, setSearchWarnings] = useState<string[]>([]);
  const [searchFocused, setSearchFocused] = useState(false);
  const filterHeadingId = useId();
  const listTitleId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const activeQueryRef = useRef("");
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLSpanElement | null>(null);
  const actionBusyRef = useRef(false);
  const undoBusyRef = useRef(false);
  const showAccountNames = accounts.length > 1;

  const selectedFolder = selection.folderId
    ? (nav.folders.find((folder) => folder.id === selection.folderId) ?? null)
    : null;
  const title = activeSearch
    ? "Search results"
    : (selectedFolder?.name ?? MAILBOX_VIEW_LABELS[selection.view]);
  const activeCount =
    selectedFolder?.totalCount ??
    nav.views.find((view) => view.view === selection.view)?.totalCount;
  const localDraftCount = localDrafts.filter(
    (draft) => !accountId || draft.accountId === accountId,
  ).length;
  const displayCount =
    selection.view === "drafts" && !activeSearch
      ? (activeCount ?? 0) + localDraftCount
      : activeCount;
  const allVisibleSelected =
    page.items.length > 0 && page.items.every((thread) => selectedIds.has(thread.id));
  const someVisibleSelected = page.items.some((thread) => selectedIds.has(thread.id));

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleSelected && !allVisibleSelected;
    }
  }, [allVisibleSelected, someVisibleSelected]);

  useEffect(() => {
    if (!undoNotice) return;
    const timer = window.setTimeout(() => {
      if (!undoBusy) setUndoNotice(null);
    }, 10_000);
    return () => {
      window.clearTimeout(timer);
    };
  }, [undoNotice, undoBusy]);

  function changeQuery(nextAccountId: string | null, nextSelection: Selection) {
    setAccountId(nextAccountId);
    setSelection(nextSelection);
    setError(null);
    setMoreError(null);
    setActionError(null);
    setUndoNotice(null);
    setSelectedIds(new Set());
    setLastSelectedId(null);
    setActiveSearch(null);
    setSearchInput("");
    setSearchWarnings([]);
    setLoading(true);
    setLoadingMore(false);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const key = `${nextAccountId ?? "all"}:${nextSelection.view}:${nextSelection.folderId ?? ""}`;
    activeQueryRef.current = key;

    void (async () => {
      try {
        const result = await requestPage(nextAccountId, nextSelection, null, controller.signal);
        if (activeQueryRef.current !== key) return;
        setPage(result.page);
        if (result.navigation) setNav(result.navigation);
        const folderName = nextSelection.folderId
          ? result.navigation?.folders.find((folder) => folder.id === nextSelection.folderId)?.name
          : undefined;
        const label = folderName ?? MAILBOX_VIEW_LABELS[nextSelection.view];
        setAnnouncement(
          `${label}: ${String(result.page.items.length)}${result.page.nextCursor ? "+" : ""} conversations shown.`,
        );
      } catch {
        if (controller.signal.aborted || activeQueryRef.current !== key) return;
        setPage({ items: [], nextCursor: null });
        setError("Could not load this mailbox. Check your connection and try again.");
        setAnnouncement("Could not load this mailbox.");
      } finally {
        if (activeQueryRef.current === key) setLoading(false);
      }
    })();
  }

  function rememberSearch(query: string) {
    setSearchHistory((current) => {
      const next = [query, ...current.filter((entry) => entry !== query)].slice(
        0,
        MAX_SEARCH_HISTORY,
      );
      try {
        window.localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
      } catch {
        // History is optional; a blocked storage area must not break search.
      }
      return next;
    });
  }

  function performSearch(rawQuery: string, accountOverride: string | null = accountId) {
    const query = rawQuery.trim().slice(0, 300);
    if (!query) {
      clearSearch();
      return;
    }

    setSearchInput(query);
    setActiveSearch(query);
    setAccountId(accountOverride);
    setError(null);
    setMoreError(null);
    setActionError(null);
    setUndoNotice(null);
    setSelectedIds(new Set());
    setLastSelectedId(null);
    setLoading(true);
    setLoadingMore(false);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const key = `${accountOverride ?? "all"}:search:${query}`;
    activeQueryRef.current = key;

    void (async () => {
      try {
        const result = await requestSearch(accountOverride, query, null, controller.signal);
        if (activeQueryRef.current !== key) return;
        setPage(result.page);
        setSearchWarnings(result.warnings);
        rememberSearch(query);
        setAnnouncement(
          `${String(result.page.items.length)}${result.page.nextCursor ? "+" : ""} results for ${query}.`,
        );
      } catch (error) {
        if (controller.signal.aborted || activeQueryRef.current !== key) return;
        setPage({ items: [], nextCursor: null });
        setSearchWarnings([]);
        setError(
          error instanceof Error && error.message !== "request-failed"
            ? error.message
            : "Could not search mail. Check your connection and try again.",
        );
        setAnnouncement("Search failed.");
      } finally {
        if (activeQueryRef.current === key) setLoading(false);
      }
    })();
  }

  function clearSearch() {
    if (!activeSearch && !searchInput) return;
    changeQuery(accountId, selection);
  }

  function toggleSelected(threadId: string, shiftKey: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      const currentIndex = page.items.findIndex((thread) => thread.id === threadId);
      const lastIndex = lastSelectedId
        ? page.items.findIndex((thread) => thread.id === lastSelectedId)
        : -1;
      const shouldSelect = !current.has(threadId);

      if (shiftKey && currentIndex >= 0 && lastIndex >= 0) {
        const [start, end] =
          currentIndex < lastIndex ? [currentIndex, lastIndex] : [lastIndex, currentIndex];
        for (let index = start; index <= end; index += 1) {
          const thread = page.items[index];
          if (!thread) continue;
          if (shouldSelect) {
            next.add(thread.id);
          } else {
            next.delete(thread.id);
          }
        }
      } else if (shouldSelect) {
        next.add(threadId);
      } else {
        next.delete(threadId);
      }
      return next;
    });
    setLastSelectedId(threadId);
  }

  function toggleSelectAll() {
    if (allVisibleSelected) {
      setSelectedIds((current) => {
        const next = new Set(current);
        for (const thread of page.items) next.delete(thread.id);
        return next;
      });
    } else {
      setSelectedIds((current) => {
        const next = new Set(current);
        for (const thread of page.items) next.add(thread.id);
        return next;
      });
    }
  }

  async function runAction(threadIds: readonly string[], kind: MailActionKind) {
    if (actionBusyRef.current || threadIds.length === 0 || loading || loadingMore) return;
    const ids = [...new Set(threadIds)];
    const snapshotPage = page;
    const snapshotNav = nav;
    const key = activeQueryRef.current;
    actionBusyRef.current = true;
    setActionBusy(true);
    setActionError(null);
    setSelectedIds(new Set());
    setLastSelectedId(null);
    setPage(optimisticPage(snapshotPage, new Set(ids), kind, selection, activeSearch !== null));

    try {
      const results = await Promise.all(ids.map((id) => requestAction(id, kind, accountId)));
      const successfulIds = ids.filter((_, index) => results[index]?.ok);
      const failures = results.filter((result) => !result.ok);
      const undoIds = results.flatMap((result) =>
        result.ok && result.undoId ? [result.undoId] : [],
      );
      const latestNavigation = [...results]
        .reverse()
        .find((result) => result.ok && result.navigation)?.navigation;

      if (activeQueryRef.current !== key) return;
      if (latestNavigation) setNav(latestNavigation);
      if (failures.length > 0) {
        const firstMessage = failures[0]?.message ?? "Could not change that conversation.";
        setActionError(
          failures.length === 1
            ? firstMessage
            : `${String(failures.length)} of ${String(ids.length)} conversations could not be changed. ${firstMessage}`,
        );
        // Successful calls stay applied; failed rows return to the snapshot.
        setPage(
          optimisticPage(
            snapshotPage,
            new Set(successfulIds),
            kind,
            selection,
            activeSearch !== null,
          ),
        );
      }

      if (successfulIds.length > 0 && undoIds.length > 0) {
        const message = describeAction(kind, successfulIds.length);
        setUndoNotice({
          message,
          undoIds,
          page: snapshotPage,
          navigation: snapshotNav,
          scopeAccountId: accountId,
        });
        setAnnouncement(`${message}. Undo available.`);
      } else if (failures.length === 0) {
        setAnnouncement("No conversations were changed.");
      }
    } catch {
      if (activeQueryRef.current === key) {
        setPage(snapshotPage);
        setNav(snapshotNav);
      }
      setActionError("Could not reach the server. Check your connection and try again.");
      setAnnouncement("Action failed.");
    } finally {
      actionBusyRef.current = false;
      setActionBusy(false);
    }
  }

  async function undoLastAction() {
    const notice = undoNotice;
    if (!notice || undoBusyRef.current) return;
    undoBusyRef.current = true;
    setUndoBusy(true);
    setActionError(null);
    try {
      const results = await Promise.all(
        notice.undoIds.map((undoId) => requestUndo(undoId, notice.scopeAccountId)),
      );
      const failures = results.filter((result) => !result.ok);
      if (failures.length > 0) {
        setActionError(
          failures[0]?.message ??
            "Could not undo that change. Refresh the mailbox to see its state.",
        );
        setAnnouncement("Undo failed.");
      } else {
        const latestNavigation = [...results]
          .reverse()
          .find((result) => result.ok && result.navigation)?.navigation;
        setPage(notice.page);
        setNav(latestNavigation ?? notice.navigation);
        setAnnouncement("Change undone.");
      }
      setUndoNotice(null);
    } catch {
      setActionError("Could not reach the server to undo that change.");
      setAnnouncement("Undo failed.");
    } finally {
      undoBusyRef.current = false;
      setUndoBusy(false);
    }
  }

  const loadMore = useCallback(
    (fromButton = false) => {
      if (loading || loadingMore || actionBusy || !page.nextCursor) return;
      const key = activeQueryRef.current;
      const signal = abortRef.current?.signal ?? new AbortController().signal;
      const cursor = page.nextCursor;
      setLoadingMore(true);
      setMoreError(null);

      void (async () => {
        try {
          let nextPage: MailboxPageView;
          if (activeSearch) {
            const search = await requestSearch(accountId, activeSearch, cursor, signal);
            nextPage = search.page;
            if (activeQueryRef.current === key) setSearchWarnings(search.warnings);
          } else {
            nextPage = (await requestPage(accountId, selection, cursor, signal)).page;
          }
          if (activeQueryRef.current !== key) return;
          setPage((current) => ({
            items: mergeUnique(current.items, nextPage.items),
            nextCursor: nextPage.nextCursor,
          }));
          if (fromButton && nextPage.nextCursor === null) {
            // The button that had focus is replaced by the end-of-list status.
            requestAnimationFrame(() => endRef.current?.focus());
          }
        } catch {
          if (signal.aborted || activeQueryRef.current !== key) return;
          setMoreError("Could not load more messages.");
        } finally {
          if (activeQueryRef.current === key) setLoadingMore(false);
        }
      })();
    },
    [accountId, actionBusy, activeSearch, loading, loadingMore, page.nextCursor, selection],
  );

  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !page.nextCursor) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
    // Reconnecting after each page lets a short viewport fill itself instead of
    // waiting for a new scroll event.
  }, [loadMore, page.nextCursor]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  function selectAccount(nextAccountId: string | null) {
    if (nextAccountId === accountId) return;
    if (activeSearch) {
      performSearch(searchInput.trim() || activeSearch, nextAccountId);
      return;
    }
    // A custom folder belongs to one account; switching accounts drops the
    // folder scope instead of showing a permanently empty list.
    const folderStillVisible =
      !selection.folderId ||
      !nextAccountId ||
      nav.folders.some(
        (folder) => folder.id === selection.folderId && folder.accountId === nextAccountId,
      );
    changeQuery(nextAccountId, folderStillVisible ? selection : { view: "inbox", folderId: null });
  }

  function selectView(view: MailboxView) {
    if (!activeSearch && !selection.folderId && selection.view === view) return;
    changeQuery(accountId, { view, folderId: null });
  }

  function selectFolder(folder: MailboxFolderView) {
    if (!activeSearch && selection.folderId === folder.id) return;
    changeQuery(accountId, { view: "all", folderId: folder.id });
  }

  return (
    <div className="mt-6 grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <p className="sr-only" role="status">
        {announcement}
      </p>
      <aside className="lg:sticky lg:top-6 lg:self-start">
        <nav aria-label="Mail folders" className="space-y-5">
          <ul className="space-y-0.5">
            {nav.views.map((item) => {
              const active = !activeSearch && !selection.folderId && selection.view === item.view;
              return (
                <li key={item.view}>
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      selectView(item.view);
                    }}
                    className={navItemClass(active)}
                  >
                    <Icon name={VIEW_ICONS[item.view]} size={16} className="shrink-0" />
                    <span className="truncate">{MAILBOX_VIEW_LABELS[item.view]}</span>
                    {item.unreadCount > 0 ? (
                      <span
                        className={unreadBadgeClass(active)}
                        aria-label={`${String(item.unreadCount)} unread`}
                      >
                        {formatCount(item.unreadCount)}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>

          <ul className="space-y-0.5 border-t border-border pt-3">
            <li>
              <Link href="/scheduled" className={navItemClass(false)}>
                <Icon name="clock" size={16} className="shrink-0" aria-hidden="true" />
                <span className="truncate">Scheduled</span>
              </Link>
            </li>
          </ul>

          {nav.folders.length > 0 ? (
            <div className="space-y-1">
              <p className="px-2 text-2xs font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                Folders
              </p>
              <ul className="space-y-0.5">
                {nav.folders.map((folder) => (
                  <li key={folder.id}>
                    <button
                      type="button"
                      aria-pressed={!activeSearch && selection.folderId === folder.id}
                      onClick={() => {
                        selectFolder(folder);
                      }}
                      title={`${folder.name} — ${folder.accountName}`}
                      className={navItemClass(!activeSearch && selection.folderId === folder.id)}
                      style={{ paddingInlineStart: `${String(8 + folder.depth * 14)}px` }}
                    >
                      <span
                        aria-hidden="true"
                        className="size-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor:
                            folder.color ?? folder.accountColor ?? FALLBACK_ACCOUNT_COLOR,
                        }}
                      />
                      <span className="truncate" dir="auto">
                        {folder.name}
                      </span>
                      {folder.unreadCount > 0 ? (
                        <span
                          className={unreadBadgeClass(
                            !activeSearch && selection.folderId === folder.id,
                          )}
                          aria-label={`${String(folder.unreadCount)} unread`}
                        >
                          {formatCount(folder.unreadCount)}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </nav>
      </aside>

      <section
        id="mailbox-list"
        tabIndex={-1}
        aria-labelledby={listTitleId}
        aria-busy={loading || loadingMore || undefined}
        className="min-w-0 scroll-mt-6 focus:outline-2 focus:outline-offset-4 focus:outline-[var(--ring)]"
      >
        <div
          role="group"
          aria-labelledby={filterHeadingId}
          className="flex flex-wrap items-center gap-2"
        >
          <h2 id={filterHeadingId} className="sr-only">
            Filter by account
          </h2>
          <button
            type="button"
            aria-pressed={accountId === null}
            onClick={() => {
              selectAccount(null);
            }}
            className={chipClass(accountId === null)}
          >
            <Icon name="inbox" size={14} />
            All accounts
          </button>
          {accounts.map((account) => (
            <button
              key={account.id}
              type="button"
              aria-pressed={accountId === account.id}
              title={account.address}
              onClick={() => {
                selectAccount(account.id);
              }}
              className={chipClass(accountId === account.id)}
            >
              <span
                aria-hidden="true"
                className="size-2 rounded-full"
                style={{ backgroundColor: account.iconColor ?? FALLBACK_ACCOUNT_COLOR }}
              />
              <span className="max-w-40 truncate" dir="auto">
                {account.displayName}
              </span>
            </button>
          ))}
        </div>

        <form
          role="search"
          className="mt-4"
          onSubmit={(event) => {
            event.preventDefault();
            performSearch(searchInput);
          }}
        >
          <label htmlFor={`${listTitleId}-search`} className="sr-only">
            Search mail
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Icon
                name="search"
                size={16}
                className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <input
                id={`${listTitleId}-search`}
                ref={searchInputRef}
                type="search"
                value={searchInput}
                onChange={(event) => {
                  setSearchInput(event.target.value);
                }}
                onFocus={() => {
                  setSearchFocused(true);
                }}
                onBlur={() => {
                  setSearchFocused(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    clearSearch();
                  }
                }}
                placeholder="Search mail — from:, subject:, has:attachment…"
                autoComplete="off"
                className="h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface ps-9 pe-10 text-sm text-foreground shadow-xs outline-none placeholder:text-muted-foreground focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)] [&::-webkit-search-cancel-button]:hidden"
              />
              {searchInput ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onClick={() => {
                    clearSearch();
                    searchInputRef.current?.focus();
                  }}
                  className="absolute end-1 top-1/2 inline-flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
                >
                  <Icon name="x" size={14} />
                </button>
              ) : null}
            </div>
            <Button type="submit" variant="primary" disabled={searchInput.trim().length === 0}>
              Search
            </Button>
          </div>

          <div className="mt-2 flex flex-wrap items-start gap-x-4 gap-y-2 text-xs text-muted-foreground">
            <details className="group">
              <summary className="cursor-pointer rounded-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]">
                Search tips
              </summary>
              <ul className="mt-2 grid gap-1 sm:grid-cols-2">
                {SEARCH_OPERATOR_HELP.map((item) => (
                  <li key={item.operator} className="flex min-w-0 items-baseline gap-1.5">
                    <code className="shrink-0 rounded bg-surface-3 px-1 py-0.5 font-mono text-2xs text-foreground">
                      {item.operator}
                    </code>
                    <span className="truncate" title={item.example}>
                      {item.example}
                    </span>
                  </li>
                ))}
              </ul>
            </details>

            {searchHistory.length > 0 && (searchFocused || activeSearch) ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span>Recent:</span>
                {searchHistory.map((query) => (
                  <button
                    key={query}
                    type="button"
                    onMouseDown={(event) => {
                      event.preventDefault();
                    }}
                    onClick={() => {
                      performSearch(query);
                    }}
                    className="max-w-48 truncate rounded-full border border-border bg-surface px-2 py-0.5 text-2xs text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
                    title={query}
                  >
                    {query}
                  </button>
                ))}
                <button
                  type="button"
                  aria-label="Clear search history"
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onClick={() => {
                    setSearchHistory([]);
                    try {
                      window.localStorage.removeItem(SEARCH_HISTORY_KEY);
                    } catch {
                      // Storage is optional.
                    }
                  }}
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]"
                >
                  <Icon name="x" size={12} />
                </button>
              </div>
            ) : null}
          </div>

          {searchWarnings.length > 0 ? (
            <p role="status" className="mt-2 text-xs text-warning">
              {searchWarnings.join(" ")}
            </p>
          ) : null}
        </form>

        <ComposeDraftList
          accountId={accountId}
          visible={!activeSearch && selection.view === "drafts"}
        />

        <div className="mt-3 overflow-hidden rounded-xl border border-border bg-surface">
          <div className="flex items-center gap-3 border-b border-border px-4 py-3">
            {!error && !loading && page.items.length > 0 ? (
              <input
                ref={selectAllRef}
                type="checkbox"
                checked={allVisibleSelected}
                disabled={actionBusy}
                onChange={toggleSelectAll}
                aria-label="Select all conversations in this view"
                className="size-4 shrink-0 cursor-pointer rounded border-border accent-[var(--accent)] disabled:cursor-not-allowed"
              />
            ) : null}
            <h2
              id={listTitleId}
              className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground"
            >
              {title}
            </h2>
            {activeSearch ? (
              <p className="shrink-0 text-2xs text-muted-foreground">
                {page.items.length === 1 && !page.nextCursor
                  ? "1 result"
                  : `${String(page.items.length)}${page.nextCursor ? "+" : ""} results`}
              </p>
            ) : typeof displayCount === "number" ? (
              <p className="shrink-0 text-2xs text-muted-foreground">
                {selection.view === "drafts"
                  ? displayCount === 1
                    ? "1 draft"
                    : `${String(displayCount)} drafts`
                  : displayCount === 1
                    ? "1 conversation"
                    : `${String(displayCount)} conversations`}
              </p>
            ) : null}
          </div>

          {selectedIds.size > 0 ? (
            <div
              role="group"
              aria-label={`${String(selectedIds.size)} selected conversations`}
              className="flex flex-wrap items-center gap-1.5 border-b border-border bg-accent-soft/30 px-3 py-2"
            >
              <p className="me-1 text-xs font-semibold text-foreground">
                {selectedIds.size === 1 ? "1 selected" : `${String(selectedIds.size)} selected`}
              </p>
              <BulkAction
                icon="archive"
                label="Archive"
                disabled={actionBusy}
                onClick={() => void runAction([...selectedIds], "archive")}
              />
              <BulkAction
                icon="trash"
                label="Trash"
                disabled={actionBusy}
                onClick={() => void runAction([...selectedIds], "trash")}
              />
              <BulkAction
                icon="mail"
                label="Mark read"
                disabled={actionBusy}
                onClick={() => void runAction([...selectedIds], "read")}
              />
              <BulkAction
                icon="eye-off"
                label="Mark unread"
                disabled={actionBusy}
                onClick={() => void runAction([...selectedIds], "unread")}
              />
              <BulkAction
                icon="star"
                label="Star"
                disabled={actionBusy}
                onClick={() => void runAction([...selectedIds], "star")}
              />
              {selection.view === "spam" ? (
                <BulkAction
                  icon="check-circle"
                  label="Not spam"
                  disabled={actionBusy}
                  onClick={() => void runAction([...selectedIds], "not-spam")}
                />
              ) : (
                <BulkAction
                  icon="alert-triangle"
                  label="Spam"
                  disabled={actionBusy}
                  onClick={() => void runAction([...selectedIds], "spam")}
                />
              )}
              <BulkAction
                icon="x"
                label="Clear selection"
                disabled={actionBusy}
                onClick={() => {
                  setSelectedIds(new Set());
                  setLastSelectedId(null);
                }}
              />
            </div>
          ) : null}

          {actionError ? (
            <div className="border-b border-border p-3">
              <Alert
                tone="danger"
                title="Some changes could not be applied"
                icon={<Icon name="alert-circle" size={18} />}
              >
                {actionError}
              </Alert>
            </div>
          ) : null}

          {error ? (
            <div className="p-4">
              <ErrorState
                title={activeSearch ? "Search unavailable" : "Mailbox unavailable"}
                description={error}
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      if (activeSearch) {
                        performSearch(activeSearch);
                      } else {
                        changeQuery(accountId, selection);
                      }
                    }}
                  >
                    Try again
                  </Button>
                }
              />
            </div>
          ) : loading ? (
            <SkeletonGroup className="divide-y divide-border" label="Loading messages">
              {Array.from({ length: 5 }, (_, index) => (
                <div key={index} className="flex gap-3 px-4 py-3" aria-hidden="true">
                  <Skeleton className="size-8 shrink-0 rounded-full" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-3 w-1/3" />
                    <Skeleton className="h-3 w-2/3" />
                    <Skeleton className="h-3 w-1/2" />
                  </div>
                </div>
              ))}
            </SkeletonGroup>
          ) : page.items.length === 0 ? (
            <div className="p-4">
              <EmptyState
                icon={
                  <Icon
                    name={activeSearch ? "search" : accounts.length === 0 ? "mail" : "inbox"}
                    size={28}
                  />
                }
                title={
                  activeSearch
                    ? "No messages match your search"
                    : accounts.length === 0
                      ? "No accounts connected"
                      : selectedFolder
                        ? `No mail in ${selectedFolder.name} yet`
                        : selection.view === "drafts" && localDraftCount > 0
                          ? "No synced drafts yet"
                          : `Nothing in ${title} yet`
                }
                description={
                  activeSearch
                    ? `Nothing matched “${activeSearch}”. Try fewer words or remove an operator.`
                    : selection.view === "drafts" && localDraftCount > 0
                      ? "Your local drafts are above. Provider drafts appear here after the next sync."
                      : accounts.length === 0
                        ? "Connect a mailbox to start reading and sending mail."
                        : "Sync an account from account settings to bring in the latest messages."
                }
                action={
                  activeSearch ? null : accounts.length === 0 ? (
                    <Link
                      href="/settings/accounts"
                      className="inline-flex h-[var(--control-h-sm)] items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-surface-2"
                    >
                      Connect an account
                    </Link>
                  ) : (
                    <Link
                      href="/settings/accounts"
                      className="inline-flex h-[var(--control-h-sm)] items-center rounded-md border border-border bg-surface px-3 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-surface-2"
                    >
                      Sync accounts
                    </Link>
                  )
                }
              />
            </div>
          ) : (
            <ul
              aria-label={activeSearch ? "Search results" : `${title} messages`}
              className="divide-y divide-border"
            >
              {page.items.map((thread) => (
                <MailboxRow
                  key={thread.id}
                  thread={thread}
                  showAccountName={showAccountNames}
                  selected={selectedIds.has(thread.id)}
                  busy={actionBusy}
                  onSelect={toggleSelected}
                  onAction={(threadId, kind) => {
                    void runAction([threadId], kind);
                  }}
                />
              ))}
            </ul>
          )}

          {!error && !loading && page.items.length > 0 ? (
            <div
              ref={sentinelRef}
              className="flex items-center justify-center border-t border-border px-4 py-3"
            >
              {loadingMore ? (
                <span className="text-2xs text-muted-foreground" role="status">
                  Loading more…
                </span>
              ) : moreError ? (
                <span className="flex items-center gap-2" role="alert">
                  <span className="text-2xs text-danger">{moreError}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      loadMore(true);
                    }}
                  >
                    Retry
                  </Button>
                </span>
              ) : page.nextCursor ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    loadMore(true);
                  }}
                >
                  Load more
                </Button>
              ) : (
                <span
                  ref={endRef}
                  tabIndex={-1}
                  role="status"
                  className="text-2xs text-muted-foreground focus:outline-2 focus:outline-offset-4 focus:outline-[var(--ring)]"
                >
                  That’s everything in this view.
                </span>
              )}
            </div>
          ) : null}
        </div>
      </section>

      {undoNotice ? (
        <UndoToast
          message={undoNotice.message}
          busy={undoBusy}
          onUndo={() => {
            void undoLastAction();
          }}
          onDismiss={() => {
            setUndoNotice(null);
          }}
        />
      ) : null}
    </div>
  );
}

function BulkAction({
  icon,
  label,
  disabled,
  onClick,
}: {
  icon: IconName;
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-[var(--control-h-sm)] items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-2xs font-medium text-foreground shadow-xs transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)] disabled:cursor-not-allowed disabled:opacity-55"
    >
      <Icon name={icon} size={13} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

function optimisticPage(
  page: MailboxPageView,
  threadIds: ReadonlySet<string>,
  kind: MailActionKind,
  selection: Selection,
  searchMode = false,
): MailboxPageView {
  const items: MailboxThreadView[] = [];

  for (const thread of page.items) {
    if (!threadIds.has(thread.id)) {
      items.push(thread);
      continue;
    }

    if (kind === "read" || kind === "unread") {
      items.push({ ...thread, isRead: kind === "read" });
      continue;
    }
    if (kind === "star") {
      items.push({ ...thread, isStarred: true });
      continue;
    }
    if (kind === "unstar") {
      if (selection.view !== "starred") items.push({ ...thread, isStarred: false });
      continue;
    }

    // A search result that was archived/trashed no longer belongs in the
    // current result set; undo restores the captured page.
    if (searchMode) continue;

    // Moving out of a filtered view removes the row. All Mail and Starred keep
    // it because the conversation still belongs there.
    const staysVisible =
      !selection.folderId && (selection.view === "all" || selection.view === "starred");
    if (staysVisible) items.push(thread);
  }

  return { items, nextCursor: page.nextCursor };
}

function describeAction(kind: MailActionKind, count: number): string {
  const verbs: Record<MailActionKind, string> = {
    read: "marked as read",
    unread: "marked as unread",
    star: "starred",
    unstar: "unstarred",
    archive: "archived",
    trash: "moved to trash",
    spam: "marked as spam",
    "not-spam": "moved to inbox",
    move: "moved",
  };
  const verb = verbs[kind];
  return count === 1 ? `Conversation ${verb}.` : `${String(count)} conversations ${verb}.`;
}

function formatCount(value: number): string {
  return value > 99 ? "99+" : String(value);
}

function mergeUnique(
  current: MailboxThreadView[],
  incoming: MailboxThreadView[],
): MailboxThreadView[] {
  const seen = new Set(current.map((thread) => thread.id));
  return [...current, ...incoming.filter((thread) => !seen.has(thread.id))];
}

function navItemClass(active: boolean): string {
  return cn(
    "flex w-full items-center gap-2 rounded-md px-2 py-2 text-start text-xs font-medium transition-colors",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
    active
      ? "bg-accent-soft text-accent-soft-foreground"
      : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
  );
}

function unreadBadgeClass(active: boolean): string {
  return cn(
    "ms-auto min-w-5 rounded-full px-1 text-center text-2xs tabular-nums",
    active ? "bg-accent text-accent-foreground" : "bg-surface-3 text-muted-foreground",
  );
}

function chipClass(isActive: boolean): string {
  return cn(
    "inline-flex items-center gap-2 rounded-full border px-3 py-2 text-xs font-medium transition-colors",
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
    isActive
      ? "border-accent bg-accent-soft text-accent-soft-foreground"
      : "border-border bg-surface text-muted-foreground hover:bg-surface-2 hover:text-foreground",
  );
}
