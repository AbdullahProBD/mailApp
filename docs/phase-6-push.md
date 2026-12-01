# Phase 6 — Provider push subscriptions

Status: Microsoft Graph change notifications and Gmail Pub/Sub push are
implemented. The scheduled tick creates and renews both kinds of subscription;
the provider webhooks verify Graph's `clientState` or Google's OIDC token before
triggering a targeted sync.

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

## Gmail Pub/Sub watch

`src/server/services/mail-push/gmail-watch.service.ts`:

- Calls `POST https://gmail.googleapis.com/gmail/v1/users/me/watch` with the
  configured `topicName`. The access token comes from the existing
  `getFreshOAuthAccessToken` helper, so refresh, encryption and the
  `needs_reauth` transition are shared with mail sync.
- Stores the watch in `mail_push_subscriptions` with provider `gmail`, the
  normalized mailbox address as `external_id` (the Pub/Sub lookup key), the
  topic as `resource`, and the expiry from Gmail's response. No Gmail token or
  address is written to a log.
- Gmail keeps one watch per mailbox, so `users.watch` is both create and renew.
  Watches are renewed when they expire within **48 hours** (Gmail caps them at
  seven days), when the configured topic changes, or when the stored address no
  longer matches the account.
- A `404` on a stored watch deletes the stale row and registers once more before
  recording a failure.
- Gmail and Graph accounts share the same per-tick budget: at most **3
  accounts** and **8 seconds**. Push maintenance cannot starve mail sync.
- `users.stop` is called best-effort before an account is deleted or all owner
  data is erased. Token refresh, network and Gmail failures are swallowed so the
  owner action always completes; the local row is removed by cascade.

`src/server/repositories/mail-push.repository.ts` owns the one-row-per-account
table. Migration `0023_mail_push_subscriptions.sql` enables deny-all RLS, a
unique `(provider, external_id)` index and a due index.

## Webhooks

### Microsoft Graph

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

### Gmail Pub/Sub

`POST /api/webhooks/google`:

- Google sends a Pub/Sub push envelope whose `message.data` is base64 JSON with
  `emailAddress` and `historyId`.
- The OIDC bearer token is verified **before the body is read**:
  - RS256 signature against Google's JWKS
    (`https://www.googleapis.com/oauth2/v3/certs`);
  - issuer `https://accounts.google.com` or `accounts.google.com`;
  - audience exactly `${APP_URL}/api/webhooks/google`;
  - `email` equal to `GMAIL_PUBSUB_SERVICE_ACCOUNT` and `email_verified` not
    false.
- Missing configuration fails closed with `503`; configuration is never
  partially applied.
- Bodies are at most 512 KB. The caller's hashed IP is rate-limited to 120
  requests per minute, and a limiter outage returns `503`.
- The mailbox address is only a lookup key. The notification is accepted only
  when a stored `gmail` subscription row exists, is `active`, has not expired,
  and was registered for the configured topic. Unknown or stale mailboxes are
  acknowledged with `202` so Pub/Sub does not retry them forever.
- A 15-second replay guard keyed by the subscription row id and `historyId`
  acknowledges duplicates without queueing another sync.
- A verified notification schedules `syncMailAccount(accountId, { limit: 100 })`
  with `after()`. `emailAddress` and `historyId` never decide account identity
  on their own.

`src/server/services/mail-push/google-webhook.service.ts` owns verification,
envelope parsing and subscription resolution. A local RSA key/JWKS can be
injected in tests, but production always uses Google's JWKS and the same claim
checks.

## Security notes

- Subscription ids and mailbox addresses are lookup keys, not credentials.
  Graph requires the clientState proof; Gmail requires a valid Google OIDC
  token for the exact audience and service account.
- The webhooks intentionally bypass owner session auth; they are authenticated
  by the provider proof instead and cannot read or return mail.
- No CORS headers are returned. Error responses are empty or minimal and never
  include provider text, addresses or tokens.
- The Gmail webhook does not trust `emailAddress` or `historyId`. It uses the
  address only to find a row created by our own `users.watch` call.
- A notification can only trigger a sync for an account that already has a
  live subscription row. It cannot connect accounts or change settings.
- Neither webhook logs tokens, addresses or raw payloads.

## Configuration

- `APP_URL` must be an HTTPS origin in production. The Microsoft notification
  URL is `${APP_URL}/api/webhooks/microsoft`; the Gmail audience is
  `${APP_URL}/api/webhooks/google`.
- `SESSION_PEPPER` is required (it already protects sessions and OAuth state).
- No new environment variable is needed for Microsoft Graph.
- Gmail push needs both values end-to-end; watch registration reads the topic
  and the webhook additionally requires the service account. Setting only one is
  a production configuration error. Leaving both unset keeps a polling-only
  installation working.
  - `GMAIL_PUBSUB_TOPIC`: full resource name,
    `projects/<project>/topics/<topic>`.
  - `GMAIL_PUBSUB_SERVICE_ACCOUNT`: the service account Google uses to sign
    Pub/Sub push deliveries.

### Google Cloud steps

1. Create a Pub/Sub topic, for example `gmail-push`, in the same project as the
   OAuth application.
2. Grant `roles/pubsub.publisher` on the topic to
   `gmail-api-push@system.gserviceaccount.com`. Without this, `users.watch`
   returns `403`.
3. Create a service account for the push subscription, for example
   `gmail-pubsub-push`. It is only the OIDC identity; it does not need a Pub/Sub
   data role. The principal creating the subscription must be allowed to mint
   its OIDC token (for example `roles/iam.serviceAccountUser` on that account).
4. Create a **push** subscription on the topic:
   - endpoint: `${APP_URL}/api/webhooks/google`;
   - authentication: OIDC;
   - service account: the account from step 3;
   - audience: exactly `${APP_URL}/api/webhooks/google`.
5. Set `GMAIL_PUBSUB_TOPIC` to the topic resource name and
   `GMAIL_PUBSUB_SERVICE_ACCOUNT` to the service account email from step 3.
6. The Gmail OAuth consent must include `gmail.readonly` or a broader Gmail
   scope. MailApp already requests `gmail.modify`, which is sufficient.

## Tests

- Repository upsert, find, failure state and delete.
- Microsoft subscription creation request shape, hashed clientState and stored
  expiry; renewal near expiry without rotating the secret; safe failure and
  backoff; accounts without OAuth tokens are skipped.
- Microsoft webhook clientState matching, wrong secret, expired subscription,
  replay suppression, malformed bodies and unknown change types.
- Gmail watch creation request shape, stored expiry and normalized lookup key;
  renewal near expiry; re-registration after `404`; safe failure and backoff;
  skipping unauthenticated and `needs_reauth` accounts; shared per-tick budget;
  best-effort `users.stop`.
- Gmail webhook valid OIDC token, both issuer forms, wrong audience, issuer,
  service account and signature, malformed/oversized envelopes, replay,
  unknown/expired/stale mailboxes and limiter outage. Tests use an injected
  local RSA/JWKS resolver, not a relaxed verifier.
- Cron response includes aggregate push counts and stays successful when push
  maintenance fails.

Live provider verification still needs a real Microsoft OAuth application,
Google Cloud Pub/Sub topic and subscription, and an HTTPS deployment URL. Unit
tests use scripted provider responses and a local signing key.

## Deferred

- Subscription lifecycle events (`subscriptionRemoved`, `missed`) with an
  explicit reconnect path.
- A visible "real-time updates active" state on the account settings page.
