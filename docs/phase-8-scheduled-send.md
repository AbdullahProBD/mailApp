# Phase 8 — Scheduled-send dispatcher foundation

Status: the queue consumer, the composer's **Send later** creation flow, the
**Scheduled** list with edit/reschedule/cancel/send-now, and per-account send
quotas/pacing are implemented. A saved draft can be queued from the composer
with a strict wall-clock date/time and IANA zone, the server resolves the
instant and bounds it to the next year, and an actively queued draft disappears
from the Drafts list. Every send through `sendDraft` now reserves one slot in the
account's UTC-day quota and respects the account's minimum interval, so
interactive and scheduled sends share the same cap. The owner can stop every
send path with one **Pause all sending** switch in Scheduling: interactive sends
return `send-paused`, the dispatcher reports `paused: true` without reclaiming or
claiming rows, and queued mail waits with its times and attempt counters intact
until the owner resumes. The owner can inspect active
rows, edit one (which cancels the queue row and opens the same draft in the
composer, returning it to Drafts), move one to a new wall-clock time, cancel one
(which also returns its draft to Drafts) or make one due now for the next
dispatcher tick. Create, reschedule, send-now and cancel write best-effort audit
entries that never contain message content. In-place editing while a row stays
queued, duplication, calendar grouping and batch management remain
unimplemented. Drip-batch creation and late-send re-pacing are implemented
backend-only in `docs/phase-8-drip-batches.md`; the composer UI, batch
management, notifications and an outbox entry are deferred.

## Scope

Implemented:

- `scheduled_emails.draft_id` and `scheduled_emails.draft_version`, so the
  dispatcher sends the exact saved draft instead of trusting a denormalised
  payload.
- An enqueue contract that requires both values and keeps the existing
  idempotency-key insert-or-return behaviour.
- `runScheduledSendTick` with bounded lease reclamation, atomic due claims,
  retry/dead-letter classification, a wall-clock budget and safe counts.
- `POST`/`GET /api/cron/send` with constant-time bearer auth and no-store
  responses.
- `POST /api/mail/drafts/[draftId]/schedule` for creating one schedule from a
  saved draft, with server-side wall-clock resolution and future bounds.
- The composer **Send later** dialog, presets, time-zone selection and a
  seconds-free confirmation toast.
- The `/scheduled` page with server-rendered active rows, skeletons, an empty
  state and an error/retry state.
- The compose provider on `/scheduled`, so editing can open the exact hidden
  draft in the same floating composer/dock used by the inbox and reader.
- `GET /api/mail/scheduled` plus `POST .../[id]/reschedule`,
  `POST .../[id]/cancel` and `POST .../[id]/send-now`. The list payload carries
  the queue row's `draftId` so the edit flow can reopen it after cancellation.
- **Edit** on every active row: a confirmation dialog, cancel-then-open, and a
  toast; a `sending` row never offers Edit and can never reach the composer.
- Best-effort audit entries for schedule create, reschedule, send-now and cancel,
  with the authenticated owner as actor and only `{ timeZone }` or `{}` metadata.
- The reschedule dialog on `/scheduled`, prefilled in the owner's zone with the
  same bounds as creation, plus a fresh retry budget for the moved row.
- Drafts-list hiding for drafts in `scheduled` or `sending` state.
- Per-account, per-UTC-day send caps and a minimum send interval enforced in the
  shared `sendDraft` pipeline. Definitive failures refund the reserved slot;
  unknown outcomes keep it consumed.
- An owner-wide emergency stop persisted on `owner_profile.send_paused`, exposed
  as **Pause all sending** in Scheduling, enforced before claims and quota in
  `sendDraft` and before maintenance/claims in the dispatcher. It is audited on
  each change, included in settings export/import and never cancels queued mail.
- Unit coverage against PGlite, including concurrent claims, a reclaimed
  lease replay and concurrent quota reservations.

Not implemented: in-place editing while a row stays queued, duplication, batch
management/calendar grouping, a settings UI for quotas, bounce-based
suppression, notifications and an outbox entry. See **Deferred** and
`docs/phase-8-drip-batches.md` for the backend drip-batch contract.

## Schema

Migration `0028_scheduled_send_dispatch.sql` extends the queue created by
`0002_tables.sql` and `0010_drip_scheduling.sql`.

| Column          | Meaning                                                                  |
| --------------- | ------------------------------------------------------------------------ |
| `draft_id`      | FK to `drafts(id)`, `ON DELETE SET NULL`. The draft to deliver.          |
| `draft_version` | The exact draft version captured at enqueue time; required with a draft. |

The check constraint allows a null pair for a legacy row and allows
`draft_id = NULL` with a retained version after the draft was discarded. A row
that still points at a draft must have `draft_version >= 1`.

The former partial index was replaced in place:

```sql
CREATE INDEX scheduled_emails_due_idx ON scheduled_emails (send_at_utc)
  INCLUDE (next_attempt_at)
  WHERE state = 'scheduled';
```

It is the requested due-dispatch index with `next_attempt_at` included, so the
claim can honour backoff without a heap fetch. A partial
`scheduled_emails_draft_idx` keeps `ON DELETE SET NULL` from scanning the queue.

