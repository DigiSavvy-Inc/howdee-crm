-- #883: two send-state stamps, no backfill (NULL = the behaviour before this migration).
-- resend_claimed_at: when a resend to non-openers was claimed (resend_status = 'sending'). A claim
--   left 'sending' for 30 minutes is listed on the Dashboard as interrupted; it is never retried.
-- best_time_queueing_since: set when a best-time campaign is claimed, cleared once its whole queue
--   is written. While set, the queue is neither drained nor finished, so a queue that stopped
--   part-way sends to nobody; after 30 minutes the Dashboard lists it.
ALTER TABLE campaigns ADD COLUMN resend_claimed_at TEXT;
ALTER TABLE campaigns ADD COLUMN best_time_queueing_since TEXT;
