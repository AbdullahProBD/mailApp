CREATE TABLE account_icons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES mail_accounts (id) ON DELETE CASCADE,
  content_type text NOT NULL
    CONSTRAINT account_icons_content_type_check CHECK (content_type = 'image/webp'),
  bytes bytea NOT NULL,
  size_bytes integer NOT NULL
    CONSTRAINT account_icons_size_check CHECK (size_bytes BETWEEN 1 AND 262144),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_icons_account_unique UNIQUE (account_id)
);

ALTER TABLE account_icons ENABLE ROW LEVEL SECURITY;
