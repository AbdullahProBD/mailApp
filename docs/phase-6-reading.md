# Phase 6 — Reading surface

Status: the thread list, folder navigation and cursor pagination are implemented.
The reader, conversation actions and virtualisation still follow.

## What was built

- **Server-rendered mailbox** on `/`: the first inbox page is read directly on
  the server, so messages are visible without a client round-trip. The account
  filter, folder rail and list then hydrate as one client component.
- **Keyset pagination** (`listMailboxThreads`):
  - pages are ordered by `(last_message_at DESC, id DESC)`; the opaque cursor is
    the last row's tuple, base64url-encoded;
  - new mail arriving between pages cannot duplicate or skip rows;
  - a conversation is listed only when it has at least one message;
  - folder views use `EXISTS` against messages in a folder of that kind, so a
    thread appears once even when several of its messages share the folder.
- **`GET /api/mail/threads`**: owner-only, `no-store`, validates every query
  parameter, rejects malformed cursors instead of silently restarting, and
  returns the navigation counts with the first page only (never on cursor loads).
- **Thread rows**: latest sender avatar and name, unread weight and dot, subject,
  snippet, message count, attachment and star icons, account colour dot, and a
  timestamp in the owner's zone (clock time for today, date otherwise).
- **Folder navigation**: standard views (All mail, Inbox, Starred, Sent, Drafts,
  Archive, Spam, Trash), custom provider folders with colour and nesting depth,
  and unread counters. Counts are recomputed from stored messages, not the last
  IMAP `STATUS` snapshot, so they agree with the list. Selecting an account also
  refreshes the counts for that account only.
- **Infinite loading**: an `IntersectionObserver` loads the next page near the
  bottom; a visible **Load more** button remains as a fallback. Filter changes
  abort the previous request, and stale responses are ignored.
- **Migration `0020_mailbox_indexes.sql`**: a recent-thread index for the keyset
  page, a folder-kind index for navigation counts, and a folder/thread index for
  folder filters.
- **Thread metadata fix**: when sync recomputes aggregates it now also takes the
  subject and snippet from the newest message, so a reply that arrives in a later
  run updates the list row.

## Security notes

- Every route and page is owner-only; the feed contains no credentials, tokens or
  raw provider payloads.
- Cursors carry only an instant and a thread UUID, are length-bounded and are
  validated before they reach SQL.
- Responses are `no-store` with `nosniff`; no mailbox data is cached by the
  browser or an intermediary.
- The list reads header metadata only. Message bodies remain encrypted-at-rest
  and are not touched by this surface.

## Not yet implemented

- **Virtualisation.** The list renders the loaded pages directly. TanStack
  Virtual and the 50,000-message/60 fps acceptance target come with the reader
  work.
- **Row actions.** Hover quick actions, multi-select, bulk actions with undo and
  optimistic provider sync are not wired yet.
- **Reader and conversation view.** Sanitised HTML in a sandboxed iframe, remote
  image policy, attachments and thread expansion are the next Phase 6 step.
- **Search.** Full-text search and provider-side fallback are not started.
- **Provider push webhooks.** Scheduled sync is implemented through
  `/api/cron/sync` (`docs/ops/scheduler.md`); Gmail/Graph push subscriptions
  remain deferred.

## Tests

- Ordering, cursor pagination without duplicates, account/star/folder/nested
  folder filters, malformed-cursor rejection and the all-mail view.
- Navigation counts for standard views and custom folders, folder depth and
  per-account narrowing.
- Mailbox timestamps for today, earlier days and zone-boundary "today".
- Migration index assertions include the new reading-surface indexes.
