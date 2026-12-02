# Phase 6 — Reading surface

Status: the thread list, folder navigation, reader, lazy body loading,
conversation actions, synced-mail search and received-attachment downloads are
implemented. Virtualisation, saved searches, inline preview and provider push
events still follow. Action details are in `docs/phase-6-actions.md`; search is
in `docs/phase-6-search.md`; received attachments are in
`docs/phase-6-reader-attachments.md`.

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

## Reader and conversation surface

- **`/mail/[threadId]`** is a server-rendered conversation. The newest message
  opens first; older messages use native `<details>` and fetch their body only
  when opened. A single-message thread renders one open card.
- **`GET /api/mail/messages/[id]/body`** loads one body from the provider on
  demand, caches the raw HTML/text encrypted with a one-hour TTL, then sanitises
  it for every response. A cache hit never calls the provider again.
- **Provider body support** is part of the sync contract:
  - Gmail fetches `format=full` and recursively prefers `text/html`, falling back
    to `text/plain`; attachment parts are skipped.
  - Microsoft Graph selects `body` and accepts HTML or text content.
  - IMAP fetches the raw source by UID from the message's folder and parses it
    with `mailparser`. Bodies are capped at 5 MB for Gmail/Graph and 20 MB for
    IMAP before parsing.
- **Sanitisation** is a server-side allowlist: no scripts, event handlers,
  forms, frames, objects, SVG/MathML, meta refresh, base tags or remote fonts.
  Inline CSS is limited by property name and a value allowlist that rejects
  `url()`, `expression`, `@import`, `var()` and similar resource loaders.
- **Sandbox** is a `srcDoc` iframe with `sandbox="allow-top-navigation-by-user-activation"`
  and no scripts or same-origin access. Its document carries a strict CSP
  (`default-src 'none'`, no scripts, no forms, no frames, no connections) and a
  dark-mode reading stylesheet. The frame height is estimated from the sanitised
  content, capped at 65vh, rather than reserving a fixed empty pane.
- **Remote images** are blocked by default. Every image is rewritten to a signed
  same-origin proxy path; the reader offers **Load images** for this view and
  **Always from this sender**. The allowlist is stored in
  `sender_image_allowlist` (migration `0021`); Settings → Reading lists allowed
  senders and can revoke each one. The proxy only accepts raster content types
  (not SVG), re-resolves every redirect hop, rejects private, loopback,
  link-local and credential-bearing URLs, and streams with an 8 MB cap.
- **Links** are rewritten to `/mail/link` with a signed, 24-hour token that binds
  the destination to the message and expiry. The confirmation page shows the
  true URL, warns about plain HTTP, numeric hosts, punycode/mixed-script domains,
  credentials and unusual ports, then requires an explicit **Continue**. The
  token keeps the page usable from the sandboxed iframe without weakening the
  `SameSite=Strict` session cookie.
- **Authentication banner** parses the receiving provider's first
  `Authentication-Results` header. DMARC failure, SPF failure without a passing
  DKIM signature, or a reported phishing message shows a danger banner; soft
  failures show a warning; passing and missing results are stated honestly
  rather than implied.
- **Accessibility**: the page has a skip link and focusable conversation target,
  native disclosure controls for older messages, labelled iframes, visible
  timestamps in the owner's zone, logical RTL properties, `dir="auto"` for
  sender/subject content, and text alternatives for attachments and stars.
- **Typography**: long-form text uses a 70-character measure, 16px body copy,
  `overflow-wrap: anywhere`, and tables that shrink to the frame.

A temporary Playwright audit seeded a two-message conversation with a failing
authentication banner, a blocked remote image, a link, a table and long text. It
reported **no axe violations in light or dark mode**, **no horizontal overflow at
320, 768, 1024 and 1440px**, verified conversation expansion, image consent,
sender allowlisting and the link-confirmation round trip. The seed and audit spec
were removed after the run so the suite stays credential-free.

## Received attachments

- **Lazy list.** Opening a message with attachments loads metadata only from
  `GET /api/mail/messages/[id]/attachments`. Collapsed messages and the initial
  page render never call the endpoint. The compact list shows filename,
  human-readable size and a Download link, with loading, empty,
  error-with-retry and oversized states.
- **Provider mapping.** Gmail walks `format=full` MIME parts, Microsoft Graph
  lists `me/messages/{id}/attachments` and filters `isInline`, and IMAP walks
  `BODYSTRUCTURE` and uses the IMAP part id. All three enforce a 25 MiB cap.
- **Authenticated download.** `GET /api/mail/messages/[id]/attachments/[attachmentId]`
  verifies both UUIDs and that the attachment belongs to the message. Bytes are
  served as a forced download with a normalized `content-type`, an ASCII and
  RFC 5987 filename, `nosniff`, a sandboxing CSP and `private, no-store`.
