-- #788 (sales pipeline 1/4): deal fields on a card and per-stage settings. See docs/pipeline.md.
-- Dates are calendar dates ('YYYY-MM-DD') in Settings → Timezone, never UTC instants.
ALTER TABLE pipeline_cards ADD COLUMN expected_close_on TEXT;   -- NULL = not set
ALTER TABLE pipeline_cards ADD COLUMN next_step TEXT;           -- ≤ 200 characters
ALTER TABLE pipeline_cards ADD COLUMN next_step_due_on TEXT;    -- only with a next step
ALTER TABLE pipeline_cards ADD COLUMN lost_reason TEXT;         -- ≤ 200, kept only while in a lost stage

-- probability: 0–100, open stages only (won counts as 100, lost as 0 whatever is stored).
-- stale_days: 1–365; NULL = the default of 30 days.
ALTER TABLE pipeline_stages ADD COLUMN probability INTEGER;
ALTER TABLE pipeline_stages ADD COLUMN stale_days INTEGER;

UPDATE pipeline_stages
SET probability = CASE lower(name)
    WHEN 'lead' THEN 10
    WHEN 'qualified' THEN 25
    WHEN 'proposal' THEN 50
    WHEN 'negotiation' THEN 75
  END
WHERE kind = 'open' AND lower(name) IN ('lead', 'qualified', 'proposal', 'negotiation');

CREATE INDEX idx_pipeline_cards_close ON pipeline_cards(expected_close_on);
CREATE INDEX idx_pipeline_cards_next_due ON pipeline_cards(next_step_due_on);
