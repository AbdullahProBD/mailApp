# Phase 8 — Drip batches (creation, re-pacing and management)

Status: creation, management and per-message-control slice. One saved draft and
an ordered recipient list can create an idempotent drip batch with a private
draft and one queue row per recipient, the dispatcher re-paces the unsent
remainder after a late send so an overdue batch never bursts, and the composer
can create a batch from **Send as batch**. Creation confirms the count, account,
timing, spacing and the day's quota usage; a batch above the configurable
step-up threshold needs a fresh owner step-up, and a batch larger than the day's
remaining quota continues on the next UTC day after the owner confirms.
`/scheduled/batches` lists progress and supports pause, resume (with resume-time
re-timing), cancel remaining, changing the spacing of the remainder, moving the
remainder to a new wall-clock start, sending the next message now, reordering
waiting messages and removing one message with either a closed or kept gap.
Editing one message's content, calendar grouping and batch attachments are
deferred.

## Scope

Implemented:

- Migration `0031_drip_batches.sql`: `schedule_batches.idempotency_key` and an
  active-state index.
- `POST /api/mail/batches` with same-origin, owner authentication, a strict
  JSON body of at most 512 KB and the same hardening headers as the other mail
  routes.
- Server-side recipient validation, owner/alias exclusion, case-insensitive
  deduplication and per-recipient variable rendering.
- One transaction that creates the batch, every private draft and every queue
  row, with exact second-precision instants.
- Idempotent replay through the batch key.
- Serialized cap checks on the owner singleton, with an advisory-lock fallback
  for an unclaimed installation.
- Active-batch and pending-queue caps.
- Best-effort `mail.schedule.batch_create` audit entries after a real insert.
- `repaceBatchRemainder` in the dispatcher after every successful batch send,
  plus automatic `completed` state when a batch drains.
- A composer **Send as batch** dialog: recipient paste/preview, start time,
  spacing, seconds-free summary and idempotent creation.
- A creation confirmation step listing the count, sending account, start, end,
  spacing and the account's daily quota usage, with an explicit **Continue the
  remainder on the next UTC day** acknowledgement when the batch exceeds the
  day's remaining quota.
- A configurable step-up (`BATCH_STEP_UP_THRESHOLD`, default 50) for large
  batches: the server refuses an unverified large batch and the composer asks
  for the password plus second factor before retrying with the same idempotency
  key.
- Dispatcher deferral of an exhausted daily quota to the next UTC day (row and
  batch remainder), without counting it as a failure or pausing the batch.
- Template deletion after creation, and a `send-paused` guard on creation.
- `GET /api/mail/batches`: newest-first progress rows derived from queue states,
  with no addresses, subjects, bodies, draft ids or provider data. Each row also
  reports `nextSendAtUtc`, the earliest still-`scheduled` instant, so a shifted
  or re-spaced remainder is shown honestly.
- `POST /api/mail/batches/[id]/pause|resume|cancel`: guarded state transitions,
  one transaction for cancel-remaining plus private-draft deletion, and
  best-effort audit entries with counts only.
- `POST /api/mail/batches/[id]/spacing|shift|send-next`: remainder-only changes
  in one serialized transaction per batch, with ownership, state, bounds and
  body checks before the write.
- `GET /api/mail/batches/[id]/messages`: owner-only waiting-message list with
  the recipient and subject needed to identify a row, and no body, Cc/Bcc, draft
  id or provider data.
- `POST /api/mail/batches/[id]/reorder|remove`: complete-set reordering and
  single-message removal in one serialized transaction, with closed-gap
  (default) or kept-gap timing and private-draft deletion on remove.
- `GET/PATCH /api/mail/batches/[id]/messages/[messageId]`: owner-only per-message
  content editor; a versioned subject/body update locks the private draft and
  queue row together, leaving recipient, alias, position and send time fixed.
- Resume re-times the whole waiting remainder from the resume instant at the
  stored spacing, preserving order.
- Automatic pause: three consecutive failed attempts, one provider rate-limit
  response or an account authentication error pauses the batch (all active
  batches for an auth error) with a fixed `pause_reason`. A success or a resume
  clears the failure streak.
- Overdue hold: a row more than `SCHEDULED_OVERDUE_HOLD_HOURS` (default 6) late
  is marked `held_at` and excluded from claims until the owner sends it now,
  reschedules it or cancels it. `/scheduled` shows a **Needs confirmation** badge.
- Per-owner rate limits on batch creation and every batch action, with a
  fail-closed 503 when the limiter is unavailable.
- Dispatcher claim/count queries exclude rows in paused or cancelled batches.
- `/scheduled/batches` with progress, account label, seconds-free timing,
  pause/resume/cancel remaining, an **Edit remaining** dialog for spacing,
  shifting, send-next, reordering, content editing and removing waiting messages,
  confirmations,
  skeletons and empty/error states.

Not implemented: drag-reorder, calendar grouping, in-app notifications or an
Outbox entry for an automatic pause, and copying attachments from the source
draft. See **Deferred**.

## Schema

Migration `0031_drip_batches.sql` extends `schedule_batches` from `0010`:

| Column            | Meaning                                                |
| ----------------- | ------------------------------------------------------ |
| `idempotency_key` | Client UUID. Unique, not null, one batch per key.      |
| `state`           | Existing state column; creation starts at `scheduled`. |

Indexes:

```sql
CREATE UNIQUE INDEX schedule_batches_idempotency_key_unique
  ON schedule_batches (idempotency_key);

CREATE INDEX schedule_batches_active_state_idx
  ON schedule_batches (state)
  WHERE state IN ('scheduled', 'running', 'paused');
```

Migration `0032_batch_auto_pause.sql` adds `consecutive_failures` (integer,
default 0, checked non-negative) and `pause_reason` (fixed code or null) to the
same table. They hold the dispatcher's failure streak and the explanation for an
automatic pause. Migration `0033_overdue_hold.sql` adds the nullable
`scheduled_emails.held_at` marker; the existing due indexes still serve the
claim query.

The partial index keeps active-batch counting proportional to active work. A
finished batch moves to `completed` and stops counting against the cap.
`scheduled_emails` already carries `batch_id`, `batch_position`, `draft_id`,
`draft_version`, `time_zone`, `local_send_time` and `send_at_utc`, and its
existing `(batch_id, batch_position)` unique index and paired check constraint
still apply.

## Creation API

`POST /api/mail/batches`

```json
{
  "draftId": "<uuid>",
  "version": 4,
  "idempotencyKey": "<uuid>",
  "timeZone": "Asia/Karachi",
  "localDate": "2026-03-10",
  "localTime": "20:00",
  "intervalSeconds": 20,
  "recipients": [
    { "address": "ada@example.com", "name": "Ada" },
    { "address": "grace@example.com", "name": "Grace" }
  ]
}
```

The route rejects a non-same-origin request with `403`, a missing owner session
with `401` and a malformed or oversized body with `400`. It returns
`cache-control: no-store`, `nosniff`, `DENY` framing, a deny-all CSP and
`referrer-policy: no-referrer` on every response. The body is capped at
**512 KB**; the recipient list is still bounded independently.