- **Encrypted cache.** Migration `0027` adds `content_encrypted`, `cached_at`
  and `expires_at` to `attachments`, plus `messages.attachments_scanned_at` as
  the per-message scan marker (so an empty result is cached too). Files are
  cached for one hour with row-bound AAD; the scheduler clears expired bytes
  while keeping metadata.
- No inline preview, CID/image handling, virus scanning or type allow-list is
  implemented. Full details are in `docs/phase-6-reader-attachments.md`.

## Security notes

- Every route and page is owner-only except the signed link-confirmation page,
  which exposes only the destination carried in its signed token. The feed and
  body responses contain no credentials, tokens or raw provider payloads.
- Cursors carry only an instant and a thread UUID, are length-bounded and are
  validated before they reach SQL.
- Responses are `no-store` with `nosniff`; no mailbox data is cached by the
  browser or an intermediary.
- Message bodies are encrypted at rest with AES-256-GCM and a row-bound AAD.
  Expired cache rows are deleted by `deleteExpiredMessageBodies` on every
  scheduler tick. Received-attachment bytes use the same envelope, are scoped
  to the attachment row, and are cleared after their one-hour TTL.
- IMAP body fetching reuses the same TLS settings as sync and caps the fetched
  source before parsing.

## Interface quality pass

- The mailbox region is labelled by its visible folder title instead of the
  account-filter heading; the account chips are a labelled group.
- Unread and message-count badges expose “N unread” / “N messages” as their
  accessible name, and starred/attachment icons carry hidden text so the row
  state is not icon- or colour-only. The sender avatar is decorative because the
  sender name sits beside it.
- A stable polite live region announces the folder and number of conversations
  shown after a filter change, without announcing every loaded page.
- Account colour dots keep a visible account name beside them on wider screens;
  the dot remains a secondary cue, not the only one.
- Timestamps use a full date-time tooltip without seconds; the previous ISO title
  exposed seconds in the UI.
- The first focus stop is a **Skip to messages** link. It targets the mailbox
  section, which is focusable and has a visible focus ring.
- Inner layout uses logical properties (`text-start`, `ms-auto`,
  `padding-inline-start`), and user-supplied names, subjects and snippets use
  `dir="auto"`.
- Nav and filter targets are 32px tall. Rows are real links to the reader with a
  hover and focus-visible state, and truncated text keeps a `title` fallback.
- Loading skeletons are hidden from the accessibility tree so the single
  skeleton-group status announces once.
- Activating **Load more** for the final page moves focus to the end-of-list
  status instead of dropping focus with the removed button; a load-more failure
  is announced as an alert.

A temporary Playwright audit against a seeded mailbox (one account, long sender
and subject strings, unread/starred/attachment states) reported no axe
violations and no horizontal overflow at 320, 768, 1024 and 1440px. The empty
inbox visual baseline was regenerated for the larger targets.

## Not yet implemented

- **Virtualisation.** The list renders the loaded pages directly. TanStack
  Virtual and the 50,000-message/60 fps acceptance target remain a separate
  follow-up.
- **Attachments.** The reader now lists and downloads non-inline received
  attachments (`docs/phase-6-reader-attachments.md`). Inline/CID preview, virus
  scanning and type allow-lists are still deferred.
- **Remaining conversation actions.** Inline reply, reply all, forward, print,
  source view, mute, report phishing and arbitrary label editing are still
  deferred. Star, archive, trash, spam, read/unread and move are implemented in
  `docs/phase-6-actions.md`.
- **Contact-aware spoof detection.** The banner uses provider authentication
  results; comparing a display name against known contacts is not implemented
  yet.
- **Search.** Synced-header search, operators and browser history are
  implemented in `docs/phase-6-search.md`. The query builder, saved searches,
  body search and provider-side fallback are not started.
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
- Sanitizer payload suite (script tags, event handlers, `javascript:` URLs, SVG,
  MathML, forms, frames, meta refresh, base tags and CSS resource loaders),
  plain-text escaping/linkification, CSP document wrapper and height estimate.
- Authentication-results parsing, DKIM aggregation, forged-header handling and
  the danger/warning/pass/unknown banner decisions.
- Body cache encryption, TTL expiry, cleanup, provider cache hits, image
  consent, sender allowlisting and safe provider-error mapping.
- Gmail full-body extraction, Graph body selection, IMAP header unfolding and
  provider-body request paths.
- Signed link and image tokens: round trip, tamper rejection and expiry.
- Image proxy: private-address blocking, redirect revalidation, raster-only
  content types and size caps.
- Received attachments: Gmail/Graph/IMAP metadata mapping, provider byte
  downloads, metadata cache hits, encrypted round trip, TTL cleanup, size
  limits, message scoping, route auth/UUID checks, download headers and filename
  sanitization.
