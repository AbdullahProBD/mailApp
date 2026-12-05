# Send quotas and pacing

MailApp enforces a per-account send cap and minimum interval in the shared
`sendDraft` pipeline. Interactive, scheduled and future drip sends all reserve
from the same `account_send_quota` row, so switching from **Send** to **Send
later** cannot bypass the limit. A separate owner-wide **Pause all sending**
switch stops every send path before any quota is reserved.

## Configuration

| Variable                    | Default | Accepted range | Effect                                                       |
| --------------------------- | ------- | -------------- | ------------------------------------------------------------ |
| `SEND_DAILY_CAP`            | 500     | 1–10,000       | Fallback cap used only when the owner profile is unavailable |
| `SEND_MIN_INTERVAL_SECONDS` | 3       | 0–3,600        | Minimum seconds between two sends from one account           |

Both are validated at boot like the other server variables. `0` disables pacing
but not the daily cap. `DEFAULT_DAILY_SEND_CAP` remains the owner-profile default
used by settings and data import.

The authoritative daily cap is the owner's **Scheduling → Daily send cap per
account** setting (`owner_profile.default_daily_send_cap`). Every reservation
reads the current profile value and clamps it to 1–10,000. `SEND_DAILY_CAP` is a
bootstrap/fallback for an unclaimed profile or a deployment where the row is
missing; it is not the normal runtime control.

The `(account_id, quota_date)` row is inserted on the first send of a UTC day.
Every reservation, including one that is rejected, writes the clamped current
cap to that row under the row lock before checking `sent_count`. Changing the
setting therefore applies to the current UTC day and every account on the next
reservation: lowering it below the day's `sent_count` blocks immediately while
storing the tighter limit; raising it allows more sends the same day. No
migration or row reset is needed.

## Behaviour

- `reserveSendQuota` inserts or locks the `(account_id, quota_date)` row in one
  transaction, then writes the latest clamped cap. The `FOR UPDATE` lock
  serializes overlapping sends and ensures they all read the same cap.
- If `sent_count >= daily_cap`, the send returns the existing `rate-limited`
  error with HTTP 429 and the provider is not called.
- If `next_allowed_send_at` is in the future, the send also returns
  `rate-limited`; the row has the earliest retry instant.
- A successful reservation increments `sent_count` and sets
  `next_allowed_send_at = now + interval`.
- A definitive non-delivery refunds `sent_count` but does not rewind
  `next_allowed_send_at`. Unknown or ambiguous outcomes keep the slot consumed.
- A replayed idempotency key returns the stored receipt before quota reservation,
  so it never takes a second slot.
- Scheduled sends treat `rate-limited` as transient, back off, and retry. A
  retry that is still inside the interval or at the cap reserves nothing, so it
  cannot consume quota on every tick. The dispatcher's normal backoff is 60
  seconds, so scheduled sends from one account may be spaced more conservatively
  than `SEND_MIN_INTERVAL_SECONDS`.

## Global emergency stop

**Settings → Scheduling → Pause all sending** is an owner-only emergency stop
stored as `owner_profile.send_paused`. It is not a per-account setting and it
does not change any quota row.

- While paused, `sendDraft` returns the stable `send-paused` error with HTTP 423
  before it claims the draft or reserves quota. No provider is called and no
  `account_send_quota` row is created or incremented.
- A receipt for an already-sent idempotency key is still returned; the receipt
  check runs before the pause check.
- `/api/cron/send` returns `paused: true` with zero counts and performs no
  maintenance or claims. Due rows keep their `scheduled` state, send time,
  retry time and attempt count.
- After resume, the next interactive send and the next dispatcher tick proceed
  normally. Overdue rows are delivered in order and still reserve one quota slot
  each, so a backlog cannot burst past the daily cap or pacing interval.
- An actual change appends a best-effort `mail.send.pause` or `mail.send.resume`
  audit entry with no message content. Audit failure never blocks the save.
- Pausing does **not** cancel, delete or rewrite queued mail. It only delays it.
- The flag is part of the credential-free settings export; an older import
  without it defaults to not paused.

A header-menu shortcut, per-account pause and step-up before changing the switch
are deferred.

## Date boundary

`quota_date` is the UTC calendar date (`YYYY-MM-DD`) derived with
`toISOString()`. The counter resets at **00:00 UTC**, regardless of the owner's
profile time zone. The scheduled dispatcher also uses UTC instants; the owner's
time zone is for display only. Because `next_allowed_send_at` lives on the same
daily row, the UTC date rollover also clears pacing carry-over; the daily cap
still applies to the new day.

## Operations

- Growing `rate-limited` counts in `/api/cron/send` mean an account is waiting
  for its interval or has hit the daily cap. Check the account and the owner's
  Scheduling daily cap before raising it; provider limits may be lower.
  `SEND_DAILY_CAP` is relevant only while the owner profile is unavailable.
- A definitive provider failure returns a stable error such as
  `provider-auth`, `provider-rejected` or `smtp-not-configured` and refunds the
  slot. The draft remains available for a later retry.
- A network/timeout/unknown outcome keeps the slot and an `unknown` draft claim.
  Verify the message in Sent before attempting any manual resend.
- The quota row itself is never shown in the UI yet. Query
  `account_send_quota` for `account_id`, `quota_date`, `sent_count`,
  `daily_cap` and `next_allowed_send_at` when diagnosing.

## Retention

Quota rows are retained indefinitely. They are one small tuple per account per
UTC day, and old rows are useful when investigating send history. Bounded cleanup
is deferred; if retention becomes a concern, delete rows older than a documented
window (for example 90 days) in a maintenance job, never the current UTC day.

## Deferred

- **Settings UI.** There is no per-account override or step-up flow for changing
  the cap or interval.
- **Emergency stop follow-ups.** The owner-wide pause lives in Scheduling. A
  header-menu shortcut, per-account pause and step-up before toggling it are
  deferred.
- **Bounce-based suppression.** The cap does not distinguish hard bounces from
  successful deliveries, and blocked/bounced recipients are not suppressed yet.
- **Drip-specific pacing.** `schedule_batches` and the 30-email worked example
  are not implemented. When drip lands, it must reserve through this same
  repository rather than maintain a second counter.
- **Quota cleanup.** See above.
