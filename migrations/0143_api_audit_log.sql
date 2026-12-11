-- #802: audit trail for what a Data API key did that changes when mail goes out: schedule and
-- unschedule a campaign, cancel an automation enrollment.
--
-- One row per accepted action, append-only: rows are inserted, never updated, and there is no
-- count cap (a key can't flush the trail by repeating an action). Each row is written in the
-- same D1 batch as the change it records, so both land or neither does. The key's id and label
-- are stored, never the token. `detail` is a small JSON object (the scheduled time, the
-- automation and contact of an enrollment). Admins see the latest rows on Settings → API, read
-- newest first by `id` (the primary key), so no other index is needed.
-- No app audit table for campaign status changes existed to reuse (break_glass_events and
-- account_token_events are sign-in audits with their own CHECKs).

CREATE TABLE IF NOT EXISTS api_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  key_id INTEGER NOT NULL,
  key_label TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('campaign.schedule', 'campaign.unschedule', 'enrollment.cancel')),
  target_type TEXT NOT NULL CHECK (target_type IN ('campaign', 'enrollment')),
  target_id INTEGER NOT NULL,
  detail TEXT
);
