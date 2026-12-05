# Phase 7 — Compose: workspace, drafts and the send pipeline

Status: the composer workspace, TipTap body, recipient tokens with suggestions
from past correspondence, autosaved local drafts, templates, signatures,
outgoing draft attachments (including OS drag-and-drop and clipboard files),
pre-send confirmation checks, idempotent send with a client key and an explicit
unknown-outcome guard, reader reply/reply-all/forward/edit-as-new buttons,
sanitized multipart MIME and provider delivery for Gmail, Microsoft Graph and
IMAP+SMTP are implemented. The composer can also **Send later**: it saves the
draft, queues it with a server-resolved wall time and hides it from Drafts until
the Phase 8 dispatcher handles it. **Send as batch** saves the draft as a
template, sends a private copy to each pasted recipient on a drip schedule and
then deletes the template; batch management remains deferred. Received-attachment
viewing, inline images, the background Outbox, a manual address book and the
remaining scheduled/batch list/actions remain deferred.

## Composer workspace

- `src/features/compose` owns the client workspace. Up to several drafts can be
  open at once; only one is expanded, the rest wait in a bottom-left dock.
- The window floats at the bottom-right on desktop, covers the viewport on
  mobile, and has a full-screen mode. `Escape` minimises unless focus is in a
  text field, and `Cmd/Ctrl+Enter` runs the pre-send checks and sends.
  `Cmd/Ctrl+S` saves immediately.
- A single-account installation starts a draft directly. With multiple
  accounts, Compose lists the sender accounts first; the From row can still
  switch to any send-as alias that belongs to the chosen account.
- Recipients are tokens with a visible remove control. The field accepts
  pasted comma/semicolon/newline lists, keeps quoted display names intact,
  rejects malformed addresses, and prevents the same address appearing in
  another To/Cc/Bcc field.
- The TipTap editor supports headings, bold/italic/underline/strike, bullet,
  numbered and task lists, quotes, code blocks, links, text colours, tables,
  undo/redo and a plain-text mode. Pasted HTML is reduced to the editor schema
  before insertion.
- The default signature is inserted once for a new draft; assigned account
  signatures win over the global default. Templates insert at the cursor and
  fill an empty subject.
- The local Drafts view lists server-backed drafts above the provider's synced
  Drafts folder and opens them back into the composer.

### Send as batch

The footer's secondary **Send as batch** action opens a modal instead of
sending immediately. It is separate from **Send** and **Send later**, and
`Cmd/Ctrl+Enter` never triggers it.

- The owner pastes comma/semicolon/newline-separated recipients with optional
  `Name <address>` names. The dialog previews valid recipients, invalid
  fragments and case-insensitive duplicates, and refuses a zero-valid list.
- The start time uses the same `DateTimePicker`, owner zone, 1-minute minimum
  lead and 366-day maximum as Send later. Spacing defaults to the owner's
  scheduling default and offers 10 s, 20 s, 30 s, 1 min, 2 min and 5 min.
- A live summary shows message count, first/last clock time and the rate. Clock
  times use the shared hours/minutes formatter only, so no screen renders
  seconds.
- On confirm the composer saves the latest draft first, then posts
  `/api/mail/batches` with the draft version, wall-clock start parts and the
  deduplicated recipients. One idempotency key covers the intent until a
  definitive result; a network retry cannot create a second batch.
- Batch copies are text-only. If the draft has attachments, a prominent
  warning lists them and **Create batch** stays disabled until every file is
  removed; the owner can instead use a text-only template. This prevents the
  deleted template from taking the only copy of a file with it.
- Success closes the composer and deletes the source draft: the server has
  already cloned it into private per-recipient drafts, and leaving the template
  would duplicate it in Drafts. A failed cleanup is non-blocking — the window
  still closes, Drafts refreshes and a toast asks the owner to delete the
  leftover template manually.
- The dialog maps `cap-exceeded`, `recipients-required`, `invalid`, `conflict`,
  `not-found`, `account-unavailable`, `unauthorized` and `send-paused` to safe
  copy. While sending is paused, the banner is shown and **Create batch** is
  disabled; no batch is created.

