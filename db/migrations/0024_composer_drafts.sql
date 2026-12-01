-- 0024: composer drafts.
--
-- Drafts are owner-authored and may outlive a provider copy. Keep the send-as
-- alias and the composition kind on the row so reopening a draft restores the
-- same identity and reply/forward intent.
ALTER TABLE drafts
  ADD COLUMN from_alias_id uuid REFERENCES mail_account_aliases (id) ON DELETE SET NULL,
  ADD COLUMN kind text NOT NULL DEFAULT 'new'
    CHECK (kind IN ('new', 'reply', 'reply-all', 'forward'));

-- The composer lists one owner's recent drafts; provider sync also looks up
-- drafts by account and provider id.
CREATE INDEX drafts_account_updated_idx ON drafts (account_id, updated_at DESC);
