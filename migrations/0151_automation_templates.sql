-- #812: automation templates (docs/automation-templates.md).
--
-- `template_key` / `template_settings`: the gallery template a draft was created from and the
-- settings it was created with (JSON: setting key → value). Read to pre-fill the tag names of the
-- templates built to sit beside another one (win-back and re-engage beside the engagement
-- lifecycle) and to block activation while a start the template left to choose is still missing.
-- NULL for an automation built any other way. Duplicate does not copy them.
ALTER TABLE automations ADD COLUMN template_key TEXT;
ALTER TABLE automations ADD COLUMN template_settings TEXT;

-- Passes a restart ended are pruned by the heartbeat once they are old (with their timeline and
-- lane rows). Before a pass is deleted it is counted here, per automation and the day its
-- restart happened, so the Performance tab's restart totals stay right.
CREATE TABLE automation_restart_daily (
	automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
	day TEXT NOT NULL,
	n INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (automation_id, day)
);

-- The daily prune finds its candidates here without scanning every ended pass.
CREATE INDEX ix_enrollments_restarted ON automation_enrollments (automation_id, contact_id, ended_at) WHERE completed_reason = 'restarted';

-- A date field wait with the "Too late" lane records the date it decided on ("<field>=<value>"),
-- so a later wait marked "same date" can tell when the date changed in between (a rescheduled
-- call): it then takes "Too late". A calendar value, not a time: nothing ages it.
ALTER TABLE automation_enrollments ADD COLUMN lane_date_value TEXT;