Migration `0029_scheduled_active_draft_unique.sql` adds the creation-time
guard the service cannot make race-free on its own:

```sql
CREATE UNIQUE INDEX scheduled_emails_active_draft_unique ON scheduled_emails (draft_id)
  WHERE state IN ('scheduled', 'sending') AND draft_id IS NOT NULL;
```

Failed, cancelled, sent and detached rows are outside the predicate, so a
draft can be fixed and rescheduled after a dead letter. The application check
stays in place for a fast, clear `conflict`; the index is the final arbiter for
two concurrent transactions.

Migration `0030_send_pause.sql` adds the owner-controlled emergency stop:

| Column        | Meaning                                                       |
| ------------- | ------------------------------------------------------------- |
| `send_paused` | Boolean, not null, default `false`. One owner-wide send stop. |

## Enqueue contract

`enqueueScheduledEmail` now requires:

```ts
{
  accountId: uuid,
  draftId: uuid,          // must reference an existing draft
  draftVersion: number,   // integer >= 1
  draftPayload: object,   // retained for display/history; never sent
  sendAtUtc: Date,
  timeZone: string,
  localSendTime: Date,
  idempotencyKey: string
}
```

The insert still uses `ON CONFLICT DO NOTHING` on `idempotency_key` and then
returns the existing row. A repeated enqueue therefore returns the original
schedule instead of creating a second send.

### Creation API

`POST /api/mail/drafts/[draftId]/schedule`

```json
{
  "version": 4,
  "idempotencyKey": "<uuid>",
  "timeZone": "Asia/Karachi",
  "localDate": "2026-03-10",
  "localTime": "17:30"
}
```

The route uses the same hardening as the send route: same-origin check, owner
authentication, UUID validation, a strict JSON body of at most 4 KB, and
`cache-control: no-store`, `nosniff`, `DENY` framing, a deny-all CSP and
`referrer-policy: no-referrer`.

The request carries wall-clock fields, never an instant. The server:

1. validates `timeZone` with `isSupportedTimeZone`;
2. parses `YYYY-MM-DD` and `HH:mm` exactly and rejects impossible calendar
   dates (`2026-02-30`, `2025-02-29`);
3. resolves the instant with `zonedTimeToUtc`;
4. requires the instant to be at least **1 minute** and at most **366 days**
   ahead of the server's clock;
5. loads the draft and requires `draft.version` to match;
6. requires at least one To/Cc/Bcc recipient (`recipients-required`), because
   an active scheduled draft is hidden and cannot be fixed before dispatch;
7. loads its account and rejects a missing or disconnected account
   (`account-unavailable`);
8. enqueues in one transaction with `enqueueScheduledEmail`, reusing the
   client's idempotency key. The draft content is not modified or deleted.

Success returns only the queue row id and instant; addresses, subject, body
and provider data are never in the response:

```json
{ "ok": true, "scheduledEmailId": "<uuid>", "sendAtUtc": "2026-03-10T12:30:00.000Z" }
```

`sendAtUtc` exists for the composer's seconds-free toast. Failure uses a stable
code:

| Code                  | HTTP | Meaning                                                           |
| --------------------- | ---- | ----------------------------------------------------------------- |
| `invalid`             | 422  | Bad body, zone, calendar date, or outside the time bound          |
| `not-found`           | 404  | Draft missing or malformed draft id                               |
| `conflict`            | 409  | Version changed, active schedule exists, or key belongs elsewhere |
| `recipients-required` | 422  | Draft has no To/Cc/Bcc recipient                                  |
| `account-unavailable` | 409  | Account missing or disconnected                                   |
| `unauthorized`        | 401  | No owner session                                                  |

The idempotency check runs before the version check: a retry after a lost
response returns the original row even if the draft was autosaved since. A
different key while the draft already has a `scheduled` or `sending` row is
rejected with `conflict`, so a direct API call cannot queue a second copy.
The partial unique index makes that true under concurrency too: if both
transactions pass the application check, the loser's insert raises SQLSTATE
`23505` and is mapped to the same safe `conflict` response instead of a 500.

### DST and wall-clock policy

`src/lib/mail/schedule.ts` documents and enforces the same policy as the
shared `zonedTimeToUtc` helper:

- a normal wall time resolves to its single instant;
- a fall-back overlap resolves to the **earlier** occurrence;
- a spring-forward gap resolves **forward** to the first valid instant.

The queue stores the IANA zone and `localSendTime` as the naive wall-clock
timestamp, so a future scheduled list can display what the owner chose even if
the zone's rules change. The dispatcher always uses `sendAtUtc`.

### Hidden active drafts

`listDrafts` excludes any draft with a `scheduled_emails` row in `scheduled`
or `sending` state. This uses `NOT EXISTS` per draft; no draft column was
added. A `failed` or `cancelled` row makes the draft visible again so the
owner can fix and resend it. A successful send deletes the draft, so the queue
row's `ON DELETE SET NULL` leaves nothing to show either way.

### Composer flow

**Send later** sits beside **Send**. The dialog uses the existing
`DateTimePicker` (which embeds `TimezoneSelect`) with **Later today**,
**Tomorrow morning** and **Next Monday** presets, plus a seconds-free summary
of the resolved instant in the selected zone. `minDate`, `maxDate` and `now`
come from the owner profile's zone and a snapshot of the open time.

