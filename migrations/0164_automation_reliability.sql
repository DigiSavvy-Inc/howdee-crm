-- #887: automation engine safety.
--
-- automation_pending_triggers.campaign_id: for an "Opens an email" / "Clicks a link" start recorded
-- while the automation was paused, the email (campaign) that fired it. When the owner enrolls the
-- pending starts, the "once per email" record is written for that email, as a live start does.
-- NULL = any other start, or a row recorded before this migration.
ALTER TABLE automation_pending_triggers ADD COLUMN campaign_id INTEGER;

-- pipeline_history.to_stage_deleted: set on a row whose to_stage_id was rewritten when that stage
-- was deleted (the id of the deleted stage). Such a row is not a real move into the stage it now
-- names, so it never meets an exit goal "Moved to a pipeline stage". NULL = a real move.
ALTER TABLE pipeline_history ADD COLUMN to_stage_deleted INTEGER;
