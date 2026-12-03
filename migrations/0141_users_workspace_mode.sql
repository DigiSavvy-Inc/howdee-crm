-- #774: per-user workspace mode — 'email' (default, the app as it looked before), 'crm' or
-- 'sales'. A lens on order and emphasis only; see docs/workspace-modes.md.
ALTER TABLE users ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'email';
