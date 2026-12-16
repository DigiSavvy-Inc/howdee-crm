-- #805: several start triggers per automation. Each row is one start trigger with its own type
-- and settings, in the same column names the automations table used. Any one of them enrolls a
-- contact; the automation-wide entry conditions still apply to every one. No rows = the
-- automation only starts when someone is added by hand (or by the API).
CREATE TABLE automation_triggers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  trigger_type TEXT NOT NULL,
  trigger_list_id INTEGER REFERENCES lists(id) ON DELETE SET NULL,
  trigger_metric TEXT,
  trigger_direction TEXT,
  trigger_threshold REAL,
  trigger_site_id INTEGER,
  trigger_path_op TEXT,
  trigger_path TEXT,
  trigger_cooldown_hours INTEGER,
  trigger_stage_id INTEGER,
  trigger_config TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_automation_triggers_automation ON automation_triggers(automation_id, position);
CREATE INDEX idx_automation_triggers_type ON automation_triggers(trigger_type, trigger_list_id);

-- Every automation's one trigger moves over (a manual one has no row). trigger_list_id is the
-- only copied column with a foreign key here: a list that no longer exists is copied as NULL
-- (the activation check then names it), so one dangling id can't abort the migration. Site and
-- stage ids have no foreign key (0059, 0063), and the JSON config is copied as text.
INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_list_id, trigger_metric, trigger_direction,
                                 trigger_threshold, trigger_site_id, trigger_path_op, trigger_path, trigger_cooldown_hours,
                                 trigger_stage_id, trigger_config)
SELECT id, 0, trigger_type, (SELECT l.id FROM lists l WHERE l.id = automations.trigger_list_id), trigger_metric, trigger_direction, trigger_threshold, trigger_site_id,
       trigger_path_op, trigger_path, trigger_cooldown_hours, trigger_stage_id, trigger_config
FROM automations WHERE trigger_type IS NOT NULL AND trigger_type != 'manual';

-- The old automations.trigger_* columns stay, holding a copy of the first trigger, so older
-- readers keep working. The app writes that copy after every change to the trigger rows, and
-- the app is the only writer of automation_triggers: no SQL trigger copies the old columns
-- over, so a backup restore (automations rows first, then these rows) never makes duplicates.

-- What started a pass: `start_source` (trigger, manual, bulk, api, automation, form,
-- activation, job, restart, pending), the trigger's id (no FK, the history outlives a removed
-- trigger) and type when a start trigger did, and the plain words shown in the inspector and
-- the timeline ("clicked any email"). All NULL = a pass from before this migration: no
-- "Started by" line is shown for it.
ALTER TABLE automation_enrollments ADD COLUMN start_source TEXT;
ALTER TABLE automation_enrollments ADD COLUMN trigger_id INTEGER;
ALTER TABLE automation_enrollments ADD COLUMN trigger_type TEXT;
ALTER TABLE automation_enrollments ADD COLUMN started_by TEXT;

-- A paused automation records which trigger fired, so resuming enrolls them as started by it.
ALTER TABLE automation_pending_triggers ADD COLUMN trigger_id INTEGER;

-- Rule-based segment triggers keep their own baseline per trigger (was per automation, #413).
CREATE TABLE trigger_segment_members (
  trigger_id INTEGER NOT NULL REFERENCES automation_triggers(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (trigger_id, contact_id)
);
CREATE TABLE trigger_segment_state (
  trigger_id INTEGER PRIMARY KEY REFERENCES automation_triggers(id) ON DELETE CASCADE,
  list_id INTEGER NOT NULL,
  baselined_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO trigger_segment_state (trigger_id, list_id, baselined_at)
SELECT t.id, s.list_id, s.baselined_at FROM segment_trigger_state s
  JOIN automation_triggers t ON t.automation_id = s.automation_id AND t.trigger_type = 'list_added' AND t.trigger_list_id = s.list_id;
INSERT INTO trigger_segment_members (trigger_id, contact_id, seen_at)
SELECT st.trigger_id, m.contact_id, m.seen_at FROM segment_trigger_members m
  JOIN contacts c ON c.id = m.contact_id
  JOIN automation_triggers t ON t.automation_id = m.automation_id
  JOIN trigger_segment_state st ON st.trigger_id = t.id;

-- Cooldowns and once-per-email records are per trigger too, so one trigger's record never
-- holds back another trigger on the same automation. Existing rows move to the automation's
-- one trigger (every automation has at most one before this migration), so no live cooldown
-- or once-per-email record is lost (rows of a contact that no longer exists are skipped, so a
-- dangling id can't abort the migration). The old per-automation tables are no longer read; the
-- tick's one-time catch-up (automation-trigger-catchup.ts) copies what an old Worker still wrote
-- between this migration and the new code going live.
CREATE TABLE trigger_site_fires (
  trigger_id INTEGER NOT NULL REFERENCES automation_triggers(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  fired_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (trigger_id, contact_id)
);
INSERT INTO trigger_site_fires (trigger_id, contact_id, fired_at)
SELECT t.id, f.contact_id, f.fired_at FROM site_visit_fires f
  JOIN contacts c ON c.id = f.contact_id
  JOIN automation_triggers t ON t.automation_id = f.automation_id AND t.trigger_type IN ('site_visit', 'site_activity');

CREATE TABLE trigger_engagement_fires (
  trigger_id INTEGER NOT NULL REFERENCES automation_triggers(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  campaign_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  fired_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (trigger_id, contact_id, campaign_id, kind)
);
INSERT INTO trigger_engagement_fires (trigger_id, contact_id, campaign_id, kind, fired_at)
SELECT t.id, f.contact_id, f.campaign_id, f.kind, f.fired_at FROM engagement_trigger_fires f
  JOIN contacts c ON c.id = f.contact_id
  JOIN automation_triggers t ON t.automation_id = f.automation_id AND t.trigger_type = f.kind;
