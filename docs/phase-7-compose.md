# Phase 7 — Compose: draft storage and the send pipeline

Status: draft autosave, owner-only draft APIs, reply headers, sanitized
multipart MIME and provider delivery for Gmail, Microsoft Graph and IMAP+SMTP
are implemented. Attachments, the Outbox/idempotency key, the reply UI,
contacts, bulk send and scheduled send remain deferred.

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

## Send endpoint

`POST /api/mail/drafts/[draftId]/send`

```json
{ "version": 4 }
```

Success:

```json
{ "ok": true, "messageId": "<uuid@sender-domain>" }
```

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

1. loads the draft and verifies the version;
2. requires at least one To/Cc/Bcc recipient;
3. rejects a missing, disconnected or `needs_reauth` sending account;
4. resolves the send-as alias, when one is set;
5. loads the parent message for `In-Reply-To`/`References`;
6. builds and sanitizes the message;
7. delivers through the account's provider;
8. deletes the local draft and appends a `mail.message.sent` audit entry.

The draft is deleted only after the provider accepts the message. Any failure
keeps it intact. Provider authentication failures mark the account
`needs_reauth` with the existing account status helper; transient failures do
not change the account status.

### Idempotency

This slice sends once per request. There is no idempotency key, Outbox or
automatic retry, so a client that retries after a lost response can send twice.
Exactly-once delivery is explicitly deferred to the Phase 7 send-safety/Outbox
work; this endpoint does not claim it.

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

No reply/forward UI is included in this slice.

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
| `rate-limited`             | 429  | Reserved for a later route-level limiter                         |

Provider responses are never parsed into user-visible text. Only the stable
code is returned.

## Verified by tests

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

## Deferred

- **Attachments.** The draft row has an `attachments` JSON column, but this
  slice neither uploads nor sends attachments; the current composer never
  populates that column.
- **Outbox and idempotency.** No retry queue, no idempotency key, no
  exactly-once claim; see above.
- **Reply/forward UI.** Backend threading headers only.
- **Provider Drafts-folder sync.** Drafts are local; `provider_draft_id` is
  unused.
- **Contacts, autocomplete, templates and signatures** in the send path.
- **Bulk personalized send and drip scheduling.**
- **Send quotas, per-account daily caps, emergency stop and send-level rate
  limiting.** These belong to the Phase 7/8 send-safety work; the route has
  auth, origin checks and a small body limit today.
- **Graph MIME send.** The JSON `sendMail` path is implemented as specified;
  MIME delivery for reliable standard-header threading is a later slice.