Creation consumes a per-owner distributed rate-limit slot **before** the body
is read: 10 requests per 60 seconds. A rejection is `429 rate-limited` with
`retry-after: 60` and creates nothing. If the limiter itself cannot be reached,
the route fails closed with `503 unavailable` instead of allowing an unthrottled
fan-out. Both responses happen before the idempotency replay check, so the
client keeps the key and reuses it after the limit clears. If the earlier
attempt committed, that retry replays the original batch instead of creating a
second one.

The body bound must fit 500 recipients at the schema maxima (320-character
address plus 120-character name, plus JSON escaping and the request fields).
That worst case is roughly 250 KB, so 128 KB was too small; 512 KB leaves
headroom while remaining a hard ceiling. The route enforces the actual text
length before parsing or touching the database, and the schema still bounds
every field independently.

### Server rules

1. The wall clock is resolved by the existing `resolveScheduledSend` policy:
   IANA zone validation, exact `YYYY-MM-DD` / `HH:mm` parsing, the **1-minute**
   minimum lead and the **366-day** maximum. The client never supplies an
   instant.
2. A replay of `idempotencyKey` returns the original batch before the draft is
   read again. A key used with different inputs still returns the original
   batch; creation is one intent, not a mutable request.
3. The draft must exist and `version` must match (`conflict` otherwise). The
   draft's content is not modified, deleted or attached to the batch.
4. The draft's account must exist and must not be `disconnected`.
5. The source draft's `fromAliasId` is copied to every generated draft.
6. Recipients are validated as addresses, deduplicated case-insensitively in
   request order, and filtered against **every** owner identity: the owner
   profile email, every mail account address and every account alias. The
   request must still contain at least one recipient after filtering.
7. `intervalSeconds` is an integer in **5–3600**.
8. The transaction takes `SELECT … FOR UPDATE` on the owner singleton before
   reading either cap. Concurrent different-key creations therefore serialize:
   only one can observe the last active-batch or pending-row slot. If the owner
   row is missing (an unclaimed installation), the transaction uses
   `pg_advisory_xact_lock` as the same-scope fallback.
9. The active-batch and pending-queue caps are checked before any insert.
10. Every subject is rendered and checked before any insert, so a
    header-injection value cannot leave a partially created batch behind.

### Response

Only the batch id, count and first/last instants are returned:

```json
{
  "ok": true,
  "batchId": "<uuid>",
  "total": 30,
  "startAtUtc": "2026-03-10T15:00:00.000Z",
  "lastSendAtUtc": "2026-03-10T15:09:40.000Z"
}
```

No recipient address, subject, body, draft id or provider data is returned.

### Error codes

| Code                  | HTTP | Meaning                                                        |
| --------------------- | ---- | -------------------------------------------------------------- |
| `invalid`             | 422  | Bad body, zone, calendar date, bounds or a subject injection   |
| `not-found`           | 404  | Draft missing or malformed draft id (route also uses 400 body) |
| `conflict`            | 409  | Draft version changed or a generated draft could not be made   |
| `recipients-required` | 422  | No recipient remains after owner/alias filtering               |
| `account-unavailable` | 409  | Account missing, disconnected or deleted during creation       |
| `cap-exceeded`        | 422  | Batch size, active batch or pending queue cap exceeded         |
| `send-paused`         | 423  | Owner-wide emergency stop is active; no batch is created       |
| `rate-limited`        | 429  | More than 10 creations in 60 seconds for this owner            |
| `unavailable`         | 503  | The rate limiter could not be reached; fail closed             |
| `unauthorized`        | 401  | No owner session                                               |

A replay of the idempotency key is checked before the pause guard, so a retry
after the owner pauses still returns the original batch. A fresh intent while
paused returns `send-paused` and inserts nothing.

## Batch management API

### List

`GET /api/mail/batches`

Owner authentication only; no body. At most 100 batches, ordered by
`created_at DESC` (id as a deterministic tie-break). Every mail account belongs
to the single owner, so authentication is the owner scope.

```json
{
  "ok": true,
  "items": [
    {
      "id": "<uuid>",
      "state": "scheduled",
      "accountName": "Composer Test",
      "accountColor": "#16a34a",
      "startAtUtc": "2026-03-10T15:00:00.000Z",
      "intervalSeconds": 20,
      "totalCount": 30,
      "sentCount": 12,
      "failedCount": 1,
      "cancelledCount": 0,
      "remainingCount": 17,
      "nextSendAtUtc": "2026-03-10T15:04:00.000Z",
      "pauseReason": null
    }
  ]
}
```

Counts come from `scheduled_emails` grouped by state for each listed batch:

| Field            | Rows counted                                       |
| ---------------- | -------------------------------------------------- |
| `sentCount`      | `sent`                                             |
| `failedCount`    | `failed`                                           |
| `cancelledCount` | `cancelled`                                        |
| `remainingCount` | `scheduled` plus `sending` (claimed, not finished) |

`nextSendAtUtc` is the minimum `send_at_utc` across rows still in `scheduled`
state, or `null` when none are waiting. It is derived from the queue rather than
the original batch start, so a shifted, re-spaced or partially sent remainder is
reported accurately. Claimed rows in `sending` are excluded because their
instant has already arrived; `remainingCount` still includes them.
`pauseReason` is the fixed code for an automatic pause
(`repeated-failures`, `provider-rate-limit` or `account-needs-reauth`) and is
`null` for an active batch or a manual pause.

`totalCount` is the stored creation count. The response deliberately omits
recipient addresses, subjects, bodies, draft ids and provider data. The route
returns the same no-store/nosniff/DENY/no-referrer hardening headers as the
creation route.

### Actions

`POST /api/mail/batches/{id}/pause|resume|cancel`

Same-origin, owner authentication and a UUID batch id are required before the
service is called. No request body is read. Success returns only safe counts:

```json
{ "ok": true, "state": "cancelled", "cancelledCount": 17, "remainingCount": 0 }
```

| Action   | Allowed source states            | Destination |
| -------- | -------------------------------- | ----------- |
| `pause`  | `scheduled`, `running`           | `paused`    |
| `resume` | `paused`                         | `scheduled` |
| `cancel` | `scheduled`, `running`, `paused` | `cancelled` |

Every transition is guarded in the `UPDATE`/transaction predicate. A repeated or
terminal action returns `409 conflict`; a missing or malformed batch id returns
`404 not-found` (the route maps a malformed UUID to the same body). A
cross-origin request is `403 invalid` and a missing session is `401
unauthorized`.

All batch actions share one per-owner limit: 30 requests per 60 seconds. A
rejection is `429 rate-limited` with `retry-after: 60`; a limiter outage is a
fail-closed `503 unavailable`. Neither reaches the action service.

**Pause.** Pausing stops future claims. A dispatcher row already claimed as
`sending` is not recalled; that one in-flight message may still finish. A
dispatcher that selected the batch after the pause commit sees `paused` and
claims nothing.

**Resume.** One transaction locks the paused batch and its still-`scheduled`
rows, flips the state back to `scheduled`, and re-times the whole remainder
from the resume instant at the stored spacing, preserving order. A paused
window therefore never leaves a stale backlog: the earliest waiting message is
due at resume and later messages follow one interval apart. Sent, failed and
claimed (`sending`) rows are untouched; after an in-flight row finishes, the
normal re-pacing keeps the rest at least one interval behind it. Resume never
bursts.