Confirming saves the draft through the same `saveNow` gate as Send, generates
one idempotency key for the scheduling intent, posts the strict wall-clock
body, closes the composer window **without discarding the draft**, and shows
`Scheduled for <time>`. The draft disappears from Drafts because of the list
rule above and remains on the server for the dispatcher. Network failures keep
the key so a retry cannot queue a second send; stable errors use safe copy and
never expose the request body or provider text. `Cmd/Ctrl+Enter` sends now; it
never opens or confirms the scheduling flow.

## Scheduled list and controls

The owner opens **Scheduled** from the inbox header or the folder rail. The page
is server-rendered through the same owner guard as the inbox and lists the
active queue rows without a client round-trip. A client component owns only the
per-row actions, the countdown tick and the retry path.

Each row shows the account colour and name, a To/Cc/Bcc recipient summary, the
subject, the send time in the owner's profile zone, and a seconds-free countdown
(`due now`, `in 4 min`, `in 1 hr 20 min`). A `sending` row also shows a
**Sending** badge and disables every action. The shared
`formatDateTime`/`formatCountdown` helpers are the only formatters; nothing on
this screen can emit seconds.

The page has a skeleton while the initial list hydrates or a retry is in flight,
an empty state titled **Nothing scheduled**, and an error state with **Try
again**. **Edit**, **Reschedule**, **Send now** and **Cancel** wrap as needed on
narrow screens and are disabled while any action is in flight; each carries a
row-specific accessible label. A `sending` row does not offer **Edit** or
**Reschedule** and disables the other two. Cancelling removes the row and shows
a toast; no confirmation dialog is used because the transition is reversible by
scheduling the reappeared draft again.

**Edit** opens a confirmation dialog that names the subject and current time and
explains that editing removes the message from the schedule and returns it to
Drafts. Confirming posts the existing cancel endpoint. Because editing is
implemented as **cancel-then-open**, the queue no longer owns the draft: on
success the row is removed, `openDraft(draftId)` opens the same draft in the
composer on this page (the compose provider is mounted here), and the toast
says the draft is open and no longer scheduled. No message is sent by this path
and the provider is never contacted. A `409 conflict` (the dispatcher already
claimed the row) or `404 not-found` shows safe copy, does not open the composer
and refreshes the list. A `sending` row never offers Edit, so the composer cannot
be opened for content that is already being delivered.

**Reschedule** opens a dialog with the existing `DateTimePicker`, prefilled from
the row's current `sendAtUtc` in the page owner's time zone. The picker uses the
same one-minute/366-day `minDate`/`maxDate` bounds as the composer and a
seconds-free summary of the new instant. Confirming sends only the IANA zone and
`YYYY-MM-DD` / `HH:mm`; the row's displayed time and countdown update locally in
place, and a seconds-free toast confirms the new time. `invalid` stays in the
dialog with a correction hint; `conflict` closes it and refreshes the list,
`not-found` removes the stale row, and `unauthorized` asks the owner to reload.
No keyboard shortcut outside the dialog can trigger a reschedule.

### List API

`GET /api/mail/scheduled`

Owner auth only. At most 100 rows in `scheduled` or `sending` state, joined to
the draft and account, ordered by `send_at_utc`, then `batch_position`, then id.
The response deliberately narrows the queue row:

```json
{
  "ok": true,
  "items": [
    {
      "id": "<uuid>",
      "state": "scheduled",
      "draftId": "<uuid>",
      "sendAtUtc": "2026-03-10T12:30:00.000Z",
      "timeZone": "Asia/Karachi",
      "subject": "Quarterly update",
      "recipients": ["ada@example.com"],
      "accountName": "Scheduler",
      "accountAddress": "scheduled@example.com",
      "accountColor": "#16a34a"
    }
  ]
}
```

`recipients` is the deduplicated union of To, Cc and Bcc addresses. `draftId` is
the internal draft the queue row owns, used only to reopen the composer after an
edit; it does not grant access to content the draft endpoint would not already
return to the owner. There is no body, attachment metadata/bytes, draft payload
or provider data in the response.

Rows whose draft is missing (`draft_id IS NULL` after `ON DELETE SET NULL`) are
**omitted** from the list: there is no content to show safely, and the
dispatcher already treats that state as a dead letter. The route returns
`cache-control: no-store`, `nosniff`, `DENY` framing, a deny-all CSP and
`referrer-policy: no-referrer`.

### Actions and state transitions

`POST /api/mail/scheduled/[id]/cancel`

- Same-origin, owner auth, UUID path validation, the same hardening headers.
- Only a `scheduled` row moves to `cancelled` and clears its lease.
- `sending`, already-cancelled, sent and failed rows return `409 conflict`.
- A missing or malformed id returns `404 not-found`.
- Success returns `{ "ok": true }`. Because `listDrafts` excludes only active
  rows, the draft is visible in Drafts on the next load.
- The **Edit** action uses this same endpoint and then opens the draft in the
  composer. Editing is therefore cancel-then-open: the queue no longer owns the
  draft, and nothing sends unless the owner schedules or sends it again.
- Errors contain only the stable code; no address, subject or provider text.

`POST /api/mail/scheduled/[id]/send-now`

