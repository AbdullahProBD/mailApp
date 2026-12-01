# Phase 6 — OAuth sync providers

Status: Gmail and Microsoft Graph header sync are implemented, including
refresh-token rotation, native change tracking for read/star changes, moves and
deletions, and tombstone persistence. Live provider verification still needs
real OAuth client credentials; unit tests use recorded response shapes and a
scripted fetch. Reconciliation details are in
`docs/phase-6-reconciliation.md`.

## Token refresh

`src/server/services/mail-oauth-tokens.service.ts`:

- Reads the encrypted token bag through the repository; tokens never reach a
  provider object or the browser.
- Uses the stored access token while it has more than 60 seconds left.
- Refreshes with the provider's token endpoint when expired, sending
  `grant_type=refresh_token` and the deployment's client id/secret. Scope is
  omitted so the provider keeps the original consent.
- Persists the new access token, rotated refresh token (when the provider sends
  one), scope and expiry with the same account-bound encryption as the original
  tokens. Refreshing does **not** reset an unrelated sync error status.
- Maps `invalid_grant`/400/401/403 to an authentication failure, so the account
  becomes `needs_reauth`; 429/5xx and network failures stay retryable with the
  normal 5 → 60 minute backoff.
- Missing OAuth client configuration fails closed with an error status instead of
  pretending the user needs to reconnect.

## Gmail provider

`src/server/services/mail-sync/gmail.provider.ts`:

- Lists labels and maps `INBOX`, `SENT`, `DRAFT`, `SPAM`, `TRASH` to app folders;
  user labels become custom folders. Starred/Unread/Important/Chat labels are
  not folders.
- Initial sync requests `newer_than:30d` in pages. The page token is stored in
  the cursor and older pages continue on later ticks.
- Incremental sync uses Gmail's history API from the stored `historyId`. The
  page records additions, label changes and permanent deletes; changed ids are
  re-fetched so read/star state and folder moves follow, and deleted ids become
  tombstones. Added and removed ids have separate cursor queues, and history
  pages are followed before advancing the checkpoint. An expired history id
  (404) or page token (400) resets to a fresh 30-day listing.
- Sync fetches with `format=metadata`; body reads are a separate on-demand
  request made only when the reader opens a message.
  Headers, labels, snippet, internal date, size and attachment parts are mapped;
  `UNREAD`, `STARRED` and `DRAFT` drive the local flags.
- A message can have several labels but this schema stores one folder. The
  priority is Inbox, Sent, Drafts, Spam, Trash, then the first custom label. An
  archived message with no label is skipped rather than shown as inbox mail;
  multi-folder Gmail semantics are deferred.

## Microsoft Graph provider

`src/server/services/mail-sync/graph.provider.ts`:

- Recursively lists `mailFolders` (bounded request count) and maps the
  well-known `inbox`, `sentitems`, `drafts`, `archive`, `junkemail` and
  `deleteditems` names; everything else is custom. Parent ids preserve nesting.
- Initial sync backfills the last 30 days newest-first, paging with
  `@odata.nextLink`.
- A one-shot catch-up query after backfill closes the gap left by mail that
  arrived while older pages were being fetched.
- After backfill and catch-up, one final `receivedDateTime` poll closes the gap,
  then incremental sync uses per-folder message delta queries. Up to eight
  folders are tracked (inbox first) with three delta page requests per run.
  Updates carry read/star and parent-folder changes; `@removed` ids are
  re-fetched so a move is not mistaken for a deletion, and only a `404` becomes
  a tombstone. Expired delta links restart from the stored delta start.
- Message metadata is selected explicitly: sender/recipients, subject, preview,
  received time, read/draft/flag state, attachment flag, internet headers and
  size. Bodies are requested only by the reader's on-demand body endpoint.
- Continuation links are accepted only when they are HTTPS URLs on
  `graph.microsoft.com/v1.0/`, preventing an API response from redirecting the
  server to another host.

## On-demand body fetching

The reader extends the provider contract with an optional `fetchBody` method.
It is not part of a sync run and is only called the first time a message is
opened after its cache expires.

- Gmail requests `format=full`, walks the MIME tree and prefers `text/html` over
  `text/plain`. Parts with a filename or attachment id are skipped.
- Graph requests `$select=body` and accepts `html` or `text` content.
- The sync pass still requests `Authentication-Results` (Gmail metadata header)
  or `internetMessageHeaders` (Graph), which the repository parses into
  SPF/DKIM/DMARC columns for the reader banner.
- Fetched bodies are cached encrypted with a one-hour TTL. The reader sanitises
  them on every response; the cached value remains the raw provider payload.

## Security notes

- Header sync fetches metadata only. Bodies are fetched lazily, size-capped and
  encrypted at rest with a short TTL.
- Refresh tokens are rotated and re-encrypted; access tokens are held in memory
  only for the duration of a sync.
- Provider errors use stable, friendly text. Raw API bodies, URLs, addresses and
  credentials never appear in logs, responses or the account status.
- Authentication failures set `needs_reauth`; transient failures stay retryable.

## Not yet implemented

- IMAP servers without QRESYNC/CONDSTORE do not report flag changes, moves or
  expunges; Gmail and Graph are reconciled as described above.
- Gmail multi-label folders, label colours and a synthetic All Mail folder.
- Gmail send/thread ids and Graph conversation ids as explicit thread keys.
- Provider push lifecycle events and a visible real-time status; Microsoft
  Graph and Gmail Pub/Sub delivery are implemented in `docs/phase-6-push.md`.
- Per-account storage quotas.
- Live OAuth end-to-end tests with real Google/Microsoft client credentials.

## Tests

- Valid-token short circuit, expiry rotation, rotated refresh-token persistence,
  `invalid_grant` and missing-refresh-token failures.
- Gmail folder mapping, header/address/reference parsing, attachment and flag
  mapping, initial backfill cursor, history incremental sync, label/delete
  reconciliation, 404 tombstones and pending-queue draining.
- Graph folder recursion and nesting, message mapping, backfill → catch-up →
  incremental transitions, delta setup, updates, moves, tombstones, expired
  links, continuation links and unsafe-host rejection.
- Sync-service provider selection, removal counts and tombstone persistence for
  both Gmail and Microsoft accounts.
- Gmail full-body MIME extraction, Graph body selection, IMAP header unfolding
  and authentication-result persistence.