Full backend semantics, timing and deferred management UI are documented in
`docs/phase-8-drip-batches.md`.

### Pre-send checks

`src/lib/mail/send-checks.ts` owns the deterministic checks and returns typed
warning keys; the composer owns all user-facing copy. The Send button and
`Cmd/Ctrl+Enter` go through the same path. One **Review before sending** dialog
lists every warning at once, with **Send anyway** and **Go back**:

- missing subject;
- the body mentions an attachment but the draft has no file attached. Whole
  words such as `attach`, `attached`, `attachment`, `enclosed` and `enclosing`
  are matched case-insensitively. Lines that start with `>` and HTML
  `<blockquote>` regions (including nested quotes) are ignored, so a quoted
  reply cannot trigger the warning;
- the body is empty in both plain text and HTML (whitespace-only markup,
  `<br>`-only blocks and `&nbsp;` count as empty; an image-only body does not);
- more than 10 total To+Cc+Bcc recipients, which also covers a large reply-all.

Recipient presence stays a hard error and never opens the confirmation dialog;
the server's `recipients-required` response is unchanged. Confirming a warning
applies to that exact content: any edit, attachment change or conflict reload
re-arms the checks, while retrying the same failed send with an unchanged draft
does not prompt a second time.

### Autosave and recovery

- Edits become dirty immediately and save after a 1.2-second debounce. The
  header shows Saving/Saved/Unsaved/Conflict state in a polite live region.
- A stale `PATCH` returns `409` with the current draft. The composer offers
  "Keep mine" (retry at the current server version) or "Reload theirs".
- Every dirty change writes a local recovery snapshot under
  `mailapp.compose-recovery.v1:<draftId>`. Reopening a draft after a crash
  offers Restore or Discard when the snapshot is newer and differs from the
  server copy. A successful save clears it.
- A dirty composer registers `beforeunload` and saves when the tab becomes
  hidden. Closing a window saves it; Discard requires confirmation.

## Draft storage and autosave

- Migration `0024_composer_drafts.sql` adds `drafts.from_alias_id` and
  `drafts.kind` (`new`, `reply`, `reply-all`, `forward`) plus the
  `(account_id, updated_at DESC)` list index.
- `src/server/repositories/drafts.repository.ts` is the only writer. Drafts are
  local until a provider Drafts-folder sync lands; `provider_draft_id` exists
  for that later work but is not populated yet.
- `POST /api/mail/drafts` creates a draft. `GET`, `PATCH` and `DELETE
/api/mail/drafts/[draftId]` read, autosave and discard one draft.
- Autosave is optimistic: every successful save increments `version`, and a
  stale `PATCH` returns `409` with the current draft instead of overwriting it.
  The send request carries the version the composer last saw; a mismatch is
  rejected with `409` too.
- Recipients, subject, HTML and text bodies are capped in
  `src/lib/mail/compose.ts` before they reach the database. Recovery snapshots
  in local storage use the `mailapp.compose-recovery.v1:` prefix and are not
  sent to the server by this slice.

## Reply draft creation

`POST /api/mail/messages/[id]/reply`

```json
{ "mode": "reply" }
```

`mode` is strictly `reply` or `reply-all`; no other field is accepted. The
route enforces same-origin, owner authentication, UUID validation and a 512-byte
JSON limit, and returns `cache-control: no-store`, `nosniff`, `DENY` framing, a
deny-all CSP and `referrer-policy: no-referrer`.

Success creates a populated draft and exposes only its id:

```json
{ "ok": true, "draftId": "<uuid>" }
```

Failure uses a stable code; recipient addresses, quoted text, provider messages
and tokens are never returned:

```json
{ "ok": false, "error": "not-found" }
```

| Code                  | HTTP | Meaning                                                       |
| --------------------- | ---- | ------------------------------------------------------------- |
| `not-found`           | 404  | Message missing, malformed id, or no longer loadable          |
| `invalid`             | 422  | No derivable recipient, invalid body or strict body mismatch  |
| `account-unavailable` | 409  | Account missing, disconnected, or its aliases are unavailable |
| `unsupported`         | 422  | Reserved for a provider that cannot load bodies               |
| `body-unavailable`    | 502  | Reserved for a body load that cannot produce a quote          |

