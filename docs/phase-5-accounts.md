# Phase 5 — Mail accounts, and the v2 scheduling foundation

Status: core account management implemented and validated; mail sync/reading starts in Phase 6.

## What was built

- **Add-account flow** (`/settings/accounts`) with provider tiles for Gmail, Outlook /
  Microsoft 365, Yahoo, iCloud, Fastmail, Zoho and custom IMAP/SMTP.
- **OAuth 2.0 + PKCE** for Gmail and Microsoft:
  - `/api/accounts/oauth/[provider]/start` requires a signed-in owner with a fresh
    step-up, generates state + a 48-byte verifier, stores them in an encrypted,
    HttpOnly, `SameSite=Lax` cookie with a ten-minute lifetime, and redirects to the
    provider with the S256 challenge.
  - `/api/accounts/oauth/[provider]/callback` rejects provider errors, validates the
    state with a constant-time comparison, clears the cookie before the token
    exchange, and rejects expired flows. Tokens are encrypted with the account row
    id as associated data; the browser only receives a status code.
  - Scopes are least-privilege (`gmail.modify` + `gmail.send` with offline access;
    Graph `Mail.ReadWrite` + `Mail.Send` with `offline_access`). Reconnecting an
    existing address replaces its tokens and clears `needs_reauth`.
  - Without `GOOGLE_*` / `MICROSOFT_*` credentials the start route returns a clear
    `not-configured` status; the IMAP path remains available.
- **Connection test before saving** using `imapflow` (IMAP login + folder listing)
  and `nodemailer` (SMTP verify). Errors map to `invalid | auth | tls | network |
timeout` with friendly messages; raw server responses never reach the UI or logs.
- **Credential storage** through the Phase 1 AES-256-GCM module, bound to the
  `mail_accounts` row id. Credentials are decrypted only inside server code and are
  never part of the metadata returned to the browser.
- **Per-account personalization**: display name, icon colour from the Phase 4
  picker, reply-to, sync interval, default sender, and drag-and-drop / keyboard
  reordering.
- **Account icon upload**: PNG/JPEG/WebP up to 512 KB is decoded with `sharp`,
  rotated by EXIF and re-encoded to a square 256×256 WebP with metadata stripped.
  The original file is never stored. Bytes live in `account_icons` (migration
  `0012_account_icons.sql`) and are served only to the signed-in owner from
  `/api/accounts/[accountId]/icon` with `nosniff`, a sandbox CSP, private caching
  and an inline attachment filename. SVG and non-image uploads are rejected, and
  decoding is bounded to 20 megapixels.
- **Account health**: status badge (active, needs re-authentication, error,
  disconnected) plus a banner on the inbox for accounts that need attention.
- **Safe disconnect**: requires a fresh password + 2FA step-up and typing the
  account address exactly; deleting the row cascades to cached folders, messages
  and scheduled rows.
- **Unified inbox shell** with an account colour dot per chip and an
  "All accounts" filter that will scope the message list in Phase 6.
- **Time zone and formats settings** (`/settings/formats`): searchable IANA zone,
  12/24-hour clock, explicit day/month/year order, first day of the week, and a
  live preview. Migration `0011_time_formats.sql` persists the defaults on
  `owner_profile` with database checks; `formatDate` honours the explicit order
  while still rendering in the selected zone.
- **General, Reading and Composing settings** (`/settings/general`,
  `/settings/reading`, `/settings/composing`):
  - General: theme, accent, density, language and start page. Appearance applies
    instantly through the existing theme provider and is persisted to the account;
    a new device adopts the saved appearance only when the browser has no local
    choice, so there is no theme flash.
  - Reading: remote-image policy, conversation view, mark-as-read delay (0–60 s)
    and reading-pane position.
  - Composing: default reply mode and the undo-send window (5–30 s).
  - Migration `0013_settings_preferences.sql` adds checked columns. Every form
    validates in Zod, saves optimistically and restores the last saved values if
    the action fails.
- **Notification and Scheduling settings** (`/settings/notifications`,
  `/settings/scheduling`):
  - Notifications: in-app toggle, browser-push preference, and quiet-hours window
    with `HH:MM` validation at both Zod and database level.
  - Scheduling: default drip spacing (presets plus custom 5–3600 s), per-account
    daily send cap, late-send threshold, maximum batch size (capped at 500) and
    the owner-wide **Pause all sending** emergency stop.
  - Migration `0014_notification_scheduling.sql` persists the scheduling values
    with range checks; `0030_send_pause.sql` adds the audited pause flag.
- **Labels and folders** (`/settings/labels`): create, rename, recolour and
  delete global labels, with one level of nesting, case-insensitive duplicate
  rejection, self/cycle prevention and child promotion when a parent is deleted.
  Writes are origin-checked, owner-only, rate-limited and audited. Provider
  folders will join this page with the Phase 6 mail engine.
- **Signatures** (`/settings/signatures`): rich-text signatures with a single
  default, case-insensitive duplicate rejection, a 20-signature cap and
  per-account assignment through `mail_accounts.signature_id`. Deleting the
  default promotes the next signature, and deleting one clears the account
  assignment via the new foreign key. Migration
  `0017_signature_templates.sql` adds length checks and partial unique indexes.
