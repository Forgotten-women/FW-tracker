// Admin API. Every route requires the admin key and every mutation is audited.
//
// This is where employee management moved to. It used to be unauthenticated on
// /api/attendance, alongside a /reset-logs endpoint that destroyed the whole
// payroll record with no backup and no audit entry.

const express = require('express');
const router = express.Router();
const crypto = require('crypto');

const { db, tx, audit, backup } = require('../db');
const { requireAdmin, newEnrollmentCode, issueSseTicket } = require('../middleware/auth');
const P = require('../domain/presence');
const bindings = require('../domain/bindings');
const L = require('../domain/leave');
const T = require('../util/time');
const { config } = require('../config');
const liveFrame = require('../lib/liveFrame');
const liveDoorbell = require('../lib/liveDoorbell');
const liveView = require('../domain/liveView');

// --- Public Microsoft 365 OAuth 2.0 Callback (Browser Redirect from Microsoft) ---
function getMicrosoftRedirectUri(req) {
  if (req.query && req.query.redirectUri) {
    const qUri = String(req.query.redirectUri).trim();
    if (qUri.startsWith('http://') || qUri.startsWith('https://')) {
      return qUri;
    }
  }
  const host = req.get('x-forwarded-host') || req.get('host') || '';
  if (
    process.env.NODE_ENV === 'production' ||
    !host ||
    host.includes('fwtracker.tech') ||
    host.startsWith('backend') ||
    host.includes('backend:5000') ||
    host.includes('localhost') ||
    host.includes('127.0.0.1')
  ) {
    return 'https://api.fwtracker.tech/api/admin/email/microsoft/callback';
  }
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  return `${proto}://${host}/api/admin/email/microsoft/callback`;
}

router.get('/email/microsoft/callback', async (req, res) => {
  const mailer = require('../domain/mailer');
  const { code, error, error_description } = req.query;

  const dashboardUrl = process.env.DASHBOARD_ORIGIN || 'https://fwtracker.tech';

  if (error) {
    const msg = error_description || error || 'Microsoft login was cancelled or denied.';
    return res.redirect(`${dashboardUrl}/?tab=settings&ms_oauth=error&error=${encodeURIComponent(msg)}`);
  }

  if (!code) {
    return res.redirect(`${dashboardUrl}/?tab=settings&ms_oauth=error&error=${encodeURIComponent('No authorization code received from Microsoft.')}`);
  }

  try {
    const redirectUri = getMicrosoftRedirectUri(req);
    const result = await mailer.handleMicrosoftOAuthCallback(String(code), redirectUri);
    return res.redirect(`${dashboardUrl}/?tab=settings&ms_oauth=success&email=${encodeURIComponent(result.accountEmail || '')}`);
  } catch (err) {
    return res.redirect(`${dashboardUrl}/?tab=settings&ms_oauth=error&error=${encodeURIComponent(err.message)}`);
  }
});

router.use(requireAdmin);

const CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// --- employees -------------------------------------------------------------

router.get('/employees', async (req, res) => {
  const rows = await db.prepare(`
    SELECT e.*,
           ep.personal_email,
           COALESCE(er.job_title, e.role) AS effective_job_title,
           er.start_date AS employment_start_date,
           sh.amount AS base_salary,
           sh.currency AS salary_currency,
           sh.daily_rate AS salary_daily_rate,
           (SELECT COUNT(*) FROM devices d WHERE d.employee_id = e.id AND d.revoked_at IS NULL) AS device_count
    FROM employees e
    LEFT JOIN employee_personal ep ON ep.employee_id = e.id
    LEFT JOIN LATERAL (
      SELECT job_title, start_date FROM employment_records
      WHERE employee_id = e.id AND effective_to IS NULL
      ORDER BY effective_from DESC
      LIMIT 1
    ) er ON TRUE
    LEFT JOIN LATERAL (
      SELECT amount, currency, daily_rate FROM salary_history
      WHERE employee_id = e.id AND effective_to IS NULL
      ORDER BY effective_from DESC
      LIMIT 1
    ) sh ON TRUE
    ORDER BY e.active DESC, e.name
  `).all();
  // Salary is shown only to accounts holding the Payroll tab (or the legacy key).
  const seesSalary = !req.dashboardAuthorized || req.auth.permissions.has('employee.salary.read');
  res.json({
    status: 'SUCCESS',
    employees: rows.map(r => ({
      id: r.id,
      name: r.name,
      role: r.effective_job_title || r.role,
      employeeNumber: r.employee_number || null,
      workEmail: r.work_email || null,
      personalEmail: r.personal_email || null,
      active: !!r.active,
      employmentStatus: r.employment_status === 'Left employment' ? 'Former employee' : (r.employment_status || (r.active ? 'Active' : 'Former employee')),
      finalEmploymentDate: r.final_employment_date || null,
      formerPending: Number(r.former_pending) === 1,
      deviceCount: r.device_count,
      baseSalary: !seesSalary ? null : (r.base_salary !== null && r.base_salary !== undefined ? Number(r.base_salary) : null),
      currency: !seesSalary ? null : (r.salary_currency || null),
      dailyRate: !seesSalary ? null : (r.salary_daily_rate !== null && r.salary_daily_rate !== undefined ? Number(r.salary_daily_rate) : null),
      startDate: r.employment_start_date || null,
      appTrackingEnabled: r.app_tracking_enabled !== 0,
      createdAt: T.displayTime(r.created_at),
    })),
  });
});

