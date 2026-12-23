-- #834: daily pipeline value. One row per UTC day and open stage: open deals, total value and
-- weighted value (value × the stage's probability ÷ 100, rounded per card), counting only cards of
-- active contacts, the same rule as the Dashboard's Open deals / Open value / Weighted pipeline.
-- Written once per UTC day by `snapshotReportHistory` (src/lib/server/reports/history.ts), kept 3
-- years like the other daily report history. Derived data: safe to drop; a missed day is a gap.
--
-- stage_id has no foreign key and the stage's name is stored with the row, so a stage deleted
-- later keeps its history (a value the pipeline had that day must not vanish).

CREATE TABLE IF NOT EXISTS pipeline_value_daily (
	day TEXT NOT NULL,
	stage_id INTEGER NOT NULL,
	stage_name TEXT NOT NULL,
	open_deals INTEGER NOT NULL,
	total_value INTEGER NOT NULL,
	weighted_value INTEGER NOT NULL,
	PRIMARY KEY (day, stage_id)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_value_daily_stage ON pipeline_value_daily(stage_id, day);

-- #834: the first day a linked Zoho customer's mirror holds (YYYY-MM-DD): the sync's backfill start
-- (24 months before the run that first read the customer's invoices, then the later of that and the
-- payments' own backfill start). Written by the sync, reset to NULL when the Zoho organization is
-- switched (the mirror is emptied and re-read); a new link starts NULL. NULL on a link synced before
-- this column existed: the Invoiced and paid by month report then counts its history from its last
-- successful sync minus 24 months, or leaves it out as not synced yet. Nullable add: safe on a live
-- database, no table rewrite.
ALTER TABLE company_zoho_contacts ADD COLUMN mirror_from TEXT;