**Cancel remaining.** One transaction:

1. locks the batch row and re-checks it is still active;
2. locks every still-`scheduled` row for the batch with `FOR UPDATE`;
3. moves those rows to `cancelled`;
4. deletes their private drafts (attachments cascade), so a cancelled message
   cannot reappear in Drafts;
5. sets the batch to `cancelled` and recounts any still-`sending` row.

Sent and failed rows are never touched, and their drafts are not deleted. If a
dispatcher claimed a row concurrently, the row is already `sending` when the
cancel transaction acquires its lock and is left to finish; the batch still
becomes `cancelled` and `remainingCount` may briefly be one. This is the
documented race outcome. A second cancel returns `409 conflict`.

### Remainder controls

`POST /api/mail/batches/{id}/spacing|shift|send-next`

These routes change only rows that are still `scheduled` when the transaction
acquires its locks. Sent, failed, cancelled and already-claimed (`sending`) rows
are immutable. The batch row and every remaining queue row are locked in one
transaction, so a concurrent dispatcher claim either wins before the retime and
is excluded, or waits and sees the new times.

**Spacing.** Body: `{ "intervalSeconds": 45 }`, integer **5–3600**. The earliest
waiting message keeps its instant when it is still ahead; an overdue head
re-anchors the remainder at `now`. Every later waiting row is placed at exactly
the new interval from that anchor. The stored `schedule_batches.interval_seconds`
is updated in the same transaction. A stale retry backoff is cleared because the
owner explicitly chose a new schedule; the attempt count and last error remain
as delivery history. Positions stay unique and are compacted into a contiguous
tail after historical rows so later re-pacing follows the real remainder order.

**Shift.** Body: `{ "timeZone": "Asia/Karachi", "localDate": "2026-03-11",
"localTime": "09:00" }`. The server resolves the wall clock with the same DST
policy, 1-minute minimum lead and 366-day maximum as creation, then anchors the
first waiting row to that instant and keeps the stored spacing for every later
row. The selected zone is written to each moved row's `time_zone`; the batch's
historical `start_time_zone` and `start_local_time` are not rewritten. Real
elapsed spacing is preserved across a DST change, and the row's naive local
timeline advances by the same elapsed delta (the same rule as creation).

**Send next now.** No body. Only the earliest `scheduled` row moves to `now`;
the request does not send mail. The dispatcher claims it on its next tick. After
that send, the normal monotonic re-pacing moves later rows to at least one
interval after the actual send; it never pulls them earlier than the owner
already scheduled them. If the batch is paused, the row is made due but is not
claimed until resume.

All three return the same safe shape:

```json
{
  "ok": true,
  "state": "scheduled",
  "intervalSeconds": 45,
  "remainingCount": 12,
  "nextSendAtUtc": "2026-03-11T04:00:00.000Z",
  "lastSendAtUtc": "2026-03-11T04:08:15.000Z"
}
```

`remainingCount` uses the list definition (`scheduled` plus `sending`).
`nextSendAtUtc` is the new earliest waiting instant and `lastSendAtUtc` is the
latest instant written by the operation. No recipient, subject, body or draft id
crosses the boundary.

| Code           | HTTP | Meaning                                                        |
| -------------- | ---- | -------------------------------------------------------------- |
| `invalid`      | 400  | Malformed JSON, unknown field, bad spacing or wall-clock shape |
| `invalid`      | 422  | Zone/date/bounds rejected by the scheduling service            |
| `not-found`    | 404  | Batch missing or malformed id                                  |
| `conflict`     | 409  | Terminal batch, or no `scheduled` row is left to change        |
| `rate-limited` | 429  | More than 30 batch actions in 60 seconds for this owner        |
| `unavailable`  | 503  | The rate limiter could not be reached; fail closed             |
| `unauthorized` | 401  | No owner session                                               |

The UI disables **Update spacing** when the chosen value matches the stored
one, but the server still accepts an explicit repeat and re-times/audits it. A
shift to the same instant is likewise accepted because the owner explicitly
confirmed it.

### Per-message controls

These routes address individual rows while keeping the same owner, state and
transaction rules. Only rows still `scheduled` are actionable. A claimed
`sending` row, a sent row and a failed row are immutable.

`GET /api/mail/batches/{id}/messages`

Owner authentication and a UUID batch id are required. This is the one batch
read that returns per-message metadata, and it deliberately stops at what the
owner needs to identify a row:

```json
{
  "ok": true,
  "state": "scheduled",
  "totalCount": 30,
  "intervalSeconds": 20,
  "messages": [
    {
      "id": "<scheduled-row-uuid>",
      "position": 12,
      "sendAtUtc": "2026-03-10T15:04:00.000Z",
      "recipient": { "address": "ada@example.com", "name": "Ada" },
      "subject": "A private note"
    }
  ]
}
```

Rows are ordered by `batch_position` and then the send instant. Claimed rows are
excluded. Address, display name and subject are returned; body HTML/text,
Cc/Bcc, draft ids and provider values are not. A missing batch is `404`; a
terminal batch is `409`. The read consumes no action rate-limit slot.

`GET/PATCH /api/mail/batches/{id}/messages/{messageId}`

The owner-only editor load returns only that waiting row's recipient, subject,
body HTML/text, send instant and current draft `version`. It never returns the
private draft id or Cc/Bcc. Only a still-`scheduled` row with its private draft
can be loaded; claimed/terminal rows conflict and a row outside the batch is
not-found.

`PATCH` accepts `{ "subject", "bodyHtml", "bodyText", "version" }`. The body is
strict, bounded to 4 MiB, and version must match both the draft and queue row.
The subject rejects header control characters. A single transaction locks the
batch, queue row and draft; it updates only the subject/body, increments the
draft version and stores the same new version on the queue row. The recipient,
account/alias, position, time zone, send instant, retry history and idempotency
key do not change. A simultaneous autosave/version change or dispatcher claim
returns `409` without overwriting content. This ensures the dispatcher uses the
new content on the next claim while an already-claimed send remains immutable.

Only the success response's version/counts cross back; errors never echo body or
subject content. The operation uses the shared 30-per-minute owner action limit
and writes one `mail.schedule.batch_message_edit` audit entry containing counts
and `{ edited: 1 }` only.

`POST /api/mail/batches/{id}/reorder`

Body: `{ "messageIds": ["<uuid>", "..."] }`. The list must name every currently
`scheduled` row exactly once. A partial, duplicated, unknown or stale set (for
example after a concurrent dispatcher claim) is `409 conflict` and nothing
moves. Empty lists, non-UUID values and unknown fields are `400`.

The transaction locks the batch and all waiting rows, verifies the complete set,
then writes the new order. Times are recomputed from the earliest waiting
instant at the stored spacing; a future first message keeps its instant and an
overdue remainder re-anchors at `now`. Positions are compacted into a contiguous
tail after the historical rows, so the dispatcher's position-offset re-pacing
uses the real order. Temporary positions keep the `(batch_id, batch_position)`
unique index satisfied while the permutation runs.

`POST /api/mail/batches/{id}/remove`

