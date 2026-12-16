-- #810: Notify someone, Update a field and Send a webhook steps run at most once per visit.
--
-- One row per (pass, step, visit), claimed with INSERT ... SELECT ... WHERE EXISTS right before the
-- email, the call or the write, and only while the pass is still active and still at that step.
-- `done` = 1 once the work finished: such a row means this visit already ran the step, so the engine
-- moves on without doing it again. A row with `done` = 0 is a try that never finished (the Worker
-- died between the claim and the work): after 5 minutes it is claimed again and the work runs
-- again. A hold or a failure of the step deletes the visit's row in the same batch, and Retry
-- deletes it too, so the next run does the work. `visit` is the pass's jump_count, so a go-to loop
-- back to the step is a new visit. Rows go with their pass; the heartbeat deletes rows older than
-- 2 days whose pass is no longer at that step.
--
-- `done`: 0 = claimed, work not finished; 1 = finished; 2 = finished with a failure that failed
-- the pass (Stop on failure). Retry deletes the visit's row so the step runs again.
CREATE TABLE automation_step_runs (
	enrollment_id INTEGER NOT NULL REFERENCES automation_enrollments(id) ON DELETE CASCADE,
	step_id INTEGER NOT NULL,
	visit INTEGER NOT NULL DEFAULT 0,
	automation_id INTEGER NOT NULL,
	kind TEXT NOT NULL,
	ran_at TEXT NOT NULL DEFAULT (datetime('now')),
	done INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (enrollment_id, step_id, visit)
);
CREATE INDEX ix_step_runs_ran_at ON automation_step_runs (ran_at);

-- #810: every real webhook call and notify send, the record the rate limits count (webhook: 60 in
-- any 60 seconds per automation and per destination host; notify: 60 a minute and 500 a day per
-- automation). Separate from the claims above, so clearing a claim (Retry, a hold) never erases a
-- call from the windows. `at` is the engine's clock. The heartbeat deletes rows older than 2 days.
CREATE TABLE automation_action_calls (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	automation_id INTEGER NOT NULL,
	kind TEXT NOT NULL,
	host TEXT,
	at TEXT NOT NULL
);
CREATE INDEX ix_action_calls_automation ON automation_action_calls (automation_id, kind, at);
CREATE INDEX ix_action_calls_host ON automation_action_calls (host, at) WHERE host IS NOT NULL;
CREATE INDEX ix_action_calls_at ON automation_action_calls (at);

-- #810: a webhook step's signing secret, sealed with MAIL_TOKEN_KEY (crypto-box), never read back
-- out to a page or the API. Left out of backups (REDACTED_COLUMNS). NULL = no signature.
-- `action_secret_hint` = its last 4 characters, shown to admins in the builder only (members see
-- "set" or "not set"); kept out of `action_config` so no read of the step's settings carries it.
-- Backups write the hint as the word `set` (never any part of the secret), so a restore can tell
-- which webhook steps had a secret: those come back unfinished (ready = 0) with the hint cleared,
-- never live and unsigned.
ALTER TABLE automation_steps ADD COLUMN action_secret TEXT;
ALTER TABLE automation_steps ADD COLUMN action_secret_hint TEXT;