- **Send-as aliases** (inside each account's Aliases dialog): up to 20 addresses
  per account with an optional display name, one default From address, and
  case-insensitive duplicate rejection. Deleting the default promotes the oldest
  remaining alias. Migration `0018_mail_account_aliases.sql` adds the table,
  checks, partial unique indexes and deny-all RLS. Providers verify each alias at
  send time.
- **Templates** (`/settings/templates`): reusable name, subject, rich text and
  optional plain-text body with `{{variable}}` detection stored as a JSON array.
  Names are unique case-insensitively and the same migration adds length and
  body limits.
- **Rules and filters** (`/settings/rules`): create, edit, pause, reorder and
  delete rules with 1–10 conditions (from, to, cc, subject, body or attachment)
  and 1–10 actions (label add/remove/move plus star, read state, archive, delete
  and spam). Rules support "match all/any" and "stop processing", and every write
  validates label references in the repository. Migration
  `0015_rule_matching.sql` adds the match mode and JSON/array shape checks. The
  matching executor arrives with the Phase 6 sync service.
- **Keyboard shortcuts** (`/settings/shortcuts`): 14 mail and navigation actions
  with sensible defaults, per-action rebinding by pressing a combination,
  conflict detection, browser-reserved combination rejection, per-action and
  full reset. Bindings are canonical `mod+shift+key` strings stored as a JSON
  object (migration `0016_keyboard_shortcuts.sql`) and merged over defaults, and
  macOS renders symbols while other platforms show `Ctrl`. The key handler that
  uses these bindings lands with the Phase 6 mailbox UI.
- **Data and privacy** (`/settings/data`): a credential-free JSON export served
  from `/api/settings/export` (settings, labels, rules, signatures, templates and
  account metadata; no passwords, tokens, bodies or attachments), a size-limited
  import that merges those records by name and applies settings inside one
  transaction, and a "delete everything" flow that requires typing the owner
  email plus a fresh password-and-code step-up. Deletion removes accounts, cached
  mail, labels, rules, drafts, scheduled sends, signatures, templates, contacts,
  notes, calendar events and saved searches while keeping the owner login,
  security settings and append-only audit log.
- **About** (`/settings/about`): version, build commit, environment, Node and
  framework versions plus a plain-language privacy summary.
- **v2 time rule**: `src/lib/datetime/format.ts` is the only UI time formatter
  (`formatTime`, `formatDateTime`, `formatDate`, `formatMonthYear`), always minute
  precision. An ESLint rule rejects `Intl.DateTimeFormat` and locale methods in UI
  source, and `tests/unit/format.test.ts` scans UI files for seconds options.
- **v2 schema foundation**: migration `0010_drip_scheduling.sql` adds
  `schedule_batches`, `account_send_quota`, `scheduled_emails.batch_id` /
  `batch_position`, `UNIQUE (batch_id, batch_position)`, and a due-time index that
  still covers leased rows. Interval (5–3600 s) and count (1–500) are database
  checks. Send instants stay full-precision `timestamptz`.
- **v2 environment limits**: `DRIP_DEFAULT_INTERVAL_SECONDS` (20),
  `MAX_BATCH_SIZE` (500), `MAX_PENDING_SCHEDULED_EMAILS` (2000),
  `DEFAULT_DAILY_SEND_CAP` (500), `SEND_DAILY_CAP` (500, bounded 1–10,000;
  fallback only, the owner profile's daily cap is authoritative) and
  `SEND_MIN_INTERVAL_SECONDS` (3, bounded 0–3,600), validated at boot.

## Security decisions

- Every account mutation runs the master-context order: authentication → owner
  authorization → same-origin check → rate limit → (step-up where required) →
  Zod validation → action → audit entry.
- Add and remove require a fresh step-up; metadata edits require a session but not
  a second step-up, because they never touch credentials.
- Rate-limit buckets are per owner: connect/delete 10 per 15 minutes; metadata,
  default-sender and reorder mutations are separately bounded.
- IMAP uses implicit TLS (`secure: true`) with certificate verification and TLS
  1.2 minimum; SMTP uses `requireTLS` on submission ports, so no plaintext
  fallback is offered.
- The repository's update schema is `.strict()`: posting credential fields to the
  metadata endpoint fails instead of silently ignoring them.

## Residual risks / not yet implemented

- **Live OAuth end-to-end** still needs registered client IDs/secrets and callback
  URLs. The flow, PKCE/state validation and token storage are implemented and
  unit-tested, but CI cannot complete a real provider consent without credentials.
- **Manual resync and last-error health** are implemented with the Phase 6 sync
  foundation (`docs/phase-6-sync.md`). Gmail and Microsoft Graph header sync now
  use refreshed OAuth tokens (`docs/phase-6-oauth-sync.md`), but live provider
  verification still needs real client credentials; quota/storage usage still
  needs provider APIs.
- **Signatures, templates and send-as aliases** are live in settings; the
  composer that inserts them lands with the Phase 6 mailbox. Aliases must be
  verified by the provider when sending. Data imports cover settings, labels,
  rules, signatures and templates; accounts and their aliases must be
  reconnected because secrets are never exported.
- **Rule execution and keyboard shortcut handling** wait for the Phase 6 mailbox
  UI; both pages define and validate the stored contract. The browser-push
  preference is stored, but delivery needs the notification service that arrives
  with the mail engine.
- **Connection tests accept an arbitrary host/port** (TLS-verified). A full SSRF
  guard (private-range block, DNS re-resolution) is part of Phase 10 hardening;
  today the deployment target is serverless with no private network reachability.
- Automated tests cover the pure mapping, encryption/tamper, repository updates,
  migration constraints, OAuth PKCE/URL/profile parsing, icon re-encoding and
  rejection (text, SVG, empty, oversized), date ordering, zone validation,
  settings preference schemas/persistence, label CRUD and nesting, rule CRUD,
  label-reference validation and reordering, signature defaults/assignment,
  template variables and duplicates, alias defaults and duplicates, shortcut
  validation/conflicts, export/import/delete round-trips, sync leases/backoff,
  idempotent folder/message upserts, thread aggregates, and the full account
  settings journey; a live IMAP/SMTP test server (GreenMail/Dovecot) is still
  needed for a true end-to-end connect test in CI.