`unsupported` and `body-unavailable` remain part of the stable route contract,
but body loading failures degrade to a header-only quote instead of failing the
reply. Only a message or account that disappears before the body is loaded
(`not-found`) aborts draft creation. This keeps a reply possible when the
provider is temporarily unavailable or cannot return the original body.

### Recipient derivation

`src/lib/mail/reply.ts` owns the deterministic rules:

- A normal reply targets the original sender.
- If the original sender is the owner, the reply targets the first non-owner
  original To recipient instead.
- Reply-all starts with the original sender (unless the owner), then adds the
  original To recipients to To and the original Cc recipients to Cc.
- Every owner address is excluded: the account address, all of that account's
  aliases and the owner profile email.
- Addresses are matched and deduplicated case-insensitively. A Cc address that
  already appears in To is dropped from Cc. Bcc is never copied.
- If no recipient remains, draft creation fails with `invalid`.

The draft uses the account's default identity (`fromAliasId` is `null`), stores
`kind` as `reply`/`reply-all`, and sets `inReplyToMessageId` to the source
message so the existing send pipeline adds `In-Reply-To`/`References`.

### Subject and quoted body

- The trimmed original subject gets `Re:` once; an existing `Re:` prefix is
  kept case-insensitively. The stored value is capped at
  `MAX_DRAFT_SUBJECT_CHARS`.
- The body begins with an empty `<p>` for the reply cursor, followed by a
  `<blockquote>`.
- The quote header is `On <date> at <time>, <sender name> <address> wrote:`,
  rendered in the owner's configured time zone with a medium date and a short,
  seconds-free time. Names and addresses are escaped.
- Original HTML is passed through `sanitizeOutboundHtml` before it is placed in
  the blockquote, so scripts, event handlers, forms, frames, unsafe URLs and
  data URLs are removed. Text-only bodies are escaped and line breaks become
  `<br>`.
- The plain-text alternative mirrors the header and prefixes each original line
  with `> `. When the original subject is useful context it is included as a
  `Subject:` line.
- When neither HTML nor text is available, the draft is still created with a
  header-only quote.
- HTML and text bodies are capped at `MAX_DRAFT_BODY_CHARS`. Oversized HTML is
  cut and re-sanitised so a truncated quote never contains broken markup.

The original body is read from the encrypted body cache. On a cache miss the
same provider path as the reader fetches it, the existing one-hour TTL cache
stores it, and the reply uses it. The created draft has `version: 1`; reply
creation is a single insert, not an empty draft followed by an autosave.

## Forward draft creation

`POST /api/mail/messages/[id]/forward`

The request carries no body. The route enforces same-origin, owner
authentication and UUID validation, and returns the same hardening headers and
id-only payload as the reply route. Failures use the same stable codes.

`src/lib/mail/forward.ts` owns the deterministic rules:

- The draft starts with no To, Cc or Bcc recipients; the owner chooses them in
  the composer.
- The trimmed original subject gets `Fwd:` once; an existing `Fwd:` or `Fw:`
  prefix is kept case-insensitively and the value is capped at
  `MAX_DRAFT_SUBJECT_CHARS`.
- The draft stores `kind: "forward"` and `inReplyToMessageId: null`, so the
  send pipeline emits no `In-Reply-To`/`References` headers.
- The body begins with an empty `<p>` for the cursor, then
  `---------- Forwarded message ----------` and the original `From`, `Date`,
  `Subject`, `To` and (when present) `Cc` headers. Names, addresses, subjects
  and dates are escaped.
- Original HTML is sanitised with the same allow-list as replies; text-only
  bodies are escaped and keep their line breaks. The plain-text alternative
  mirrors the header block without quote markers.
- A body that cannot be loaded degrades to a header-only forward. Only a
  missing message or account aborts draft creation.

Forward drafts use the account's default identity, start at `version: 1` and
share the reply body cache. The conversation page shows **Forward** beside
**Reply** and **Reply all**; all three open the returned draft in the existing
composer.

