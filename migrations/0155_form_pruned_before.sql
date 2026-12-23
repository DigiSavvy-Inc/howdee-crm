-- #833: per form, the time up to which its submissions have been pruned (the heartbeat's
-- `pruneSubmissions` deletes each form's submissions older than its retention_days and moves this
-- forward in the same batch; it never moves back). Reports read it to say a period that starts
-- at or before it is incomplete. NULL = no prune has run since this column was added: reports
-- fall back to now minus retention_days.
ALTER TABLE forms ADD COLUMN pruned_before TEXT;
