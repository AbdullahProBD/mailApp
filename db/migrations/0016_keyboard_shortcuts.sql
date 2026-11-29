ALTER TABLE owner_profile
  ADD COLUMN keybindings jsonb NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT owner_profile_keybindings_object_check
    CHECK (jsonb_typeof(keybindings) = 'object');