- Same guards and headers.
- Only a `scheduled` row may move: `send_at_utc = now`, `next_attempt_at = null`,
  the lease is cleared, and the row stays `scheduled` for the dispatcher.
- It never sends inside the request. A `sending` row returns `409 conflict`; a
  missing row returns `404 not-found`.
- Success returns `{ "ok": true }`. The page moves the row to **due now**; the
  row disappears only after a dispatcher tick sends it and the draft is deleted.

`POST /api/mail/scheduled/[id]/reschedule`

```json
{
  "timeZone": "Asia/Karachi",
  "localDate": "2026-03-11",
  "localTime": "09:15"
}
```

- Same-origin guard, owner auth, UUID path validation, a strict JSON body of at
  most 4 KB, and the same hardening headers as the other scheduled actions.
- The body carries only the IANA zone and a wall-clock date/time; a client
  instant is never accepted. The server reuses `resolveScheduledSend`, so IANA
  validation, exact calendar-date parsing, the **1-minute** / **366-day** bounds
  and the DST policy are identical to creation: an overlap uses the earlier
  occurrence and a gap moves forward to the first valid instant.
- Only a `scheduled` row may move. `sending`, sent, failed and cancelled rows
  return `409 conflict`; a missing or malformed id returns `404 not-found`.
- A successful move replaces `send_at_utc`, `time_zone` and `local_send_time`,
  clears `next_attempt_at` and `lease_expires_at`, and resets `attempts` to `0`
  and `last_error` to `null`. The row therefore gets a fresh retry budget
  instead of inheriting a previous dispatcher backoff. The idempotency key and
  draft reference are unchanged: this moves one existing send, it does not
  create or duplicate one.
- Draft content, version and draft id are untouched. The draft stays hidden
  because the row remains `scheduled`.
- Success returns only the new instant; no address, subject, provider data or
  wall-clock input is echoed:

```json
{ "ok": true, "sendAtUtc": "2026-03-11T04:15:00.000Z" }
```

- Failures use stable codes only: `invalid` (422) for a bad body, zone, real
  date or out-of-bounds time; `not-found` (404); `conflict` (409); `unauthorized`
  (401) when there is no owner session.

```text
scheduled -- edit (cancel) -> cancelled      (draft opened in the composer)
scheduled -- cancel ------> cancelled        (draft visible in Drafts again)
scheduled -- send now ----> scheduled @ now  (dispatcher sends it next)
scheduled -- reschedule --> scheduled @ new  (fresh retry budget)
sending   -- edit --------> not offered      (no composer for a claimed row)
sending   -- cancel ------> 409 conflict
sending   -- send now ----> 409 conflict
sending   -- reschedule --> 409 conflict
```

### Audit trail

Every successful scheduled-send mutation appends one best-effort audit entry
after its database change commits. A repeated idempotency key returns the
original row and does not write a second create entry. The actor is the
authenticated owner id passed from the route; the target is the queue row:

| Action                     | Target type       | Target id | Metadata       |
| -------------------------- | ----------------- | --------- | -------------- |
| `mail.schedule.create`     | `scheduled_email` | row id    | `{ timeZone }` |
| `mail.schedule.reschedule` | `scheduled_email` | row id    | `{ timeZone }` |
| `mail.schedule.send_now`   | `scheduled_email` | row id    | `{}`           |
| `mail.schedule.cancel`     | `scheduled_email` | row id    | `{}`           |

The metadata deliberately excludes addresses, subjects, bodies, attachment
names, draft payloads and provider text. `timeZone` is the IANA zone the owner
chose for the create/reschedule request. An audit write failure logs a fixed
`mail.schedule.audit_failed` warning and never changes the mutation result or
reopens a settled queue row.

## State machine

```
                    claim (SKIP LOCKED, 120 s lease)
scheduled ─────────────────────────────────────────────► sending
   ▲                                                        │
   │  transient failure / expired lease                     │ provider accepted
   │  (next_attempt_at = now + backoff)                     ▼
   └──────────────────────────────────────────────────── sent
                                                            │ definitive failure or missing draft
                                                            ▼
                                                          failed
scheduled ── cancel ─────────────────────────────────────► cancelled
scheduled ── send now (send_at_utc = now) ────────────────► scheduled
scheduled ── reschedule (send_at_utc = new) ──────────────► scheduled
```

- `scheduled`: due when `send_at_utc <= now` **and**
  (`next_attempt_at IS NULL OR next_attempt_at <= now`). A reschedule replaces
  the instant and resets `attempts`, `last_error`, `next_attempt_at` and the
  lease, so the row starts a fresh retry budget while keeping its idempotency
  key and draft.
- `sending`: owned by one worker until `lease_expires_at`. The claim also
  increments `attempts`.
- `sent`: terminal; `sent_at` is recorded and `last_error` cleared.
- `failed`: terminal dead letter; `next_attempt_at` is null.
- `cancelled`: terminal and never claimed.

A lease is 120 seconds, matching the draft claim in
`docs/phase-7-idempotency.md`. `reclaimExpiredLeases` returns at most 100
expired rows to `scheduled`, clears the lease and sets `next_attempt_at = now`.
It is bounded so a backlog cannot turn one tick into an unbounded rewrite.

## Claim and idempotency

