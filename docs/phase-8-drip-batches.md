# Phase 8 — Drip batches (creation and re-pacing)

Status: backend slice only. One saved draft and an ordered recipient list can
create an idempotent drip batch with a private draft and one queue row per
recipient, and the dispatcher re-paces the unsent remainder after a late send so
an overdue batch never bursts. The composer creation flow, batch management
(pause/resume/cancel/reorder/remove), calendar grouping, batch attachments and
any seconds-free batch UI are deferred.

## Scope

Implemented:

- Migration `0031_drip_batches.sql`: `schedule_batches.idempotency_key` and an
  active-state index.
- `POST /api/mail/batches` with same-origin, owner authentication, a strict
  JSON body of at most 128 KB and the same hardening headers as the other mail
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

Not implemented: any creation UI, editing or removing one batch message,
pause/resume/cancel, spacing changes, batch listing/progress, calendar
grouping, notifications, provider-side rate-limit feedback beyond the existing
quota path, and copying attachments from the source draft. See **Deferred**.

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
| `unauthorized`        | 401  | No owner session                                               |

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
| Creation body            | 128 KB  | route                                      |

The owner's `maxBatchSize` is authoritative when lower than the environment
cap. Pending means rows in `scheduled` or `sending` state across every account.
A batch that has no scheduled or claimed rows moves to `completed` after its
last successful send, so the active cap does not count finished work forever.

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
never display seconds. That display rule is deferred with the batch UI.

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

The existing per-account daily cap and `SEND_MIN_INTERVAL_SECONDS` reservation
still run inside `sendDraft`, so re-pacing is defence in depth rather than the
only pacing control.

## Audit trail

Every real batch insert appends one best-effort entry after the transaction
commits. A replay or concurrent loser returns the original batch and does not
write a second entry.

| Action                       | Target type      | Target id | Metadata                               |
| ---------------------------- | ---------------- | --------- | -------------------------------------- |
| `mail.schedule.batch_create` | `schedule_batch` | batch id  | `{ total, intervalSeconds, timeZone }` |

The actor is the authenticated owner id threaded from the route. Metadata
contains no addresses, subjects, bodies, draft ids or provider text. A failed
audit write logs `mail.schedule.batch_audit_failed` and never fails the request
or rolls back the committed batch.

## Batch state

Creation inserts `state = 'scheduled'`. This slice does not implement
pause/resume/cancel management. After a successful send, if the batch has no
`scheduled` or `sending` rows left, the dispatcher locks the batch row and moves
it to `completed`. Failed and cancelled rows do not keep a drained batch active.

## Deferred

- **Composer creation UI and preview.** No screen calls this route yet.
- **Batch management.** Pause, resume, cancel remaining, change spacing, shift
  the remainder, send next now, edit/remove one message, reorder and progress
  counts. Sent messages stay immutable.
- **Batch listing and calendar grouping.** No `/scheduled/batches` page or
  one-block-per-batch calendar entry.
- **Seconds-free display rule.** The stored instants already keep full
  precision; the future UI must use the shared hours/minutes formatters only.
- **Attachments.** Attachments on the source draft are not copied. Generated
  drafts start without attachments.
- **Notifications, provider Retry-After handling and auto-pause after repeated
  failures inside a batch.** These reuse the existing dispatcher failure rules
  only.
- **Step-up for large batches and batch rate limiting.** Caps are enforced, but
  the confirmation/step-up and dedicated endpoint rate limit are deferred.
- **Copying the source draft's recipients.** The request recipient list is the
  only recipient source; the source draft is a content template.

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
  re-pacing write is logged without marking the sent row failed.

`tests/unit/batch-route.test.ts` covers owner auth, same-origin, actor
threading, strict body shape, the 512 KB bound (including a maximal
500-recipient request that fits), hardening headers, stable error mapping and
the absence of addresses/content in failures.

`tests/unit/migrations.test.ts` covers the unique batch key, the new indexes and
the existing interval/position constraints.

## Operations

Apply migrations through `0031` before enabling batch creation. The pending cap
comes from `MAX_PENDING_SCHEDULED_EMAILS` (default 2,000) and the per-batch cap
from the owner profile (default 500) bounded by `MAX_BATCH_SIZE`. Batch creation
serializes on the singleton owner row; this is one short row-lock wait per
creation, not a table-wide lock. See `docs/ops/scheduler.md` for the dispatcher
setup.
