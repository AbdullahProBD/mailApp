ALTER TABLE owner_profile
  ADD COLUMN notify_in_app boolean NOT NULL DEFAULT true,
  ADD COLUMN notify_browser_push boolean NOT NULL DEFAULT false,
  ADD COLUMN quiet_hours_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN quiet_hours_start text NOT NULL DEFAULT '22:00'
    CONSTRAINT owner_profile_quiet_start_check
    CHECK (quiet_hours_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN quiet_hours_end text NOT NULL DEFAULT '07:00'
    CONSTRAINT owner_profile_quiet_end_check
    CHECK (quiet_hours_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD COLUMN drip_interval_seconds integer NOT NULL DEFAULT 20
    CONSTRAINT owner_profile_drip_interval_check
    CHECK (drip_interval_seconds BETWEEN 5 AND 3600),
  ADD COLUMN default_daily_send_cap integer NOT NULL DEFAULT 500
    CONSTRAINT owner_profile_daily_cap_check
    CHECK (default_daily_send_cap BETWEEN 1 AND 100000),
  ADD COLUMN late_send_threshold_minutes smallint NOT NULL DEFAULT 10
    CONSTRAINT owner_profile_late_threshold_check
    CHECK (late_send_threshold_minutes BETWEEN 0 AND 1440),
  ADD COLUMN max_batch_size integer NOT NULL DEFAULT 500
    CONSTRAINT owner_profile_batch_size_check
    CHECK (max_batch_size BETWEEN 1 AND 500);
