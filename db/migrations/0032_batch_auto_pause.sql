-- 0032: automatic drip-batch pause after repeated or account-level failures.
--
-- The dispatcher counts consecutive failed attempts per batch. Three in a row,
-- a provider rate-limit response, or an account authentication error pause the
-- batch instead of letting the remainder keep failing. `pause_reason` is a small
-- fixed code so the management page can explain the pause without storing any
-- provider text.

ALTER TABLE schedule_batches
  ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN pause_reason text;

ALTER TABLE schedule_batches
  ADD CONSTRAINT schedule_batches_consecutive_failures_check
  CHECK (consecutive_failures >= 0);
