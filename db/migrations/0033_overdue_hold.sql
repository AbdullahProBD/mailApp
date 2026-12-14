-- 0033: hold badly overdue scheduled rows for owner confirmation.
--
-- A dispatcher that was down or a long pause can leave rows hours behind. The
-- dispatcher re-paces ordinary overdue rows, but a row more than the configured
-- threshold late is held (`held_at`) and excluded from claims until the owner
-- sends it now, reschedules it or cancels it.

ALTER TABLE scheduled_emails
  ADD COLUMN held_at timestamp with time zone;

-- The existing due indexes already cover the state and send instant. Held rows
-- are rare and the claim query still uses those indexes, so no second partial
-- index is added here.
