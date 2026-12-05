-- 0030: owner-controlled global send pause.
--
-- One boolean on the owner singleton is the emergency stop for every send
-- path. `sendDraft` reads it after the receipt replay and before taking a draft
-- claim or reserving quota; the scheduled dispatcher reads it before reclaiming
-- or claiming rows. Queued mail is never cancelled or deleted: it waits with its
-- times and attempt counters intact until the owner resumes.
ALTER TABLE owner_profile
  ADD COLUMN send_paused boolean NOT NULL DEFAULT false;
