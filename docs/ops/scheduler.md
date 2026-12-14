# Mail schedulers

Two independent endpoints exist. The sync scheduler runs due mailbox syncs and
push-subscription maintenance; the scheduled-send dispatcher delivers rows that
are already in the send queue. They share the same bearer secret and security
rules but have separate limits, budgets and cron entries so one workload cannot
starve the other.

- Sync and maintenance: `GET|POST /api/cron/sync` (this document's first half).
- Scheduled send: `GET|POST /api/cron/send` (see **Scheduled-send dispatcher**).

## Mail sync scheduler

One endpoint runs due mailbox syncs and push-subscription maintenance:

```
GET  /api/cron/sync
POST /api/cron/sync
Authorization: Bearer <CRON_SECRET>
```

Both methods use the same handler because Vercel Cron sends `GET` while other
schedulers usually send `POST`.

## What a tick does

1. Deletes expired encrypted reader-body cache rows, expired action-undo
   records and expired attachment byte caches in bounded index-backed work.
2. Selects accounts whose configured interval has elapsed, oldest sync first.
3. Skips `needs_reauth` and `disconnected` accounts, accounts with a live sync
   lease, and accounts inside failure backoff.
4. Runs each sync through the normal `syncMailAccount` service, so the database
   lease, friendly errors and 5 → 60 minute backoff apply exactly as they do for
   the **Sync now** button.
5. Processes at most **5 accounts** per tick and stops opening new syncs after
   **45 seconds**, leaving room inside the route's 60-second limit. Remaining due
   accounts are picked up by the next tick.
6. Creates or renews Microsoft Graph push subscriptions and Gmail Pub/Sub
   watches for up to **3 accounts** and **8 seconds**, shared across both
   providers. See `docs/phase-6-push.md`. A maintenance failure is reported as
   `push: null` and never fails the mail sync response.

The response is intentionally small:

```json
{
  "ok": true,
  "considered": 3,
  "attempted": 3,
  "succeeded": 2,
  "failed": 1,
  "skipped": 0,
  "expiredBodies": 0,
  "expiredUndos": 0,
  "expiredAttachments": 0,
  "push": {
    "considered": 1,
    "created": 1,
    "renewed": 0,
    "failed": 0,
    "skipped": 0
  }
}
```

It never includes addresses, provider text or credentials. A failed sync has
already been recorded in `mail_sync_state` and surfaced on the accounts page.

## Security

- `CRON_SECRET` must be at least 32 characters and is compared in constant time.
- Requests carrying a browser `Sec-Fetch-Site` value are rejected even when the
  bearer token is correct, so the endpoint cannot be called from a page.
- No CORS headers are returned and a rejected request has no body.
- The secret only triggers work that is already due. It cannot create, alter,
  reschedule or accelerate mail: send only delivers rows whose `send_at_utc` has
  already arrived.

## Vercel Cron

Add the environment variable `CRON_SECRET` to the deployment first. Then add a
cron entry only if the plan supports the required frequency (Hobby plans are
limited; check the current Vercel documentation before deploying):

```json
{
  "crons": [{ "path": "/api/cron/sync", "schedule": "*/5 * * * *" }]
}
```

Vercel sends the configured `CRON_SECRET` as a bearer token automatically. The
default 5-minute schedule matches the default per-account interval; accounts
with a shorter interval still sync on the next tick rather than every minute.

The send dispatcher wants per-minute granularity. Add a second entry only if the
plan allows it:

```json
{
  "crons": [
    { "path": "/api/cron/sync", "schedule": "*/5 * * * *" },
    { "path": "/api/cron/send", "schedule": "* * * * *" }
  ]
}
```

If the plan cannot run per-minute crons, use the external scheduler below for
`/api/cron/send` and keep Vercel Cron for sync. A minute-level trigger still
leaves rows queued when the function times out; the row lease and idempotency
receipt make the next tick safe.

## Scheduled-send dispatcher

`GET|POST /api/cron/send` runs one bounded send tick:

1. Reclaims at most 100 expired send leases, returning crashed rows to
   `scheduled`.
2. Counts due rows and claims at most **3** one at a time with
   `FOR UPDATE SKIP LOCKED`.
3. Sends each row through the same idempotent `sendDraft` pipeline as an
   interactive send, reusing the row's idempotency key. Every attempt also
   reserves the account's UTC-day quota and pacing slot before contacting the
   provider; `rate-limited` is retried without consuming a second slot. See
   `docs/ops/send-quotas.md`.
4. Marks the row `sent`, or classifies the stable failure code:
   - transient (`rate-limited`, `provider-network`, `provider-timeout`,
     `send-failed`, `send-in-progress`, `send-unknown`) → backoff and retry;
   - definitive (`invalid`, `not-found`, `conflict`, `recipients-required`,
     `account-unavailable`, `account-needs-reauth`, `smtp-not-configured`,
     `smtp-credentials-missing`, `provider-auth`, `provider-rejected`) →
     dead-letter immediately;
   - a row whose draft was deleted → receipt check first, then dead-letter with
     `draft no longer exists`.
5. Stops claiming new rows after **30 seconds**, leaving the rest for the next
   tick.

The response contains counts only; it never includes addresses, subjects,
provider text or credentials:

```json
{
  "ok": true,
  "considered": 3,
  "attempted": 3,
  "sent": 2,
  "retried": 1,
  "deferred": 0,
  "failed": 0,
  "skipped": 0,
  "durationMs": 1840
}
```

`last_error` on a row is a stable code or a fixed message, never provider text.
See `docs/phase-8-scheduled-send.md` for the queue state machine, claim and
reclaim rules, idempotency behaviour and the full failure matrix.

## Other schedulers

Any HTTPS client works, for example:

```sh
curl -fsS -X POST https://mail.example.com/api/cron/sync \
  -H "Authorization: Bearer $CRON_SECRET"
```

And for the send dispatcher:

```sh
curl -fsS -X POST https://mail.example.com/api/cron/send \
  -H "Authorization: Bearer $CRON_SECRET"
```

Supabase `pg_cron` + `pg_net` or Upstash QStash can call the same endpoints. Keep
the secret in the scheduler's secret store, not in SQL or source control.

## Monitoring

- A 401 means the bearer token is missing or wrong; check the scheduler secret.
- Growing `failed` with a healthy `considered` usually means expired app
  passwords or provider throttling. The account shows `needs_reauth` or `error`
  in Settings → Mail accounts.
- `skipped > 0` means the 45-second sync budget or the five-account limit was
  reached. Increase the trigger frequency rather than raising the tick limits
  without checking the deployment's function timeout.
- For `/api/cron/send`, `skipped > 0` means the 30-second send budget or the
  three-row limit was reached; the next tick continues the queue.
- Growing `retried` on `/api/cron/send` with stable codes usually means provider
  throttling or a temporary provider/network failure. Growing `failed` means
  rows were dead-lettered and need owner inspection (missing draft, account
  reconnection, invalid recipient, provider rejection).
- `deferred > 0` means an account reached its per-day send cap and the affected
  rows (and their batch remainder) moved to the next UTC day. It is not a
  failure; a count that appears at the same time daily is the expected quota
  rollover. Raise the owner's `defaultDailySendCap` if batches routinely defer.
- A 500 from either endpoint has no body by design; check the platform logs.
- Apply migrations `0019` through `0033` before enabling either scheduler.

## Deferred

Provider lifecycle events (`subscriptionRemoved`, `missed`) and a visible
"real-time updates active" state on the accounts page are deferred. Gmail
Pub/Sub and Microsoft Graph renewal share this endpoint and the same secret
policy (`docs/phase-6-push.md`).
