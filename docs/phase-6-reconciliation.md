# Phase 6 — Provider change reconciliation

Status: Gmail history and Microsoft Graph delta tracking reflect read and star
changes, folder moves and permanent deletions made outside MailApp. IMAP uses
QRESYNC for flag changes and expunges when the server supports it. Provider
storage quotas are not collected.

## Why it exists

Header sync used to append and update mail without ever removing it. A message
deleted in Gmail or Outlook stayed in the local mailbox until its folder
changed, and a read/star change made on another device was invisible until the
message happened to be fetched again. The sync contract now has an explicit
tombstone list, and both OAuth providers use their native change feeds.

## Contract

`SyncBatch` in `src/lib/mail/sync.ts` adds:

```ts
removedMessageIds?: string[];
resetFolderProviderIds?: string[];
```

- A provider only lists an id when it can no longer observe the message.
- A move is **not** a removal when the provider can still see the message. The
  provider re-fetches the id and returns it in `messages` with its new folder.
- If an id appears in both lists, the upsert wins; the latest known state is
  kept.
- A reset folder means the provider identity changed (IMAP UIDVALIDITY). Every
  local message in that folder is deleted before the batch is applied, because
  old ids can no longer be trusted.
- `SyncResultSummary.removed` reports how many local rows were actually deleted,
  including reset-folder rows.

`persistSyncBatch` applies one batch under the per-account sync lease:

1. Deletes messages in reset folders, then tombstoned messages in chunks of
   500; cached bodies and labels cascade with each message.
2. Upserts messages and threads.
3. Deletes threads with no remaining messages, including any pending undo rows
   that pointed at the empty thread.
4. Recomputes every affected thread's count, read state, star state, subject,
   snippet and newest timestamp.

`upsertSyncMessages` remains as a wrapper for callers that only write headers.

## Gmail

Gmail history pages are parsed for all four change types:

| History record    | Action                                                         |
| ----------------- | -------------------------------------------------------------- |
| `messagesAdded`   | re-fetch the metadata and upsert                               |
| `labelsAdded`     | re-fetch; read/star/folder may have changed                    |
| `labelsRemoved`   | re-fetch; the message may have been archived, trashed or moved |
| `messagesDeleted` | tombstone                                                      |

The last event for an id wins inside a page, so an add followed by a delete is
not fetched, and a delete followed by a later add is not tombstoned. Changed
ids and removed ids have separate cursor queues (`pendingMessageIds` and
`pendingRemovalIds`); a tick drains the queues before opening another history
page, so the checkpoint can never advance past unprocessed ids. A metadata
fetch that returns `404` becomes a tombstone instead of a sync failure.

An expired history page token still drops only that page; the saved history id
remains the checkpoint. An expired history id still falls back to a fresh
30-day listing.

## Microsoft Graph

Incremental sync now uses message delta queries per folder:

- One final `receivedDateTime` poll runs on the first incremental tick after
  the upgrade or a fresh connect, closing the gap before change tracking
  starts.
- The inbox delta link is created first; the remaining tracked folders are
  initialized one per tick.
- Up to eight folders are tracked: inbox, sent, drafts, archive, spam, trash
  and the first custom folders. Each tick makes at most three delta page
  requests, always starting with inbox, so a busy folder cannot starve the
  others.
- An `@removed` entry is resolved with a global message lookup. A `404` adds a
  tombstone; a message that still exists is upserted with its new
  `parentFolderId`. That is how a move out of Inbox becomes an Archive message
  instead of disappearing.
- Removed ids are resolved at most 100 per tick in parallel batches. The
  remainder stays in `pendingRemovedIds` (capped at 2,000), so a large bulk
  delete drains over several runs instead of blocking sync.
- A `410 Gone` or `404` delta link is discarded and recreated from the stored
  delta start, so an expired token cannot wedge sync.
- Delta links are accepted only from `https://graph.microsoft.com/v1.0/`; an
  unexpected link fails the run instead of redirecting the server.

## IMAP

The IMAP provider now persists `UIDVALIDITY` and the mailbox `HIGHESTMODSEQ`,
and reopens INBOX with QRESYNC when both are available:

- Flag changes reported during `SELECT` are queued as UIDs, re-fetched with
  headers/flags, and upserted. This reflects read, starred, flagged and draft
  changes made by another client.
- `VANISHED` responses become tombstones. Only reports with a UID are trusted;
  a plain sequence-number expunge is ignored rather than guessed.
- UIDVALIDITY changes clear the queued changes and return
  `resetFolderProviderIds: ["INBOX"]`, so persistence clears the stale folder
  before the 30-day window is re-synced.
- Changed UIDs and expunges use bounded cursor queues when one run's fetch
  budget is exhausted.
- Servers without QRESYNC/CONDSTORE keep the previous new-UID-only behaviour;
  no speculative deletion is attempted.

Moves out of INBOX appear as VANISHED because the provider currently syncs only
INBOX. That is correct for the synced set: the message leaves the locally
mirrored folder. Moves into INBOX arrive as new UIDs.

## Limitations

- Provider storage quota is not displayed. Gmail and Graph expose message
  counts, which folder counters already use, but not a portable per-account
  storage quota.
- Graph tracks at most eight folders per account. Mail in untracked custom
  folders keeps the headers fetched during backfill but does not receive
  incremental change events.
- Graph delta expiry loses changes made while the link was invalid for folders
  other than the ones the 30-day backfill covers.
- Gmail multi-label semantics are still one folder per message, so a message in
  two user labels appears under the first label only.
- IMAP without QRESYNC/CONDSTORE still reflects only new UIDs; flag changes and
  expunges made elsewhere wait for a later fetch or resync.
- Undo records for a thread removed by a provider-side deletion cascade with
  the thread.

## Tests

- Gmail label changes, permanent deletes, add-then-delete ordering, 404
  tombstones, and removal-queue draining.
- Graph delta setup, updates, `@removed` tombstones, still-existing moves,
  410 link recovery and pending-removal draining.
- IMAP first-sync cursor, QRESYNC flag/expunge handling, UIDVALIDITY reset,
  pending flag queues and no-modseq fallback with a scripted client.
- Repository tombstones, reset folders, upsert-over-removal precedence,
  empty-thread cleanup and aggregate recomputation.
- Sync-service removal counts and stored rows.
