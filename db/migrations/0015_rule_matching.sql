ALTER TABLE rules
  ADD COLUMN match_mode text NOT NULL DEFAULT 'all'
    CONSTRAINT rules_match_mode_check
    CHECK (match_mode IN ('all', 'any')),
  ADD CONSTRAINT rules_name_length_check
    CHECK (char_length(name) BETWEEN 1 AND 80),
  ADD CONSTRAINT rules_conditions_array_check
    CHECK (
      jsonb_typeof(conditions) = 'array'
      AND jsonb_array_length(conditions) BETWEEN 1 AND 10
    ),
  ADD CONSTRAINT rules_actions_array_check
    CHECK (
      jsonb_typeof(actions) = 'array'
      AND jsonb_array_length(actions) BETWEEN 1 AND 10
    );
