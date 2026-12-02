# Phase 8 — Scheduled-send dispatcher foundation

Status: the queue consumer is implemented. A row already in `scheduled_emails`
can be claimed, sent through the existing idempotent `sendDraft` pipeline, and
marked sent, retried or dead-lettered. This slice deliberately contains **no
composer UI, no schedule route and no scheduled list**; tests enqueue directly.
Those surfaces are the next slice.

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
- Unit coverage against PGlite, including concurrent claims and a reclaimed
  lease replay.

Not implemented: the "Send later" split button, `/scheduled`, edit/reschedule/
cancel/send-now actions, drip batches, per-account quotas and pacing, time-zone
selection UI, notifications and an outbox entry. See **Deferred**.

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

### Future creation API (not built here)

The composer slice will expose something equivalent to:

```http
POST /api/mail/scheduled
{ "draftId": "<uuid>", "draftVersion": 4, "sendAtUtc": "...", "timeZone": "Europe/London", "localSendTime": "2026-11-17T09:00:00", "idempotencyKey": "<uuid>" }
```

The route must resolve the account from the draft (not from the client), verify
ownership, reject a past instant, validate the IANA zone with
`src/lib/datetime/timezone.ts`, and pass the version the owner confirmed. No
current caller may create rows from a request body.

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
```

- `scheduled`: due when `send_at_utc <= now` **and**
  (`next_attempt_at IS NULL OR next_attempt_at <= now`).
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
being discarded.

`markScheduledEmailFailed` waits `60 * 2^(attempts-1)` seconds, capped at one
hour, and dead-letters at `attempts >= 5`. This slice uses the existing
deterministic backoff; jitter and account-level pause semantics are deferred.

`account-needs-reauth` is currently a definitive dead letter, as specified for
this slice. Phase 8's broader requirement to pause an account's rows instead of
failing them is deferred until the scheduled list and account controls exist.

## Tick algorithm and budget

`runScheduledSendTick({ now?, limit?, maxDurationMs?, leaseSeconds?,
maxAttempts?, reclaimLimit?, db?, sendOptions?, sendDraftImpl?, clock? })`:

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
  "considered": 3,
  "attempted": 3,
  "sent": 2,
  "retried": 1,
  "failed": 0,
  "skipped": 0,
  "durationMs": 1840
}
```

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

Apply migrations through `0028` before enabling the endpoint. Configure the
scheduler as described in `docs/ops/scheduler.md`. A missing or wrong
`CRON_SECRET` yields `401`; growing `retried` with stable codes usually means
provider throttling or an unreachable provider; growing `failed` identifies rows
that need the owner to inspect the draft or account.

## Verified by tests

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

`tests/unit/repositories.test.ts` covers the new enqueue fields and the
backoff-aware claim, and `tests/unit/migrations.test.ts` asserts the partial due
index still exists.

## Deferred

- **Composer "Send later" UI and creation route.** Presets, custom picker, zone
  selector, DST gap/fold preview and blocking past times.
- **Scheduled list (`/scheduled`).** Skeletons, countdown, grouping, calendar
  strip and per-row actions: edit, reschedule, send now, cancel, duplicate.
- **Drip scheduling and batches.** Batch pacing, reorder, pause/resume/cancel,
  overdue re-pacing and the 30-email worked example.
- **Per-account quotas and pacing.** `account_send_quota` exists but is not read
  or updated by this dispatcher.
- **Time-zone UI and settings.** The queue stores the zone and local wall time;
  no owner-facing zone picker or browser-zone mismatch prompt exists yet.
- **Backoff jitter and account pause semantics.** `account-needs-reauth`
  dead-letters today instead of pausing the account's other rows.
- **Notifications and the Outbox entry.** Failed rows are visible only by
  querying the queue; no toast, email notification or retry/edit surface exists.
- **Monitoring of dispatch lag.** The tick returns `durationMs`; there is no
  status page, lag metric or alerting yet.
- **Retention and cleanup.** Sent/cancelled rows and receipts accumulate.
- **Provider-side idempotency and Sent reconciliation.** Unchanged from Phase 7.
