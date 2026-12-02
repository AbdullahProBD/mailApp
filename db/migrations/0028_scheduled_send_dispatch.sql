-- 0028: scheduled-send dispatcher foundation.
--
-- A queued row used to store a denormalised draft payload. The dispatcher now
-- sends through the same idempotent pipeline as an immediate send, so it needs
-- the durable draft id and the exact draft version that was captured when the
-- row was enqueued. `ON DELETE SET NULL` keeps the queue row (and its audit
-- history) when a draft is discarded; the dispatcher dead-letters that row
-- instead of sending stale content.
ALTER TABLE scheduled_emails
  ADD COLUMN draft_id uuid REFERENCES drafts (id) ON DELETE SET NULL,
  ADD COLUMN draft_version integer;

-- Legacy rows and a row whose draft was deleted may have no draft id. Any row
-- that still points at a draft must carry the version it must send.
ALTER TABLE scheduled_emails
  ADD CONSTRAINT scheduled_emails_draft_version_check
  CHECK (
    draft_id IS NULL
    OR (draft_version IS NOT NULL AND draft_version >= 1)
  );

-- The dispatcher only looks at `scheduled` rows at or before `send_at_utc`
-- that are past their retry backoff. The original partial index already fixed
-- the state; `next_attempt_at` is included so the claim can be index-only.
DROP INDEX scheduled_emails_due_idx;
CREATE INDEX scheduled_emails_due_idx ON scheduled_emails (send_at_utc) INCLUDE (next_attempt_at)
  WHERE state = 'scheduled';

-- Deleting a draft must not scan the whole queue to find rows to detach.
CREATE INDEX scheduled_emails_draft_idx ON scheduled_emails (draft_id)
  WHERE draft_id IS NOT NULL;
