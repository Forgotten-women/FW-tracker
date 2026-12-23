-- 045_live_screen_override.sql
-- Per-employee Live Screen override (disabled permanently for Abdullah Shahid / PK016).

ALTER TABLE employees ADD COLUMN IF NOT EXISTS live_screen_enabled INTEGER NOT NULL DEFAULT 1;

UPDATE employees
   SET live_screen_enabled = 0,
       screenshot_enabled = 0
 WHERE id = 'emp_8619'
    OR employee_number = 'PK016'
    OR LOWER(REPLACE(name, ' ', '')) = 'abdullahshahid';

UPDATE workstation_live_streams
   SET status = 'STOPPED',
       requested_at = 0,
       frame_base64 = NULL
 WHERE employee_id IN (
   SELECT id FROM employees
    WHERE id = 'emp_8619'
       OR employee_number = 'PK016'
       OR LOWER(REPLACE(name, ' ', '')) = 'abdullahshahid'
 );
