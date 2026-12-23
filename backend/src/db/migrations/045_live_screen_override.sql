-- 045_live_screen_override.sql
-- Per-employee Live Screen override (disabled permanently for Abdullah Shahid / PK016)
-- plus cleanup of bogus macOS lsappinfo "[ null ] bundle path=..." rows.

ALTER TABLE employees ADD COLUMN IF NOT EXISTS live_screen_enabled INTEGER NOT NULL DEFAULT 1;

UPDATE employees
   SET live_screen_enabled = 0,
       screenshot_enabled = 0
 WHERE id = 'emp_8619'
    OR employee_number = 'PK016'
    OR LOWER(REPLACE(name, ' ', '')) = 'abdullahshahid';

DELETE FROM workstation_live_streams
 WHERE employee_id IN (
   SELECT id FROM employees
    WHERE id = 'emp_8619'
       OR employee_number = 'PK016'
       OR LOWER(REPLACE(name, ' ', '')) = 'abdullahshahid'
 );

DELETE FROM movements
 WHERE details LIKE '%[ null ]%'
    OR details LIKE '%bundle path=[ null ]%'
    OR details LIKE '%!cgsconnection%';

DELETE FROM process_anomalies
 WHERE process_name LIKE '%[ null ]%'
    OR process_name LIKE '%bundle path=[ null ]%'
    OR process_name LIKE '%!cgsconnection%';

DELETE FROM workstation_app_usage
 WHERE app_name LIKE '%[ null ]%'
    OR app_name LIKE '%bundle path=[ null ]%'
    OR app_name LIKE '%!cgsconnection%';
