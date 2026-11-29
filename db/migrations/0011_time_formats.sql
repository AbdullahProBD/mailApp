ALTER TABLE owner_profile
  ADD COLUMN hour_cycle smallint NOT NULL DEFAULT 24
    CONSTRAINT owner_profile_hour_cycle_check CHECK (hour_cycle IN (12, 24)),
  ADD COLUMN date_format text NOT NULL DEFAULT 'dmy'
    CONSTRAINT owner_profile_date_format_check CHECK (date_format IN ('dmy', 'mdy', 'ymd')),
  ADD COLUMN week_starts_on smallint NOT NULL DEFAULT 1
    CONSTRAINT owner_profile_week_start_check CHECK (week_starts_on BETWEEN 0 AND 6);