`claimDueScheduledEmails` selects ids with `FOR UPDATE SKIP LOCKED`, then updates
those ids to `sending` in the same short transaction. Two dispatchers can run at
once: each due row is visible to exactly one claimer. The row lease protects
queue ownership; the existing `draft_send_claims` row and `send_receipts` row
protect delivery.

The dispatcher calls:

```ts
sendDraft(draftId, { version: draftVersion, idempotencyKey }, { now, db, ...seams });
```

The scheduled row's `idempotency_key` is reused as the send key. Consequences:

- A worker that dies after the provider accepts but before
  `markScheduledEmailSent` leaves a receipt. A successful send deletes the
  draft, and the `ON DELETE SET NULL` FK therefore nulls the queue row's
  `draft_id`. On the reclaimed row the dispatcher checks the receipt for its own
  idempotency key first and marks the row sent without contacting the provider.
  If no receipt exists, the missing draft is a discarded draft and the row is
  dead-lettered instead of sending stale content.
- A worker that dies after the draft claim but before provider acceptance leaves
  an `unknown` draft claim. The next tick gets `send-unknown`, which this
  dispatcher treats as transient and retries with backoff. It never forces a
  second provider call; a receipt or a live/unknown claim always wins.
- This is still not exactly-once delivery. A process death in the narrow window
  around provider acceptance can leave an unknown outcome that only a person can
  resolve in Sent. The queue retry rules are built around that limitation rather
  than promising more.

## Send quotas and pacing

The existing `account_send_quota` table (migration `0010`) is now the enforcement
point for every path that calls `sendDraft`: interactive send, scheduled send and
future drip batches. There is one row per account and **UTC calendar date**, so
the cap rolls over at 00:00 UTC, not at the owner's local midnight. The owner's
time zone affects display only. Pacing is stored on that daily row too, so a new
UTC day starts without carry-over; the cap still applies to the new day.

`reserveSendQuota(accountId, now, dailyCap, minIntervalSeconds, db)`:

1. inserts the `(account_id, quota_date)` row if it does not exist;
2. locks that row with `FOR UPDATE` inside a transaction;
3. writes the clamped current `dailyCap` to the row under the lock;
4. returns `daily-limit` when `sent_count >= daily_cap`;
5. returns `too-soon` with the stored `next_allowed_send_at` when that timestamp
   is still in the future;
6. otherwise increments `sent_count`, sets
   `next_allowed_send_at = now + interval` and returns `{ ok, quotaDate, retryAt }`.

The insert-or-lock sequence makes concurrent sends serialize on the same row, so
two overlapping dispatchers or requests cannot both pass the last slot, and both
see the cap in effect at their reservation. The interval is checked in the same
transaction as the counter.

The daily cap comes from the owner's Scheduling settings; the environment is
only a fallback:

| Setting                     | Default | Bounds   | Meaning                                         |
| --------------------------- | ------- | -------- | ----------------------------------------------- |
| Owner daily cap             | 500     | 1–10,000 | Slots per account per UTC day                   |
| `SEND_DAILY_CAP`            | 500     | 1–10,000 | Fallback when the owner profile is unavailable  |
| `SEND_MIN_INTERVAL_SECONDS` | 3       | 0–3,600  | Minimum time between two sends from one account |

`DEFAULT_DAILY_SEND_CAP` remains the owner-profile default used by settings and
data import. Every reservation rewrites the stored `daily_cap` under the row
lock, so changing the Scheduling setting applies to the current UTC day and
every account on its next reservation. Lowering the cap below the day's
`sent_count` rejects that reservation while storing the tighter limit; raising
it allows more sends the same day. An existing row never needs to be deleted.

### Reservation and refund state machine

```text
receipt for key? ── yes ──► return the recorded message id (no reservation)
        │ no
        ▼
claim draft (one live claim)
        │
        ▼
validate and build the message locally
        │
        ▼
reserve quota ── daily-limit / too-soon ──► 429 rate-limited, release claim,
        │                                   never call the provider
        │ ok (slot consumed)
        ▼
provider delivery
        │
        ├── accepted ─────────────────────► keep slot, write receipt
        ├── definitive non-delivery ──────► refund slot, release claim
        │   (auth/config/rejection/…)
        └── network, timeout, ambiguous ──► keep slot, claim becomes unknown
```

- Only attempts that pass the cap and pacing check consume a slot.
- `releaseSendQuota` decrements `sent_count` with a floor of zero and never
  rewinds `next_allowed_send_at`. A refund restores capacity, not pacing, so an
  immediate retry cannot hammer the provider.
- A receipt short-circuits before the draft claim and quota reservation, so a
  replayed idempotency key never takes a second slot.
- `rate-limited` is the existing stable 429 code for both cap exhaustion and
  pacing. The interactive route returns it unchanged; the scheduled dispatcher
  treats it as transient, backs off and retries. The retry only consumes quota
  when its reservation succeeds.
- A database error during reservation is treated like any other unexpected error
  after the claim: the outcome is unknown and the draft claim stays blocked. No
  provider call is made.

Quota rows are retained indefinitely for audit and troubleshooting. Bounded
cleanup is deferred; a row is at most one small tuple per account per UTC day.

## Global emergency stop

