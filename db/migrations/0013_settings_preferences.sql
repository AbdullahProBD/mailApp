ALTER TABLE owner_profile
  ADD COLUMN accent text NOT NULL DEFAULT 'indigo'
    CONSTRAINT owner_profile_accent_check
    CHECK (accent IN ('indigo', 'blue', 'emerald', 'rose', 'amber', 'violet', 'slate')),
  ADD COLUMN density text NOT NULL DEFAULT 'comfortable'
    CONSTRAINT owner_profile_density_check
    CHECK (density IN ('comfortable', 'compact')),
  ADD COLUMN start_page text NOT NULL DEFAULT 'inbox'
    CONSTRAINT owner_profile_start_page_check
    CHECK (start_page IN ('inbox', 'starred', 'last')),
  ADD COLUMN remote_image_policy text NOT NULL DEFAULT 'block'
    CONSTRAINT owner_profile_remote_image_check
    CHECK (remote_image_policy IN ('block', 'ask', 'always')),
  ADD COLUMN conversation_view boolean NOT NULL DEFAULT true,
  ADD COLUMN mark_read_delay_seconds smallint NOT NULL DEFAULT 0
    CONSTRAINT owner_profile_mark_read_delay_check
    CHECK (mark_read_delay_seconds BETWEEN 0 AND 60),
  ADD COLUMN reading_pane_position text NOT NULL DEFAULT 'right'
    CONSTRAINT owner_profile_reading_pane_check
    CHECK (reading_pane_position IN ('right', 'bottom', 'off')),
  ADD COLUMN reply_behavior text NOT NULL DEFAULT 'reply'
    CONSTRAINT owner_profile_reply_behavior_check
    CHECK (reply_behavior IN ('reply', 'reply_all')),
  ADD COLUMN undo_send_seconds smallint NOT NULL DEFAULT 10
    CONSTRAINT owner_profile_undo_send_check
    CHECK (undo_send_seconds BETWEEN 5 AND 30);
