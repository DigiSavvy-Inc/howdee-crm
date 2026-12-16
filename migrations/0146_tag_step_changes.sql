-- #807: a tag step can add and remove several tags in one write, and may start other automations.

-- JSON { "add": [names], "remove": [names] } (up to 10 each). NULL = a step from before #807,
-- read from its one tag_action / tag_name. The write layer keeps tag_action / tag_name set to the
-- first change.
ALTER TABLE automation_steps ADD COLUMN tag_changes TEXT;

-- "Let this change start other automations". New tag steps are saved with 1; every step that
-- exists now keeps 0, so no live automation changes behaviour on deploy.
ALTER TABLE automation_steps ADD COLUMN tag_fires_triggers INTEGER NOT NULL DEFAULT 0;

-- The chain of automations starting each other. A change can pass through at most 5 automations
-- within 24 hours. chain_hops: how many automations in a row led to this pass (0 = started any
-- other way); chain_started_at: when that chain began (NULL = this pass began it, so its own
-- enrolled_at). A pass another automation started (its tag step, its "Start an automation" step,
-- or a segment entry / score change its own step caused where that is recorded) inherits the
-- acting pass's hops + 1 and chain start, unless that chain began more than 24 hours ago: then it
-- begins a fresh chain (0, NULL). Past 5 nothing more is started. Both are set in the INSERT that
-- creates the pass.
ALTER TABLE automation_enrollments ADD COLUMN chain_hops INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_enrollments ADD COLUMN chain_started_at TEXT;

-- The daily limit (one contact starts the same automation at most 20 times in 24 hours through
-- starts that aren't by hand), the acting pass lookup and the restart read: by automation,
-- contact and start time.
CREATE INDEX idx_enrollments_auto_contact_enrolled ON automation_enrollments(automation_id, contact_id, enrolled_at);

-- Admin warning on the automation whose change hit that limit: how often, and the last time
-- (cleared by Dismiss in the editor).
ALTER TABLE automations ADD COLUMN chain_capped_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automations ADD COLUMN chain_capped_at TEXT;
