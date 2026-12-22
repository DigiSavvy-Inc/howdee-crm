-- #825: a rule-based segment's member count, cached (docs/contacts-groups.md).
--
-- `member_count`: the active-audience count the segment's rules matched when last counted
-- (NULL = never counted, shown as a dash). `member_count_at`: when ('YYYY-MM-DD HH:MM:SS' UTC).
-- A page load recounts a few stale ones (older than 10 minutes, never counted first); saving the
-- rules recounts that segment. Hand-picked groups don't use these columns (their count is one
-- grouped query over list_members).
ALTER TABLE lists ADD COLUMN member_count INTEGER;
ALTER TABLE lists ADD COLUMN member_count_at TEXT;
