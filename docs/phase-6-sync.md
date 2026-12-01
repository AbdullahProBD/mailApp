# Phase 6 — Sync foundation

Status: IMAP, Gmail and Microsoft Graph header sync, per-account health, manual
resync, scheduled sync and the thread list with folder navigation are
implemented (`docs/phase-6-oauth-sync.md`, `docs/ops/scheduler.md`,
`docs/phase-6-reading.md`). Provider change reconciliation for Gmail and Graph
is in `docs/phase-6-reconciliation.md`; Microsoft Graph push subscriptions are
in `docs/phase-6-push.md`. Reader bodies and attachments follow. Composer draft
storage and sending are in `docs/phase-7-compose.md`.

## What was built

- **Provider-neutral contract** (`src/lib/mail/sync.ts`): folder kinds, header
  records, opaque per-provider cursors and a `MailSyncProvider` interface.
- **Generic IMAP provider** (`src/server/services/mail-sync/imap.provider.ts`):
  - TLS-verified `imapflow` connection using stored app-password credentials or
    the provider preset server.
  - Folder metadata for every mailbox, with special-use/name mapping to inbox,
    sent, drafts, archive, spam, trash and custom, plus nested parent links.
  - INBOX header sync: the newest 30 days first, capped per run, then older UIDs
    backfilled in bounded chunks. New mail arrives by UID cursor.
  - QRESYNC tracking of `UIDVALIDITY` and `HIGHESTMODSEQ`: flag changes are
    re-fetched, `VANISHED` UIDs become tombstones, and a UIDVALIDITY change
    clears and resyncs INBOX. Servers without QRESYNC keep new-UID sync.
  - Envelope, flags, size and attachment detection; credentials never appear in
    errors or responses.
- **Sync state** (`mail_sync_state`, migration `0019_mail_sync_state.sql`):
  cursor, lease, last start/success, friendly last error, result counters,
  consecutive failures and exponential backoff (5 → 60 minutes).
- **Lease safety**: a conditional database update claims a five-minute lease, so
  overlapping serverless invocations cannot sync the same account.
- **Idempotent persistence** (`mail-sync.repository.ts`):
  - Folders upsert on `(account_id, provider_folder_id)`.
  - Threads group by first reference / In-Reply-To / Message-ID fallback.
  - Messages upsert on `(account_id, provider_message_id)`.
  - Provider tombstones delete messages in chunks, remove threads that become
    empty and recompute aggregates, so repeat syncs cannot inflate counts and
    deleted mail does not linger.
- **Provider change reconciliation** (`docs/phase-6-reconciliation.md`): Gmail
  history handles additions, label changes and permanent deletes; Graph
  incremental sync uses per-folder delta links and resolves moved messages
  instead of deleting them.
- **Manual resync** (`POST /api/accounts/[accountId]/sync`): owner-only,
  same-origin, rate-limited (10 per 15 minutes), with `no-store` responses.
- **Scheduled sync** (`GET|POST /api/cron/sync`): constant-time bearer secret,
  browser-initiated requests rejected, due accounts selected by interval,
  backoff and lease state, at most five accounts and 45 seconds per tick.
  Deployment steps are in `docs/ops/scheduler.md`.
- **Account health UI**: last successful sync time, friendly last error and a
  "Sync now" button on each account. Authentication/credential failures mark the
  account `needs_reauth`; transient failures mark it `error`.

## Security decisions

- Sync fetches header metadata only. The reader fetches bodies lazily through a
  separate encrypted cache; see `docs/phase-6-reading.md`.
- Server responses map to stable categories (`auth`, `tls`, `network`, `timeout`)
  and never include raw IMAP text, addresses in error strings, or credentials.
- The sync state table has deny-all RLS like every other table.

## Not yet implemented

- **IMAP servers without QRESYNC.** INBOX reflects only new UIDs there; flag
  changes, moves and expunges wait for a later fetch or resync. Gmail, Graph and
  QRESYNC-capable IMAP are covered by `docs/phase-6-reconciliation.md`.
- **Attachments.** The reader and lazy body cache are implemented in
  `docs/phase-6-reading.md`; attachment viewing remains. Conversation actions
  are implemented in `docs/phase-6-actions.md`; composer drafts and sending are
  in `docs/phase-7-compose.md`.
- **Push lifecycle events.** Microsoft Graph and Gmail Pub/Sub push are
  implemented in `docs/phase-6-push.md`. Provider removal/missed events and a
  visible real-time status are deferred.
- **Quota and storage usage.** IMAP does not expose a portable quota; Gmail and
  Graph expose message counts, which folder counters use, but not a per-account
  storage quota.

## Tests

- Lease claim contention, success, backoff and status listing.
- Folder/message upsert idempotency, thread aggregates and latest-subject refresh.
- Provider tombstones, empty-thread cleanup and aggregate refresh.
- Sync service success, idempotent repeat, removal counts, timeout failure,
  missing account and OAuth-only `needs_reauth`.
- Due-account selection (interval, status, backoff, lease), cron bearer
  authorization, browser-origin rejection and scheduled-tick budget/failure
  counting.
- OAuth token rotation and Gmail/Graph provider mapping, cursors and sync-service
  provider selection.
- Gmail history label/delete handling and Graph delta moves, tombstones and
  expired links.
- IMAP QRESYNC flags/expunges, UIDVALIDITY reset and pending queues with a
  scripted client.
- Graph push subscription creation, renewal, failure backoff, webhook
  clientState checks, expiry, replay suppression and malformed notifications.
