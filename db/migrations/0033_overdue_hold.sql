-- 0033: hold badly overdue scheduled rows for owner confirmation.
--
-- A dispatcher that was down or a long pause can leave rows hours behind. The
-- dispatcher re-paces ordinary overdue rows, but a row more than the configured
-- threshold late is held (`held_at`) and excluded from claims until the owner
-- sends it now, reschedules it or cancels it.

ALTER TABLE scheduled_emails
  ADD COLUMN held_at timestamp with time zone;

-- Claims and due counts filter on both state and the hold marker.
CREATE INDEX scheduled_emails_due_full_idx_held
  ON scheduled_emails (send_at_utc)
  WHERE state IN ('scheduled', 'sending') AND held_at IS NULL;
