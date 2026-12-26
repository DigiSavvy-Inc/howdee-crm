-- #884: an unsubscribe record outlives its contact (a deleted contact's rows keep the address).
-- When the same address is added again, the app creates it unsubscribed if the address has an
-- unsubscribe record with no later resubscribe. `resubscribed_at` marks the rows a later
-- resubscribe superseded (set when the person or an operator resubscribes, and when a contact is
-- deleted while subscribed). NULL = still an opt-out.
ALTER TABLE unsubscribes ADD COLUMN resubscribed_at TEXT;

-- Every writer stores the address lowercased and trimmed; older rows are brought in line, so a
-- lookup by address can use idx_unsubscribes_email.
UPDATE unsubscribes SET email = LOWER(TRIM(email)) WHERE email != LOWER(TRIM(email));

-- Resubscribes that were recorded before this column existed, for people who are subscribed now:
-- the unsubscribe page's Resubscribe wrote a note on the record, a confirmed double opt-in left
-- its confirmation. Both count only when they belong to the contact who has the address now: a
-- note on a deleted contact's record says nothing about someone imported again since. Anyone else's
-- older record stays an opt-out (when unclear, no mail).
UPDATE unsubscribes SET resubscribed_at = datetime('now')
WHERE EXISTS (SELECT 1 FROM contacts c WHERE c.email = unsubscribes.email AND c.subscribed = 1)
  AND (
    EXISTS (SELECT 1 FROM contacts c JOIN unsubscribes later ON later.email = c.email AND later.contact_id = c.id
            WHERE c.email = unsubscribes.email AND later.id >= unsubscribes.id
              AND later.detail LIKE '%Resubscribed via the unsubscribe page%')
    OR EXISTS (SELECT 1 FROM contacts c JOIN subscription_confirmations s ON s.contact_id = c.id
               WHERE c.email = unsubscribes.email AND s.confirmed_at >= unsubscribes.created_at)
  );

-- By contact: marking and deleting a contact's records.
CREATE INDEX IF NOT EXISTS idx_unsubscribes_contact ON unsubscribes(contact_id);
-- Open records of deleted contacts only: the "opted out before" notice reads nothing else.
CREATE INDEX IF NOT EXISTS idx_unsubscribes_open_kept ON unsubscribes(email, created_at)
  WHERE contact_id IS NULL AND resubscribed_at IS NULL;
