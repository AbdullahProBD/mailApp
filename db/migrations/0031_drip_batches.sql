-- 0031: idempotent drip-batch creation.
--
-- A batch is created from one saved draft plus an ordered recipient list. The
-- client-generated idempotency key makes a retried creation return the batch
-- that already exists instead of fanning out a second set of drafts and queue
-- rows. Existing installations have no batches yet, but the backfill makes the
-- NOT NULL migration safe even if a row was created by an earlier prototype.

ALTER TABLE schedule_batches
  ADD COLUMN idempotency_key uuid;

UPDATE schedule_batches
  SET idempotency_key = gen_random_uuid()
  WHERE idempotency_key IS NULL;

ALTER TABLE schedule_batches
  ALTER COLUMN idempotency_key SET NOT NULL;

CREATE UNIQUE INDEX schedule_batches_idempotency_key_unique
  ON schedule_batches (idempotency_key);

-- The creation path counts active batches before inserting. A partial index
-- keeps that count proportional to active work instead of the full history.
CREATE INDEX schedule_batches_active_state_idx
  ON schedule_batches (state)
  WHERE state IN ('scheduled', 'running', 'paused');
