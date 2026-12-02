# Mail sync scheduler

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
- The secret only triggers syncs that are already due. It cannot create, alter
  or accelerate mail.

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

## Other schedulers

Any HTTPS client works, for example:

```sh
curl -fsS -X POST https://mail.example.com/api/cron/sync \
  -H "Authorization: Bearer $CRON_SECRET"
```

Supabase `pg_cron` + `pg_net` or Upstash QStash can call the same endpoint. Keep
the secret in the scheduler's secret store, not in SQL or source control.

## Monitoring

- A 401 means the bearer token is missing or wrong; check the scheduler secret.
- Growing `failed` with a healthy `considered` usually means expired app
  passwords or provider throttling. The account shows `needs_reauth` or `error`
  in Settings → Mail accounts.
- `skipped > 0` means the 45-second budget or the five-account limit was reached.
  Increase the trigger frequency rather than raising the tick limits without
  checking the deployment's function timeout.
- Apply migrations `0019` through `0027` before enabling the scheduler.

## Deferred

Provider lifecycle events (`subscriptionRemoved`, `missed`) and a visible
"real-time updates active" state on the accounts page are deferred. Gmail
Pub/Sub and Microsoft Graph renewal share this endpoint and the same secret
policy (`docs/phase-6-push.md`).
