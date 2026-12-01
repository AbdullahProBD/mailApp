"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState } from "@/components/ui/states";
import { Skeleton, SkeletonGroup } from "@/components/ui/skeleton";
import { Icon, type IconName } from "@/components/icons/icon";
import {
  MAILBOX_PAGE_SIZE,
  MAILBOX_VIEW_LABELS,
  type MailboxFolderView,
  type MailboxNavigationView,
  type MailboxPageView,
  type MailboxThreadView,
  type MailboxView,
} from "@/lib/mail/mailbox";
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

interface PageResponse {
  ok: boolean;
  items?: MailboxThreadView[];
  nextCursor?: string | null;
  navigation?: MailboxNavigationView;
  error?: string;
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

/**
 * Unified mailbox: folder rail, account scope and a keyset-paginated list.
 *
 * The server renders the first page, so the inbox is visible without a client
 * round-trip. Changing a filter fetches the first page again; an intersection
 * observer loads older pages and a button stays available as a fallback.
 */
export function Mailbox({ accounts, navigation, initialPage }: MailboxProps) {
  const [accountId, setAccountId] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>({ view: "inbox", folderId: null });
  const [nav, setNav] = useState(navigation);
  const [page, setPage] = useState(initialPage);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const filterHeadingId = useId();
  const listTitleId = useId();

  const abortRef = useRef<AbortController | null>(null);
  const activeQueryRef = useRef("");
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLSpanElement | null>(null);
  const showAccountNames = accounts.length > 1;

  const selectedFolder = selection.folderId
    ? (nav.folders.find((folder) => folder.id === selection.folderId) ?? null)
    : null;
  const title = selectedFolder?.name ?? MAILBOX_VIEW_LABELS[selection.view];
  const activeCount =
    selectedFolder?.totalCount ??
    nav.views.find((view) => view.view === selection.view)?.totalCount;

  function changeQuery(nextAccountId: string | null, nextSelection: Selection) {
    setAccountId(nextAccountId);
    setSelection(nextSelection);
    setError(null);
    setMoreError(null);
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

  const loadMore = useCallback(
    (fromButton = false) => {
      if (loading || loadingMore || !page.nextCursor) return;
      const key = activeQueryRef.current;
      const signal = abortRef.current?.signal ?? new AbortController().signal;
      const cursor = page.nextCursor;
      setLoadingMore(true);
      setMoreError(null);

      void (async () => {
        try {
          const result = await requestPage(accountId, selection, cursor, signal);
          if (activeQueryRef.current !== key) return;
          setPage((current) => ({
            items: mergeUnique(current.items, result.page.items),
            nextCursor: result.page.nextCursor,
          }));
          if (fromButton && result.page.nextCursor === null) {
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
    [accountId, loading, loadingMore, page.nextCursor, selection],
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
    if (!selection.folderId && selection.view === view) return;
    changeQuery(accountId, { view, folderId: null });
  }

  function selectFolder(folder: MailboxFolderView) {
    if (selection.folderId === folder.id) return;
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
              const active = !selection.folderId && selection.view === item.view;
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
                      aria-pressed={selection.folderId === folder.id}
                      onClick={() => {
                        selectFolder(folder);
                      }}
                      title={`${folder.name} — ${folder.accountName}`}
                      className={navItemClass(selection.folderId === folder.id)}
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
                          className={unreadBadgeClass(selection.folderId === folder.id)}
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

        <div className="mt-3 overflow-hidden rounded-xl border border-border bg-surface">
          <div className="flex items-baseline justify-between gap-3 border-b border-border px-4 py-3">
            <h2 id={listTitleId} className="text-sm font-semibold text-foreground">
              {title}
            </h2>
            {typeof activeCount === "number" ? (
              <p className="text-2xs text-muted-foreground">
                {activeCount === 1 ? "1 conversation" : `${String(activeCount)} conversations`}
              </p>
            ) : null}
          </div>

          {error ? (
            <div className="p-4">
              <ErrorState
                title="Mailbox unavailable"
                description={error}
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      changeQuery(accountId, selection);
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
                icon={<Icon name={accounts.length === 0 ? "mail" : "inbox"} size={28} />}
                title={
                  accounts.length === 0
                    ? "No accounts connected"
                    : selectedFolder
                      ? `No mail in ${selectedFolder.name} yet`
                      : `Nothing in ${title} yet`
                }
                description={
                  accounts.length === 0
                    ? "Connect a mailbox to start reading and sending mail."
                    : "Sync an account from account settings to bring in the latest messages."
                }
                action={
                  accounts.length === 0 ? (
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
            <ul aria-label={`${title} messages`} className="divide-y divide-border">
              {page.items.map((thread) => (
                <MailboxRow key={thread.id} thread={thread} showAccountName={showAccountNames} />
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
    </div>
  );
}

function MailboxRow({
  thread,
  showAccountName,
}: {
  thread: MailboxThreadView;
  showAccountName: boolean;
}) {
  const sender = thread.senderName ?? thread.senderAddress;
  return (
    <li>
      <Link
        href={`/mail/${thread.id}`}
        className={cn(
          "block px-4 py-3 transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--ring)]",
          !thread.isRead && "bg-accent-soft/20",
        )}
      >
        <div className="flex items-start gap-3">
          <span aria-hidden="true" className="mt-0.5 shrink-0">
            <Avatar name={sender} size="sm" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2">
              <p
                className={cn(
                  "min-w-0 truncate text-sm",
                  thread.isRead ? "font-medium" : "font-semibold",
                )}
                title={sender}
                dir="auto"
              >
                {sender}
              </p>
              {thread.messageCount > 1 ? (
                <span
                  className="shrink-0 rounded-full bg-surface-3 px-1.5 text-2xs text-muted-foreground"
                  aria-label={`${String(thread.messageCount)} messages`}
                >
                  {formatCount(thread.messageCount)}
                </span>
              ) : null}
              <time
                dateTime={thread.receivedIso}
                title={thread.receivedFullLabel}
                className="ms-auto shrink-0 text-2xs text-muted-foreground"
              >
                {thread.receivedLabel}
              </time>
            </div>
            <div className="mt-0.5 flex items-center gap-1.5">
              {!thread.isRead ? (
                <>
                  <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />
                  <span className="sr-only">Unread.</span>
                </>
              ) : null}
              <p
                className={cn(
                  "min-w-0 truncate text-sm",
                  thread.isRead ? "text-foreground" : "font-semibold text-foreground",
                )}
                title={thread.subject}
                dir="auto"
              >
                {thread.subject}
              </p>
              {thread.hasAttachments ? (
                <>
                  <Icon name="paperclip" size={14} className="shrink-0 text-muted-foreground" />
                  <span className="sr-only">Has attachments.</span>
                </>
              ) : null}
              {thread.isStarred ? (
                <>
                  <Icon name="star" size={14} className="shrink-0 text-warning" />
                  <span className="sr-only">Starred.</span>
                </>
              ) : null}
              <span className="ms-auto flex shrink-0 items-center gap-1.5">
                {showAccountName ? (
                  <span
                    aria-hidden="true"
                    className="hidden max-w-24 truncate text-2xs text-muted-foreground sm:inline"
                    dir="auto"
                  >
                    {thread.accountName}
                  </span>
                ) : null}
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: thread.accountColor ?? FALLBACK_ACCOUNT_COLOR }}
                />
                <span className="sr-only">{thread.accountName}</span>
              </span>
            </div>
            {thread.snippet ? (
              <p
                className="mt-0.5 line-clamp-1 text-xs text-muted-foreground"
                title={thread.snippet}
                dir="auto"
              >
                {thread.snippet}
              </p>
            ) : null}
          </div>
        </div>
      </Link>
    </li>
  );
}

function mergeUnique(
  current: MailboxThreadView[],
  incoming: MailboxThreadView[],
): MailboxThreadView[] {
  const seen = new Set(current.map((thread) => thread.id));
  return [...current, ...incoming.filter((thread) => !seen.has(thread.id))];
}

function formatCount(value: number): string {
  return value > 99 ? "99+" : String(value);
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
