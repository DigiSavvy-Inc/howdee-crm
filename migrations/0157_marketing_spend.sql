-- #880: marketing spend, entered by admins on Reports → Marketing spend and read by the Return on
-- spend report. One row = money spent on one channel over a run of calendar days.
--
-- start_date / end_date: calendar dates 'YYYY-MM-DD' in Settings → Timezone, both included
--   (stored as text, never converted).
-- channel: a contact `source` value exactly as Revenue by first touch groups it (matched exactly).
--   A channel no contact has yet is allowed, so spend with no result still shows.
-- amount_minor: the amount in minor units (cents), a whole number, never below zero.
-- created_by / created_at: who added it and when; updated_by / updated_at: the last edit.
CREATE TABLE IF NOT EXISTS marketing_spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start_date TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  end_date TEXT NOT NULL CHECK (end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  channel TEXT NOT NULL CHECK (length(channel) > 0),
  label TEXT,
  amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer' AND amount_minor >= 0),
  note TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT,
  CHECK (end_date >= start_date)
);

-- The same entry twice (a double submit, a file loaded twice) is refused here, whatever the page checked.
CREATE UNIQUE INDEX IF NOT EXISTS idx_marketing_spend_same
  ON marketing_spend (start_date, end_date, channel, amount_minor, COALESCE(label, ''));
CREATE INDEX IF NOT EXISTS idx_marketing_spend_dates ON marketing_spend (start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_marketing_spend_channel ON marketing_spend (channel);