## Edit-as-new draft creation

`POST /api/mail/messages/[id]/edit`

The request carries no body. The route enforces same-origin, owner
authentication and UUID validation, and returns the same hardening headers and
id-only payload as the forward route. Success creates one populated draft and
exposes only its id:

```json
{ "ok": true, "draftId": "<uuid>" }
```

Failures use the same stable codes. A message from a non-owner address is
rejected with `invalid`; recipient addresses, body text and provider messages are
never returned.

`src/lib/mail/edit-as-new.ts` owns the deterministic rules:

- Only a message whose From address is the account address, one of that
  account's aliases, or the owner profile email may be edited. The check is
  case-insensitive and happens before the body is loaded.
- To and Cc are copied from the original To and Cc lists, excluding every owner
  address. Duplicates are removed case-insensitively across both fields while
  preserving the To/Cc split. Bcc is never copied. If no recipient remains,
  draft creation fails with `invalid`.
- `fromAliasId` is the matching account alias when the original From is an
  alias; otherwise it is `null`.
- The subject is the original subject with header control characters removed
  and the value capped at `MAX_DRAFT_SUBJECT_CHARS`. No `Re:`/`Fwd:` prefix is
  added.
- The body is the original body without a reply cursor, blockquote wrapper or
  forward header. HTML passes through `sanitizeOutboundHtml`; a text-only
  message becomes escaped HTML with line breaks preserved. The text part stays
  the original plain text, or is derived from sanitized HTML when absent. Both
  parts are capped at `MAX_DRAFT_BODY_CHARS`.
- The draft is unthreaded: `kind: "new"`, `inReplyToMessageId: null`, and no
  attachments are copied. The send pipeline therefore emits no
  `In-Reply-To`/`References` headers.

The body uses the same encrypted cache/provider path as replies and forwards. A
body-load failure degrades to an empty body and still creates the draft; only a
message or account that disappears first aborts creation. Draft creation is a
single insert at `version: 1`.

The conversation page computes whether the latest message was sent by the
owner from the account address, its aliases and the owner profile email, and
shows **Edit as new** only in that case. The action calls the endpoint and opens
the returned draft in the existing composer. Reply, reply-all and forward stay
visible under their existing rules.

## Send endpoint

`POST /api/mail/drafts/[draftId]/send`

```json
{ "version": 4, "idempotencyKey": "<uuid>" }
```

Success:

```json
{ "ok": true, "messageId": "<uuid@sender-domain>" }
```

If a newer autosave advanced the draft while the provider was sending, the
response also contains `"draftRetained": true`; the newer edits stay available
instead of being deleted by the send. A repeat request with a key that already
has a receipt returns the recorded `messageId` without loading or delivering the
draft.

Failure uses a stable code only, never provider text, addresses, tokens or
credentials:

```json
{ "ok": false, "error": "provider-auth" }
```

The route enforces, in order:

1. same-origin (`Origin` plus `Sec-Fetch-Site` when present);
2. owner authentication;
3. UUID validation of `draftId`;
4. a strict JSON body of at most 4 KB;
5. `cache-control: no-store`, `nosniff`, `DENY` framing, a deny-all CSP and
   `referrer-policy: no-referrer`.

`sendDraft()` in `src/server/services/mail-send/send.service.ts` then:

1. returns a stored receipt when the idempotency key already succeeded;
2. atomically claims the draft with a short lease, or returns
   `send-in-progress` / `send-unknown`;
3. loads the draft and verifies the version;
4. requires at least one To/Cc/Bcc recipient;
5. rejects a missing, disconnected or `needs_reauth` sending account;
6. resolves the send-as alias, when one is set;
7. loads the parent message for `In-Reply-To`/`References`;
8. builds and sanitizes the message;
9. reserves one slot in the account's per-UTC-day quota and checks its minimum
   send interval; a `daily-limit` or `too-soon` result returns `rate-limited`
   (429) before any provider call and releases the draft claim;
