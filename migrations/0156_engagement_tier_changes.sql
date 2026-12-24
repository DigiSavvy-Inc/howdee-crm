-- #854: engagement tier history. Written once per local day (Settings → Timezone) by the
-- heartbeat's engagement job, right after the daily tier totals (engagement_tier_daily), by
-- `recordTierChanges` in src/lib/server/tier-history.ts. Derived data: safe to drop, but history
-- only exists from the day the record started (app_state `engagement_tier_history`).

-- One row per contact per change: the tier at the previous pass and the tier at this pass, and
-- whether the contact was subscribed at each (so an unsubscribe or a resubscribe, which moves the
-- tier, can be left out of Went quiet / Came back). `day` = the day the change was recorded
-- ('YYYY-MM-DD'): the local day before the pass, the last whole day the pass covers. Kept 400 days.
CREATE TABLE engagement_tier_changes (
  id INTEGER PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  from_tier TEXT NOT NULL,
  to_tier TEXT NOT NULL,
  from_subscribed INTEGER NOT NULL,
  to_subscribed INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_engagement_tier_changes_contact_day ON engagement_tier_changes(contact_id, day);
CREATE INDEX idx_engagement_tier_changes_day ON engagement_tier_changes(day);

-- Each contact's tier and subscription at the last daily pass: what the next pass compares with.
CREATE TABLE engagement_tier_seen (
  contact_id INTEGER PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
  tier TEXT NOT NULL,
  subscribed INTEGER NOT NULL
);
