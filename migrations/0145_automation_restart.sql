-- #806: a third re-entry choice, `automations.reentry = 'restart'` ("Every time, and restart if
-- they are already in it"). The column is free text (0028), so the new value needs no change.
--
-- A restart ends the current pass (status 'cancelled', completed_reason 'restarted') and inserts
-- the new one in the same batch, so there is never a moment with two active passes or with none.

-- "Do not restart more often than every …" (default 1 hour, 1 minute to 30 days). A start
-- trigger for a contact whose most recent pass in this automation (running or ended) began less
-- than this ago is ignored and counted.
ALTER TABLE automations ADD COLUMN restart_window_seconds INTEGER NOT NULL DEFAULT 3600;

-- "Do not send the same email to a contact again within …" (restart only; default 30 days,
-- 0 = always send, at most 365). An email step this automation already sent the contact within
-- this many days (any earlier pass, read from `recipients`) is skipped and the flow continues.
ALTER TABLE automations ADD COLUMN resend_guard_days INTEGER NOT NULL DEFAULT 30;

-- When an accepted message was handed to the provider (the resend guard's clock). NULL on rows
-- from before this migration.
ALTER TABLE recipients ADD COLUMN sent_at TEXT;
CREATE INDEX idx_recipients_campaign_contact ON recipients (campaign_id, contact_id);

-- Start triggers a restart-mode automation ignored, counted per day (UTC) and reason:
-- 'window' (inside the restart limit), 'own_change' (a change this automation made itself),
-- 'too_many' (over the per-call restart cap), 'lost' (another restart got there first).
CREATE TABLE automation_ignored_starts (
  automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  reason TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (automation_id, day, reason)
);

-- A change an automation step made to a contact (tag, pipeline, tier, score, or a tag-on-open /
-- tag-on-click of its own email). The rule-based segment poller reads it: a contact who newly
-- matches a segment start of that same automation because of its own change is not restarted.
-- The poller removes a marker once it has looked at the contact; nothing else expires it early.
CREATE TABLE automation_own_changes (
  automation_id INTEGER NOT NULL,
  contact_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (automation_id, contact_id)
);

-- The score change queue carries the automation that caused a change (an Adjust score step, or
-- points a score rule earned from a tag or pipeline row a step wrote), so its own "Score
-- changes" start is not fired by it.
ALTER TABLE contact_scores ADD COLUMN trigger_actor_automation_id INTEGER;
ALTER TABLE score_change_events ADD COLUMN actor_automation_id INTEGER;
CREATE TABLE score_actor_sources (
  source_type TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  automation_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (source_type, source_id)
);
CREATE INDEX idx_score_actor_sources_created ON score_actor_sources (created_at);

-- The resend limit's skip line points at the earlier send of that step it stood in for, so a
-- "wait until they open / click the previous email" after a skipped email reads that email.
ALTER TABLE automation_enrollment_events ADD COLUMN recipient_id INTEGER;

-- A start recorded while the automation was paused keeps the restart rules for the resume:
-- can_restart 0 = a list / tag re-add of a contact already on it (never restarts);
-- actor_automation_id = the automation whose own change caused it (ignored for that one).
ALTER TABLE automation_pending_triggers ADD COLUMN can_restart INTEGER NOT NULL DEFAULT 1;
ALTER TABLE automation_pending_triggers ADD COLUMN actor_automation_id INTEGER;

-- The engine's claim lease on a pass (same value as next_run_at while a step runs). A restart of a
-- claimed pass makes the new pass's first step due no sooner than two minutes later, so an
-- overlapping tick cannot send the first email before the old send's recipient row exists.
ALTER TABLE automation_enrollments ADD COLUMN claimed_until TEXT;
