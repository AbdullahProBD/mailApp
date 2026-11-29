CREATE TABLE mail_sync_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE REFERENCES mail_accounts (id) ON DELETE CASCADE,
  cursor jsonb NOT NULL DEFAULT '{}'::jsonb,
  lease_expires_at timestamptz,
  last_started_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  last_result jsonb NOT NULL DEFAULT '{}'::jsonb,
  consecutive_failures integer NOT NULL DEFAULT 0
    CONSTRAINT mail_sync_state_failures_check CHECK (consecutive_failures BETWEEN 0 AND 1000),
  next_attempt_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_sync_state_error_length_check
    CHECK (last_error IS NULL OR char_length(last_error) <= 1000)
);

ALTER TABLE mail_sync_state ENABLE ROW LEVEL SECURITY;