10. delivers through the account's provider;
11. on acceptance, writes the receipt and deletes the local draft only if its
    version still matches the send snapshot, then appends a
    `mail.message.sent` audit entry.

The draft is deleted only after the provider accepts the message. A definitive
non-delivery failure keeps it intact, refunds the quota slot and releases the
claim so the same key may retry once pacing allows. Network, timeout and
catch-all failures keep the claim as `unknown` and keep the quota slot consumed,
so a retry cannot silently send again. A newer edit made while the send was in
flight is retained and reported with `draftRetained`. Provider authentication
failures mark the account `needs_reauth` with the existing account status
helper; transient failures do not change the account status. Quotas and pacing
are covered in `docs/phase-8-scheduled-send.md` and
`docs/ops/send-quotas.md`.

### Idempotency

Each send intent carries a UUID generated by the composer. One
`draft_send_claims` row per draft serializes attempts, and a `send_receipts` row
is the durable “this key already succeeded” record. An expired claim or an
explicit `unknown` state returns `send-unknown` for every key and is never taken
over automatically. See `docs/phase-7-idempotency.md` for the full state machine
and failure matrix.

This is not exactly-once delivery, and it is not a background Outbox. A process
death between provider acceptance and the receipt commit leaves an unknown
outcome the owner must confirm in Sent.

## Message construction

`src/server/services/mail-send/message.ts` uses nodemailer's `MailComposer`:

- `multipart/alternative` with sanitized HTML and a non-empty plain-text part;
- `From`, `To`, `Cc`, `Subject` encoded by MailComposer, plus `Date`,
  `MIME-Version`, `In-Reply-To` and `References`;
- a new `Message-ID` generated from the sender's domain with a random UUID;
  draft content is never trusted for it;
- `Bcc` is passed in the SMTP envelope and MailComposer removes it from the
  visible headers;
- disabled file and URL access on the composer.

Before MIME construction:

- addresses must pass Zod email validation;
- CR/LF, NUL and other C0/DEL control characters are rejected in addresses,
  display names and the subject;
- display names containing angle brackets are rejected, so a name cannot
  impersonate another mailbox;
- duplicate recipients are removed across To/Cc/Bcc;
- HTML is passed through the reader's existing allow-list in
  `src/lib/mail/sanitize.ts` (`sanitizeOutboundHtml`): scripts, event handlers,
  forms, frames, SVG/MathML, data URLs and unsafe URL schemes are removed;
- if HTML exists but the text part is empty, plain text is derived from the
  sanitized HTML. An image-only body still gets a non-empty text alternative.

When a draft has `inReplyToMessageId`, the parent's `message_id_header`,
`references_header`, subject and sender are loaded. `In-Reply-To` is the
parent's Message-ID; `References` preserves the parent chain and adds the
parent id exactly once. A parent that was removed or belongs to another account
does not block the send; the message is sent without threading headers rather
than inventing an id.

### Reply/forward headers

- `In-Reply-To: <parent-message-id>`
- `References: <root> ... <parent-message-id>` with no duplicate parent id.

The conversation page mounts the same composer provider and shows **Reply** and
**Reply all** in its header. Both call the reply endpoint and open the returned
draft in the composer. The actions stay disabled until an account is connected;
errors use the same stable codes and never expose quoted text.

## Provider support

| Provider        | Delivery                                                                                                                                                            | Sent copy                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Gmail           | `POST https://gmail.googleapis.com/gmail/v1/users/me/messages/send` with `{ raw: base64url(RFC 5322) }`                                                             | Gmail manages Sent automatically                                                 |
| Microsoft Graph | `POST https://graph.microsoft.com/v1.0/me/sendMail` with `saveToSentItems: true`, HTML body (text fallback), recipients, subject and reply `internetMessageHeaders` | Graph saves to Sent Items                                                        |
| IMAP account    | nodemailer SMTP using the encrypted `credentials.smtp` host/port/TLS and app password                                                                               | best-effort ImapFlow `APPEND` to the mailbox whose special-use/name maps to Sent |

