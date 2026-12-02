-- 0025: encrypted draft attachments.
--
-- The composer uploads files for a local draft before it is sent. Bytes are
-- encrypted by the application before insert, so this table only ever stores
-- ciphertext alongside the metadata needed to render the composer and build the
-- outgoing MIME message. Deleting a draft (or its account) removes the files.
CREATE TABLE draft_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id uuid NOT NULL REFERENCES drafts (id) ON DELETE CASCADE,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL,
  content_encrypted text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT draft_attachments_size_check CHECK (size_bytes > 0)
);

ALTER TABLE draft_attachments ENABLE ROW LEVEL SECURITY;

-- Metadata is read in insertion order for a stable composer list.
CREATE INDEX draft_attachments_draft_idx ON draft_attachments (draft_id, created_at, id);
