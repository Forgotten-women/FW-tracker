// HR Shift Management & Working Pattern Administration Routes
//
// Restricted strictly to HR/Admin. Employees cannot modify their own shift.
// Manages working patterns (e.g. 10:00-18:00, 11:00-19:00, 12:00-20:00)
// and assigns shifts and work mode (IN_OFFICE, REMOTE, HYBRID) to individual employees.

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { db, audit, tx } = require('../db');
const { requireRole, requireAdmin } = require('../middleware/auth');
const T = require('../util/time');
const schedule = require('../domain/schedule');

// All shift management routes require HR or System Admin privileges
router.use(requireRole('HR_ADMIN', 'SYSTEM_ADMIN', 'SUPER_ADMIN'));

// Any shift edit or assignment drops schedule.js's cached default pattern once
// the write has finished, so this instance applies it immediately (others
// within the cache's 60s TTL).
router.use((req, res, next) => {
  if (req.method !== 'GET') res.on('finish', () => schedule.invalidate());
  next();
});

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---------------------------------------------------------------------------
// GET /api/shifts - List all available shift patterns
// ---------------------------------------------------------------------------
router.get('/', async (req, res) => {
  try {
    const patterns = await db.prepare(`
      SELECT id, name, working_days, start_time, end_time,
             permitted_break_minutes, day_equivalent_minutes, grace_minutes,
             is_default, active, created_at
      FROM working_patterns
      ORDER BY is_default DESC, name ASC
    `).all();

    res.json({
      status: 'SUCCESS',
      shifts: patterns.map(p => ({
        id: p.id,
        name: p.name,
        workingDays: p.working_days,
        startTime: p.start_time,
        endTime: p.end_time,
        permittedBreakMinutes: p.permitted_break_minutes,
        dayEquivalentMinutes: p.day_equivalent_minutes,
        graceMinutes: p.grace_minutes ?? 10,
        isDefault: p.is_default === 1,
        active: p.active === 1,
        createdAt: p.created_at,
      })),
    });
  } catch (err) {
    console.error('[shifts/list] Error:', err);
    res.status(500).json({ status: 'ERROR', message: 'Failed to retrieve shifts.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/shifts - Create a new working pattern / shift template
// ---------------------------------------------------------------------------
router.post('/', async (req, res) => {
  const {
    name,
    startTime = '11:00',
    endTime = '19:00',
    workingDays = 'mon,tue,wed,thu,fri',
    permittedBreakMinutes = 30,
    dayEquivalentMinutes = 450,
    graceMinutes = 10,
  } = req.body;

  if (!name || !String(name).trim()) {
    return res.status(400).json({ status: 'ERROR', message: 'Shift name is required.' });
  }
  if (!TIME_RE.test(String(startTime)) || !TIME_RE.test(String(endTime))) {
    return res.status(400).json({ status: 'ERROR', message: 'startTime and endTime must be in HH:MM 24-hour format.' });
  }

  const shiftId = `wp_${crypto.randomUUID().slice(0, 8)}`;
  const nowMs = T.now();

  try {
    await db.prepare(`
      INSERT INTO working_patterns (
        id, name, working_days, start_time, end_time,
        permitted_break_minutes, day_equivalent_minutes, grace_minutes,
        is_default, active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
    `).run(
      shiftId,
      String(name).trim(),
      String(workingDays).toLowerCase().trim(),
      String(startTime).trim(),
      String(endTime).trim(),
      parseInt(permittedBreakMinutes, 10) || 30,
      parseInt(dayEquivalentMinutes, 10) || 450,
      graceMinutes !== undefined ? parseInt(graceMinutes, 10) : 10,
      nowMs
    );

    await audit({
      actor: req.auth.user ? req.auth.user.username : 'HR',
      action: 'SHIFT_CREATED',
      targetType: 'working_pattern',
      targetId: shiftId,
      after: { name, startTime, endTime, workingDays },
    });

    res.json({
      status: 'SUCCESS',
      message: 'Shift created successfully.',
      shift: {
        id: shiftId,
        name: String(name).trim(),
        workingDays,
        startTime,
        endTime,
        permittedBreakMinutes,
        dayEquivalentMinutes,
        graceMinutes,
        isDefault: false,
        active: true,
      },
    });
  } catch (err) {
    console.error('[shifts/create] Error:', err);
    res.status(500).json({ status: 'ERROR', message: 'Failed to create shift template.' });
  }
});

// ---------------------------------------------------------------------------
// PUT /api/shifts/:id - Update an existing working pattern
// ---------------------------------------------------------------------------
router.put('/:id', async (req, res) => {
  const { id } = req.params;
  const existing = await db.prepare('SELECT * FROM working_patterns WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ status: 'ERROR', message: 'Shift pattern not found.' });
  }

  const {
    name = existing.name,
    startTime = existing.start_time,
    endTime = existing.end_time,
    workingDays = existing.working_days,
    permittedBreakMinutes = existing.permitted_break_minutes,
    dayEquivalentMinutes = existing.day_equivalent_minutes,
    graceMinutes = existing.grace_minutes,
    active = existing.active,
  } = req.body;

  if (startTime && !TIME_RE.test(String(startTime))) {
    return res.status(400).json({ status: 'ERROR', message: 'Invalid startTime format.' });
  }
  if (endTime && !TIME_RE.test(String(endTime))) {
    return res.status(400).json({ status: 'ERROR', message: 'Invalid endTime format.' });
  }

  try {
    await db.prepare(`
      UPDATE working_patterns
      SET name = ?,
          start_time = ?,
          end_time = ?,
          working_days = ?,
          permitted_break_minutes = ?,
          day_equivalent_minutes = ?,
          grace_minutes = ?,
          active = ?
      WHERE id = ?
    `).run(
      String(name).trim(),
      String(startTime).trim(),
      String(endTime).trim(),
      String(workingDays).toLowerCase().trim(),
      parseInt(permittedBreakMinutes, 10) || 30,
      parseInt(dayEquivalentMinutes, 10) || 450,
      graceMinutes !== undefined ? parseInt(graceMinutes, 10) : 10,
      active ? 1 : 0,
      id
    );

    await audit({
      actor: req.auth.user ? req.auth.user.username : 'HR',
      action: 'SHIFT_UPDATED',
      targetType: 'working_pattern',
      targetId: id,
      before: existing,
      after: { name, startTime, endTime, workingDays, active },
    });

    res.json({
      status: 'SUCCESS',
      message: 'Shift updated successfully.',
    });
  } catch (err) {
    console.error('[shifts/update] Error:', err);
    res.status(500).json({ status: 'ERROR', message: 'Failed to update shift template.' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/shifts/assign/:employeeId - Get current assignment for an employee
// ---------------------------------------------------------------------------
router.get('/assign/:employeeId', async (req, res) => {
  const { employeeId } = req.params;
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);

  const emp = await db.prepare('SELECT id, name, work_mode, remote_allowed, overtime_counted, flexible_hours, flexible_target_minutes FROM employees WHERE id = ?').get(employeeId);
  if (!emp) {
    return res.status(404).json({ status: 'ERROR', message: 'Employee not found.' });
  }

  const resolved = await schedule.resolve(employeeId, dateKey);
  res.json({
    status: 'SUCCESS',
    employee: {
      id: emp.id,
      name: emp.name,
      workMode: emp.work_mode || 'IN_OFFICE',
      remoteAllowed: Boolean(emp.remote_allowed),
      overtimeCounted: Boolean(emp.overtime_counted === 1 || emp.overtime_counted === true || emp.overtime_counted === '1'),
      flexibleHours: Boolean(emp.flexible_hours === 1 || emp.flexible_hours === true || emp.flexible_hours === '1'),
      flexibleTargetMinutes: emp.flexible_target_minutes ? Number(emp.flexible_target_minutes) : null,
      schedule: {
        patternId: resolved.patternId,
        patternName: resolved.patternName,
        startTime: resolved.startTime,
        endTime: resolved.endTime,
        graceMinutes: resolved.graceMinutes,
        permittedBreakMinutes: resolved.permittedBreakMinutes,
        dayEquivalentMinutes: resolved.dayEquivalentMinutes,
        workingDays: resolved.workingDays || 'mon,tue,wed,thu,fri',
        overtimeCounted: Boolean(resolved.overtimeCounted),
        flexibleHours: Boolean(resolved.flexibleHours),
        flexibleTargetMinutes: resolved.flexibleTargetMinutes || null,
      },
    },
  });
});

// ---------------------------------------------------------------------------
// PUT /api/shifts/assign/:employeeId - Assign shift (preset or custom) & work mode & overtime policy
// ---------------------------------------------------------------------------
router.put('/assign/:employeeId', async (req, res) => {
  const { employeeId } = req.params;
  const { workingPatternId, customShift, workMode, remoteAllowed, overtimeCounted, flexibleHours, flexibleTargetMinutes } = req.body;

  // Ensure columns exist
  await db.prepare('ALTER TABLE employees ADD COLUMN IF NOT EXISTS overtime_counted BIGINT NOT NULL DEFAULT 0').run().catch(() => {});
  await db.prepare('ALTER TABLE employees ADD COLUMN IF NOT EXISTS flexible_hours INTEGER NOT NULL DEFAULT 0').run().catch(() => {});
  await db.prepare('ALTER TABLE employees ADD COLUMN IF NOT EXISTS flexible_target_minutes INTEGER').run().catch(() => {});

  const emp = await db.prepare('SELECT id, name, work_mode, remote_allowed, overtime_counted, flexible_hours, flexible_target_minutes FROM employees WHERE id = ?').get(employeeId);
  if (!emp) {
    return res.status(404).json({ status: 'ERROR', message: 'Employee not found.' });
  }

  let targetPatternId = workingPatternId;

  // Handle custom manual shift time & break time
  if (customShift && typeof customShift === 'object') {
    const {
      startTime = '11:00',
      endTime = '19:00',
      permittedBreakMinutes = 30,
      workingDays = 'mon,tue,wed,thu,fri',
      graceMinutes = 10,
    } = customShift;

    if (!TIME_RE.test(String(startTime)) || !TIME_RE.test(String(endTime))) {
      return res.status(400).json({ status: 'ERROR', message: 'Custom shift startTime and endTime must be in HH:MM format.' });
    }

    const [sh, sm] = String(startTime).split(':').map(Number);
    const [eh, em] = String(endTime).split(':').map(Number);
    let shiftDuration = (eh * 60 + em) - (sh * 60 + sm);
    if (shiftDuration <= 0) shiftDuration += 24 * 60; // Cross-midnight shift support

    const breakMins = parseInt(permittedBreakMinutes, 10) || 30;
    const grace = graceMinutes !== undefined ? parseInt(graceMinutes, 10) : 10;
    const days = String(workingDays).toLowerCase().trim() || 'mon,tue,wed,thu,fri';
    const dayEquiv = shiftDuration; // Total shift duration target

    const customId = `wp_custom_${employeeId}`;
    const customName = `Custom (${startTime} - ${endTime}, ${breakMins}m break)`;
    const nowMs = T.now();

    const existingCustom = await db.prepare('SELECT id FROM working_patterns WHERE id = ?').get(customId);
    if (existingCustom) {
      await db.prepare(`
        UPDATE working_patterns
        SET name = ?, start_time = ?, end_time = ?, working_days = ?,
            permitted_break_minutes = ?, day_equivalent_minutes = ?, grace_minutes = ?, active = 1
        WHERE id = ?
      `).run(customName, String(startTime).trim(), String(endTime).trim(), days, breakMins, dayEquiv, grace, customId);
    } else {
      await db.prepare(`
        INSERT INTO working_patterns (
          id, name, working_days, start_time, end_time,
          permitted_break_minutes, day_equivalent_minutes, grace_minutes,
          is_default, active, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
      `).run(customId, customName, days, String(startTime).trim(), String(endTime).trim(), breakMins, dayEquiv, grace, nowMs);
    }

    targetPatternId = customId;
  } else if (workingPatternId) {
    const wp = await db.prepare('SELECT id FROM working_patterns WHERE id = ?').get(workingPatternId);
    if (!wp) {
      return res.status(400).json({ status: 'ERROR', message: 'Invalid working pattern ID.' });
    }
  }

  const validWorkModes = ['IN_OFFICE', 'REMOTE', 'HYBRID'];
  if (workMode && !validWorkModes.includes(workMode)) {
    return res.status(400).json({ status: 'ERROR', message: `workMode must be one of: ${validWorkModes.join(', ')}` });
  }

  const nowMs = T.now();

  try {
    const newWorkMode = workMode || emp.work_mode || 'IN_OFFICE';
    const newRemoteAllowed = remoteAllowed !== undefined
      ? (remoteAllowed ? 1 : 0)
      : (newWorkMode === 'REMOTE' || newWorkMode === 'HYBRID' ? 1 : (emp.remote_allowed || 0));
    const newOvertimeCounted = overtimeCounted !== undefined
      ? (overtimeCounted ? 1 : 0)
      : (emp.overtime_counted !== undefined ? Number(emp.overtime_counted) : 0);
    const newFlexibleHours = flexibleHours !== undefined
      ? (flexibleHours ? 1 : 0)
      : (emp.flexible_hours !== undefined ? Number(emp.flexible_hours) : 0);
    const rawFlexTarget = flexibleTargetMinutes !== undefined
      ? Number(flexibleTargetMinutes)
      : (emp.flexible_target_minutes !== undefined && emp.flexible_target_minutes !== null ? Number(emp.flexible_target_minutes) : 480);
    const newFlexibleTargetMinutes = newFlexibleHours
      ? Math.max(60, Math.min(960, Math.round(rawFlexTarget || 480)))
      : null;

    await tx(async () => {
      // 1. Update working_pattern_id on active employment record
      if (targetPatternId !== undefined) {
        const activeRecord = await db.prepare(
          'SELECT id FROM employment_records WHERE employee_id = ? AND effective_to IS NULL ORDER BY effective_from DESC LIMIT 1'
        ).get(employeeId);

        if (activeRecord) {
          await db.prepare('UPDATE employment_records SET working_pattern_id = ? WHERE id = ?')
            .run(targetPatternId || null, activeRecord.id);
        } else {
          // If no active employment record exists, create one with default settings
          const newErId = `er_${crypto.randomUUID().slice(0, 8)}`;
          await db.prepare(`
            INSERT INTO employment_records (
              id, employee_id, job_title, working_pattern_id, start_date, effective_from, created_at, created_by
            ) VALUES (?, ?, 'Team Member', ?, ?, ?, ?, ?)
          `).run(newErId, employeeId, targetPatternId || null, T.dateKey(nowMs), T.dateKey(nowMs), nowMs, 'HR');
        }
      }

      // 2. Update work_mode, remote_allowed, overtime_counted, and flexible_hours on employees
      await db.prepare(`
        UPDATE employees
        SET work_mode = ?,
            remote_allowed = ?,
            overtime_counted = ?,
            flexible_hours = ?,
            flexible_target_minutes = ?,
            updated_at = ?
        WHERE id = ?
      `).run(newWorkMode, newRemoteAllowed, newOvertimeCounted, newFlexibleHours, newFlexibleTargetMinutes, nowMs, employeeId);

      await audit({
        actor: req.auth.user ? req.auth.user.username : 'HR',
        action: 'EMPLOYEE_SHIFT_ASSIGNED',
        targetType: 'employee',
        targetId: employeeId,
        after: {
          workingPatternId: targetPatternId,
          workMode: newWorkMode,
          remoteAllowed: newRemoteAllowed,
          overtimeCounted: newOvertimeCounted,
          flexibleHours: newFlexibleHours,
          flexibleTargetMinutes: newFlexibleTargetMinutes,
          customShift: customShift || null,
        },
      });
    });

    // Invalidate cached default pattern and derive fresh schedule
    schedule.invalidate();
    const resolved = await schedule.resolve(employeeId, T.dateKey(nowMs));

    // Recompute today's attendance so changes take effect immediately
    const attendance = require('../domain/attendance');
    await attendance.recomputeDay(employeeId, T.dateKey(nowMs), nowMs).catch(() => {});

    res.json({
      status: 'SUCCESS',
      message: 'Employee shift, work mode, and overtime tracking settings updated successfully.',
      employee: {
        id: employeeId,
        workMode: newWorkMode,
        remoteAllowed: Boolean(newRemoteAllowed),
        overtimeCounted: Boolean(newOvertimeCounted),
        flexibleHours: Boolean(newFlexibleHours),
        flexibleTargetMinutes: newFlexibleTargetMinutes,
        schedule: {
          patternId: resolved.patternId,
          patternName: resolved.patternName,
          startTime: resolved.startTime,
          endTime: resolved.endTime,
          graceMinutes: resolved.graceMinutes,
          permittedBreakMinutes: resolved.permittedBreakMinutes,
          dayEquivalentMinutes: resolved.dayEquivalentMinutes,
          workingDays: resolved.workingDays || 'mon,tue,wed,thu,fri',
          overtimeCounted: Boolean(resolved.overtimeCounted),
          flexibleHours: Boolean(resolved.flexibleHours),
          flexibleTargetMinutes: resolved.flexibleTargetMinutes || null,
        },
      },
    });
  } catch (err) {
    console.error('[shifts/assign] Error:', err);
    res.status(500).json({ status: 'ERROR', message: 'Failed to assign shift to employee.' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/shifts/breaks/:employeeId/:dateKey
// Inspect existing break records & total break taken for an employee on a date
// ---------------------------------------------------------------------------
router.get('/breaks/:employeeId/:dateKey', async (req, res) => {
  const { employeeId, dateKey } = req.params;
  if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) {
    return res.status(400).json({ status: 'ERROR', message: 'Valid employeeId and YYYY-MM-DD dateKey are required.' });
  }
  try {
    const emp = await db.prepare('SELECT id, name FROM employees WHERE id = ?').get(employeeId);
    if (!emp) {
      return res.status(404).json({ status: 'ERROR', message: 'Employee not found.' });
    }
    const nowMs = T.now();
    const sched = await schedule.resolve(employeeId, dateKey);
    const permittedMinutes = Number(sched.permittedBreakMinutes) || 30;
    const rows = await db.prepare(`
      SELECT id, started_at, ended_at, permitted_minutes, actual_minutes, excess_minutes
      FROM break_records
      WHERE employee_id = ? AND date_key = ?
      ORDER BY started_at ASC
    `).all(employeeId, dateKey);

    let totalActualMinutes = 0;
    let totalExcessMinutes = 0;
    let hasOpenBreak = false;

    const breaks = rows.map((b) => {
      const startMs = Number(b.started_at);
      const endMs = b.ended_at != null ? Number(b.ended_at) : null;
      const open = endMs === null;
      if (open) hasOpenBreak = true;
      const actual = b.actual_minutes != null
        ? Number(b.actual_minutes)
        : Math.max(0, Math.round(((endMs ?? nowMs) - startMs) / 60000));
      const perm = Number(b.permitted_minutes) || permittedMinutes;
      const excess = b.excess_minutes != null && !open
        ? Number(b.excess_minutes)
        : Math.max(0, actual - perm);
      totalActualMinutes += actual;
      totalExcessMinutes += excess;
      return {
        id: b.id,
        startedAt: startMs,
        endedAt: endMs,
        start: T.displayTime(startMs),
        end: endMs ? T.displayTime(endMs) : null,
        open,
        actualMinutes: actual,
        permittedMinutes: perm,
        excessMinutes: excess,
      };
    });

    res.json({
      status: 'SUCCESS',
      employeeId,
      employeeName: emp.name,
      dateKey,
      permittedMinutes,
      totalActualMinutes,
      totalExcessMinutes,
      hasOpenBreak,
      breaks,
    });
  } catch (err) {
    console.error('[shifts/breaks:get] Error:', err);
    res.status(500).json({ status: 'ERROR', message: 'Failed to retrieve break records.' });
  }
});

// ---------------------------------------------------------------------------
// POST /api/shifts/manual-break (and PUT /api/shifts/manual-break)
// HR sets, reduces, clears (0 min), or appends break time for an employee on
// any date (today or historical).
//
// `action`:
//   - 'SET' (default when existing breaks exist unless action === 'ADD'):
//     Replaces/adjusts the day's break to the exact target duration (0..240m)
//     or [startTime, endTime] window. Preserves the original break's started_at
//     anchor when adjusting duration so timeline alignment stays true!
//     When breakMinutes === 0 (or action === 'CLEAR'), deletes the day's break
//     records so an accidental break press is completely removed.
//   - 'ADD': Appends an additional break row (legacy behaviour).
// `creditReducedAsWorked` (default true when reducing an existing break):
//   Backfills OFFICE presence sightings across the trimmed break tail so if the
//   employee's laptop/phone was paused on the break screen after forgetting to
//   click "Resume Work", those forgiven minutes count back as worked presence!
// ---------------------------------------------------------------------------
async function handleManualBreakChange(req, res) {
  const {
    employeeId,
    dateKey = T.dateKey(),
    breakMinutes,
    startTime,
    endTime,
    reason = 'HR manual break adjustment',
    permittedMinutes,
    action,
    creditReducedAsWorked = true,
  } = req.body || {};

  if (!employeeId) {
    return res.status(400).json({ status: 'ERROR', message: 'employeeId is required.' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) {
    return res.status(400).json({ status: 'ERROR', message: 'dateKey must be in YYYY-MM-DD format.' });
  }

  const emp = await db.prepare('SELECT id, name FROM employees WHERE id = ?').get(employeeId);
  if (!emp) {
    return res.status(404).json({ status: 'ERROR', message: 'Employee not found.' });
  }

  const nowMs = T.now();
  const isToday = dateKey === T.dateKey(nowMs);
  const sched = await schedule.resolve(employeeId, dateKey);
  const permitted = permittedMinutes != null && permittedMinutes !== ''
    ? parseInt(permittedMinutes, 10)
    : (sched.permittedBreakMinutes || 30);

  const existingBreaks = await db.prepare(`
    SELECT * FROM break_records WHERE employee_id = ? AND date_key = ? ORDER BY started_at ASC
  `).all(employeeId, dateKey);

  const previousTotalMinutes = existingBreaks.reduce((sum, b) => {
    const endMs = b.ended_at != null ? Number(b.ended_at) : nowMs;
    const mins = b.actual_minutes != null
      ? Number(b.actual_minutes)
      : Math.max(0, Math.round((endMs - Number(b.started_at)) / 60000));
    return sum + mins;
  }, 0);
  const hadOpenBreak = existingBreaks.some((b) => b.ended_at === null);

  // Default to SET (replace/adjust day's break) unless caller explicitly asked for ADD
  const effectiveAction = String(action || 'SET').toUpperCase();
  const isClear = effectiveAction === 'CLEAR'
    || (!startTime && !endTime && breakMinutes !== undefined && breakMinutes !== null && Number(breakMinutes) === 0);

  let startedAtMs = null;
  let endedAtMs = null;
  let actualMinutes = 0;

  if (!isClear) {
    if (startTime && endTime) {
      if (!TIME_RE.test(String(startTime)) || !TIME_RE.test(String(endTime))) {
        return res.status(400).json({ status: 'ERROR', message: 'startTime and endTime must be in HH:MM format.' });
      }
      startedAtMs = T.wallClockToEpoch(dateKey, String(startTime));
      endedAtMs = T.wallClockToEpoch(dateKey, String(endTime));
      if (endedAtMs <= startedAtMs) {
        return res.status(400).json({ status: 'ERROR', message: 'endTime must be after startTime.' });
      }
      actualMinutes = Math.max(1, Math.round((endedAtMs - startedAtMs) / 60000));
    } else {
      actualMinutes = parseInt(breakMinutes, 10);
      if (isNaN(actualMinutes) || actualMinutes < 0 || actualMinutes > 480) {
        return res.status(400).json({ status: 'ERROR', message: 'breakMinutes must be between 0 and 480 minutes.' });
      }
      if (effectiveAction !== 'ADD' && existingBreaks.length > 0) {
        // Anchor to the employee's real break start timestamp so reducing 55m -> 30m
        // trims the overrun tail (13:30..13:55) rather than shifting the break to now!
        startedAtMs = Number(existingBreaks[0].started_at);
        endedAtMs = startedAtMs + actualMinutes * 60000;
      } else {
        endedAtMs = isToday ? nowMs : T.wallClockToEpoch(dateKey, '14:30');
        startedAtMs = endedAtMs - actualMinutes * 60000;
      }
    }
  }

  const excessMinutes = Math.max(0, actualMinutes - permitted);
  const actor = req.auth?.kind === 'user'
    ? `user:${req.auth.id}`
    : (req.auth?.user?.username || req.auth?.actor || 'admin');
  const cleanReason = String(reason || 'HR manual break adjustment').trim();

  let breakId = existingBreaks[0]?.id || `brk_hr_${crypto.randomUUID().slice(0, 8)}`;
  const trimmedIntervals = [];

  try {
    const P = require('../domain/presence');
    const attendance = require('../domain/attendance');
    const events = require('../events');
    const N = require('../domain/notifications');
    const liveDoorbell = require('../lib/liveDoorbell');

    await tx(async () => {
      if (isClear) {
        for (const old of existingBreaks) {
          const oldStart = Number(old.started_at);
          const oldEnd = old.ended_at != null ? Number(old.ended_at) : nowMs;
          if (oldEnd > oldStart) trimmedIntervals.push([oldStart, oldEnd]);
        }
        await db.prepare('DELETE FROM break_records WHERE employee_id = ? AND date_key = ?')
          .run(employeeId, dateKey);
        breakId = null;
      } else if (effectiveAction === 'ADD') {
        breakId = `brk_hr_${crypto.randomUUID().slice(0, 8)}`;
        await db.prepare(`
          INSERT INTO break_records (
            id, employee_id, date_key, started_at, ended_at, permitted_minutes,
            actual_minutes, excess_minutes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(breakId, employeeId, dateKey, startedAtMs, endedAtMs, permitted, actualMinutes, excessMinutes, nowMs);
      } else {
        // SET / Adjust mode: collect any trimmed break windows so presence can be credited if requested
        for (const old of existingBreaks) {
          const oldStart = Number(old.started_at);
          const oldEnd = old.ended_at != null ? Number(old.ended_at) : nowMs;
          if (oldStart < startedAtMs) {
            trimmedIntervals.push([oldStart, Math.min(oldEnd, startedAtMs)]);
          }
          if (oldEnd > endedAtMs) {
            trimmedIntervals.push([Math.max(oldStart, endedAtMs), oldEnd]);
          }
        }

        if (existingBreaks.length > 0) {
          const primaryId = existingBreaks[0].id;
          breakId = primaryId;
          await db.prepare(`
            UPDATE break_records
            SET started_at = ?, ended_at = ?, permitted_minutes = ?, actual_minutes = ?, excess_minutes = ?
            WHERE id = ?
          `).run(startedAtMs, endedAtMs, permitted, actualMinutes, excessMinutes, primaryId);

          if (existingBreaks.length > 1) {
            await db.prepare('DELETE FROM break_records WHERE employee_id = ? AND date_key = ? AND id <> ?')
              .run(employeeId, dateKey, primaryId);
          }
        } else {
          breakId = `brk_hr_${crypto.randomUUID().slice(0, 8)}`;
          await db.prepare(`
            INSERT INTO break_records (
              id, employee_id, date_key, started_at, ended_at, permitted_minutes,
              actual_minutes, excess_minutes, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(breakId, employeeId, dateKey, startedAtMs, endedAtMs, permitted, actualMinutes, excessMinutes, nowMs);
        }
      }

      // Compute new total break seconds across remaining rows on dateKey
      const updatedRows = await db.prepare(
        'SELECT started_at, ended_at, actual_minutes FROM break_records WHERE employee_id = ? AND date_key = ?'
      ).all(employeeId, dateKey);
      const newTotalBreakMins = updatedRows.reduce((s, r) => s + (Number(r.actual_minutes) || 0), 0);
      const newTotalBreakSecs = newTotalBreakMins * 60;
      const breakDeltaMins = newTotalBreakMins - previousTotalMinutes;
      const breakDeltaSecs = breakDeltaMins * 60;

      // Sync workstation_sessions.break_seconds AND balance out active_seconds so total
      // session time stays balanced:
      //   - When break is reduced (breakDeltaSecs < 0) and creditReducedAsWorked is true,
      //     transfer the forgiven break seconds back into active_seconds (clamped to elapsed wall-clock).
      //   - When break is added/increased (breakDeltaSecs > 0), deduct those seconds from
      //     active_seconds (down to 0) so active + break never double-counts the same time!
      const wsSessions = await db.prepare(
        'SELECT id, active_seconds, idle_seconds, break_seconds, unverified_seconds, created_at, status FROM workstation_sessions WHERE employee_id = ? AND session_date = ? ORDER BY active_seconds DESC'
      ).all(employeeId, dateKey);

      for (let idx = 0; idx < wsSessions.length; idx++) {
        const ws = wsSessions[idx];
        // Primary workstation holds the break_seconds counter; secondary devices zero out on SET/CLEAR
        const targetBreakSecs = idx === 0 ? newTotalBreakSecs : 0;
        let targetActiveSecs = Number(ws.active_seconds || 0);

        if (idx === 0) {
          if (breakDeltaSecs < 0 && creditReducedAsWorked) {
            const recoveredSecs = Math.abs(breakDeltaSecs);
            const elapsedMax = isToday
              ? Math.max(0, Math.floor((nowMs - Number(ws.created_at || nowMs)) / 1000) + 120 - Number(ws.idle_seconds || 0) - targetBreakSecs)
              : ((Number(sched.dayEquivalentMinutes) || 480) * 60);
            targetActiveSecs = Math.min(Math.max(targetActiveSecs, elapsedMax), targetActiveSecs + recoveredSecs);
          } else if (breakDeltaSecs > 0) {
            targetActiveSecs = Math.max(0, targetActiveSecs - breakDeltaSecs);
          }
        }

        const nextStatus = (isToday && hadOpenBreak && ws.status === 'ON_BREAK') ? 'ACTIVE' : ws.status;
        await db.prepare(`
          UPDATE workstation_sessions
          SET break_seconds = ?,
              active_seconds = ?,
              status = ?,
              updated_at = ?
          WHERE id = ?
        `).run(targetBreakSecs, targetActiveSecs, nextStatus, nowMs, ws.id);
      }

      // If HR reduced/cleared a break and opted to credit the trimmed stretch as worked presence,
      // seed 5-minute ADMIN OFFICE sightings across the trimmed window (clipped to shift/now)
      // and clear any IDLE spans inside that trimmed window so workedMinutes recovers cleanly.
      if (creditReducedAsWorked && trimmedIntervals.length > 0 && newTotalBreakMins < previousTotalMinutes) {
        const stepMs = 5 * 60 * 1000;
        for (const [rawFrom, rawTo] of trimmedIntervals) {
          const from = Math.max(rawFrom, sched.scheduledStartAt || rawFrom);
          const capEnd = sched.flexibleHours ? T.endOfDay(dateKey) : (sched.scheduledEndAt || rawTo);
          const to = Math.min(rawTo, capEnd, nowMs);
          if (to <= from) continue;

          for (let t = from; t < to; t += stepMs) {
            await P.recordEvent({
              employeeId,
              source: 'ADMIN',
              location: 'OFFICE',
              observedAt: t,
              note: `HR break reduction credit: ${cleanReason}`,
            });
          }
          await P.recordEvent({
            employeeId,
            source: 'ADMIN',
            location: 'OFFICE',
            observedAt: to,
            note: `HR break reduction credit: ${cleanReason}`,
          });

          // Mark overlapping workstation idle spans in the forgiven break tail as CONFIRMED
          await db.prepare(`
            UPDATE workstation_idle_spans
            SET kind = 'CONFIRMED'
            WHERE employee_id = ? AND date_key = ? AND end_at > ? AND start_at < ?
          `).run(employeeId, dateKey, from, to).catch(() => {});
        }
      }

      // Record an approved entry in attendance_corrections so the audit trail shows up in the day's history panel
      const corrId = 'corr_brk_' + crypto.randomBytes(6).toString('hex');
      await db.prepare(`
        INSERT INTO attendance_corrections
          (id, employee_id, date_key, requested_by, requested_at, requested_change, applied_change, reason, status, reviewed_by, reviewed_at, review_notes)
        VALUES (?, ?, ?, 'HR Admin (Break Adjustment)', ?, ?, ?, ?, 'APPROVED', ?, ?, ?)
      `).run(
        corrId,
        employeeId,
        dateKey,
        nowMs,
        JSON.stringify({ previousBreakMinutes: previousTotalMinutes, newBreakMinutes: newTotalBreakMins }),
        JSON.stringify({ previousBreakMinutes: previousTotalMinutes, newBreakMinutes: newTotalBreakMins }),
        cleanReason,
        actor,
        nowMs,
        isClear
          ? `HR cleared break (${previousTotalMinutes}m → 0m)`
          : `HR adjusted break (${previousTotalMinutes}m → ${newTotalBreakMins}m)`,
      );

      await audit({
        actor,
        action: isClear ? 'HR_MANUAL_BREAK_CLEARED' : (effectiveAction === 'ADD' ? 'HR_MANUAL_BREAK_ADDED' : 'HR_MANUAL_BREAK_UPDATED'),
        targetType: 'employee',
        targetId: employeeId,
        before: { dateKey, breakMinutes: previousTotalMinutes, breakCount: existingBreaks.length, hadOpenBreak },
        after: { dateKey, breakId, breakMinutes: newTotalBreakMins, permittedMinutes: permitted, excessMinutes },
        note: cleanReason,
      });
    });

    await P.recomputeDay(employeeId, dateKey, nowMs);
    const updatedDay = await attendance.recomputeDay(employeeId, dateKey, nowMs);

    try {
      events.broadcast('PRESENCE_UPDATED', { employeeId, dateKey });
    } catch (_) {}

    if (isToday) {
      try {
        await liveDoorbell.ringDesktopsOf(employeeId);
      } catch (_) {}
    }

    const finalBreakMins = isClear
      ? 0
      : (effectiveAction === 'ADD' ? previousTotalMinutes + actualMinutes : actualMinutes);

    if (previousTotalMinutes !== finalBreakMins) {
      try {
        await N.notify({
          employeeId,
          category: 'CORRECTION',
          title: 'HR Break Time Updated',
          body: isClear
            ? `HR cleared your recorded break (${previousTotalMinutes}m → 0m) for ${dateKey}. Reason: ${cleanReason}`
            : `HR updated your break for ${dateKey} from ${previousTotalMinutes}m to ${finalBreakMins}m. Reason: ${cleanReason}`,
          severity: 'info',
          link: '/attendance',
          nowMs,
        });
      } catch (_) {}
    }

    res.json({
      status: 'SUCCESS',
      message: isClear
        ? `Cleared break (${previousTotalMinutes}m → 0m) for ${emp.name} on ${dateKey}.`
        : existingBreaks.length > 0 && effectiveAction !== 'ADD'
        ? `Updated break from ${previousTotalMinutes}m to ${actualMinutes}m for ${emp.name} on ${dateKey}.`
        : `Break of ${actualMinutes} minutes recorded for ${emp.name} on ${dateKey}.`,
      previousBreakMinutes: previousTotalMinutes,
      breakRecord: isClear ? null : {
        id: breakId,
        employeeId,
        dateKey,
        startedAt: startedAtMs,
        endedAt: endedAtMs,
        actualMinutes,
        permittedMinutes: permitted,
        excessMinutes,
        reason: cleanReason,
      },
      dayView: attendance.present(updatedDay),
    });
  } catch (err) {
    console.error('[shifts/manual-break] Error:', err);
    res.status(500).json({ status: 'ERROR', message: 'Failed to update break record.' });
  }
}

router.post('/manual-break', handleManualBreakChange);
router.put('/manual-break', handleManualBreakChange);

module.exports = router;

