-- #808: new start triggers (contact added, tag removed, contact replies, field changes, date
-- arrives) and cleaner engagement signals ("Count only real people", the click settle time).

-- How a contact came into the CRM: form | import | api | manual | integration | assistant. Set
-- once, by the insert that creates the contact; NULL for contacts from before this migration.
-- "Contact is added" never starts an `assistant` contact.
ALTER TABLE contacts ADD COLUMN added_via TEXT;

-- "Count only real people" for an email step's tag on open / tag on click. Every existing step
-- keeps 0 (it behaves as before); new steps get 1 from the app.
ALTER TABLE automation_steps ADD COLUMN tag_real_people INTEGER NOT NULL DEFAULT 0;

-- Polled start triggers ("Contact is added", "Date arrives"), one row per trigger.
--   since         the first moment this trigger may fire for (its last activation from off, or
--                 when it was made): nothing before it is made up.
--   last_id       Contact is added: the highest contact id already looked at.
--   evaluated_at  Date arrives: the moment of the last finished daily evaluation. The next one
--                 fires occurrences due after it and at or before its own moment.
--   eval_until    Date arrives: an evaluation still in progress (it ran out of pages in one
--                 heartbeat): its end moment; eval_cursor = the last contact id it reached.
--   rechecked_at  Date arrives: the last same-day recheck (at most one per 15 minutes).
--   fail_count, retry_at, failed_at
--                 failures in a row of this trigger's heartbeat work and when to try again (after
--                 1, 5, 15, then 60 minutes); reset on success. From 5 failures the automation
--                 shows a warning until fail_notice_hidden (Dismiss) or the next success.
CREATE TABLE trigger_poll_state (
  trigger_id INTEGER PRIMARY KEY REFERENCES automation_triggers(id) ON DELETE CASCADE,
  since TEXT NOT NULL,
  last_id INTEGER NOT NULL DEFAULT 0,
  evaluated_at TEXT,
  eval_until TEXT,
  eval_cursor INTEGER NOT NULL DEFAULT 0,
  rechecked_at TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  failed_at TEXT,
  fail_notice_hidden INTEGER NOT NULL DEFAULT 0
);

-- Contacts a trigger still has to look at, drained by the heartbeat:
--   Date arrives:  contacts whose date field was written (create, edit, import, API) since the
--                  last recheck; the recheck fires an occurrence due on the day of the write or
--                  today whose time has passed.
--   Field changes: real changes past what one request starts at once (a big import or bulk
--                  write), with the change seen (field, from_value, to_value); the heartbeat
--                  starts a contact only if the trigger's settings still match that change and
--                  the field still holds to_value. Any edit of the trigger empties its rows.
CREATE TABLE trigger_contact_queue (
  trigger_id INTEGER NOT NULL REFERENCES automation_triggers(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  queued_at TEXT NOT NULL DEFAULT (datetime('now')),
  field TEXT,
  from_value TEXT,
  to_value TEXT,
  PRIMARY KEY (trigger_id, contact_id)
);

-- One row per start a trigger may make only once: per contact ("Contact is added", occurrence
-- '') or per contact and occurrence ("Date arrives": the year for a yearly trigger, '' for a
-- one-time one). Written before the contact is enrolled (INSERT OR IGNORE … RETURNING is the
-- claim), so a late or repeated heartbeat never starts anyone twice. The heartbeat also deletes
-- rows whose trigger or contact is gone.
CREATE TABLE trigger_once_fires (
  trigger_id INTEGER NOT NULL REFERENCES automation_triggers(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  occurrence TEXT NOT NULL DEFAULT '',
  fired_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (trigger_id, contact_id, occurrence)
);
CREATE INDEX idx_trigger_once_fires_contact ON trigger_once_fires(contact_id);

-- Real clicks waiting out the settle time, queued only when a click trigger or a tag on click
-- with "Count only real people" on will read them. The heartbeat claims due rows
-- (claimed_until), acts on each click still judged real, then deletes the row; a claim that ran
-- out (a failed drain) is taken again. Rows older than a day are deleted.
CREATE TABLE pending_click_events (
  event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  due_at TEXT NOT NULL,
  queued_at TEXT NOT NULL DEFAULT (datetime('now')),
  claimed_until TEXT
);
CREATE INDEX idx_pending_click_events_due ON pending_click_events(due_at);

-- Inbound replies: the provider's message id, so a retried webhook is stored once and starts
-- "Contact replies" once (or finishes what the first delivery did not); and whether it was an automatic reply (out of office, an
-- auto-responder; NULL for replies stored before this migration). An automatic reply counts for
-- neither the trigger nor the Replied rule.
ALTER TABLE replies ADD COLUMN inbound_message_id TEXT;
ALTER TABLE replies ADD COLUMN auto_reply INTEGER;
-- When the work after storing a reply finished: the start triggers (and the engagement mark) and
-- the forward to the inbox. A repeat delivery of a reply with either still NULL resumes there.
ALTER TABLE replies ADD COLUMN triggers_done_at TEXT;
ALTER TABLE replies ADD COLUMN forwarded_at TEXT;
-- A two-minute lease while one request does that work, so a redelivery that arrives meanwhile
-- does not do it twice (an expired lease is taken over).
ALTER TABLE replies ADD COLUMN processing_until TEXT;
CREATE UNIQUE INDEX ux_replies_inbound_message_id ON replies(inbound_message_id) WHERE inbound_message_id IS NOT NULL;