**Settings → Scheduling → Pause all sending** is the owner-only emergency stop.
It is one boolean on the owner singleton, not a per-account setting, and it
applies to every current and future send path that calls `sendDraft`, including
the scheduled dispatcher.

- **Interactive sends:** `sendDraft` checks the receipt first, then the pause
  flag, then claims the draft and reserves quota. While paused it returns the
  stable `send-paused` error with HTTP **423 Locked**. No quota slot is consumed,
  no draft claim exists, and no provider is called. The composer shows
  **Sending is paused. Resume it in Settings.** A replay of an already-sent
  idempotency key still returns its receipt because that short-circuit runs
  before the pause check.
- **Scheduled dispatcher:** `runScheduledSendTick` reads the same flag before
  reclaiming expired leases or counting/claiming due rows. A paused tick returns
  `paused: true` with `considered`, `attempted`, `sent`, `retried`, `failed` and
  `skipped` all zero and performs no writes. Rows keep their `scheduled` state,
  `send_at_utc`, `next_attempt_at` and `attempts`. A pause enabled between the
  tick's pre-check and `sendDraft` returns that one claimed row to `scheduled`
  without spending its attempt and stops the tick.
- **Resume:** the next interactive send and the next dispatcher tick proceed
  normally. Rows that became overdue while paused are sent on the next tick in
  order; each still goes through the shared quota/pacing reservation, so a
  backlog cannot burst past the daily cap or minimum interval.
- **No cancellation:** pausing does not cancel, delete or rewrite queued mail.
  It only delays delivery.
- **Audit and transfer:** an actual change appends one best-effort
  `mail.send.pause` or `mail.send.resume` entry for the owner, target
  `owner_profile`, with empty metadata. Audit failure is logged as
  `mail.send.pause_audit_failed` and never blocks saving. The credential-free
  settings export includes `sendPaused`; imports default an older export to
  `false` (not paused).

This is an emergency stop, not step-up-protected or a per-account pause. The
header-menu control, per-account pause and step-up requirement are deferred.

## Failure matrix

Only stable codes or fixed messages are written to `last_error`. Provider text,
addresses, subjects and attachment bytes are never stored or returned.

| Code                                                                                                                                                                                              | Class      | Dispatcher action                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------ |
| `rate-limited`, `provider-network`, `provider-timeout`, `send-failed`, `send-in-progress`, `send-unknown`                                                                                         | Transient  | `markScheduledEmailFailed` → backoff, then retry                   |
| `invalid`, `not-found`, `conflict`, `recipients-required`, `account-unavailable`, `account-needs-reauth`, `smtp-not-configured`, `smtp-credentials-missing`, `provider-auth`, `provider-rejected` | Definitive | Dead-letter immediately (`failed`) with the stable code            |
| Draft row deleted (`draft_id IS NULL`)                                                                                                                                                            | Definitive | Receipt first; otherwise dead-letter with `draft no longer exists` |
| Missing version (should be impossible under the check constraint)                                                                                                                                 | Definitive | Dead-letter with `invalid`                                         |
| Unexpected throw                                                                                                                                                                                  | Ambiguous  | Store `send-failed`, back off, retry                               |

`rate-limited` is deliberate: it is a definitive interactive failure (the owner
can decide to retry), but a queued row should wait for the provider instead of
being discarded. It also covers a quota `daily-limit` or `too-soon` rejection;
those attempts never reached the provider and reserved no slot, so retrying them
cannot consume a second quota slot.

`markScheduledEmailFailed` waits `60 * 2^(attempts-1)` seconds, capped at one
hour, and dead-letters at `attempts >= 5`. This slice uses the existing
deterministic backoff; jitter and account-level pause semantics are deferred.

`account-needs-reauth` is currently a definitive dead letter, as specified for
this slice. Phase 8's broader requirement to pause an account's rows instead of
failing them is deferred until the scheduled list and account controls exist.

## Tick algorithm and budget

`runScheduledSendTick({ now?, limit?, maxDurationMs?, leaseSeconds?,
maxAttempts?, reclaimLimit?, db?, sendOptions?, sendDraftImpl?, clock? })`:

0. Read `owner_profile.send_paused`. If true, return `paused: true` and all-zero
   counts without reclaiming, counting or claiming anything.
1. Reclaim at most `reclaimLimit` (default 100) expired leases.
2. Count due rows, capped at `limit`, for `considered`/`skipped`.
3. Loop at most `limit` times (default 3, clamped 1–50):
   - stop before claiming another row when the budget is spent;
   - claim exactly one row (`claimDueScheduledEmails(1, ...)`) so a budget stop
     cannot strand a batch of rows under a live lease;
   - process it and record `sent`, `retried` or `failed`.
4. Return `considered`, `attempted`, `sent`, `retried`, `failed`, `skipped`,
   `durationMs`.

The first row is always attempted even with `maxDurationMs = 0`, matching the
sync tick. `skipped` is `considered - attempted`, so a budget stop or a claim
limit leaves the rest for the next invocation instead of silently dropping them.

Processing one row at a time is slower than a batch claim but makes the budget
honest: a claimed row is either processed in this tick or never claimed. The
production budget is 30 seconds inside the route's 60-second limit, leaving room
for the provider call already in flight.

## Endpoint

