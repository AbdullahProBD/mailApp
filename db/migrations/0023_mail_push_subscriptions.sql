-- 0023: provider push subscriptions.
--
-- One row per connected OAuth account. Gmail stores its watch expiry; Microsoft
-- Graph stores the subscription id and a hash of the clientState value that
-- proves a notification came from the subscription we created. The table is
-- deny-all RLS because only the server touches it.
CREATE TABLE mail_push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE REFERENCES mail_accounts (id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('gmail', 'microsoft')),
  external_id text NOT NULL,
  resource text,
  secret_hash text,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error')),
  last_error text,
  last_error_at timestamptz,
  next_attempt_at timestamptz,
  last_renewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mail_push_subscriptions ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX mail_push_subscriptions_external_unique
  ON mail_push_subscriptions (provider, external_id);

CREATE INDEX mail_push_subscriptions_due_idx
  ON mail_push_subscriptions (status, expires_at, next_attempt_at);