OAuth access tokens are resolved through `getFreshOAuthAccessToken`, the same
refresh-and-persist path used by sync, so a rotated token is shared between
reading and sending. IMAP/SMTP delivery fails clearly with
`smtp-not-configured` or `smtp-credentials-missing` when the stored account
cannot send; it never falls back to cleartext or another account.

The Microsoft JSON endpoint accepts one body part per message, so HTML is
preferred and plain text is used only when no HTML exists. Microsoft also
treats non-`x-` `internetMessageHeaders` as custom headers on some tenants;
real Graph reply threading may require the MIME send path in a later slice.

## Error mapping

| Code                       | HTTP | Meaning                                                          |
| -------------------------- | ---- | ---------------------------------------------------------------- |
| `invalid`                  | 422  | Header injection, malformed address or invalid reply id          |
| `not-found`                | 404  | Draft missing                                                    |
| `conflict`                 | 409  | Stale draft version                                              |
| `recipients-required`      | 422  | No To/Cc/Bcc recipient                                           |
| `account-unavailable`      | 409  | Missing or disconnected account/alias                            |
| `account-needs-reauth`     | 409  | Account already marked for reconnection                          |
| `smtp-not-configured`      | 422  | IMAP account has no SMTP server                                  |
| `smtp-credentials-missing` | 422  | IMAP account has no usable send password                         |
| `provider-auth`            | 502  | Provider rejected authentication; account becomes `needs_reauth` |
| `provider-network`         | 502  | Provider/network failure                                         |
| `provider-timeout`         | 504  | Provider timed out                                               |
| `provider-rejected`        | 422  | Provider rejected the message or recipients                      |
| `send-failed`              | 500  | Safe catch-all                                                   |
| `rate-limited`             | 429  | Account daily cap reached or minimum send interval not elapsed   |
| `send-in-progress`         | 409  | Another live request owns this draft's send claim                |
| `send-unknown`             | 409  | A previous attempt may have reached the provider; do not resend  |

Provider responses are never parsed into user-visible text. Only the stable
code is returned.

## Verified by tests

`tests/app-visual/app.spec.ts` completes setup, seeds one sender, composes a
draft with recipient tokens, formatting and body text, waits for Saved, opens
it from the local Drafts view and reopens it after a cold reload. It also drops
a file onto the composer with a real `DataTransfer`, verifies the drop overlay
and the uploaded chip, and exercises the combined attachment-confirmation
dialog (warning, Go back, Send anyway without a second prompt) before the safe
`SMTP` error path.

`tests/unit/send-checks.test.ts` covers every pre-send warning, warning order,
case-insensitive attachment words, quoted-line suppression, false positives such
as `detached`/`unattached`, empty plain text and HTML, the >10 recipient
threshold and the `recipients-required` hard error.

`tests/unit/compose.test.ts` covers recipient parsing, valid/invalid pasted
lists, cross-field de-duplication, aliases that belong to another account, the
optimistic draft lifecycle and the credential-free composer bootstrap.

`tests/unit/compose-send.test.ts` runs against PGlite and scripted
fetches/transporters:

- RFC 5322 From/To/Cc/Subject encoding, Date, MIME-Version and generated
  Message-ID;
- Bcc present in the envelope and absent from the raw visible headers;
- In-Reply-To/References ordering and duplicate removal;
- CRLF/NUL injection attempts in To display names, addresses and subject;
- malformed and unknown addresses;
- Gmail raw request URL, headers and base64url round-trip;
- Graph JSON payload shape, `saveToSentItems`, recipients, body and reply
  headers;
- SMTP transporter call and best-effort Sent append for an IMAP account;
- sanitized HTML with script/event-handler/`javascript:` removal and a
  non-empty text fallback;
- draft deletion on success and preservation on provider/auth/config/version/
  recipient failures;
- missing SMTP config, missing SMTP credentials, stale version, empty
  recipients and a `needs_reauth` account.

`tests/unit/send-idempotency.test.ts` runs against PGlite and covers the receipt
short-circuit, one live claim winning, in-progress and unknown 409s, expired
leases, definitive-failure release and retry, network/timeout unknown outcomes,
receipt plus draft deletion, version-retained receipts and attachments alongside
idempotency. `tests/unit/send-route.test.ts` covers the required UUID key, the
strict 4 KB body, hardening headers and the two new 409 codes.