```http
POST /api/cron/send
GET  /api/cron/send
Authorization: Bearer <CRON_SECRET>
```

- `dynamic = "force-dynamic"`, `maxDuration = 60`.
- `isCronRequestAuthorized` compares the bearer secret in constant time and
  rejects browser-initiated requests (`Sec-Fetch-Site`).
- The tick uses `limit: 3` and `maxDurationMs: 30_000`.
- Rejected requests return `401` with **no body**; an unexpected tick failure
  returns `500` with no body. Success returns only counts:

```json
{
  "ok": true,
  "paused": false,
  "considered": 3,
  "attempted": 3,
  "sent": 2,
  "retried": 1,
  "failed": 0,
  "skipped": 0,
  "durationMs": 1840
}
```

- A paused tick returns the same shape with `paused: true` and zero counts.
- Every response is `cache-control: no-store` with `nosniff`.

## Why this is separate from `/api/cron/sync`

The sync and send workloads have different failure and latency profiles. Sync
runs provider pagination, attachment/body caches and push maintenance; send runs
one provider delivery per row and must respect the draft claim/idempotency path.
Keeping them apart means:

- a slow mailbox sync cannot consume the send budget (and vice versa);
- a provider outage that stalls sends cannot block incoming mail;
- each endpoint can be scheduled at its own frequency (send wants per-minute
  granularity, sync is usually every five minutes);
- limits, monitoring and future rate limiting can be tuned independently.

The cost is a second cron entry and a second `CRON_SECRET` consumer, not a second
secret. The scheduled row lease plus the draft claim and receipt are the safety
net if a serverless invocation times out: the next tick reclaims the row, and
the receipt prevents a duplicate delivery.

## Operations

Apply migrations through `0030` before enabling the endpoint (the quota table
itself comes from `0010`; the pause flag comes from `0030`). Configure the
scheduler as described in `docs/ops/scheduler.md`. A missing or wrong
`CRON_SECRET` yields `401`; growing `retried` with stable codes usually means
provider throttling, an unreachable provider, or an account waiting on its
`SEND_MIN_INTERVAL_SECONDS` pacing. Growing `failed` identifies rows that need
the owner to inspect the draft or account.

`SEND_DAILY_CAP`, `SEND_MIN_INTERVAL_SECONDS` and the owner's daily cap are
validated/bounded at boot or before storage. The owner setting applies to the
current UTC day on the next reservation; `SEND_DAILY_CAP` is fallback only. See
`docs/ops/send-quotas.md` for the operational state machine, retention policy,
the owner-wide emergency stop and the deferred per-account settings and bounce
suppression.

## Verified by tests

`tests/unit/send-pause.test.ts` runs against PGlite and covers the emergency
stop:

- the toggle persists alongside the other Scheduling values and appends exactly
  one `mail.send.pause`/`mail.send.resume` entry only when it changes;
- a failing audit writer is logged and never blocks the save;
- the export includes the flag, restore sets it on import, and an older export
  without the field defaults to not paused;
- an interactive send returns `{ error: "send-paused", status: 423 }` before any
  draft claim, quota row or provider call;
- an already-sent idempotency key still replays its receipt while paused;
- a missing owner profile means not paused;
- a paused dispatcher returns `paused: true` with zero counts and leaves due and
  expired-lease rows untouched;
- a mid-tick pause returns the claimed row without spending an attempt;
- resume sends overdue rows, and two overdue rows from one account respect quota
  pacing instead of bursting.

`tests/unit/send-quota.test.ts` runs against PGlite with a fixed clock and
scripted providers:

- first reservation creates the UTC-day row and stores the next allowed instant;
- a send inside the interval and a send at the daily cap both return
  `rate-limited` without calling the provider or leaving a live claim;
- two concurrent reservations against one cap slot produce exactly one success;
- a definitive provider failure refunds the slot but keeps pacing, a successful
  send consumes it, and a network, timeout or unknown outcome keeps it consumed;
- a receipt replay returns the original message id without reserving again;
- the next UTC day creates a new row, and changing the owner cap updates an
  existing row's stored limit immediately, including a day already in progress;
- out-of-range repository inputs are clamped, and the environment bounds reject
  values outside 1–10,000 and 0–3,600;
- the scheduled dispatcher retries a `rate-limited` row with backoff and only
  consumes a second slot when the retry's reservation passes.

`tests/unit/scheduled-send.test.ts` runs against PGlite and scripted providers:

- a due row is claimed, sent through `sendDraft`, marked sent and its draft is
  deleted;
- every transient code leaves the row `scheduled` with the stable code, attempt
  count and a 60-second backoff;
- every definitive code dead-letters immediately with no next attempt;
- deleting the draft dead-letters with `draft no longer exists` and never calls
  the provider;
- an unexpected throw stores only `send-failed` (no provider text or address);
- two concurrent ticks process a row once;
- `maxDurationMs = 0` sends one row and reports the rest as skipped;
- a reclaimed lease with a receipt returns the recorded message id and the
  provider is called exactly once across both attempts.

`tests/unit/cron-send-route.test.ts` covers `GET`/`POST`, the exact bearer
secret, missing/malformed/wrong secrets, browser-initiated rejection, the
no-store header and the bodyless `401`/`500` responses.

