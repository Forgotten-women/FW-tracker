-- Migration 044: Domain-level website & network telemetry + durable notification deduplication
--
-- 1. Adds dedupe_key + partial unique index on notifications so scheduled
--    reminders (check-in, check-out, break) can never be inserted or emailed
--    twice even across concurrent ticks or multiple backend instances.
-- 2. Creates workstation_domain_usage for structured domain-level website &
--    network telemetry (Chromium extension + Native Windows ETW/IP Helper).
-- 3. Adds interface traffic counters (net_rx_bytes, net_tx_bytes) to
--    workstation_sessions.

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_notifications_dedupe_key
  ON notifications (dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS workstation_domain_usage (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  session_date TEXT NOT NULL,
  domain TEXT NOT NULL,
  app_name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'EXTENSION',
  active_seconds BIGINT NOT NULL DEFAULT 0,
  bytes_rx BIGINT NOT NULL DEFAULT 0,
  bytes_tx BIGINT NOT NULL DEFAULT 0,
  connections_count BIGINT NOT NULL DEFAULT 0,
  last_visited_at BIGINT NOT NULL,
  UNIQUE (device_id, session_date, domain, app_name)
);

CREATE INDEX IF NOT EXISTS idx_domain_usage_emp_date
  ON workstation_domain_usage (employee_id, session_date);

CREATE INDEX IF NOT EXISTS idx_domain_usage_date
  ON workstation_domain_usage (session_date);

ALTER TABLE workstation_sessions ADD COLUMN IF NOT EXISTS net_rx_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE workstation_sessions ADD COLUMN IF NOT EXISTS net_tx_bytes BIGINT NOT NULL DEFAULT 0;