Body: `{ "messageId": "<uuid>", "gap": "close" | "keep" }`. `gap` defaults to
`close`. Only a `scheduled` row can be removed; a claimed or terminal row is
`409`, and an id that is not in this batch is `404`.

One transaction marks the row `cancelled`, deletes its private draft and
cascades attachments/claims. With `close`, the remaining rows are re-timed from
their earliest still-future instant at the stored spacing, so the hole closes
without moving anything into the past. With `keep`, every remaining instant is
left exactly as stored. Removing the last waiting row moves an active batch to
`completed` unless a dispatcher claim is still in flight. `totalCount` remains
the historical creation count; the removed row is counted as cancelled.

Both mutations return the same safe shape. `nextSendAtUtc` and `lastSendAtUtc`
are `null` when no waiting row remains:

```json
{
  "ok": true,
  "state": "scheduled",
  "intervalSeconds": 20,
  "remainingCount": 29,
  "nextSendAtUtc": "2026-03-11T04:00:00.000Z",
  "lastSendAtUtc": "2026-03-11T04:09:40.000Z",
  "removedCount": 0
}
```

`removedCount` is `1` for a successful remove and `0` for reorder. Both routes
consume the shared batch-action limit (30 per 60 seconds per owner), fail closed
with `503 unavailable` if the limiter is down and never return addresses,
subjects, bodies or draft ids in an error.

## Composer flow

The composer footer has **Send as batch** beside **Send later** and **Send**.
It opens a modal dialog; `Cmd/Ctrl+Enter` still means send-now only and never
opens or confirms a batch.

1. **Recipients.** A textarea accepts comma-, semicolon- or newline-separated
   values and optional `Name <address>` forms through the existing
   `parseRecipientList`. The dialog shows the valid count, every invalid
   fragment (first few, then a count), the number of duplicates removed and a
   preview of the de-duplicated list. Creation is disabled while the valid list
   is empty or over `MAX_BATCH_RECIPIENTS`. The server still filters owner
   addresses and aliases; `recipients-required` is the authoritative result.
2. **Start time.** `DateTimePicker` opens on the `Later today` preset in the
   owner's bootstrap zone and applies the same 1-minute minimum lead and
   366-day maximum as Send later. The request carries only `timeZone`,
   `localDate` and `localTime`; the client never supplies an instant.
3. **Spacing.** Presets are 10 s, 20 s, 30 s, 1 min, 2 min and 5 min. The
   default is the owner's `dripIntervalSeconds` from bootstrap when it is a
   valid 5–3600 integer, otherwise 20 s. A custom owner value is added to the
   list rather than silently changed.
4. **Summary.** A live, seconds-free line shows the message count, first and
   last clock time and the rate, for example
   **“30 messages, 8:00 PM to 8:09 PM, 3 per minute”**. Only the shared
   `formatTime` formatter is used for clock times, so no `HH:mm:ss` can appear.
   Copy states that each recipient gets a private copy and no one sees another
   address.
5. **Attachments.** Batch copies are text-only and the source template is
   deleted after creation. If the draft has any attachment, the dialog shows a
   prominent warning with the file names and disables **Create batch** until
   every attachment is removed. The copy tells the owner to remove the files
   first or use a text-only template. This prevents a successful batch from
   permanently discarding the only copy of an attached file.

On confirm the composer validates count, spacing and bounds again, saves the
latest draft with `saveNow` (including a second save when a keystroke landed
while the first was in flight), and posts the existing batch endpoint. The
server keeps its own validation and may return fewer recipients after owner
filtering; the toast uses the server's `total` and `startAtUtc`.

**Idempotency.** One key is created per dialog intent and kept across a lost
response, timeout or unknown status. A definitive failure (`invalid`,
`conflict`, `not-found`, `recipients-required`, `account-unavailable`,
`cap-exceeded`, `send-paused`, `unauthorized`) proves no batch was created, so
the key is released for the next attempt. Rate-limit and limiter-outage
responses happen before the replay lookup, so **the key is kept** for those;
retrying the same intent with the same key returns the original batch instead
of fanning out again.

**Template deletion.** The saved draft is a content template only. After a
confirmed creation the server has already cloned it into private per-recipient
drafts, so the provider closes the composer, deletes the source draft through
the existing `DELETE /api/mail/drafts/[draftId]` path and refreshes Drafts. If
that delete fails, the window still closes, Drafts still refreshes and a
non-blocking toast tells the owner to remove the template manually. The batch
and its queued copies are never rolled back by this cleanup.

**Pause.** Bootstrap exposes `sendPaused`, the dialog shows the paused copy and
**Create batch** stays disabled while the known flag is active. The batch
endpoint independently returns `send-paused` if the flag changed after the page
loaded; that response also disables the action and keeps the dialog open. No
batch is created while paused.

Safe error copy covers `cap-exceeded`, `recipients-required`, `invalid`,
`conflict`, `not-found`, `account-unavailable`, `unauthorized`, `send-paused`,
`rate-limited` and `unavailable`; provider text, addresses and draft content
are never interpolated. Network and unknown failures keep the dialog open with
the draft saved and the retry key intact.

## Management page

`/scheduled/batches` is linked from the shared **Inbox / Scheduled / Batches**
navigation and rendered on the server for the owner. The client list owns the
actions and refreshes through `GET /api/mail/batches` after each mutation.

Each batch card shows:

- the account colour and name, plus a state badge (`Scheduled`, `Sending`,
  `Paused`, `Completed`, `Cancelled`);
- the start time in the owner's profile zone and locale, using the shared
  date/time formatters only;
- for an active batch with waiting rows, **Next message** at the earliest
  `nextSendAtUtc` with the remaining count and spacing rate; otherwise a
  seconds-free range summary such as “30 messages, 8:00 PM to 8:09 PM, 3 per
  minute”;
- the message count and spacing, and `sent / total` progress with a progress
  bar and counts for sent, failed, cancelled and remaining.

Actions are **Pause** (active batches), **Resume** (paused batches),
**Edit remaining** (active batches with waiting rows) and **Cancel remaining**
(every active state). All action buttons disable while a request is in flight.
Cancel opens a confirmation dialog with the number of remaining messages and
the account; success refreshes the list and reports the cancelled count. A `409`
refreshes the list instead of pretending the action succeeded. Completed and
cancelled batches are read-only and shown in a limited “Recent finished”
section (five rows, with a show-all control).

**Edit remaining** opens one modal with four sections:

