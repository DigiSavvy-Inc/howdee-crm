-- #809: changing a wait while contacts are in it.
--
-- The length (seconds) of the wait a pass is in, set when it starts waiting: a delay wait's
-- period, or the time limit of an event / activity / conditions wait (0 = a conditions wait with
-- no time limit). A wait whose length or kind is edited later keeps this value for the contacts
-- already waiting ("Keep their original wait"), unless the editor applies the new length to them.
-- NULL = the pass started waiting before this migration (or isn't waiting): the step's own
-- length counts, as before.
ALTER TABLE automation_enrollments ADD COLUMN wait_length_seconds INTEGER;