`tests/unit/schedule.test.ts` covers strict body parsing, real-calendar-date
rejection, zone validation, the 1-minute and 366-day bounds, and DST gap/
overlap resolution across five zones.

`tests/unit/schedule-route.test.ts` covers auth, origin, UUID, the strict 4 KB
body, hardening headers, stable status mapping and the absence of addresses or
wall-clock fields in failures.

`tests/unit/schedule-service.test.ts` covers queue creation, unchanged draft
content/version, idempotent repeat (including after an edit), version conflict,
a pre-existing active row with a different key, the partial unique index,
missing recipients, missing draft, disconnected account, invalid bounds, and
the Drafts list hiding rules for `scheduled`/`sending` versus
`failed`/`cancelled`.

`tests/unit/schedule-integration.test.ts` schedules through the service, asserts
the draft is hidden and the dispatcher sends and deletes it, and asserts a
dead-lettered row makes the draft visible again.

`tests/unit/scheduled-list.test.ts` runs against PGlite: active-only filtering,
the `draftId` exposed to the list, ordering by send time/position, joined
subject/recipients/account, missing-draft omission, cancel (the edit path)
returning the draft to `listDrafts`, cancel conflicts for `sending`/terminal
rows, send-now field changes and conflicts, retained second precision in stored
and listed instants, and reschedule coverage for field replacement
(`send_at_utc`, `time_zone`, `local_send_time`), attempts/error/backoff/lease
reset, preserved idempotency key and draft, hidden-draft/list refresh,
sending/terminal conflicts, invalid zones/dates/bounds, and DST overlap and gap
resolution.

`tests/unit/scheduled-audit.test.ts` runs against PGlite and asserts the four
audit actions (`create`, `reschedule`, `send_now`, `cancel`) use
`scheduled_email` and the owner actor, contain only `{ timeZone }` or `{}`, and
never include the draft's recipient, subject or body. It also proves the
cancel-then-open edit path returns the draft to `listDrafts`, refuses a `sending`
row, and that an audit write failure still lets create/reschedule/send-now/cancel
succeed.

`tests/unit/scheduled-routes.test.ts` covers the list payload (including
`draftId`) and hardening headers, owner-auth rejection, same-origin and UUID
guards, the strict 4 KB wall-clock body, stable `invalid`/`conflict`/`not-found`
mapping, actor threading to the service, and the absence of addresses, subjects
or wall-clock inputs in errors.

`tests/unit/scheduled-lib.test.ts` and `tests/unit/format.test.ts` cover the
recipient summary and the seconds-free countdown rounding (`due now`,
`in 4 min`, hours and days).

`tests/unit/repositories.test.ts` covers the new enqueue fields and the
backoff-aware claim, and `tests/unit/migrations.test.ts` asserts the partial due
index still exists.

The app-visual suite schedules a draft from the composer, opens `/scheduled`,
asserts the row with no seconds, opens **Reschedule**, chooses a different
preset, confirms and asserts the row time changed without seconds. It then
clicks **Edit**, confirms, asserts the composer opens with the same subject and
the queue row disappears, closes the composer and asserts the same draft is back
in Drafts. It schedules the draft once more, cancels it, asserts **Nothing
scheduled**, and asserts the draft is back in Drafts. No provider is contacted.

## Deferred

- **In-place editing and duplicate.** Edit is implemented as cancel-then-open, so
  the queue no longer owns the draft while its content is changed. Editing content
  while the row stays actively scheduled, and a duplicate action, are deferred.
- **Drip scheduling UI, management and remaining batch controls.** Creation and
  late-send re-pacing are backend-only in `docs/phase-8-drip-batches.md`. The
  composer flow, reorder, pause/resume/cancel, spacing changes, progress and
  calendar grouping are deferred.
- **Calendar grouping and a calendar strip.** Rows are a flat ordered list.
- **Per-account quota settings UI.** The owner-wide daily cap is configurable in
  Scheduling; `SEND_MIN_INTERVAL_SECONDS` remains environment-only. There is no
  per-account override or step-up flow for changing either.
- **Emergency stop follow-ups and bounce-based suppression.** The owner-wide
  pause is implemented in Scheduling. A header-menu shortcut, per-account pause,
  step-up before pausing/resuming, and suppression of blocked or bounced
  recipients are deferred. The remaining Phase 8 abuse work covers those.
- **Quota retention/cleanup.** `account_send_quota` rows are kept indefinitely;
  a bounded delete of old UTC days is deferred. See
  `docs/ops/send-quotas.md`.
- **Timezone settings for scheduling.** The creation dialog uses the owner
  profile zone and the picker's selector, but there is no dedicated scheduling
  settings page or browser-zone mismatch prompt.
- **Backoff jitter and account pause semantics.** `account-needs-reauth`
  dead-letters today instead of pausing the account's other rows.
- **Notifications and the Outbox entry.** Failed rows are visible only by
  querying the queue; no toast, email notification or retry/edit surface exists.
- **Monitoring of dispatch lag.** The tick returns `durationMs`; there is no
  status page, lag metric or alerting yet.
- **Retention and cleanup.** Sent/cancelled rows and receipts accumulate.
- **Provider-side idempotency and Sent reconciliation.** Unchanged from Phase 7.
