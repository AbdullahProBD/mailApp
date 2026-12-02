-- 0026: idempotent draft send.
--
-- A client retry must not deliver a second message. `draft_send_claims` is the
-- per-draft lease that serializes attempts, and `send_receipts` is the durable
-- record that a key already succeeded. An expired or unknown claim is never
-- taken over automatically: the outcome is unknown, so the owner checks Sent.
CREATE TABLE draft_send_claims (
  draft_id uuid PRIMARY KEY REFERENCES drafts (id) ON DELETE CASCADE,
  idempotency_key uuid NOT NULL,
  state text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT draft_send_claims_state_check CHECK (state IN ('sending', 'unknown')),
  CONSTRAINT draft_send_claims_key_unique UNIQUE (idempotency_key)
);

ALTER TABLE draft_send_claims ENABLE ROW LEVEL SECURITY;

-- A claim is looked up by its draft row; the lease index supports later
-- maintenance of expired leases without scanning every claim.
CREATE INDEX draft_send_claims_lease_idx ON draft_send_claims (lease_expires_at);

CREATE TABLE send_receipts (
  idempotency_key uuid PRIMARY KEY,
  draft_id uuid,
  message_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT send_receipts_message_id_check CHECK (length(message_id) > 0)
);

ALTER TABLE send_receipts ENABLE ROW LEVEL SECURITY;

-- Historical lookup by draft; receipts deliberately outlive the draft.
CREATE INDEX send_receipts_draft_idx ON send_receipts (draft_id, created_at);
