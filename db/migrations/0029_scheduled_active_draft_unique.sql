-- 0029: one active schedule per draft.
--
-- The creation service checks for an existing `scheduled`/`sending` row before
-- inserting, but two serverless transactions can both observe none. This
-- partial unique index makes the database the final arbiter: the loser gets a
-- unique violation (SQLSTATE 23505) and the creation service maps it to the
-- stable `conflict` response. Failed, cancelled, sent and detached rows are
-- excluded, so a draft can be fixed and rescheduled.
CREATE UNIQUE INDEX scheduled_emails_active_draft_unique ON scheduled_emails (draft_id)
  WHERE state IN ('scheduled', 'sending') AND draft_id IS NOT NULL;
