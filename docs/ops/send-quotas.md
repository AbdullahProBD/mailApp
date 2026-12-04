# Send quotas and pacing

MailApp enforces a per-account send cap and minimum interval in the shared
`sendDraft` pipeline. Interactive, scheduled and future drip sends all reserve
from the same `account_send_quota` row, so switching from **Send** to **Send
later** cannot bypass the limit.

## Configuration

| Variable                    | Default | Accepted range | Effect                                             |
| --------------------------- | ------- | -------------- | -------------------------------------------------- |
| `SEND_DAILY_CAP`            | 500     | 1–10,000       | Sends allowed per account per UTC day              |
| `SEND_MIN_INTERVAL_SECONDS` | 3       | 0–3,600        | Minimum seconds between two sends from one account |

Both are validated at boot like the other server variables. `0` disables pacing
but not the daily cap. `DEFAULT_DAILY_SEND_CAP` is the owner-profile default used
by settings and data import; the runtime quota uses `SEND_DAILY_CAP`.

A quota row is created on the first send of a UTC day with that day's configured
cap. **The row keeps its cap for the rest of the day.** Changing `SEND_DAILY_CAP`
applies to the next UTC day, so an in-progress day is never retroactively
lowered or raised. To reset a day deliberately, an operator would need to delete
that account's row for the date; there is no UI for this.

## Behaviour

- `reserveSendQuota` inserts or locks the `(account_id, quota_date)` row in one
  transaction. The `FOR UPDATE` lock serializes overlapping sends.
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

## Date boundary

`quota_date` is the UTC calendar date (`YYYY-MM-DD`) derived with
`toISOString()`. The counter resets at **00:00 UTC**, regardless of the owner's
profile time zone. The scheduled dispatcher also uses UTC instants; the owner's
time zone is for display only. Because `next_allowed_send_at` lives on the same
daily row, the UTC date rollover also clears pacing carry-over; the daily cap
still applies to the new day.

## Operations

- Growing `rate-limited` counts in `/api/cron/send` mean an account is waiting
  for its interval or has hit the daily cap. Check the account and
  `SEND_DAILY_CAP` before raising it; provider limits may be lower.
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
- **Emergency stop.** There is no header-menu switch that pauses every send and
  the dispatcher immediately.
- **Bounce-based suppression.** The cap does not distinguish hard bounces from
  successful deliveries, and blocked/bounced recipients are not suppressed yet.
- **Drip-specific pacing.** `schedule_batches` and the 30-email worked example
  are not implemented. When drip lands, it must reserve through this same
  repository rather than maintain a second counter.
- **Quota cleanup.** See above.
