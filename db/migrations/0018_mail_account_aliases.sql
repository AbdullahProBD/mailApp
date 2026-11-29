CREATE TABLE mail_account_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES mail_accounts (id) ON DELETE CASCADE,
  address text NOT NULL,
  display_name text,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_account_aliases_address_length_check
    CHECK (char_length(address) BETWEEN 3 AND 320),
  CONSTRAINT mail_account_aliases_name_length_check
    CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 120)
);

CREATE UNIQUE INDEX mail_account_aliases_address_unique
  ON mail_account_aliases (account_id, lower(address));

CREATE UNIQUE INDEX mail_account_aliases_default_unique
  ON mail_account_aliases (account_id)
  WHERE is_default;

ALTER TABLE mail_account_aliases ENABLE ROW LEVEL SECURITY;
