-- #835: saved contact views (docs/contacts-groups.md → Saved views).
--
-- A view is a named set of filters, a sort and the visible columns of the Contacts table, shown
-- in the groups rail. It is never a send target and never changes any group.
--   owner_user_id: who made it. Deleting a user deletes their private views in code
--                  (users.ts deleteUser); a shared view stays with the owner set to NULL.
--   filter:        the canonical filter parameters as a JSON object (only the parameters the
--                  contacts filter parser recognises, defaults left out, keys sorted). Never a
--                  raw query string.
--   sort / dir:    a whitelisted sort column and 'asc' | 'desc'.
--   columns:       a JSON array of table column keys, or NULL (opening it leaves columns alone).
--   shared:        1 = everyone signed in sees it (set by admins only).
--   position:      order in the rail (oldest first).
CREATE TABLE contact_views (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
	name TEXT NOT NULL,
	filter TEXT NOT NULL DEFAULT '{}',
	sort TEXT NOT NULL DEFAULT 'created_at',
	dir TEXT NOT NULL DEFAULT 'desc',
	columns TEXT,
	shared INTEGER NOT NULL DEFAULT 0,
	position INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL DEFAULT (datetime('now')),
	updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_contact_views_owner ON contact_views(owner_user_id);
