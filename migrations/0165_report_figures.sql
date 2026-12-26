-- #888: report figures that mean what their labels say.
--
-- A contact's open rate and last open as reports judge people by them: a human open or a click
-- (never an automatic open by Apple Mail Privacy Protection or a link prefetcher), over the
-- campaigns the contact was sent (broadcasts and automation emails; a resend is the same
-- campaign; double opt-in confirmations, one-to-one and account mail are left out). Written by
-- the engagement compute next to the existing columns, which stay as they are: tiers and scores
-- don't read these, so nothing an automation reads moves.
--   marketing_sent         distinct such campaigns with an accepted send to the contact
--   human_open_campaigns   of those, the ones with a human open or a click
--   human_click_campaigns  of those, the ones with a click
--   human_open_rate        human_open_campaigns / marketing_sent (0-1), NULL when nothing was sent
--   human_click_rate       human_click_campaigns / marketing_sent (0-1), NULL when nothing was sent
--   last_human_open_at     the latest human open or click (any email), NULL when none
ALTER TABLE contact_engagement ADD COLUMN marketing_sent INTEGER;
ALTER TABLE contact_engagement ADD COLUMN human_open_campaigns INTEGER;
ALTER TABLE contact_engagement ADD COLUMN human_click_campaigns INTEGER;
ALTER TABLE contact_engagement ADD COLUMN human_open_rate REAL;
ALTER TABLE contact_engagement ADD COLUMN human_click_rate REAL;
ALTER TABLE contact_engagement ADD COLUMN last_human_open_at TEXT;

-- No data backfill here: the columns are filled by the engagement compute, 150 contacts per
-- heartbeat tick. It picks rows that are dirty OR have no marketing_sent yet. It can't go by
-- `dirty` alone: this migration runs while the previous Worker is still live, and that Worker
-- clears `dirty` without writing these columns. Until a contact is computed marketing_sent is NULL
-- (0 = computed, nothing sent) and reports say how many are left.
CREATE INDEX IF NOT EXISTS idx_contact_engagement_marketing_sent ON contact_engagement (marketing_sent);

-- The Dashboard's Sent and Opens in 7 days read each email by its own send time.
CREATE INDEX IF NOT EXISTS idx_recipients_sent_at ON recipients (sent_at);

-- A campaign's Unsubscribes are read from its unsubscribes rows.
CREATE INDEX IF NOT EXISTS idx_unsubscribes_campaign ON unsubscribes (campaign_id);