router.post('/employees', async (req, res) => {
  const { name, role, baseSalary, currency, startDate, reason } = req.body || {};
  let { employeeNumber } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ status: 'ERROR', message: 'Employee name is required.' });
  }

  const people = require('../domain/people');
  if (employeeNumber && String(employeeNumber).trim()) {
    employeeNumber = String(employeeNumber).trim().toUpperCase();
    const existing = await db.prepare('SELECT id FROM employees WHERE UPPER(employee_number) = ?').get(employeeNumber);
    if (existing) {
      return res.status(409).json({ status: 'ERROR', message: 'Employee ID already assigned. Please use a new Employee ID.' });
    }
  } else {
    employeeNumber = await people.nextEmployeeNumber();
  }

  const id = 'emp_' + crypto.randomBytes(6).toString('hex');
  const nowMs = T.now();
  const employee = {
    id,
    name: String(name).trim(),
    role: String(role || 'Team Member').trim(),
    employeeNumber,
  };
  const PR = require('../domain/payroll');

  await tx(async () => {
    await db.prepare('INSERT INTO employees (id,name,role,active,employee_number,created_at,updated_at) VALUES (?,?,?,1,?,?,?)')
      .run(employee.id, employee.name, employee.role, employeeNumber, nowMs, nowMs);

    if (startDate) {
      await db.prepare(`
        INSERT INTO employment_records
          (id, employee_id, job_title, employment_type, start_date, effective_from, created_at, created_by, change_reason)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(
        'er_' + crypto.randomBytes(6).toString('hex'),
        id,
        employee.role,
        'Full-time',
        startDate,
        startDate,
        nowMs,
        'admin',
        reason || 'Initial employment record'
      );
    }

    if (baseSalary !== undefined && baseSalary !== null && Number(baseSalary) > 0) {
      await PR.setSalary({
        employeeId: id,
        amount: Number(baseSalary),
        currency: currency || 'PKR',
        effectiveFrom: startDate || T.dateKey(),
        reason: reason || 'Initial base salary on onboarding',
        actor: (req.auth && req.auth.actor) || 'admin',
      });
    }

    await audit({ actor: (req.auth && req.auth.actor) || 'admin', action: 'EMPLOYEE_CREATED', targetType: 'employee', targetId: id, after: employee });
  });

  if (startDate) {
    try {
      await L.accrue(id, T.dateKey());
    } catch (_) {}
  }

  res.status(201).json({ status: 'SUCCESS', employee });
});

router.patch('/employees/:id', async (req, res) => {
  const before = await db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!before) return res.status(404).json({ status: 'ERROR', message: 'No such employee.' });

  if (req.body?.employeeNumber !== undefined && req.body.employeeNumber !== before.employee_number) {
    return res.status(400).json({ status: 'ERROR', message: 'Employee ID is permanent and cannot be modified.' });
  }
  if (req.body?.employee_number !== undefined && req.body.employee_number !== before.employee_number) {
    return res.status(400).json({ status: 'ERROR', message: 'Employee ID is permanent and cannot be modified.' });
  }

  const name = req.body?.name !== undefined ? String(req.body.name).trim() : before.name;
  const role = req.body?.role !== undefined ? String(req.body.role).trim() : before.role;
  const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : before.active;

  const workEmail = req.body?.workEmail !== undefined
    ? (req.body.workEmail ? String(req.body.workEmail).trim().toLowerCase() : null)
    : (req.body?.work_email !== undefined ? (req.body.work_email ? String(req.body.work_email).trim().toLowerCase() : null) : before.work_email);

  const personalEmail = req.body?.personalEmail !== undefined
    ? (req.body.personalEmail ? String(req.body.personalEmail).trim() : null)
    : (req.body?.personal_email !== undefined ? (req.body.personal_email ? String(req.body.personal_email).trim() : null) : undefined);

  await tx(async () => {
    await db.prepare('UPDATE employees SET name=?, role=?, active=?, work_email=?, updated_at=? WHERE id=?')
      .run(name, role, active, workEmail, T.now(), req.params.id);

    if (personalEmail !== undefined) {
      await db.prepare(`
        INSERT INTO employee_personal (employee_id, personal_email, updated_at, updated_by)
        VALUES (?, ?, ?, 'admin')
        ON CONFLICT(employee_id) DO UPDATE SET personal_email = excluded.personal_email, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `).run(req.params.id, personalEmail, T.now());
    }

    await audit({
      actor: (req.auth && req.auth.actor) || 'admin', action: 'EMPLOYEE_UPDATED', targetType: 'employee', targetId: req.params.id,
      before: { name: before.name, role: before.role, active: !!before.active, workEmail: before.work_email },
      after: { name, role, active: !!active, workEmail },
    });
  });

  res.json({
    status: 'SUCCESS',
    employee: { id: req.params.id, name, role, employeeNumber: before.employee_number, workEmail, personalEmail, active: !!active },
  });
});

router.patch('/employees/:id/app-tracking', async (req, res) => {
  const before = await db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!before) return res.status(404).json({ status: 'ERROR', message: 'No such employee.' });

  const enabled = req.body?.enabled !== undefined
    ? (req.body.enabled ? 1 : 0)
    : (req.body?.appTrackingEnabled !== undefined ? (req.body.appTrackingEnabled ? 1 : 0) : 1);

  await db.prepare('UPDATE employees SET app_tracking_enabled = ?, updated_at = ? WHERE id = ?')
    .run(enabled, T.now(), req.params.id);

  await audit({
    actor: (req.auth && req.auth.actor) || 'admin', action: 'EMPLOYEE_APP_TRACKING_TOGGLED', targetType: 'employee', targetId: req.params.id,
    before: { appTrackingEnabled: before.app_tracking_enabled !== 0 },
    after: { appTrackingEnabled: enabled === 1 },
  });

  res.json({
    status: 'SUCCESS',
    employeeId: req.params.id,
    appTrackingEnabled: enabled === 1,
    message: `Application tracking for ${before.name} has been ${enabled === 1 ? 'enabled' : 'disabled'}.`,
  });
});

router.patch('/employees/:id/employment', async (req, res) => {
  const employeeId = req.params.id;
  const employee = await db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
  if (!employee) return res.status(404).json({ status: 'ERROR', message: 'No such employee.' });

  const { startDate, reason = 'Correcting join date' } = req.body || {};
  if (!startDate || !String(startDate).trim()) {
    return res.status(400).json({ status: 'ERROR', message: 'startDate is required (YYYY-MM-DD).' });
  }

  const cleanStartDate = String(startDate).trim();

  // Find earliest (initial) employment_records row for this employee
  const earliestRecord = await db.prepare(`
    SELECT * FROM employment_records
    WHERE employee_id = ?
    ORDER BY created_at ASC, start_date ASC
    LIMIT 1
  `).get(employeeId);

  const nowMs = T.now();

  await tx(async () => {
    if (earliestRecord) {
      await db.prepare(`
        UPDATE employment_records
        SET start_date = ?, effective_from = ?, change_reason = ?
        WHERE id = ?
      `).run(cleanStartDate, cleanStartDate, reason, earliestRecord.id);

      await audit({
        actor: (req.auth && req.auth.actor) || 'admin',
        action: 'START_DATE_UPDATED',
        targetType: 'employee',
        targetId: employeeId,
        before: { startDate: earliestRecord.start_date },
        after: { startDate: cleanStartDate, reason },
      });
    } else {
      const recId = 'er_' + crypto.randomBytes(6).toString('hex');
      await db.prepare(`
        INSERT INTO employment_records
          (id, employee_id, job_title, employment_type, start_date, effective_from, created_at, created_by, change_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(recId, employeeId, employee.role || 'Team Member', 'Full-time', cleanStartDate, cleanStartDate, nowMs, 'admin', reason);

      await audit({
        actor: (req.auth && req.auth.actor) || 'admin',
        action: 'START_DATE_UPDATED',
        targetType: 'employee',
        targetId: employeeId,
        before: null,
        after: { startDate: cleanStartDate, reason },
      });
    }

    // Keep earliest salary record effective_from in sync with employment start date
    const earliestSalary = await db.prepare(`
      SELECT id, effective_from FROM salary_history
      WHERE employee_id = ?
      ORDER BY created_at ASC, effective_from ASC
      LIMIT 1
    `).get(employeeId);

    if (earliestSalary) {
      await db.prepare(`
        UPDATE salary_history
        SET effective_from = ?
        WHERE id = ?
      `).run(cleanStartDate, earliestSalary.id);
    }
  });

  try {
    await db.prepare("DELETE FROM leave_accrual_ledger WHERE employee_id = ? AND entry_type = 'ACCRUAL'").run(employeeId);
    await L.accrue(employeeId, T.dateKey());
  } catch (err) {
    console.error('Error re-accruing leave for employee:', err);
  }

  const updatedRecord = await db.prepare(`
    SELECT * FROM employment_records
    WHERE employee_id = ?
    ORDER BY created_at ASC, start_date ASC
    LIMIT 1
  `).get(employeeId);

  res.json({
    status: 'SUCCESS',
    message: 'Start date updated successfully.',
    record: updatedRecord,
  });
});

