ALTER TABLE signatures
  ADD CONSTRAINT signatures_name_length_check
    CHECK (char_length(name) BETWEEN 1 AND 80),
  ADD CONSTRAINT signatures_body_length_check
    CHECK (char_length(body_html) BETWEEN 1 AND 100000);

CREATE UNIQUE INDEX signatures_global_name_unique
  ON signatures (lower(name))
  WHERE account_id IS NULL;

CREATE UNIQUE INDEX signatures_global_default_unique
  ON signatures (is_default)
  WHERE account_id IS NULL AND is_default;

ALTER TABLE mail_accounts
  ADD CONSTRAINT mail_accounts_signature_fk
  FOREIGN KEY (signature_id) REFERENCES signatures (id) ON DELETE SET NULL;

ALTER TABLE templates
  ADD CONSTRAINT templates_name_length_check
    CHECK (char_length(name) BETWEEN 1 AND 80),
  ADD CONSTRAINT templates_body_length_check
    CHECK (char_length(body_html) BETWEEN 1 AND 200000),
  ADD CONSTRAINT templates_subject_length_check
    CHECK (subject IS NULL OR char_length(subject) <= 200);

CREATE UNIQUE INDEX templates_name_ci_unique ON templates (lower(name));
