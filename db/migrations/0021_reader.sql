-- 0021: reader surface support.
--
-- Remote images stay blocked unless the owner opts in for one message or for
-- every message from a sender. The allowlist is address-based and global to the
-- single-owner installation.
CREATE TABLE sender_image_allowlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  address text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sender_image_allowlist ENABLE ROW LEVEL SECURITY;

-- Expired cached bodies are deleted by the scheduler cleanup step.
CREATE INDEX message_bodies_expires_idx ON message_bodies (expires_at);
