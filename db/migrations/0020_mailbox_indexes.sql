-- 0020: indexes for the reading surface (keyset inbox pages and folder counts).

-- Unified and per-account thread pages sort by newest message then id as the
-- keyset tie-breaker.
CREATE INDEX threads_account_recent_idx
  ON threads (account_id, last_message_at DESC, id DESC);

-- Folder navigation groups standard views by kind.
CREATE INDEX folders_account_kind_idx
  ON folders (account_id, kind, sort_order);

-- Folder EXISTS filters and per-folder unread counts walk messages by folder.
CREATE INDEX messages_folder_thread_idx
  ON messages (folder_id, thread_id);