router.post('/employees/:id/status', async (req, res) => {
  const people = require('../domain/people');
  try {
    const result = await people.setStatus({
      employeeId: req.params.id,
      status: req.body?.status,
      effectiveDate: req.body?.effectiveDate || null,
      finalEmploymentDate: req.body?.finalEmploymentDate || null,
      reason: req.body?.reason,
      approvedBy: req.body?.approvedBy || null,
      actor: (req.auth && req.auth.actor) || 'admin',
    });
    res.json({ status: 'SUCCESS', ...result });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

// GET /api/admin/former-employees?q= - employees whose employment has ended,
// kept apart from the live workforce (search: name, ID, role, dates).
router.get('/former-employees', async (req, res) => {
  const people = require('../domain/people');
  try {
    const rows = await people.listFormerEmployees({ q: req.query.q || '' });
    res.json({ status: 'SUCCESS', count: rows.length, employees: rows });
  } catch (err) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

router.delete('/employees/:id', async (req, res) => {
  return res.status(400).json({
    status: 'ERROR',
    message: 'Permanent deletion of employee records is strictly prohibited to preserve historical attendance, payroll, leave, and audit integrity. Every Employee ID must remain attached to its historical record and cannot be deleted or reissued. To disconnect the mobile app, use "Unpair App"; to mark an employee departure, change their status to "Former employee".',
  });
});

router.post('/employees/:id/unpair-devices', async (req, res) => {
  const people = require('../domain/people');
  try {
    const result = await people.unpairEmployeeDevices({
      employeeId: req.params.id,
      actor: (req.auth && req.auth.actor) || 'admin',
    });
    res.json({ status: 'SUCCESS', ...result });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

// --- enrolment codes -------------------------------------------------------

// Hand the returned code to the employee. It is single-use and expires in 24h.
router.post('/employees/:id/enrollment-code', async (req, res) => {
  const employee = await db.prepare('SELECT * FROM employees WHERE id = ?').get(req.params.id);
  if (!employee) return res.status(404).json({ status: 'ERROR', message: 'No such employee.' });
  if (!employee.active) return res.status(400).json({ status: 'ERROR', message: 'Employee is inactive.' });

  const { code, hash } = newEnrollmentCode();
  const nowMs = T.now();
  const expiresAt = nowMs + CODE_TTL_MS;

  await tx(async () => {
    await db.prepare('INSERT INTO enrollment_codes (code_hash, employee_id, created_at, expires_at) VALUES (?,?,?,?)')
      .run(hash, employee.id, nowMs, expiresAt);
    // The code itself is never written to the audit log - only the fact one
    // was issued. Only its hash is stored.
    await audit({ actor: (req.auth && req.auth.actor) || 'admin', action: 'ENROLLMENT_CODE_ISSUED', targetType: 'employee', targetId: employee.id });
  });

  res.status(201).json({
    status: 'SUCCESS',
    code,
    employee: { id: employee.id, name: employee.name },
    expiresAt,
    expiresAtDisplay: `${T.displayDate(expiresAt)} at ${T.displayTime(expiresAt)}`,
    message: 'Single-use code. Give it to the employee to enter in the app.',
  });
});

// --- devices & workstations -------------------------------------------------

router.get('/devices', async (req, res) => {
  const rows = await db.prepare(`
    SELECT d.*, e.name AS employee_name FROM devices d
    JOIN employees e ON e.id = d.employee_id ORDER BY d.enrolled_at DESC
  `).all();
  res.json({
    status: 'SUCCESS',
    devices: rows.map(d => ({
      id: d.id, employeeId: d.employee_id, employeeName: d.employee_name,
      platform: d.platform, model: d.model, label: d.label,
      lastSeen: d.last_seen_at ? T.displayTime(d.last_seen_at) : 'never',
      revoked: !!d.revoked_at,
    })),
  });
});

router.get('/employees/:id/devices', async (req, res) => {
  try {
    const employee = await db.prepare('SELECT id, name, employee_number FROM employees WHERE id = ?').get(req.params.id);
    if (!employee) return res.status(404).json({ status: 'ERROR', message: 'No such employee.' });

    const rows = await db.prepare(`
      SELECT d.*, 
             dt.last_used_at,
             dt.issued_at AS token_issued_at
      FROM devices d
      LEFT JOIN device_tokens dt ON dt.device_id = d.id AND dt.revoked_at IS NULL
      WHERE d.employee_id = ? AND d.revoked_at IS NULL
      ORDER BY COALESCE(d.last_seen_at, dt.last_used_at, d.enrolled_at) DESC
    `).all(req.params.id);

    const nowMs = T.now();
    const seenDeviceIds = new Set();
    const devices = [];

    for (const d of rows) {
      if (seenDeviceIds.has(d.id)) continue;
      seenDeviceIds.add(d.id);

      const lastActiveMs = d.last_seen_at || d.last_used_at || null;
      const isRecentlyActive = lastActiveMs ? (nowMs - lastActiveMs) < 24 * 60 * 60 * 1000 : false;
      devices.push({
        id: d.id,
        employeeId: d.employee_id,
        platform: d.platform,
        model: d.model || 'Handset',
        label: d.label || null,
        enrolledAt: d.enrolled_at ? T.displayDate(d.enrolled_at) : 'Unknown',
        lastSeenAt: lastActiveMs,
        lastSeen: lastActiveMs ? `${T.displayDate(lastActiveMs)} at ${T.displayTime(lastActiveMs)}` : 'Never',
        isRecentlyActive,
      });
    }

    res.json({
      status: 'SUCCESS',
      employee: {
        id: employee.id,
        name: employee.name,
        employeeNumber: employee.employee_number || null,
      },
      devices,
    });
  } catch (err) {
    console.error('Error fetching employee devices:', err);
    res.status(500).json({ status: 'ERROR', message: err.message || 'Failed to load employee devices' });
  }
});

router.get('/workstations', async (req, res) => {
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);
  let rows;
  try {
    rows = await db.prepare(`
      SELECT ws.*, e.name AS employee_name, e.role AS employee_role, e.employee_number,
             COALESCE(e.live_screen_enabled, 1) AS live_screen_enabled,
             d.platform, d.model, d.label
      FROM workstation_sessions ws
      JOIN employees e ON e.id = ws.employee_id
      JOIN devices d ON d.id = ws.device_id
      WHERE ws.session_date = ? AND d.revoked_at IS NULL
      ORDER BY ws.last_heartbeat_at DESC
    `).all(dateKey);
  } catch {
    rows = await db.prepare(`
      SELECT ws.*, e.name AS employee_name, e.role AS employee_role, e.employee_number,
             d.platform, d.model, d.label
      FROM workstation_sessions ws
      JOIN employees e ON e.id = ws.employee_id
      JOIN devices d ON d.id = ws.device_id
      WHERE ws.session_date = ? AND d.revoked_at IS NULL
      ORDER BY ws.last_heartbeat_at DESC
    `).all(dateKey);
  }

  // Synchronize break records for today (from mobile check-ins / HR breaks)
  const breakRows = await db.prepare(`
    SELECT employee_id, started_at, ended_at, actual_minutes
    FROM break_records
    WHERE date_key = ?
  `).all(dateKey);

  const breaksByEmp = new Map();
  for (const br of breakRows) {
    const mins = br.ended_at
      ? (br.actual_minutes != null ? br.actual_minutes : Math.round((br.ended_at - br.started_at) / 60000))
      : Math.max(0, Math.round((nowMs - br.started_at) / 60000));
    breaksByEmp.set(br.employee_id, (breaksByEmp.get(br.employee_id) || 0) + mins);
  }

  // Fetch verified in-office presence session stats for today
  const attRows = await db.prepare(`
    SELECT employee_id, total_minutes, first_in_at, last_active_at
    FROM attendance_days
    WHERE date_key = ?
  `).all(dateKey);
  const attByEmp = new Map(attRows.map(a => [a.employee_id, a]));
  const agentInfos = await liveFrame.getAgentInfos(rows.map(r => r.device_id));

  res.json({
    status: 'SUCCESS',
    dateKey,
    workstations: rows.map(r => {
      const mobileBreakMins = breaksByEmp.get(r.employee_id) || 0;
      const wsBreakMins = Math.round((r.break_seconds || 0) / 60);
      const totalBreakMins = Math.max(wsBreakMins, mobileBreakMins);
      const att = attByEmp.get(r.employee_id);
      const presenceMins = att ? Math.round(att.total_minutes || 0) : 0;

      const timeSinceHeartbeat = nowMs - (r.last_heartbeat_at || 0);
      let effectiveStatus = r.status;
      if (timeSinceHeartbeat > 10 * 60 * 1000) {
        effectiveStatus = 'OFFLINE';
      } else if (timeSinceHeartbeat > 2 * 60 * 1000 && effectiveStatus === 'ACTIVE') {
        effectiveStatus = 'AWAY';
      }

      const verifiedMins = Math.round((r.active_seconds || 0) / 60);
      const unverifiedMins = Math.round((r.unverified_seconds || 0) / 60);
      const totalActiveMins = verifiedMins + unverifiedMins;

      return {
        id: r.id,
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        employeeRole: r.employee_role,
        deviceId: r.device_id,
        platform: r.platform,
        model: r.model,
        label: r.label,
        status: effectiveStatus,
        activeMinutes: totalActiveMins,
        verifiedActiveMinutes: verifiedMins,
        unverifiedMinutes: unverifiedMins,
        idleMinutes: Math.floor((r.idle_seconds || 0) / 60),
        breakMinutes: totalBreakMins,
        presenceMinutes: presenceMins,
        inOffice: timeSinceHeartbeat <= 10 * 60 * 1000 && !!r.in_office,
        lockState: r.lock_state,
        connectedBssid: r.connected_bssid,
        lastHeartbeat: T.displayTime(r.last_heartbeat_at),
        agentVersion: agentInfos.get(r.device_id)?.version || null,
        screenPermission: liveFrame.screenPermissionOf(agentInfos.get(r.device_id), r.platform),
        liveScreenEnabled: !liveView.isEmployeeRowBlocked(r),
      };
    }),
  });
});

router.get('/anomalies', async (req, res) => {
  const rows = await db.prepare(`
    SELECT pa.*, e.name AS employee_name, d.model, d.platform
    FROM process_anomalies pa
    JOIN employees e ON e.id = pa.employee_id
    JOIN devices d ON d.id = pa.device_id
    ORDER BY pa.detected_at DESC
    LIMIT 100
  `).all();

  res.json({
    status: 'SUCCESS',
    anomalies: rows.map(r => ({
      id: r.id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      deviceModel: r.model,
      platform: r.platform,
      processName: r.process_name,
      windowTitle: r.window_title,
      durationMinutes: Math.round(r.duration_seconds / 60),
      detectedAt: T.displayTime(r.detected_at),
      detectedDate: T.displayDate(r.detected_at),
      resolved: !!r.resolved,
      notes: r.notes,
    })),
  });
});

// ---------------------------------------------------------------------------
// Workstation Live Screen Telemetry (Admin On-Demand)
// ---------------------------------------------------------------------------

// A live-view session, as the viewer sees it:
//
//   request-stream  -> writes the request (the lease) and rings the laptop's
//                      doorbell (lib/liveDoorbell.js) so it starts at once
//   live-frame      -> polled ~1/s by the viewer; renews the lease, returns the
//                      latest frame, or -- when there isn't one -- a `phase`
//                      saying exactly why, instead of an endless spinner
//   stop-stream     -> ends the lease; the agent learns on its next frame
//
// Phases: LIVE | STARTING (laptop acknowledged, first frame on its way) |
// WAITING (laptop hasn't checked in yet) | OFFLINE | PAUSED_BREAK |
// OUTSIDE_HOURS | ENDED.

const LEASE_RENEW_EVERY_MS = 5 * 1000;
const FRAME_FRESH_MS = 10 * 1000;

function liveStoreWarning(frameStore) {
  // The in-memory fallback can't carry a frame from the instance the agent
  // uploaded to over to the one the viewer is polling -- on Vercel that is
  // most requests, which looks exactly like "the stream never starts".
  if (frameStore === 'memory' && process.env.VERCEL) {
    return 'LIVE_STORE_NOT_SHARED';
  }
  return null;
}

router.post('/workstations/:deviceId/request-stream', async (req, res) => {
  const { deviceId } = req.params;
  const nowMs = T.now();

  try {
    const dev = await db.prepare('SELECT employee_id FROM devices WHERE id = ? AND revoked_at IS NULL').get(deviceId);
    if (!dev) {
      return res.status(404).json({ status: 'ERROR', message: 'Workstation device not found or revoked.' });
    }

    if (await liveView.isDisabledForEmployee(dev.employee_id, nowMs)) {
      await liveFrame.clearFrame(deviceId);
      liveView.forget(deviceId, dev.employee_id);
      return res.status(403).json({
        status: 'FORBIDDEN',
        code: 'LIVE_SCREEN_DISABLED',
        message: 'Live screen is disabled for this employee.',
      });
    }

    await liveView.ensureLiveStreamTable();
    await db.prepare(`
      INSERT INTO workstation_live_streams (device_id, employee_id, requested_at, last_frame_at, frame_base64, status, updated_at)
      VALUES (?, ?, ?, NULL, NULL, 'ACTIVE', ?)
      ON CONFLICT (device_id) DO UPDATE SET
        requested_at = EXCLUDED.requested_at,
        status = 'ACTIVE',
        updated_at = EXCLUDED.updated_at
    `).run(deviceId, dev.employee_id, nowMs, nowMs);

    // A new session starts clean: no acknowledgement or frame left over from
    // the last one to make the viewer think the laptop has already answered.
    await liveFrame.clearFrame(deviceId);
    liveView.forget(deviceId);

    const rang = await liveDoorbell.ring(deviceId);
    const frameStore = liveFrame.storeKind();
    const realtime = liveDoorbell.clientConfigFor(deviceId);

    res.json({
      status: 'SUCCESS',
      message: 'Live screen stream requested successfully.',
      doorbell: rang ? 'SENT' : (liveDoorbell.isConfigured() ? 'FAILED' : 'UNAVAILABLE'),
      frameStore,
      realtime,
      warning: liveStoreWarning(frameStore),
    });
  } catch (err) {
    console.error('[admin/request-stream] error:', err);
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

router.get('/workstations/:deviceId/live-frame', async (req, res) => {
  const { deviceId } = req.params;
  const nowMs = T.now();
  // The viewer sends the timestamp of the frame it is showing; if nothing
  // newer exists the image is left out, so a static screen costs a few bytes
  // a second instead of the whole JPEG again.
  const since = Number(req.query.since) || 0;
  const frameStore = liveFrame.storeKind();

  try {
    const dev = await db.prepare('SELECT employee_id FROM devices WHERE id = ?').get(deviceId);
    if (!dev) {
      return res.status(404).json({ status: 'ERROR', message: 'Workstation device not found.' });
    }

    if (await liveView.isDisabledForEmployee(dev.employee_id, nowMs)) {
      await liveFrame.clearFrame(deviceId);
      return res.status(403).json({
        status: 'FORBIDDEN',
        phase: 'ENDED',
        active: false,
        frameBase64: null,
        message: 'Live screen is disabled for this employee.',
      });
    }

    // Keep the request alive while the viewer is open -- a conditional write
    // at most every few seconds, not an UPDATE on every poll.
    await liveView.ensureLiveStreamTable();
    await db.prepare(`
      UPDATE workstation_live_streams SET requested_at = ?, updated_at = ?
      WHERE device_id = ? AND status = 'ACTIVE' AND requested_at < ?
    `).run(nowMs, nowMs, deviceId, nowMs - LEASE_RENEW_EVERY_MS);

    const state = await liveFrame.getState(deviceId);
    const frameAt = state.frame ? (state.frame.at || nowMs) : null;
    const lastActivityAt = Math.max(frameAt || 0, state.aliveAt || 0) || null;
    const devPlatform = state.agent ? (await db.prepare('SELECT platform FROM devices WHERE id = ?').get(deviceId))?.platform : null;
    const agent = state.agent ? {
      version: state.agent.version || null,
      doorbell: Boolean(state.agent.doorbell),
      screenPermission: liveFrame.screenPermissionOf(state.agent, devPlatform),
    } : null;

    if (state.frame && lastActivityAt && nowMs - lastActivityAt < FRAME_FRESH_MS) {
      const unchanged = Boolean(since && frameAt <= since);
      return res.json({
        status: 'SUCCESS',
        phase: 'LIVE',
        active: true,
        frameBase64: unchanged ? null : state.frame.img,
        unchanged,
        lastFrameAt: frameAt,
        lastActivityAt,
        isBreak: false,
        breakMessage: null,
        agent,
        frameStore,
      });
    }

    const [streamRow, permission, lastSeenAt] = await Promise.all([
      db.prepare('SELECT requested_at, status FROM workstation_live_streams WHERE device_id = ?').get(deviceId),
      liveView.permission(dev.employee_id, deviceId, nowMs),
      liveView.lastHeartbeatAt(dev.employee_id, deviceId),
    ]);

    let phase;
    if (!streamRow || streamRow.status !== 'ACTIVE') phase = 'ENDED';
    else if (permission.onBreak) phase = 'PAUSED_BREAK';
    else if (permission.outsideWorkingHours) phase = 'OUTSIDE_HOURS';
    else if (!lastSeenAt || nowMs - lastSeenAt > liveView.OFFLINE_AFTER_MS) phase = 'OFFLINE';
    else if (state.ackAt) phase = 'STARTING';
    else phase = 'WAITING';

    res.json({
      status: 'SUCCESS',
      phase,
      active: false,
      frameBase64: null,
      lastFrameAt: frameAt,
      lastActivityAt,
      requestedAt: streamRow ? Number(streamRow.requested_at) || null : null,
      streamStatus: streamRow ? streamRow.status : 'OFFLINE',
      ackAt: state.ackAt,
      lastSeenAt,
      isBreak: permission.onBreak,
      breakMessage: permission.onBreak ? 'Employee is currently on break. Screen monitoring is paused for privacy.' : null,
      agent,
      doorbellConfigured: liveDoorbell.isConfigured(),
      frameStore,
      warning: liveStoreWarning(frameStore),
    });
  } catch (err) {
    console.error('[admin/live-frame] error:', err);
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

router.post('/workstations/:deviceId/stop-stream', async (req, res) => {
  const { deviceId } = req.params;
  const nowMs = T.now();

  try {
    await db.prepare(`
      UPDATE workstation_live_streams
      SET status = 'STOPPED', requested_at = 0, frame_base64 = NULL, updated_at = ?
      WHERE device_id = ?
    `).run(nowMs, deviceId);
    await liveFrame.clearFrame(deviceId);
    liveView.forget(deviceId);

    res.json({ status: 'SUCCESS', message: 'Stream stopped.' });
  } catch (err) {
    console.error('[admin/stop-stream] error:', err);
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

function normalizeAppName(name) {
  const trimmed = String(name || '').trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes('[ null ]') || lower.includes('bundle path=') || lower.includes('!cgsconnection')) {
    return 'Desktop Active';
  }
  if (lower === 'whatsapp.root' || lower === 'whatsapp.exe') return 'WhatsApp';
  if (lower === 'worksync' || lower === 'worksync.exe' || lower === 'office-tracker-desktop' || lower === 'office-tracker-desktop.exe') {
    return 'WorkSync';
  }
  return trimmed;
}

function categorizeApp(name) {
  const n = normalizeAppName(name).toLowerCase();
  if (n === 'whatsapp' || n === 'worksync' || n === 'desktop active') return 'APPLICATION';
  const hasBrowserTag = /\((chrome|edge|firefox|safari|brave|arc|opera|vivaldi|browser)\)/i.test(n);
  const hasDomainTld = /\.(com|org|net|io|app|co|uk|pk|ai|dev|tech|edu|gov|me|gg|tv|us|ca|au|de|fr|in|xyz|info|biz|cloud|so|sh|ly)(\b|\/|\s|$)/i.test(n);
  const isWeb = hasBrowserTag || hasDomainTld || n.includes('web browsing') || n.startsWith('http://') || n.startsWith('https://') || n.startsWith('localhost');
  return isWeb ? 'WEBSITE' : 'APPLICATION';
}

router.get('/app-usage', async (req, res) => {
  const nowMs = T.now();
  const dateKey = String(req.query.date || T.dateKey(nowMs));
  const rows = await db.prepare(`
    SELECT au.*, e.name AS employee_name, d.model, d.platform
    FROM workstation_app_usage au
    JOIN employees e ON e.id = au.employee_id
    JOIN devices d ON d.id = au.device_id
    WHERE au.session_date = ?
    ORDER BY au.active_seconds DESC
  `).all(dateKey);

  let wsRows = [];
  try {
    wsRows = await db.prepare(`
      SELECT employee_id, active_seconds, COALESCE(net_rx_bytes, 0) AS net_rx_bytes, COALESCE(net_tx_bytes, 0) AS net_tx_bytes
      FROM workstation_sessions
      WHERE session_date = ?
    `).all(dateKey);
  } catch {
    wsRows = await db.prepare(`
      SELECT employee_id, active_seconds, 0 AS net_rx_bytes, 0 AS net_tx_bytes
      FROM workstation_sessions
      WHERE session_date = ?
    `).all(dateKey);
  }
  const wsByEmp = new Map(wsRows.map(w => [w.employee_id, w.active_seconds]));
  const netByEmp = new Map(wsRows.map(w => [w.employee_id, { rxBytes: Number(w.net_rx_bytes) || 0, txBytes: Number(w.net_tx_bytes) || 0 }]));

  let domainRows = [];
  try {
    domainRows = await db.prepare(`
      SELECT du.*, e.name AS employee_name, d.model, d.platform
      FROM workstation_domain_usage du
      JOIN employees e ON e.id = du.employee_id
      JOIN devices d ON d.id = du.device_id
      WHERE du.session_date = ?
      ORDER BY du.active_seconds DESC
    `).all(dateKey);
  } catch {
    domainRows = [];
  }

  const mergedAppMap = new Map();
  for (const r of rows) {
    const cleanName = normalizeAppName(r.app_name);
    const key = `${r.employee_id}|${r.device_id}|${cleanName}`;
    const prev = mergedAppMap.get(key);
    if (prev) {
      prev.active_seconds += Number(r.active_seconds) || 0;
      prev.last_used_at = Math.max(Number(prev.last_used_at) || 0, Number(r.last_used_at) || 0);
    } else {
      mergedAppMap.set(key, { ...r, app_name: cleanName, active_seconds: Number(r.active_seconds) || 0 });
    }
  }
  const normalizedRows = Array.from(mergedAppMap.values()).sort((a, b) => b.active_seconds - a.active_seconds);

  res.json({
    status: 'SUCCESS',
    dateKey,
    appUsage: normalizedRows.map(r => ({
      id: r.id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      deviceModel: r.model,
      platform: r.platform,
      appName: r.app_name,
      category: categorizeApp(r.app_name),
      activeSeconds: r.active_seconds,
      activeMinutes: Math.round(r.active_seconds / 60),
      workstationActiveSeconds: wsByEmp.get(r.employee_id) || 0,
      netRxBytes: netByEmp.get(r.employee_id)?.rxBytes || 0,
      netTxBytes: netByEmp.get(r.employee_id)?.txBytes || 0,
      lastUsedAt: T.displayTime(r.last_used_at),
    })),
    domainUsage: domainRows.map(r => ({
      id: r.id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      deviceModel: r.model,
      platform: r.platform,
      domain: r.domain,
      browser: r.app_name,
      source: r.source,
      activeSeconds: Number(r.active_seconds) || 0,
      activeMinutes: Math.round((Number(r.active_seconds) || 0) / 60),
      bytesRx: Number(r.bytes_rx) || 0,
      bytesTx: Number(r.bytes_tx) || 0,
      connectionsCount: Number(r.connections_count) || 0,
      workstationActiveSeconds: wsByEmp.get(r.employee_id) || 0,
      lastVisitedAt: T.displayTime(r.last_visited_at),
    })),
  });
});

router.get('/employees/:id/app-backlog', async (req, res) => {
  const employeeId = req.params.id;
  const employee = await db.prepare('SELECT id, name, role, employee_number FROM employees WHERE id = ?').get(employeeId);
  if (!employee) return res.status(404).json({ status: 'ERROR', message: 'No such employee.' });

  const startDate = req.query.startDate ? String(req.query.startDate).trim() : null;
  const endDate = req.query.endDate ? String(req.query.endDate).trim() : null;

  let query = `
    SELECT au.session_date, au.app_name, SUM(au.active_seconds) AS active_seconds, MAX(au.last_used_at) AS last_used_at
    FROM workstation_app_usage au
    WHERE au.employee_id = ?
  `;
  const params = [employeeId];

  if (startDate) {
    query += ' AND au.session_date >= ? ';
    params.push(startDate);
  }
  if (endDate) {
    query += ' AND au.session_date <= ? ';
    params.push(endDate);
  }

  query += ' GROUP BY au.session_date, au.app_name ORDER BY au.session_date DESC, active_seconds DESC';

  const rows = await db.prepare(query).all(...params);

  let domainRows = [];
  try {
    let domQuery = `
      SELECT du.session_date, du.domain, du.app_name, MAX(du.source) AS source,
             SUM(du.active_seconds) AS active_seconds,
             SUM(du.bytes_rx) AS bytes_rx, SUM(du.bytes_tx) AS bytes_tx,
             MAX(du.last_visited_at) AS last_visited_at
      FROM workstation_domain_usage du
      WHERE du.employee_id = ?
    `;
    const domParams = [employeeId];
    if (startDate) {
      domQuery += ' AND du.session_date >= ? ';
      domParams.push(startDate);
    }
    if (endDate) {
      domQuery += ' AND du.session_date <= ? ';
      domParams.push(endDate);
    }
    domQuery += ' GROUP BY du.session_date, du.domain, du.app_name ORDER BY du.session_date DESC, active_seconds DESC';
    domainRows = await db.prepare(domQuery).all(...domParams);
  } catch {
    domainRows = [];
  }

  // Aggregate totals
  let totalActiveSeconds = 0;
  const appTotals = new Map();
  const dailyMap = new Map();

  for (const r of rows) {
    const s = Number(r.active_seconds) || 0;
    const cleanName = normalizeAppName(r.app_name);
    totalActiveSeconds += s;
    appTotals.set(cleanName, (appTotals.get(cleanName) || 0) + s);

    if (!dailyMap.has(r.session_date)) {
      dailyMap.set(r.session_date, {
        date: r.session_date,
        totalSeconds: 0,
        totalMinutes: 0,
        apps: [],
        domains: [],
      });
    }
    const day = dailyMap.get(r.session_date);
    day.totalSeconds += s;
    day.totalMinutes = Math.round(day.totalSeconds / 60);
    const existingDayApp = day.apps.find(a => a.appName === cleanName);
    if (existingDayApp) {
      existingDayApp.activeSeconds += s;
      existingDayApp.activeMinutes = Math.round(existingDayApp.activeSeconds / 60);
    } else {
      day.apps.push({
        appName: cleanName,
        activeSeconds: s,
        activeMinutes: Math.round(s / 60),
        lastUsedAt: T.displayTime(r.last_used_at),
      });
    }
  }

  let totalDomainSeconds = 0;
  const domainTotals = new Map();
  for (const d of domainRows) {
    const s = Number(d.active_seconds) || 0;
    totalDomainSeconds += s;
    const prev = domainTotals.get(d.domain) || { seconds: 0, bytesRx: 0, bytesTx: 0, browser: d.app_name, source: d.source };
    prev.seconds += s;
    prev.bytesRx += Number(d.bytes_rx) || 0;
    prev.bytesTx += Number(d.bytes_tx) || 0;
    if (d.source === 'EXTENSION') prev.source = 'EXTENSION';
    domainTotals.set(d.domain, prev);

    if (!dailyMap.has(d.session_date)) {
      dailyMap.set(d.session_date, {
        date: d.session_date,
        totalSeconds: 0,
        totalMinutes: 0,
        apps: [],
        domains: [],
      });
    }
    dailyMap.get(d.session_date).domains.push({
      domain: d.domain,
      browser: d.app_name,
      source: d.source,
      activeSeconds: s,
      activeMinutes: Math.round(s / 60),
      bytesRx: Number(d.bytes_rx) || 0,
      bytesTx: Number(d.bytes_tx) || 0,
      lastVisitedAt: T.displayTime(d.last_visited_at),
    });
  }

  const topApps = Array.from(appTotals.entries())
    .map(([appName, secs]) => ({
      appName,
      activeSeconds: secs,
      activeMinutes: Math.round(secs / 60),
      percentage: totalActiveSeconds > 0 ? Math.round((secs / totalActiveSeconds) * 100) : 0,
    }))
    .sort((a, b) => b.activeSeconds - a.activeSeconds);

  const topDomains = Array.from(domainTotals.entries())
    .map(([domain, info]) => ({
      domain,
      browser: info.browser,
      source: info.source,
      activeSeconds: info.seconds,
      activeMinutes: Math.round(info.seconds / 60),
      bytesRx: info.bytesRx,
      bytesTx: info.bytesTx,
      percentage: totalDomainSeconds > 0 ? Math.round((info.seconds / totalDomainSeconds) * 100) : 0,
    }))
    .sort((a, b) => b.activeSeconds - a.activeSeconds);

  res.json({
    status: 'SUCCESS',
    employee,
    range: { startDate, endDate },
    totalActiveSeconds,
    totalActiveMinutes: Math.round(totalActiveSeconds / 60),
    topApps,
    topDomains,
    dailyBreakdown: Array.from(dailyMap.values()),
  });
});

router.post('/anomalies/:id/resolve', async (req, res) => {
  await db.prepare('UPDATE process_anomalies SET resolved = 1 WHERE id = ?').run(req.params.id);
  res.json({ status: 'SUCCESS' });
});

// Revoking cuts the device off immediately: its token stops authenticating.
router.delete('/devices/:id', async (req, res) => {
  const device = await db.prepare('SELECT * FROM devices WHERE id = ?').get(req.params.id);
  if (!device) return res.status(404).json({ status: 'ERROR', message: 'No such device.' });

  const nowMs = T.now();
  await tx(async () => {
    await db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(nowMs, req.params.id);
    await db.prepare('UPDATE device_tokens SET revoked_at = ? WHERE device_id = ?').run(nowMs, req.params.id);
    // Otherwise the sensors would keep recognising this handset and recording
    // attendance for someone who has handed their phone back.
    await bindings.revokeForDevice(req.params.id, 'Device revoked by administrator');
    await audit({
      actor: (req.auth && req.auth.actor) || 'admin', action: 'DEVICE_REVOKED', targetType: 'device', targetId: req.params.id,
      before: { employeeId: device.employee_id, model: device.model },
    });
  });
  

  res.json({ status: 'SUCCESS', message: 'Device revoked.' });
});

// --- attendance corrections ------------------------------------------------

// Corrections are additive and attributable. The event log is never edited, so
// the original sensor record stays intact and the adjustment is visible next
// to it.
router.post('/attendance/:employeeId/:dateKey/adjust', async (req, res) => {
  const { employeeId, dateKey } = req.params;
  const minutes = Number(req.body?.minutes);
  const note = String(req.body?.note || '').trim();

  if (!Number.isFinite(minutes)) {
    return res.status(400).json({ status: 'ERROR', message: 'minutes must be a number (may be negative).' });
  }
  if (!note) {
    return res.status(400).json({ status: 'ERROR', message: 'A note explaining the adjustment is required.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return res.status(400).json({ status: 'ERROR', message: 'dateKey must be YYYY-MM-DD.' });
  }
  const employee = await db.prepare('SELECT * FROM employees WHERE id = ?').get(employeeId);
  if (!employee) return res.status(404).json({ status: 'ERROR', message: 'No such employee.' });

  const before = await P.deriveDay(employeeId, dateKey);
  const nowMs = T.now();

  await tx(async () => {
    await db.prepare(`
      INSERT INTO attendance_days (employee_id, date_key, adjustment_minutes, adjustment_note, derived_at)
      VALUES (?,?,?,?,?)
      ON CONFLICT(employee_id, date_key) DO UPDATE SET
        adjustment_minutes = excluded.adjustment_minutes,
        adjustment_note    = excluded.adjustment_note
    `).run(employeeId, dateKey, Math.round(minutes), note, nowMs);
    await audit({
      actor: (req.auth && req.auth.actor) || 'admin', action: 'ATTENDANCE_ADJUSTED',
      targetType: 'attendance', targetId: `${employeeId}/${dateKey}`,
      before: { totalMinutes: before.totalMinutes, adjustmentMinutes: before.adjustmentMinutes },
      after: { adjustmentMinutes: Math.round(minutes) },
      note,
    });
  });
  

  const after = await P.recomputeDay(employeeId, dateKey);
  res.json({ status: 'SUCCESS', attendance: await P.presentDay(after, employee) });
});

// --- audit, export, maintenance -------------------------------------------

router.get('/audit', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 1000);
  const rows = await db.prepare('SELECT * FROM audit_log ORDER BY at DESC LIMIT ?').all(limit);
  res.json({
    status: 'SUCCESS',
    entries: rows.map(r => ({
      at: T.displayTime(r.at), date: T.dateKey(r.at),
      actor: r.actor, action: r.action,
      target: r.target_id ? `${r.target_type}:${r.target_id}` : null,
      before: r.before_json ? JSON.parse(r.before_json) : null,
      after: r.after_json ? JSON.parse(r.after_json) : null,
      note: r.note,
    })),
  });
});

// CSV export for payroll.
router.get('/export', async (req, res) => {
  const from = String(req.query.from || T.dateKey());
  const to = String(req.query.to || T.dateKey());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    return res.status(400).json({ status: 'ERROR', message: 'from and to must be YYYY-MM-DD.' });
  }

  const rows = await db.prepare(`
    SELECT a.*, e.name, e.role FROM attendance_days a
    JOIN employees e ON e.id = a.employee_id
    WHERE a.date_key >= ? AND a.date_key <= ?
    ORDER BY a.date_key, e.name
  `).all(from, to);

  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['date,employee_id,employee_name,role,first_in,last_active,worked_minutes,adjustment_minutes,status,note'];
  for (const r of rows) {
    lines.push([
      r.date_key, r.employee_id, esc(r.name), esc(r.role),
      r.first_in_at ? T.displayTime(r.first_in_at) : '',
      r.last_active_at ? T.displayTime(r.last_active_at) : '',
      r.total_minutes, r.adjustment_minutes, r.status, esc(r.adjustment_note),
    ].join(','));
  }

  await audit({ actor: (req.auth && req.auth.actor) || 'admin', action: 'ATTENDANCE_EXPORTED', note: `${from}..${to}, ${rows.length} rows` });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="attendance-${from}_${to}.csv"`);
  res.send(lines.join('\n'));
});

// The audited replacement for the old unauthenticated /reset-logs. It takes a
// backup and deactivates employees; it never deletes attendance rows, because
// those are the payroll record.
router.post('/archive', async (req, res) => {
  const confirm = String(req.body?.confirm || '');
  if (confirm !== 'ARCHIVE') {
    return res.status(400).json({
      status: 'ERROR',
      message: 'Send {"confirm":"ARCHIVE"} to proceed. This deactivates all employees; attendance history is retained.',
    });
  }

  const backupPath = await backup();
  const nowMs = T.now();
  await tx(async () => {
    const affected = (await db.prepare('SELECT COUNT(*) c FROM employees WHERE active = 1').get()).c;
    await db.prepare('UPDATE employees SET active = 0, updated_at = ? WHERE active = 1').run(nowMs);
    await db.prepare('UPDATE devices SET revoked_at = ? WHERE revoked_at IS NULL').run(nowMs);
    await db.prepare('UPDATE device_tokens SET revoked_at = ? WHERE revoked_at IS NULL').run(nowMs);
    await audit({
      actor: (req.auth && req.auth.actor) || 'admin', action: 'ARCHIVE_ALL', targetType: 'database',
      after: { deactivatedEmployees: affected, backup: backupPath },
      note: 'Attendance history retained',
    });
  });
  

  res.json({ status: 'SUCCESS', message: 'All employees deactivated and devices revoked. Attendance history retained.', backup: backupPath });
});

router.post('/backup', async (req, res) => {
  const p = await backup();
  await audit({ actor: (req.auth && req.auth.actor) || 'admin', action: 'BACKUP_CREATED', note: p });
  res.json({ status: 'SUCCESS', backup: p });
});

// Rebuild every cached attendance day from the event log. Safe by design -
// the events are the source of truth, the cache is derived.
router.post('/recompute', async (req, res) => {
  const count = await P.recomputeAll();
  await audit({ actor: (req.auth && req.auth.actor) || 'admin', action: 'RECOMPUTE_ALL', note: `${count} employee-days` });
  res.json({ status: 'SUCCESS', recomputedDays: count });
});

router.get('/config', (req, res) => {
  res.json({
    status: 'SUCCESS',
    office: {
      name: config.office.officeName,
      timeZone: config.timeZone,
      networks: (config.office.networks || []).map(n => ({
        name: n.name, ssid: n.ssid, band: n.band,
        bssidCount: (n.bssids || []).length, subnets: n.subnets,
      })),
      activeThresholdMinutes: config.activeThresholdMinutes,
      gracePeriodMinutes: config.gracePeriodMinutes,
      maxSessionMinutes: config.maxSessionMinutes,
      bssidEnforced: config.bssidEnforced,
      retention: config.retention,
    },
  });
});

// --- org settings ----------------------------------------------------------

router.get('/settings', async (req, res) => {
  const rows = await db.prepare('SELECT * FROM org_settings').all();
  const settings = {};
  for (const r of rows) settings[r.key] = r.value;
  res.json({ status: 'SUCCESS', settings });
});

router.post('/settings', async (req, res) => {
  const { key, value } = req.body || {};
  if (!key || value === undefined) {
    return res.status(400).json({ status: 'ERROR', message: 'Key and value are required.' });
  }

  const before = await db.prepare('SELECT * FROM org_settings WHERE key = ?').get(key);
  const nowMs = T.now();
  await db.prepare(`
    INSERT INTO org_settings (key, value, updated_at, updated_by)
    VALUES (?, ?, ?, 'admin')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `).run(String(key).trim(), String(value), nowMs);

  await audit({
    actor: (req.auth && req.auth.actor) || 'admin',
    action: 'ORG_SETTING_UPDATED',
    targetType: 'setting',
    targetId: key,
    before: before ? { value: before.value } : null,
    after: { value: String(value) },
  });

  const events = require('../events');
  events.broadcast('SETTINGS_UPDATED', { key, value: String(value) });

  res.json({ status: 'SUCCESS', key, value: String(value) });
});

router.post('/settings/batch', async (req, res) => {
  const { settings } = req.body || {};
  if (!settings || typeof settings !== 'object') {
    return res.status(400).json({ status: 'ERROR', message: 'settings object is required.' });
  }

  const nowMs = T.now();
  await tx(async () => {
    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined || value === null) continue;
      await db.prepare(`
        INSERT INTO org_settings (key, value, updated_at, updated_by)
        VALUES (?, ?, ?, 'admin')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `).run(String(key).trim(), String(value), nowMs);
    }
  });

  const events = require('../events');
  events.broadcast('SETTINGS_UPDATED', { batch: true });

  const rows = await db.prepare('SELECT * FROM org_settings').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  res.json({ status: 'SUCCESS', settings: out });
});

router.get('/email/microsoft/auth-url', async (req, res) => {
  const mailer = require('../domain/mailer');
  try {
    const redirectUri = getMicrosoftRedirectUri(req);
    const stateToken = crypto.randomBytes(16).toString('hex');
    const url = await mailer.getMicrosoftAuthUrl(redirectUri, stateToken);
    res.json({ status: 'SUCCESS', url, redirectUri });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

router.post('/email/microsoft/disconnect', async (req, res) => {
  const mailer = require('../domain/mailer');
  try {
    const result = await mailer.disconnectMicrosoftOAuth();
    res.json(result);
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

router.post('/email/test', async (req, res) => {
  const mailer = require('../domain/mailer');
  try {
    const result = await mailer.testConnection(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

// Exchanges the admin key for a short-lived ticket the dashboard can pass to
// EventSource, which cannot set an Authorization header.
router.post('/sse-ticket', async (req, res) => {
  res.json({ status: 'SUCCESS', ...(await issueSseTicket()) });
});

module.exports = router;