1. **Waiting messages.** Fetched on demand from
   `GET /api/mail/batches/{id}/messages`, ordered as the dispatcher will send
   them. Each row shows a waiting ordinal, recipient, subject and seconds-free
   time. **Earlier**/**Later** swap adjacent rows locally; **Save order** posts
   the complete ordered id list. **Edit content** opens a versioned editor for
   the subject and body only. Rich/plain text can be switched, recipient,
   account/alias and send time stay fixed. **Remove** opens an inline confirmation with **Close the gap (recommended)**
   or **Keep the gap**, then deletes the message and its private draft. In-flight
   `sending` rows are not listed.
2. **Spacing.** A select of presets plus the current custom value and an
   **Update spacing** button. The button is disabled when the value has not
   changed. Copy explains that the next message keeps its time when still ahead
   and an overdue remainder re-anchors at the current time.
3. **Move the remainder.** The same `DateTimePicker` used by Send later and the
   composer, pre-filled from `nextSendAtUtc` rounded up to the next whole minute
   (or the “Later today” preset when that instant is missing, past or too far;
   “Tomorrow morning” when later today is inside the one-minute lead). A live
   seconds-free preview names the selected zone. **Move remaining** posts only
   `timeZone`, `localDate` and `localTime`.
4. **Send next now.** Explains that delivery still belongs to the dispatcher and
   may take up to a minute, and that the rest stay at least one spacing behind.
   The button is disabled when no row is waiting.

Spacing, shift and send-next close the dialog on success. Reorder and remove
keep it open, refresh both the list and the waiting-message list, and report the
change in a toast so the owner can continue editing. Every success performs a
real request and refreshes through `GET /api/mail/batches`. `422` shows the
section-specific safe copy; `429` and `503` show their own retry copy; `401`
asks for a reload; `404`/`409` close the dialog, refresh and report that the
batch changed state. The dialog never renders a clock second.

The page includes a route-level skeleton, a client refresh skeleton, the empty
state **No batches yet** with a link to the inbox, and an error state with
**Try again**. Native buttons, links, `<dialog>` focus trapping and the
progressbar's accessible value keep the screen keyboard- and screen-reader
usable.

### Duration

A batch's nominal duration is:

```
(totalCount - 1) × intervalSeconds
```

The UI never renders that duration in seconds. It shows only the first and last
clock times at minute precision, so the 30-message / 20-second example ends at
8:09 PM even though the final stored instant is 8:09:40 PM. Re-pacing after a
late or resumed send can move the real finish later without changing the
displayed spacing rate. The card keeps the historical batch start, total and
interval, and separately reports the queue's real next instant, so a shifted or
re-spaced remainder is not misrepresented by the original start.

## Caps

Defaults are safe for a single-owner installation and are enforced before the
transaction inserts anything. They are not a substitute for the existing
per-account daily send cap and minimum interval, which still apply at dispatch.

| Limit                    | Default | Source                                     |
| ------------------------ | ------- | ------------------------------------------ |
| Recipients per batch     | 500     | owner `max_batch_size`, capped by env      |
| `MAX_BATCH_SIZE`         | 500     | environment                                |
| Active batches           | 10      | code (`scheduled`/`running`/`paused`)      |
| Pending scheduled emails | 2,000   | `MAX_PENDING_SCHEDULED_EMAILS` environment |
| Spacing between messages | 5–3600s | request validation                         |
| Creation body            | 512 KB  | route                                      |
| Creation rate            | 10/min  | route, per owner                           |
| Batch action rate        | 30/min  | route, per owner (all actions share a key) |
| Overdue hold threshold   | 6 h     | `SCHEDULED_OVERDUE_HOLD_HOURS` (1–720)     |
| Step-up threshold        | 50      | `BATCH_STEP_UP_THRESHOLD` (1–500)          |

The owner's `maxBatchSize` is authoritative when lower than the environment
cap. Pending means rows in `scheduled` or `sending` state across every account.
A batch that has no scheduled or claimed rows moves to `completed` after its
last successful send or after its last waiting message is removed, so the active
cap does not count finished work forever.

## Creation confirmation and daily quota

**Send as batch** is a two-step flow. The form collects the recipients, start
time and spacing; **Review batch** opens a read-only confirmation that lists the
message count, sending account, start, end, spacing and that UTC day's quota
usage (`sent of cap used today (UTC)`), all at minute precision. Only the
confirmation creates the batch.

The quota is per account and per UTC day, using the same `account_send_quota`
row as every other send path. When the batch starts on a later UTC day it draws
on that day's fresh cap, so today's count does not apply.

**Daily-cap continuation.** When the batch does not fit in the start day's
remaining quota, the confirmation warns and requires an explicit **Continue the
remainder on the next UTC day** acknowledgement. The server re-checks with fresh
data: an unacknowledged overflow is rejected as `daily-cap-confirmation` (422),
and an acknowledged one records `dailyOverflowAcknowledged: true` on the
creation audit entry. At dispatch, an exhausted cap is not a provider
rate-limit: the dispatcher moves the row and the whole waiting remainder to the
next UTC day (keeping the stored spacing) and reports `deferred`, instead of
counting a failure or pausing the batch. `rate-limited` is treated as a
provider throttle — and can still auto-pause — only when the account is not
over its daily cap. A provider 429 that lands on the day's last slot is
indistinguishable from cap exhaustion there and is deferred; the batch pauses if
the throttle persists past the next day's first attempt. If the quota read
fails, the failure is conservatively treated as a provider throttle.

**Step-up for large batches.** A batch above `BATCH_STEP_UP_THRESHOLD` (default
50, bounded by the owner's batch cap and the absolute 500) needs a fresh owner
step-up. The check runs inside the creation transaction, before any insert, and
compares the effective (deduplicated, owner-excluded) recipient count. Without a
fresh proof the server returns `step-up-required` (403) and creates nothing; the
composer shows the password-plus-second-factor form and retries automatically
with the same idempotency key. A verified creation records `stepUpVerified:
true` on the audit entry. Both the overflow acknowledgement and the step-up are
metadata only — no address, subject or body ever appears in the audit entry.

## Variables

`{{email}}` and `{{name}}` are replaced in the subject, HTML body and text body.
Matching is exact and case-sensitive; unknown variables remain literal. A
missing `name` becomes an empty string.

- **Subject:** receives the plain value. If any substituted value — or the
  template itself — contains a header control character (`U+0000`–`U+001F` or
  `U+007F`), the whole request is rejected as `invalid`. A recipient cannot
  inject `Bcc:` or a folded header.
- **HTML:** values are replaced with the existing `escapeHtml` helper, so
  `&`, `<`, `>` and quotes become entities. The source draft's markup is left
  otherwise unchanged.
- **Text:** values are plain text. A newline in a name is content, not a
  header.
- **To display name:** for the generated draft's `To` header, control
  characters and `<`/`>` are removed and the name is capped. This does not
  change the value used in variables.

The rendered subject is trimmed and capped at the existing 900-character draft
subject limit. HTML and text are not additionally truncated in this slice; the
composer's normal draft limits apply to the source draft.

## Timing model

The server computes every instant from the resolved start:

```
send_at_utc(position)     = start_at_utc + position × intervalSeconds
local_send_time(position) = start_local_time + position × intervalSeconds
```

`position` is 0-based and follows recipient request order after filtering and
deduplication. UTC instants define real elapsed spacing, so a batch that crosses
a DST change keeps exact spacing. `local_send_time` is stored as the same naive
wall-clock timeline for display/history; it is not re-derived from the instant.

Worked example: **30 emails, start 8:00 PM, 20-second spacing**

| Position | send_at_utc (PKT) | Naive local time |
| -------- | ----------------- | ---------------- |
| 0        | 20:00:00          | 20:00:00         |
| 1        | 20:00:20          | 20:00:20         |
| 2        | 20:00:40          | 20:00:40         |
| 3        | 20:01:00          | 20:01:00         |
| …        | …                 | …                |
| 29       | 20:09:40          | 20:09:40         |

The 30th message is at 8:09:40 PM; a 31st would be at 8:10:00 PM. A UI must
never display seconds. The composer batch summary therefore uses only the
shared hours/minutes formatter and renders the 30-message example as
**8:00 PM to 8:09 PM, 3 per minute**.

### DST policy

Creation reuses the documented `zonedTimeToUtc` policy:

- a normal wall time resolves to its single instant;
- a fall-back overlap resolves to the **earlier** occurrence;
- a spring-forward gap resolves **forward** to the first valid instant.

Only the start wall time is interpreted in the zone. Positions after it always
advance by real seconds. Tests cover gap and overlap dates in five zones
(`America/New_York`, `Europe/London`, `Australia/Sydney`, `Pacific/Auckland`
and `Australia/Lord_Howe`) and assert exact UTC spacing.

## Idempotency and transaction

The batch key selects one batch. The first request inserts the batch and then,
inside the same transaction, creates one `new` draft and one `scheduled` row per
recipient. A repeated request returns the original batch and its summary without
reading the draft or inserting anything. If two transactions race, the unique
batch key decides: the loser reads and returns the winner's batch instead of
fanning out again.

Every generated draft:

- has kind `new`, no Cc/Bcc, `To` containing only that recipient, the source
  draft's `fromAliasId`, the rendered subject/body and no attachments;
- has its own draft id and version (1 at creation);
- is paired with one `scheduled` row carrying the batch id, position, IANA
  zone, UTC instant and naive local time.

The send pipeline stores receipts and claims keyed by UUID, so each queue row
gets its own random UUID idempotency key. Batch-level idempotency is the batch
key; row-level keys only need to be unique.

If any recipient rendering, draft creation or queue insert fails, the
transaction rolls back the batch row and every earlier recipient. There is no
partial fan-out.

## Re-pacing guarantee

`repaceBatchRemainder(batchId, sentPosition, now, intervalSeconds)` updates only
rows that are still `scheduled` and whose position is greater than
`sentPosition`:

```
target(position) = now + (position - sentPosition) × intervalSeconds
new_send_at      = max(existing_send_at, target)
```

The operation is monotonic: it never moves a row earlier. Sent, cancelled,
failed and currently `sending` rows are untouched. The naive local time advances
by the same elapsed delta as the UTC instant.

After a successful send of a row with a `batch_id`, `runScheduledSendTick` looks
up the batch row and applies this operation with the batch interval. If the
batch row is missing, it skips re-pacing; the message that already left is not
affected. A database error during re-pacing is logged as
`mail.schedule.batch_repace_failed` and does not turn the already-marked sent
message into a failed delivery: the durable send receipt wins, and the next tick
resumes from the stored times. Consequently:

- a tick that wakes up late sends the first overdue row, then moves every
  remaining row to at least one interval after the actual send instant;
- the same tick cannot immediately claim the next row, because it is now in the
  future;
- a batch never sends two messages closer than the configured interval even
  when a cron tick is late. The price is that later rows may be later than the
  ideal `start + position × interval` schedule.

Example: a 20-second batch is due at 20:00:00 but the dispatcher runs at
20:01:00. Position 0 sends then; position 1 moves to 20:01:20, position 2 to
20:01:40, and so on. Nothing bursts. If the next tick also runs late, the
operation repeats from that actual send time.

### Overdue hold

Before counting or claiming due rows, the tick holds every `scheduled` row older
than `SCHEDULED_OVERDUE_HOLD_HOURS` (1–720, default 6) by setting `held_at`.
Held rows stay `scheduled` for history and counts but the count and claim queries
require `held_at IS NULL`, so they never send automatically. Rows in a paused or
cancelled batch are skipped; their batch state already controls them.

The hold pass is bounded by the maintenance limit, so the due count and claim
queries also enforce the same threshold directly (`send_at_utc > holdBefore`).
A backlog larger than one hold pass or a failed hold write therefore cannot
leak an old row into the send phase. Rows in retry backoff are held too when
they cross the threshold; the owner confirmation is the deliberate recovery
path.

A row is released only by an explicit owner action: **Send now** (sets it due now), **Reschedule**
(clears the hold and applies the new wall clock) or **Cancel**. The `/scheduled`
list exposes `heldAt` and renders a **Needs confirmation** badge with those
instructions; local send-now and reschedule updates clear the badge immediately.
The tick summary and cron response include the number of rows newly held.

The existing per-account daily cap and `SEND_MIN_INTERVAL_SECONDS` reservation
still run inside `sendDraft`, so re-pacing is defence in depth rather than the
only pacing control.

### Paused and cancelled batches

`countDueScheduledEmails` and `claimDueScheduledEmails` add a null-safe
`NOT EXISTS` against `schedule_batches`: a row whose batch is `paused` or
`cancelled` is never counted or claimed. Standalone scheduled rows (no batch)
are unaffected, and the owner-wide emergency stop remains a separate global
check before any maintenance or claim.

Pause does not rewrite `send_at_utc`, `next_attempt_at` or the attempt count.
Resume flips the batch back to `scheduled`, clears the automatic-pause reason and
failure streak, and re-times the waiting remainder from the resume instant at the
stored spacing, so the next dispatcher tick sees one due head and the rest one
interval apart. A row already `sending` when pause/cancel commits may still
finish; it is the single in-flight message outside the batch-state guard.

### Automatic pause

The dispatcher stops a batch that is failing instead of letting the remainder
burn through the account:

- three consecutive failed attempts pause the batch as `repeated-failures`;
- one `rate-limited` provider response pauses it as `provider-rate-limit`;
- an authentication or account-configuration error (`provider-auth`,
  `account-needs-reauth`, `smtp-credentials-missing` or `smtp-not-configured`)
  pauses it as `account-needs-reauth` and pauses every other active batch for
  the same account in the same transaction.

The counter is incremented atomically, so overlapping dispatchers cannot both
miss the threshold, and a successful send resets it to zero. Only an actual
pause transition is reported and audited; a batch that drained before the
failure was classified stays `completed` instead. Account-wide pauses take an
advisory lock on the account so overlapping dispatchers cannot deadlock, and
each paused batch gets its own audit entry. A resume is a fresh owner intent and
resets both the streak and the reason, so the batch does not immediately pause
again. The management page explains an automatic pause from the fixed
`pause_reason`; there is no in-app notification or Outbox entry yet.

## Audit trail

Every real batch insert appends one best-effort entry after the transaction
commits. A replay or concurrent loser returns the original batch and does not
write a second entry.

| Action                             | Target type      | Target id | Metadata                                |
| ---------------------------------- | ---------------- | --------- | --------------------------------------- |
| `mail.schedule.batch_create`       | `schedule_batch` | batch id  | `{ total, intervalSeconds, timeZone }`  |
| `mail.schedule.batch_pause`        | `schedule_batch` | batch id  | `{ total, remaining }`                  |
| `mail.schedule.batch_resume`       | `schedule_batch` | batch id  | `{ total, remaining }`                  |
| `mail.schedule.batch_cancel`       | `schedule_batch` | batch id  | `{ total, cancelled, remaining }`       |
| `mail.schedule.batch_spacing`      | `schedule_batch` | batch id  | `{ total, remaining, intervalSeconds }` |
| `mail.schedule.batch_shift`        | `schedule_batch` | batch id  | `{ total, remaining, timeZone }`        |
| `mail.schedule.batch_send_next`    | `schedule_batch` | batch id  | `{ total, remaining }`                  |
| `mail.schedule.batch_reorder`      | `schedule_batch` | batch id  | `{ total, remaining, moved }`           |
| `mail.schedule.batch_remove`       | `schedule_batch` | batch id  | `{ total, remaining, removed, gap }`    |
| `mail.schedule.batch_message_edit` | `schedule_batch` | batch id  | `{ total, remaining, edited }`          |
| `mail.schedule.batch_auto_pause`   | `schedule_batch` | batch id  | `{ total, remaining, pauseReason }`     |

The actor is the authenticated owner id threaded from the route, or the fixed
`dispatcher` actor for an automatic pause. Metadata contains no addresses,
subjects, bodies, draft ids or provider text. Actions are audited only after a
real transition; a conflict, not-found or no-op writes nothing. A failed audit
write logs `mail.schedule.batch_audit_failed` and never fails the request or
rolls back the committed state change.

## Batch state machine

Creation inserts `state = 'scheduled'`. `running` is accepted by every active
guard and by the list/UI, but the dispatcher does not currently write it; the
`paused` and `cancelled` states are the management states this slice uses.

```
scheduled ──pause──> paused ──resume──> scheduled
    │                   │
    └────cancel─────────┴────cancel────> cancelled

scheduled/running ──last sent row drains──> completed
```

| State       | Meaning                                                      |
| ----------- | ------------------------------------------------------------ |
| `scheduled` | Waiting for the dispatcher; pause or cancel may move it.     |
| `running`   | Reserved active state accepted by pause/cancel and the list. |
| `paused`    | Not claimed; resume re-times it and returns to `scheduled`.  |
| `completed` | Every scheduled/claimed row finished; read-only.             |
| `cancelled` | Remaining scheduled rows cancelled; read-only.               |

Completion is checked whenever a batch may have drained: after a successful
send, after an individual `/scheduled` cancel whose row belongs to a batch,
after the last waiting message is removed from a batch, and after a batch row is
dead-lettered (definitive failure, missing draft or an exhausted retry budget). The check locks the batch row and moves an active
batch with no `scheduled`/`sending` rows left to `completed`. Failed and
cancelled rows do not keep a drained batch active. A transient retry with rows
still scheduled leaves the batch active. A paused batch whose last in-flight
message finishes also completes. A cancelled batch is never auto-completed; its
one possible in-flight row is allowed to finish without changing the batch
state.

The individual-cancel and dead-letter completion calls are best-effort. A
failure logs `mail.schedule.batch_complete_failed` with the batch id and never
changes the cancel or send outcome. This prevents a drained batch from consuming
one of the ten active-batch slots forever.

## Deferred

- **Per-message editing scope.** The owner can change the subject/body of a
  waiting message and reorder/remove waiting rows. There is no drag-reorder (the
  accessible Earlier/Later buttons are the reorder control) or per-message
  reschedule outside the batch. Sent and claimed messages remain immutable.
- **Calendar grouping.** A batch still appears as individual rows in
  `/scheduled`; there is no one-block-per-batch calendar entry or timeline.
- **Attachments.** Attachments on the source draft are not copied. Generated
  drafts start without attachments, and the composer blocks batch creation
  while the template still has files.
- **Notifications and the Outbox for an automatic pause.** The dispatcher
  pauses the batch, records a fixed `pause_reason` and writes an audit entry,
  but there is no in-app notification, browser push or Outbox entry yet.
- **Copying the source draft's recipients.** The request recipient list is the
  only recipient source; the source draft is a content template.
- **Batch retention and history export.** Cancelled/completed batches and their
  cancelled queue rows remain in the database. There is no prune, archive or
  audit-viewer screen for them yet.

## Tests

`tests/unit/batch-schedule.test.ts` runs against PGlite:

- the 30-email / 20-second example yields positions 0–29 and the exact
  20:09:40 last instant;
- every recipient gets a private draft with one To address, no Cc/Bcc, no
  attachments, the source alias and the rendered content;
- case-insensitive deduplication and owner profile/account/alias exclusion;
- subject/HTML/text variable rendering, unknown-variable literals and
  header-injection rejection;
- stale draft version, empty filtered list, disconnected account and
  invalid-recipient rejection;
- a forced mid-transaction draft failure rolls back the batch and every draft
  already created;
- owner `maxBatchSize`, the tenth active batch, the pending queue cap, and two
  concurrent creations at the active boundary producing exactly one success;
- the owner-row lock and the advisory-lock fallback when the profile is missing;
- idempotent replay, including changed inputs with the same key;
- one audit entry per real creation, none for a replay, the exact metadata,
  and a failing audit writer not failing the request;
- DST gap and overlap dates in five zones with exact UTC spacing;
- re-pacing only the scheduled remainder, never moving earlier, preserving
  spacing and leaving sent/cancelled rows alone;
- dispatcher integration: a late tick sends one message, shifts the remainder,
  the next tick cannot burst, the batch completes when drained, and a failing
  re-pacing write is logged without marking the sent row failed;
- step-up and daily-quota confirmation: a 51-recipient batch without a fresh
  step-up is refused with `step-up-required` and creates nothing, the same batch
  with a fresh step-up is created and audited with `stepUpVerified: true`, a
  50-recipient batch needs no step-up, an unacknowledged overflow is refused with
  `daily-cap-confirmation` while an acknowledged one is created and audited with
  `dailyOverflowAcknowledged: true`, and a batch that starts on a later UTC day
  draws on that day's fresh cap.

`tests/unit/scheduled-send.test.ts` covers the overdue hold: a row older than
the threshold is marked `held_at`, excluded from claims, exposed by the scheduled
list, and released by send-now or reschedule; an ordinary overdue row within the
threshold still sends.

`tests/unit/batch-route.test.ts` covers owner auth, same-origin, actor
threading, strict body shape, the 512 KB bound (including a maximal
500-recipient request that fits), hardening headers, stable error mapping
(including `send-paused`, `step-up-required` and `daily-cap-confirmation`), the
per-owner creation rate limit, fail-closed limiter behaviour and the absence of
addresses/content in failures.

`tests/unit/send-quota.test.ts` covers the dispatcher daily-cap deferral: with
the day's cap exhausted the second due row moves to the next UTC day with its
attempt reversed, no error and no retry timestamp, the tick reports `deferred`
and never `retried`, and the provider is called only for the message that fit.
An ordinary pacing `rate-limited` inside the cap still retries with backoff.

`tests/unit/batch-management.test.ts` runs against PGlite:

- listing derives sent/failed/cancelled/remaining counts, returns newest first,
  caps at 100 and never includes recipient, subject or draft data;
- pause moves only `scheduled`/`running`, resume moves only `paused`, and
  repeated/terminal/missing actions map to stable conflict/not-found;
- cancel moves only still-`scheduled` rows, deletes exactly those private
  drafts, leaves sent/failed rows and their drafts untouched, supports a paused
  batch, and leaves a concurrently claimed `sending` row to finish;
- individually cancelling every row completes the batch, every row
  dead-lettering completes it, and one failed row beside a still-scheduled row
  leaves the batch active;
- the dispatcher counts/claims zero rows while a batch is paused; resume
  re-times the remainder from the resume instant, so only the head is due and
  the next row stays one interval later;
- pause/resume/cancel audit entries carry only counts and an audit failure does
  not undo a committed transition;
- three consecutive failed attempts pause the batch and leave the rest
  scheduled, a success resets the streak, the first provider rate-limit pauses
  immediately, an authentication error pauses every active batch for the
  account, and a resume clears the reason and streak before a later success;
- an exhausted daily cap defers the head and re-anchors the whole remainder to
  the next UTC day at the stored spacing, leaves the batch scheduled with a zero
  failure streak and no pause reason, and only processes one row per tick.

`tests/unit/batch-actions-route.test.ts` covers the list and three state-action
routes: owner auth, same-origin, UUID validation, actor threading, safe success
counts, the shared action rate limit, 404/409 mapping, hardening headers, and
the absence of content in errors. It also proves the state actions do not
depend on a request body.

`tests/unit/batch-remainder.test.ts` runs against PGlite:

- a spacing change keeps a future head, recomputes every remaining row at the
  exact new interval, updates the batch row, clears stale backoff, preserves
  attempt history and leaves sent rows untouched;
- an overdue spacing change re-anchors at `now` and never writes a past instant;
- invalid spacing, terminal batches, missing batches and empty remainders map to
  stable 422/409/404 without touching the stored interval;
- concurrent spacing changes serialize and leave one internally consistent
  schedule;
- shifts move every scheduled row to the resolved wall clock, store the newly
  chosen zone, keep exact UTC spacing across a DST spring-forward and never move
  sent rows;
- past, too-distant, malformed and unknown-zone shifts are rejected without
  moving rows;
- send-next moves only the earliest waiting row, the dispatcher sends it once,
  re-pacing never pulls the rest earlier, a claimed head is skipped, an empty
  remainder conflicts and a paused batch is not claimed before resume;
- the list reports `nextSendAtUtc` from the earliest waiting row rather than the
  original start;
- the waiting-message list excludes claimed rows, returns the identifying
  recipient/subject only and never a body, Cc/Bcc or draft id;
- reordering the complete set re-writes positions and times, while partial,
  duplicated, unknown, stale and terminal requests are stable conflicts that
  move nothing; malformed bodies are 422;
- remove with `close` re-times the remaining rows and deletes the private draft,
  `keep` leaves every remaining instant untouched, and removing the last row
  completes the batch; claimed, alien and malformed removals are rejected;
- resume moves the waiting remainder to the resume instant at the stored
  spacing, preserves positions and leaves a sent row immutable;
- spacing, shift, send-next, reorder, remove and content-edit audit entries carry
  only counts, interval/zone/order counts, the gap choice or `{ edited: 1 }`, and
  an audit failure does not undo a committed change;
- per-message content editing changes the private draft and queue version
  atomically, leaves recipient/schedule/idempotency unchanged, and rejects stale
  versions, unsafe subjects, claimed/terminal rows and oversized bodies;

`tests/unit/batch-remainder-route.test.ts` covers the three remainder routes:
same-origin, owner auth, malformed ids, bounded JSON, strict spacing and
wall-clock bodies, semantic zone/date failures mapped to 422, missing/conflict
mapping, actor threading, the shared per-owner rate limit, fail-closed 503,
hardening headers and the absence of request content in responses.

`tests/unit/batch-messages-route.test.ts` covers the waiting-message read and
the reorder/remove routes: owner auth for the read, no action-limit slot for the
read, strict UUID/ordered-list/gap bodies, bounded JSON, actor threading, the
shared per-owner action limit, fail-closed 503, 400/404/409/422 mapping,
hardening headers and the absence of addresses or ids in errors.

`tests/unit/batch-message-content-route.test.ts` covers the per-message editor
load and save routes: owner auth, same-origin, strict versioned body, body bound,
actor threading, shared action rate limit, fail-closed 503, stale conflict
mapping, hardening headers and no content echoed on errors.

`tests/unit/batch-ui.test.ts` covers the composer-side pure helpers:
comma/semicolon/newline recipient parsing with names, invalid fragments,
case-insensitive dedupe counts, owner-default spacing and the custom-value
fallback, the exact 30-message last-time math, seconds-free time and rate
formatting, wall-clock request parts, the shift picker's next-message rounding
and fallback, non-mutating earlier/later message moves including boundary
no-ops, count/spacing/bounds validation, the attachment gate, the idempotency
keep/release state, the daily-quota check (remaining, overflow count, fresh-cap
on a later day, and the seconds-free overflow copy) and every safe error mapping
(including `rate-limited`, `unavailable`, `step-up-required` and
`daily-cap-confirmation`).

`tests/app-visual/app.spec.ts` creates a batch end to end after saving a
subject/body draft: it attaches a file, opens **Send as batch**, verifies the
attachment warning and disabled Review action, removes the file, reopens the
dialog and confirms the action is enabled. It then pastes a list containing a
duplicate and an invalid fragment, checks the live preview and seconds-free
summary, chooses a preset and 1-minute spacing, opens **Confirm batch**, checks
the sending account, daily-quota row and seconds-free spacing, confirms, sees the
success toast and verifies the source draft disappeared from Drafts. It queries
the app database for the `schedule_batches` row and its two `scheduled_emails`
rows, asserting count, spacing, positions, private one-recipient drafts, empty
Cc/Bcc and the deleted template.

The suite then opens `/scheduled/batches`, asserts the progress card and
seconds-free summary, pauses and resumes the batch, and exercises the remainder
controls end to end: it changes the spacing to two minutes and checks the stored
interval and row gap, clicks **Move remaining** on the prefilled next minute,
clicks **Send next now** and checks the head is due, edits Ada's subject and
checks both the private draft and queue version, swaps the two waiting recipients
with the accessible **Earlier** button and verifies the new database order,
removes one message with **Close the gap** and verifies its private draft is
deleted while the other remains, then confirms **Cancel remaining** for the last
message. It verifies the cancelled state in the UI and database, both rows
are `cancelled`, both private drafts are gone, and Drafts contains no batch
copy. No provider is called.

`tests/unit/migrations.test.ts` covers the unique batch key, the new indexes and
the existing interval/position constraints.

## Operations

Apply migrations through `0033` before enabling batch creation. The pending cap
comes from `MAX_PENDING_SCHEDULED_EMAILS` (default 2,000) and the per-batch cap
from the owner profile (default 500) bounded by `MAX_BATCH_SIZE`. The step-up
threshold comes from `BATCH_STEP_UP_THRESHOLD` (default 50, range 1–500) and is
further bounded by the owner's batch cap. Batch creation serializes on the
singleton owner row; this is one short row-lock wait per creation, not a
table-wide lock. See `docs/ops/scheduler.md` for the dispatcher setup.

The dispatcher's cron response now includes `deferred`: rows moved to the next
UTC day because the account's daily cap was reached. A rising `deferred` count
at the same moment every day is expected; a `deferred` count that never clears
suggests the owner's `defaultDailySendCap` is too low for the configured
batches. Deferral never pauses a batch and never increments its failure streak.
