-- #892: what a brand new install starts with. Both statements only act on a fresh database
-- (no contact and no campaign yet), so an existing install keeps everything as it is.
--
-- 1. The seeded Lead score's bands reused the engagement tier words (Warm, Cool). A new install
--    gets its own words: Sales-ready (50+), Interested (20+), Aware (1+). Only when the bands
--    are still exactly the 0107 seed.
UPDATE score_defs
SET bands = '[{"label":"Sales-ready","min":50},{"label":"Interested","min":20},{"label":"Aware","min":1}]',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE slug = 'lead-score'
  AND bands = '[{"label":"Sales-ready","min":50},{"label":"Warm","min":20},{"label":"Cool","min":1}]'
  AND NOT EXISTS (SELECT 1 FROM contacts)
  AND NOT EXISTS (SELECT 1 FROM campaigns);

-- 2. A plain, unbranded starter email template: a greeting, the email's content, a short
--    sign-off, nothing that has to be replaced before it can be sent. No logo, no colours of its
--    own (the neutral defaults apply).
INSERT INTO templates (name, kind, blocks, use_global_header, use_global_footer)
SELECT 'Simple letter', 'builder',
  '[{"id":"sl-greeting","type":"paragraph","content":[{"type":"text","text":"Hi {{first_name}},"}]},{"id":"sl-content","type":"content"},{"id":"sl-signoff","type":"paragraph","content":[{"type":"text","text":"Thanks for reading. Just reply to this email if you have a question."}]}]',
  1, 1
WHERE NOT EXISTS (SELECT 1 FROM templates WHERE name = 'Simple letter')
  AND NOT EXISTS (SELECT 1 FROM contacts)
  AND NOT EXISTS (SELECT 1 FROM campaigns);
