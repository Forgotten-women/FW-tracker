-- Per-employee flexible extra hours configuration.
-- When flexible_hours = 1, the employee's scheduled start/end remains their
-- core punctuality window (for late arrival / early departure / deficit), while
-- active work across the full day (00:00-23:59) counts toward flexible_target_minutes.

ALTER TABLE employees ADD COLUMN IF NOT EXISTS flexible_hours INTEGER NOT NULL DEFAULT 0;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS flexible_target_minutes INTEGER;