`tests/unit/reply-compose.test.ts` runs the reply service against PGlite and a
scripted provider body:

- normal reply targets the original sender; owner-sent mail targets the first
  non-owner original To recipient;
- reply-all excludes the account address, aliases and owner email, deduplicates
  case-insensitively and keeps the To/Cc split;
- `Re:` idempotence for lowercase, spaced and repeated prefixes, plus the
  subject cap;
- sanitised HTML quote, escaped text-only quote and the header-only fallback;
- owner-time-zone quote headers and `MAX_DRAFT_BODY_CHARS` truncation without
  broken markup;
- cache hits without a provider call and a cache miss fetched exactly once;
- unknown ids, disconnected accounts, missing recipients, unsupported providers
  and provider body failures degrade or fail with safe stable codes;
- the created draft carries kind, `inReplyToMessageId`, recipients, subject,
  body and `version: 1`.

`tests/unit/reply-route.test.ts` covers same-origin and owner enforcement, UUID
and strict-body validation, hardening headers, the id-only success payload and
safe status mapping without address, body or provider leakage.

`tests/unit/forward-compose.test.ts` and `tests/unit/forward-route.test.ts`
cover the forward subject prefix, header block, sanitisation and text fallback,
header-only degradation, body cache reuse, the unaddressed/unthreaded draft and
the route's auth, origin, UUID and status contract.

`tests/unit/edit-as-new-compose.test.ts` and
`tests/unit/edit-as-new-route.test.ts` cover the unprefixed subject and control
cleaning, the preserved To/Cc split without owner addresses or duplicates,
alias `fromAliasId`, sanitised bodies without a quote or cursor, text fallback,
empty-body drafts, received-mail/no-recipient rejection, cache hits and misses,
provider-failure degradation, the unthreaded `new` draft at `version: 1`, and
the route's auth, origin, UUID, no-body and safe-response contract.
`tests/app-visual/app.spec.ts` seeds an owner-sent message with a cached body,
opens it, uses **Edit as new** and checks the composer recipient, subject and
body without a `Re:`/`Fwd:` prefix or quote header.

## Deferred

- **Attachments.** Outgoing draft attachments are implemented in
  `docs/phase-7-attachments.md`; received attachments and inline images are not.
  The `drafts.attachments` JSON column stays empty.
- **Outbox and unknown-outcome resolution.** Idempotency keys, claim leases and
  receipts are implemented in `docs/phase-7-idempotency.md`, but there is no
  background retry queue, no exactly-once claim and no manual “I checked Sent,
  allow a resend” control.
- **Scheduled list and actions.** The composer's Send later creation flow is
  implemented in `docs/phase-8-scheduled-send.md`; `/scheduled`, reschedule,
  cancel and send-now remain deferred.
- **Edit-as-new attachments and sent-mail editing.** Edit-as-new copies the
  original To/Cc, subject and body, but not attachments. There is no in-place
  editing of an already-sent provider message.
- **Provider Drafts-folder sync.** Drafts are local; `provider_draft_id` is
  unused.
- **Address book and provider contacts.** Recipient suggestions come from
  synced correspondence; manual contacts, groups and Google/Microsoft address
  books are not built. See `docs/phase-7-contacts.md`.
- **Batch management and drip scheduling controls.** The composer can create a
  drip batch (`docs/phase-8-drip-batches.md`), but there is no management page
  for pause/resume/cancel/reorder, no batch-level listing or calendar grouping
  and no batch attachments.
- **Bounce-based suppression and quota follow-ups.** Per-account daily caps,
  pacing and the owner-wide emergency stop are enforced in the shared `sendDraft`
  pipeline and configurable in Scheduling (`docs/phase-8-scheduled-send.md` and
  `docs/ops/send-quotas.md`). Per-account overrides, step-up and suppression of
  blocked or bounced recipients are still deferred.
- **Graph MIME send.** The JSON `sendMail` path is implemented as specified;
  MIME delivery for reliable standard-header threading is a later slice.
