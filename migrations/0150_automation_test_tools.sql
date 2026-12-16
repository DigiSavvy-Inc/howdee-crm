-- #811: tools for testing an automation (docs/automation-testing.md).
--
-- `wait_skip_by` / `wait_skip_at`: an admin pressed "Skip this wait" on a pass parked in a wait
-- step: who did it (e.g. `@jdoe`) and when. The engine reads them at the wait step: the waiting
-- ends at `wait_skip_at`, the wait's own check runs first (an event, rules or activity wait takes
-- its YES lane when the thing already happened, else the time-out lane), any other wait continues.
-- Cleared when the engine acts on it and when a new wait starts, so it never carries over.
ALTER TABLE automation_enrollments ADD COLUMN wait_skip_by TEXT;
ALTER TABLE automation_enrollments ADD COLUMN wait_skip_at TEXT;

-- The test tools log: every simulated event and every "move time forward" (only possible while the
-- install sets AUTOMATION_TEST_TOOLS=1 and a recipient allowlist), with who did it. Append-only.
-- `actor` = `@login` for a signed-in admin, `key:<label>` for a Data API key; never a token.
-- `age_automation` = every contact in one automation made older, `age_contact` = one contact.
CREATE TABLE test_tool_log (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	created_at TEXT NOT NULL DEFAULT (datetime('now')),
	actor TEXT NOT NULL,
	action TEXT NOT NULL CHECK (action IN ('simulate_event', 'age_automation', 'age_contact', 'run_engine')),
	target_type TEXT NOT NULL CHECK (target_type IN ('contact', 'automation', 'install')),
	target_id INTEGER NOT NULL,
	detail TEXT
);
CREATE INDEX ix_test_tool_log_target ON test_tool_log (target_type, target_id, id);
