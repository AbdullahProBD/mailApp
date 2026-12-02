-- 0027: encrypted received-attachment cache.
--
-- `attachments` already stores one metadata row per received file. This
-- migration adds the optional encrypted byte cache next to that metadata so a
-- download is served from the database while its one-hour TTL is valid. A row
-- may never have bytes (metadata was listed but the file was not downloaded);
-- `expires_at` is therefore nullable and only set together with ciphertext.
--
-- `messages.attachments_scanned_at` records that the provider was asked for a
-- message's non-inline attachments, including when it reported none. Without
-- it an image-only newsletter (inline parts only) would be re-enumerated on
-- every open because there are no metadata rows to act as a cache marker.
ALTER TABLE attachments
  ADD COLUMN content_encrypted text,
  ADD COLUMN cached_at timestamptz,
  ADD COLUMN expires_at timestamptz;

ALTER TABLE messages
  ADD COLUMN attachments_scanned_at timestamptz;

ALTER TABLE attachments ENABLE ROW LEVEL SECURITY;

-- One row per provider attachment. Re-listing a message updates the existing
-- row instead of duplicating it.
CREATE UNIQUE INDEX attachments_message_provider_unique
  ON attachments (message_id, provider_attachment_id);

-- Expired byte caches are cleared by every scheduler tick without scanning the
-- whole table; metadata rows with no bytes sort before this bound.
CREATE INDEX attachments_expires_idx ON attachments (expires_at);
