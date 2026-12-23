-- 046_dashboard_tab_access.sql
-- Account logins with per-tab access for the HR dashboard.
--
-- Additive only: one new table and two new roles. Nothing existing is changed,
-- so the running version keeps working while this is applied before the switch.
--
--   full_access  every tab at edit, no access administration
--   restricted   only the tabs listed in user_tab_access (view or edit)
--
-- (super_admin already exists and additionally administers accounts.)

CREATE TABLE IF NOT EXISTS user_tab_access (
  user_id    TEXT   NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tab_id     TEXT   NOT NULL,
  level      TEXT   NOT NULL,
  updated_at BIGINT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (user_id, tab_id),
  CHECK (level IN ('view', 'edit'))
);
CREATE INDEX IF NOT EXISTS idx_user_tab_access_user ON user_tab_access(user_id);

INSERT INTO roles (id, name, description, is_system, created_at) VALUES
  ('full_access', 'Full access', 'Every dashboard tab, view and edit. Cannot manage accounts or access.', 1, 0)
  ON CONFLICT DO NOTHING;
INSERT INTO roles (id, name, description, is_system, created_at) VALUES
  ('restricted', 'Restricted', 'Only the dashboard tabs a super admin has switched on for this person, each view-only or editable.', 1, 0)
  ON CONFLICT DO NOTHING;
