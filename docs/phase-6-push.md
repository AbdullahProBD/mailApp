# Phase 6 — Provider push subscriptions

Status: Microsoft Graph change notifications are implemented for connected
Outlook accounts. The scheduled tick creates and renews the subscription, and
the webhook validates Graph's `clientState` before triggering a targeted sync.
Gmail Pub/Sub is still pending.

## Why it exists

Polling keeps mail fresh within the account interval, but a message can arrive
minutes before the next tick. A provider push wakes only the affected account
and lets the normal sync cursor fetch the change. The durable sync lease, error
backoff and reconciliation rules are unchanged.

## Microsoft Graph subscription

`src/server/services/mail-push/push.service.ts`:

- Considers Microsoft accounts with stored OAuth tokens and a status other than
  `needs_reauth` or `disconnected`.
- Creates a delegated subscription for `me/messages` with
  `changeType=created,updated,deleted` and a two-day expiry.
- Generates a 256-bit `clientState` per subscription and stores only its
  HMAC-SHA-256 under `SESSION_PEPPER`.
- Renews subscriptions that expire within 24 hours. A `404` from the renewal
  endpoint recreates the subscription with a fresh secret.
- A `409 Conflict` means a subscription already exists outside MailApp's
  database. The row is marked for a retry after three days, when the old
  subscription has expired, rather than hammering Graph.
- Failures store a friendly message and a 15-minute retry time. Tokens,
  clientState values, raw Graph errors and addresses never reach the table.
- At most three accounts and eight seconds are used per scheduled tick, so push
  maintenance cannot starve mail sync.

`src/server/repositories/mail-push.repository.ts` owns the one-row-per-account
table. Migration `0023_mail_push_subscriptions.sql` enables deny-all RLS, a
unique `(provider, external_id)` index and a due index.

## Webhook

`POST /api/webhooks/microsoft`:

- `GET`/`POST` with a `validationToken` query parameter echoes the token as
  plain text. Nothing is stored or logged.
- Notification bodies are at most 512 KB and 1000 entries.
- The caller's hashed IP is rate-limited to 120 requests per minute. A limiter
  outage returns `503`, so Graph retries instead of the endpoint silently
  accepting unverified work.
- Each notification is looked up by subscription id. It is accepted only when:
  - the subscription belongs to this installation and is `active`;
  - it has not expired;
  - the notification carries a `clientState` whose HMAC matches the stored
    hash in constant time;
  - `changeType` is `created`, `updated` or `deleted`.
- A short 15-second replay counter keyed by subscription, change type and
  resource collapses duplicate deliveries. A repeated notification is
  acknowledged but does not queue another sync.
- Valid notifications schedule `syncMailAccount(accountId, { limit: 100 })`
  with Next's `after()` so Graph receives its `202` promptly. The per-account
  database lease makes overlapping deliveries harmless.

## Security notes

- Subscription ids are lookup keys, not credentials. The clientState proof is
  required for every notification.
- The webhook intentionally bypasses owner session auth; it is authenticated by
  the provider secret instead and cannot read or return mail.
- No CORS headers are returned. Error responses are empty or minimal and never
  include provider text, addresses or tokens.
- The webhook does not trust `resource`, `tenantId` or the resource body. It
  only uses the subscription lookup and the resulting account id.
- A notification can only trigger a sync for an account that already has a
  live subscription row. It cannot connect accounts or change settings.

## Configuration

- `APP_URL` must be an HTTPS origin in production. The notification URL is
  `${APP_URL}/api/webhooks/microsoft`; with a non-HTTPS URL push maintenance is
  skipped.
- `SESSION_PEPPER` is required (it already protects sessions and OAuth state).
- No new environment variable is needed for Microsoft Graph.
- Gmail Pub/Sub will add `GMAIL_PUBSUB_TOPIC` when it is implemented.

## Tests

- Repository upsert, find, failure state and delete.
- Subscription creation request shape, hashed clientState and stored expiry.
- Renewal near expiry without rotating the secret.
- Safe failure, backoff and no retry inside the window.
- Accounts without OAuth tokens are skipped.
- Webhook clientState matching, wrong secret, expired subscription, replay
  suppression, malformed bodies and unknown change types.

Live Microsoft verification still needs a real Microsoft OAuth application and
an HTTPS deployment URL; unit tests use scripted Graph responses.

## Deferred

- Gmail Pub/Sub watch, OIDC JWT verification and `users.stop`.
- Subscription lifecycle events (`subscriptionRemoved`, `missed`) with an
  explicit reconnect path.
- A visible "real-time updates active" state on the account settings page.
