-- 0022: undo records for optimistic mail actions.
--
-- Each row stores the state before an archive/trash/spam/read/star/move action
-- so the owner can reverse it. Records are short-lived and removed by the
-- scheduler, not exposed to the client beyond their opaque id.
CREATE TABLE mail_action_undo (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  kind text NOT NULL,
  state jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mail_action_undo ENABLE ROW LEVEL SECURITY;

CREATE INDEX mail_action_undo_expires_idx ON mail_action_undo (expires_at);
