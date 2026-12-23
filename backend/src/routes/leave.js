// Leave API. Spec sections 13, 14, 15 and 19.4.

const express = require('express');
const router = express.Router();

const { config } = require('../config');
const { db } = require('../db');
const {
  requireDevice, requireUser, requirePermission, requireEmployeeAccess, requireUserOrAdminKey,
  sha256, safeEqual,
} = require('../middleware/auth');
const L = require('../domain/leave');
const cache = require('../lib/swrCache');
const rbac = require('../domain/rbac');
const T = require('../util/time');
const holidays = require('../domain/holidays');

// A successful leave write clears the cached leave views (balances, anniversaries).
router.use((req, res, next) => {
  if (req.method !== 'GET') res.on('finish', () => { if (res.statusCode < 400) cache.invalidate('leave:'); });
  next();
});

function roundDays(n) {
  if (n == null || isNaN(Number(n))) return n;
  return Math.round(Number(n) * 100) / 100;
}

function presentBalance(b) {
  if (!b || b.blocked) {
    return {
      blocked: true, reason: b?.reason || 'NOT_AVAILABLE', message: b?.message || 'Leave balance not computable.',
    };
  }
  return {
    blocked: false,
    holidayYear: {
      from: b.cycleStartDate || b.yearStart,
      to: b.cycleEndDate || b.yearEnd,
      anniversaryDate: b.nextRenewalDate || b.yearEnd,
      monthsCompleted: b.monthsCompleted,
    },
    cycleStartDate: b.cycleStartDate || b.yearStart,
    cycleEndDate: b.cycleEndDate || b.yearEnd,
    nextRenewalDate: b.nextRenewalDate || b.yearEnd,
    nextAccrualDate: b.nextAccrualDate,
    officialJoiningDate: b.officialJoiningDate || b.startDate,
    // HR charges this holiday year, each apart, and what the balance could not cover yet.
    penaltyDays: roundDays(b.penaltyDays || 0),
    uaCoverDays: roundDays(b.uaCoverDays || 0),
    deficitCoverDays: roundDays(b.deficitCoverDays || 0),
    outstandingAdjustmentDays: roundDays(b.outstandingAdjustmentDays || 0),

    // 8-Metric Leave Report Breakdown (spec & policy):
    // 1. Current year's/cycle's annual leave entitlement
    annualEntitlement: roundDays(b.annualEntitlementDays),
    annualEntitlementDays: roundDays(b.annualEntitlementDays),
    // 2. Leave accrued to date
    accrued: roundDays(b.accruedDays),
    accruedDays: roundDays(b.accruedDays),
    // 3. Leave already used
    taken: roundDays(b.takenDays),
    takenDays: roundDays(b.takenDays),
    // 4. Approved carry-forward leave from the previous cycle
    approvedCarryForward: roundDays(b.approvedCarryForwardDays || 0),
    approvedCarryForwardDays: roundDays(b.approvedCarryForwardDays || 0),
    // 5. Remaining current-cycle leave
    remainingCurrentCycle: roundDays(b.remainingCurrentCycleDays != null ? b.remainingCurrentCycleDays : b.availableDays),
    remainingCurrentCycleDays: roundDays(b.remainingCurrentCycleDays != null ? b.remainingCurrentCycleDays : b.availableDays),
    // 6. Leave due to expire
    dueToExpire: roundDays(b.leaveDueToExpire || 0),
    leaveDueToExpire: roundDays(b.leaveDueToExpire || 0),
    // 7. Leave that has already lapsed
    alreadyLapsed: roundDays(b.leaveAlreadyLapsed || 0),
    leaveAlreadyLapsed: roundDays(b.leaveAlreadyLapsed || 0),
    // 8. Next leave renewal / work-anniversary date
    renewalDate: b.nextRenewalDate || b.yearEnd,

    // Balances
    booked: roundDays(b.bookedDays),
    bookedDays: roundDays(b.bookedDays),
    available: roundDays(b.availableDays),
    availableDays: roundDays(b.availableDays),
    isNegative: b.isNegative,
    carryForwardDecision: b.carryForwardDecision || null,

    // Solution 2: Approved Hourly Deductions / Exception tracking
    approvedHourlyDays: b.approvedHourlyDays || 0,
    approvedHourlyMinutes: b.approvedHourlyMinutes || 0,
    approvedHourlyWholeDaysDeducted: b.approvedHourlyWholeDaysDeducted || 0,
    approvedHourlyFractionRemaining: b.approvedHourlyFractionRemaining || 0,
    approvedHourlyMinutesRemaining: b.approvedHourlyMinutesRemaining || 0,
  };
}

// ---------------------------------------------------------------------------
// Employee self-service
// ---------------------------------------------------------------------------

router.get('/mine', requireDevice, async (req, res) => {
  const { employeeId } = req.auth;
  const balance = await L.balanceFor(employeeId);

  const requests = await db.prepare(`
    SELECT r.*, t.name AS type_name, t.is_paid AS type_is_paid FROM leave_requests r
    JOIN leave_types t ON t.id = r.leave_type_id
    WHERE r.employee_id = ? ORDER BY r.start_date DESC LIMIT 50
  `).all(employeeId);

  res.json({
    status: 'SUCCESS',
    balance: presentBalance(balance),
    requests: requests.map(r => ({
      id: r.id, type: r.type_name, from: r.start_date, to: r.end_date,
      days: roundDays(r.total_days), status: r.status,
      isPaid: r.is_paid !== null ? r.is_paid === 1 : (r.type_is_paid === 1),
      submittedAt: T.displayTime(r.submitted_at),
      decidedAt: r.decided_at ? T.displayTime(r.decided_at) : null,
    })),
  });
});

router.get('/monthly-report', requireDevice, async (req, res) => {
  try {
    const { employeeId } = req.auth;
    const { month } = req.query;
    const report = await L.monthlyReportFor(employeeId, { monthKey: month });
    res.json({
      status: 'SUCCESS',
      report,
    });
  } catch (err) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// Phones (device token) and signed-in dashboard accounts both list leave types.
router.get('/types', (req, res, next) => (req.dashboardAuthorized ? next() : requireDevice(req, res, next)), async (req, res) => {
  const rows = await db.prepare('SELECT * FROM leave_types WHERE active = 1').all();
  res.json({
    status: 'SUCCESS',
    types: rows.map(t => ({
      id: t.id, name: t.name,
      reducesEntitlement: !!t.reduces_entitlement,
      requiresEvidence: !!t.requires_evidence,
      isPaid: !!t.is_paid,
    })),
  });
});

// Spec 15 asks for the figures to be shown BEFORE submission, so nobody
// discovers a shortfall after the fact.
router.post('/preview', requireDevice, async (req, res) => {
  const { leaveTypeId, startDate, endDate, dayPortion, isPaid } = req.body || {};
  const p = await L.previewRequest({
    employeeId: req.auth.employeeId, leaveTypeId, startDate, endDate, dayPortion,
    isPaid: isPaid !== undefined && isPaid !== null ? (isPaid === true || isPaid === 1 || isPaid === 'true') : null,
  });
  if (!p.ok) return res.status(400).json({ status: 'ERROR', ...p });

  res.json({
    status: 'SUCCESS',
    requestedDays: p.requestedDays,
    skipped: p.skipped,
    balance: presentBalance(p.balance),
    projectedAvailable: p.projectedAvailableDays,
    exceedsBalance: p.exceedsBalance,
    shortfallDays: p.shortfallDays,
    warning: p.warning,
  });
});

router.post('/request', requireDevice, async (req, res) => {
  const { leaveTypeId, startDate, endDate, dayPortion, reason, evidenceDocumentId } = req.body || {};
  try {
    const r = await L.submitRequest({
      employeeId: req.auth.employeeId,
      leaveTypeId, startDate, endDate, dayPortion, reason, evidenceDocumentId,
    });
    res.status(201).json({
      status: 'SUCCESS',
      requestId: r.id,
      days: r.requestedDays,
      requestStatus: r.status,
      exceedsBalance: r.exceedsBalance,
      message: r.exceedsBalance
        ? 'Submitted. This is more than you have accrued, so HR must approve going beyond your entitlement.'
        : 'Submitted for HR approval.',
    });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

router.post('/request/:id/cancel', requireDevice, async (req, res) => {
  return res.status(403).json({
    status: 'ERROR',
    message: 'Employees are not permitted to cancel leave requests directly. Please contact HR to amend or cancel your leave.',
  });
});

// ---------------------------------------------------------------------------
// HR / Admin Leave Management
// ---------------------------------------------------------------------------

router.get('/pending', requireUserOrAdminKey('leave.read'), async (req, res) => {
  const visible = new Set(await rbac.accessibleEmployeeIds(req.auth));
  const rows = (await db.prepare(`
    SELECT r.*, e.name AS employee_name, e.role AS employee_role, e.employee_number,
           t.name AS type_name, t.reduces_entitlement, t.requires_evidence, t.is_paid AS type_is_paid
    FROM leave_requests r
    JOIN employees e ON e.id = r.employee_id
    JOIN leave_types t ON t.id = r.leave_type_id
    WHERE r.status IN ('PENDING_HR','PENDING_MANAGER') AND r.cancelled_at IS NULL
    ORDER BY r.start_date ASC
  `).all()).filter(r => visible.has(r.employee_id));

  res.json({
    status: 'SUCCESS',
    requests: await Promise.all(rows.map(async r => {
      const effectiveIsPaid = r.is_paid !== null ? r.is_paid === 1 : (r.type_is_paid === 1);
      const preview = await L.previewRequest({
        employeeId: r.employee_id, leaveTypeId: r.leave_type_id,
        startDate: r.start_date, endDate: r.end_date, dayPortion: r.day_portion,
        excludeRequestId: r.id,
        isPaid: effectiveIsPaid,
      });
      return {
        id: r.id,
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        employeeNumber: r.employee_number || null,
        employeeRole: r.employee_role,
        type: r.type_name,
        leaveTypeId: r.leave_type_id,
        from: r.start_date, to: r.end_date, days: roundDays(r.total_days),
        reason: r.reason,
        isPaid: r.is_paid !== null ? r.is_paid === 1 : (r.type_is_paid === 1),
        defaultIsPaid: r.type_is_paid === 1,
        submittedAt: T.displayTime(r.submitted_at),
        submittedAtMs: r.submitted_at,
        balance: preview.ok ? presentBalance(preview.balance) : null,
        exceedsBalance: preview.ok ? preview.exceedsBalance : null,
        shortfallDays: preview.ok ? preview.shortfallDays : null,
        blocked: preview.ok ? null : preview.error,
        reducesEntitlement: !!r.reduces_entitlement,
        requiresEvidence: !!r.requires_evidence,
        dayPortion: r.day_portion,
      };
    })),
  });
});

router.get('/requests', requireUserOrAdminKey('leave.read'), async (req, res) => {
  const visible = new Set(await rbac.accessibleEmployeeIds(req.auth));
  const statusFilter = req.query.status;

  let query = `
    SELECT r.*, e.name AS employee_name, e.role AS employee_role, e.employee_number,
           t.name AS type_name, t.reduces_entitlement, t.requires_evidence, t.is_paid AS type_is_paid
    FROM leave_requests r
    JOIN employees e ON e.id = r.employee_id
    JOIN leave_types t ON t.id = r.leave_type_id
  `;
  const params = [];
  if (statusFilter && statusFilter !== 'ALL') {
    query += ' WHERE r.status = ? ';
    params.push(statusFilter);
  }
  query += ' ORDER BY r.start_date DESC LIMIT 200';

  const rows = (await db.prepare(query).all(...params)).filter(r => visible.has(r.employee_id));

  res.json({
    status: 'SUCCESS',
    requests: rows.map(r => {
      const isHrManual = r.source === 'HR_MANUAL' ||
        r.id?.startsWith('lr_hrwb_') ||
        r.id?.startsWith('lr_hr_') ||
        r.reason?.toLowerCase().includes('hr record') ||
        r.reason?.toLowerCase().includes('recorded by hr');

      return {
        id: r.id,
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        employeeNumber: r.employee_number || null,
        employeeRole: r.employee_role,
        type: r.type_name,
        leaveTypeId: r.leave_type_id,
        from: r.start_date,
        to: r.end_date,
        days: roundDays(r.total_days),
        status: r.status,
        reason: r.reason,
        notes: r.decision_notes,
        isPaid: r.is_paid !== null ? r.is_paid === 1 : (r.type_is_paid === 1),
        defaultIsPaid: r.type_is_paid === 1,
        shortfallDays: r.shortfall_days || 0,
        reducesEntitlement: !!r.reduces_entitlement,
        requiresEvidence: !!r.requires_evidence,
        source: isHrManual ? 'HR_MANUAL' : 'EMPLOYEE_REQUEST',
        sourceLabel: isHrManual ? 'HR Added' : 'Requested & Approved',
        submittedAt: T.displayTime(r.submitted_at),
        submittedAtMs: r.submitted_at,
        decidedAt: r.decided_at ? T.displayTime(r.decided_at) : null,
        decidedBy: r.decided_by,
        dayPortion: r.day_portion,
      };
    }),
  });
});

router.get('/balances', requireUserOrAdminKey('leave.read'), async (req, res) => {
  const visible = new Set(await rbac.accessibleEmployeeIds(req.auth));
  // Everyone's balance, cached for a minute (about 6 s to compute); any leave
  // change made through this router clears it at once.
  const all = await cache.swr('leave:balances', 60 * 1000, async () => {
    const employees = await db.prepare('SELECT id, name, role, employee_number FROM employees WHERE active = 1').all();
    return Promise.all(employees.map(async e => ({
      employeeId: e.id,
      employeeName: e.name,
      employeeNumber: e.employee_number || null,
      role: e.role,
      balance: presentBalance(await L.balanceFor(e.id)),
    })));
  });
  const rows = all.filter(r => visible.has(r.employeeId));

  res.json({
    status: 'SUCCESS',
    employees: rows,
  });
});

router.get('/calendar', requireUserOrAdminKey('leave.read'), async (req, res) => {
  const visible = new Set(await rbac.accessibleEmployeeIds(req.auth));
  const currentYear = new Date().getFullYear();
  const from = String(req.query.from || `${currentYear - 1}-01-01`);
  const to = String(req.query.to || `${currentYear + 1}-12-31`);

  const rows = (await db.prepare(`
    SELECT r.*, e.name AS employee_name, e.employee_number, e.role AS employee_role, t.name AS type_name
    FROM leave_requests r
    JOIN employees e ON e.id = r.employee_id
    JOIN leave_types t ON t.id = r.leave_type_id
    WHERE r.status = 'APPROVED' AND r.cancelled_at IS NULL
      AND r.start_date <= ? AND r.end_date >= ?
    ORDER BY r.start_date ASC
  `).all(to, from)).filter(r => visible.has(r.employee_id));

  const bankHolidays = await holidays.getBankHolidaysBetween(from, to);

  res.json({
    status: 'SUCCESS',
    from,
    to,
    leaves: rows.map(r => {
      const isHrManual = r.source === 'HR_MANUAL' ||
        r.id?.startsWith('lr_hrwb_') ||
        r.id?.startsWith('lr_hr_') ||
        r.reason?.toLowerCase().includes('hr record') ||
        r.reason?.toLowerCase().includes('recorded by hr');

      return {
        id: r.id,
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        employeeNumber: r.employee_number || null,
        employeeRole: r.employee_role,
        type: r.type_name,
        leaveTypeId: r.leave_type_id,
        from: r.start_date,
        to: r.end_date,
        days: roundDays(r.total_days),
        dayPortion: r.day_portion || 'FULL_DAY',
        status: r.status || 'APPROVED',
        reason: r.reason,
        notes: null,
        isPaid: r.is_paid,
        defaultIsPaid: r.is_paid === 1,
        source: isHrManual ? 'HR_MANUAL' : 'EMPLOYEE_REQUEST',
        sourceLabel: isHrManual ? 'HR Added' : 'Requested & Approved',
      };
    }),
    bankHolidays,
  });
});

router.post('/request/:id/decide',
  requireUserOrAdminKey('leave.approve'),
  async (req, res) => {
    const r = await db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
    if (!r) return res.status(404).json({ status: 'ERROR', message: 'No such request.' });
    if (!await rbac.canAccessEmployee(req.auth, r.employee_id)) {
      return res.status(404).json({ status: 'ERROR', message: 'No such request.' });
    }

    try {
      const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
      const out = await L.decideRequest({
        requestId: req.params.id,
        decision: req.body?.decision,
        notes: req.body?.notes,
        overdraftReason: req.body?.overdraftReason || null,
        isPaid: req.body?.isPaid !== undefined ? (req.body.isPaid === true || req.body.isPaid === 1 || req.body.isPaid === 'true') : null,
        actor,
      });
      res.json({ status: 'SUCCESS', ...out, balance: presentBalance(await L.balanceFor(r.employee_id)) });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

// POST /api/leave/request/:id/edit - HR modifies an existing leave request (dates, type, status, paid/unpaid, reason)
router.post('/request/:id/edit',
  requireUserOrAdminKey('leave.approve'),
  async (req, res) => {
    const r = await db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
    if (!r) return res.status(404).json({ status: 'ERROR', message: 'No such request.' });
    if (!await rbac.canAccessEmployee(req.auth, r.employee_id)) {
      return res.status(403).json({ status: 'ERROR', message: 'Cannot access this employee.' });
    }

    try {
      const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
      const out = await L.editRequest({
        requestId: req.params.id,
        leaveTypeId: req.body?.leaveTypeId,
        startDate: req.body?.startDate,
        endDate: req.body?.endDate,
        dayPortion: req.body?.dayPortion,
        isPaid: req.body?.isPaid,
        status: req.body?.status,
        reason: req.body?.reason,
        notes: req.body?.notes,
        actor,
      });
      cache.invalidate('leave:balances');
      res.json({
        status: 'SUCCESS',
        message: 'Leave request updated successfully.',
        ...out,
        balance: presentBalance(await L.balanceFor(r.employee_id)),
      });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

// POST /api/leave/request/:id/cancel - HR or employee cancels a leave request
router.post('/request/:id/cancel',
  requireUserOrAdminKey('leave.write'),
  async (req, res) => {
    const r = await db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
    if (!r) return res.status(404).json({ status: 'ERROR', message: 'No such request.' });
    if (!await rbac.canAccessEmployee(req.auth, r.employee_id)) {
      return res.status(403).json({ status: 'ERROR', message: 'Cannot access this employee.' });
    }

    try {
      const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
      const out = await L.cancelRequest({
        requestId: req.params.id,
        actor,
        reason: req.body?.reason || 'Cancelled by HR',
      });
      cache.invalidate('leave:balances');
      res.json({
        status: 'SUCCESS',
        message: 'Leave request cancelled successfully.',
        ...out,
        balance: presentBalance(await L.balanceFor(r.employee_id)),
      });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

// POST /api/leave/request/:id/remove-day - HR: the employee wasn't on leave
// that day (shrinks, splits or cancels the leave and restores the balance)
router.post('/request/:id/remove-day',
  requireUserOrAdminKey('leave.write'),
  async (req, res) => {
    const r = await db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
    if (!r) return res.status(404).json({ status: 'ERROR', message: 'No such request.' });
    if (!await rbac.canAccessEmployee(req.auth, r.employee_id)) {
      return res.status(403).json({ status: 'ERROR', message: 'Cannot access this employee.' });
    }
    try {
      const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
      const out = await L.removeLeaveDay({
        requestId: req.params.id,
        dateKey: req.body?.dateKey,
        actor,
        reason: req.body?.reason || null,
      });
      cache.invalidate('leave:balances');
      res.json({
        status: 'SUCCESS',
        message: out.action === 'CANCELLED' ? 'Leave cancelled.' : out.action === 'SPLIT' ? 'Day removed; the leave was split in two.' : 'Day removed from the leave.',
        ...out,
        balance: presentBalance(await L.balanceFor(r.employee_id)),
      });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

// DELETE /api/leave/request/:id - HR permanently deletes a leave request and reverses ledger
router.delete('/request/:id',
  requireUserOrAdminKey('leave.approve'),
  async (req, res) => {
    const r = await db.prepare('SELECT * FROM leave_requests WHERE id = ?').get(req.params.id);
    if (!r) return res.status(404).json({ status: 'ERROR', message: 'No such request.' });
    if (!await rbac.canAccessEmployee(req.auth, r.employee_id)) {
      return res.status(403).json({ status: 'ERROR', message: 'Cannot access this employee.' });
    }

    try {
      const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
      const out = await L.deleteRequest({
        requestId: req.params.id,
        actor,
        reason: req.body?.reason || 'Deleted by HR',
      });
      cache.invalidate('leave:balances');
      res.json({
        status: 'SUCCESS',
        message: 'Leave request deleted successfully.',
        ...out,
        balance: presentBalance(await L.balanceFor(r.employee_id)),
      });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

router.get('/employee/:employeeId',
  requireUserOrAdminKey('leave.read'), requireEmployeeAccess(),
  async (req, res) => {
    const balance = await L.balanceFor(req.params.employeeId);
    const ledger = await db.prepare(`
      SELECT * FROM leave_accrual_ledger WHERE employee_id = ?
      ORDER BY created_at DESC, id DESC LIMIT 200
    `).all(req.params.employeeId);

    res.json({
      status: 'SUCCESS',
      balance: presentBalance(balance),
      ledger: ledger.map(l => ({
        type: l.entry_type,
        days: Math.round(l.days_delta * 100) / 100,
        effectiveDate: l.effective_date,
        description: l.description,
        by: l.created_by,
        at: T.displayTime(l.created_at),
      })),
    });
  });

// POST /api/leave/employee/:employeeId/request - HR records leave or work
// from home FOR an employee (e.g. WFH agreed in person). It goes through the
// same checks as an employee's own request and is approved at once.
router.post('/employee/:employeeId/request',
  requireUserOrAdminKey('leave.approve'), requireEmployeeAccess(),
  async (req, res) => {
    const b = req.body || {};
    const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
    try {
      let dayPortion = b.dayPortion || 'FULL_DAY';
      let customDays = b.customDays ? Number(b.customDays) : null;
      let startTime = b.startTime || null;
      let endTime = b.endTime || null;
      let minutes = null;

      if (dayPortion === 'HOURLY' || String(dayPortion).startsWith('HOURLY:')) {
        if (!startTime || !endTime) {
          const m = String(dayPortion).match(/HOURLY:(\d{1,2}:\d{2})-(\d{1,2}:\d{2})/);
          if (m) {
            startTime = m[1];
            endTime = m[2];
          }
        }
        if (startTime && endTime) {
          const [sh, sm] = startTime.split(':').map(Number);
          const [eh, em] = endTime.split(':').map(Number);
          minutes = Math.max(0, (eh * 60 + em) - (sh * 60 + sm));
          if (minutes <= 0) {
            return res.status(400).json({ status: 'ERROR', message: 'To time must be later than From time.' });
          }
          customDays = Math.round((minutes / 450) * 10000) / 10000;
          dayPortion = 'HOURLY';
        }
      }

      let reason = b.reason || 'Recorded by HR';
      if (minutes && startTime && endTime && !reason.includes(startTime)) {
        reason = `${reason} (Hourly: ${startTime} - ${endTime}, ${minutes}m)`.trim();
      }

      // "Unauthorised absence" is not booked as leave: it opens an absence
      // record per working day for the HR review (notice given, emergency,
      // treatment, penalty) - HR requirements 2026-11-12, sections 2-6.
      if (b.leaveTypeId === 'unauthorised') {
        const W = require('../domain/warnings');
        const out = await W.recordHrAbsences({
          employeeId: req.params.employeeId, startDate: b.startDate, endDate: b.endDate || b.startDate,
          reason, actor,
        });
        return res.json({
          status: 'SUCCESS',
          recordedAsAbsence: true,
          absenceIds: out.ids,
          skippedDates: out.skipped,
          message: out.ids.length
            ? `${out.ids.length} day(s) recorded as unauthorised absence, awaiting HR review (notice, emergency, treatment).`
            : 'No working days to record: every day in the range is a rest day or already has an absence record.',
        });
      }

      const created = await L.submitRequest({
        employeeId: req.params.employeeId,
        leaveTypeId: b.leaveTypeId,
        startDate: b.startDate,
        endDate: b.endDate || b.startDate,
        dayPortion,
        reason,
        source: 'HR_MANUAL',
        customDays,
        startTime,
        endTime,
      });
      let out;
      try {
        out = await L.decideRequest({
          requestId: created.id,
          decision: 'APPROVED',
          notes: b.notes || reason,
          overdraftReason: (b.overdraftReason && String(b.overdraftReason).trim())
            || (reason && String(reason).trim())
            || (b.notes && String(b.notes).trim())
            || 'Approved by HR during direct manual entry',
          isPaid: b.isPaid !== undefined ? (b.isPaid === true || b.isPaid === 1 || b.isPaid === 'true') : null,
          actor,
        });

        // If hourly, also update attendance_days for that date so it offsets deficit
        if (minutes && minutes > 0 && b.startDate) {
          await db.prepare(`
            UPDATE attendance_days
            SET adjustment_minutes = GREATEST(COALESCE(adjustment_minutes, 0), ?),
                adjustment_note = CASE 
                  WHEN adjustment_note IS NULL OR adjustment_note = '' THEN ? 
                  ELSE adjustment_note || '; ' || ? 
                END
            WHERE employee_id = ? AND date_key = ?
          `).run(
            minutes,
            `Approved hourly leave (${startTime} - ${endTime})`,
            `Approved hourly leave (${startTime} - ${endTime})`,
            req.params.employeeId,
            b.startDate
          );
        }
      } catch (err) {
        // Not approved (e.g. an overdraft with no reason): don't leave HR's own
        // entry sitting in the queue as if the employee had asked.
        await db.prepare("UPDATE leave_requests SET status = 'CANCELLED', cancelled_at = ? WHERE id = ?")
          .run(T.now(), created.id);
        throw err;
      }
      res.status(201).json({ status: 'SUCCESS', requestId: created.id, ...out, balance: presentBalance(await L.balanceFor(req.params.employeeId)) });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

router.post('/employee/:employeeId/adjust',
  requireUserOrAdminKey('leave.write'), requireEmployeeAccess(),
  async (req, res) => {
    try {
      const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
      const balance = await L.adjustBalance({
        employeeId: req.params.employeeId,
        days: Number(req.body?.days),
        reason: req.body?.reason,
        actor,
        onDate: req.body?.onDate || T.dateKey(),
      });
      res.json({ status: 'SUCCESS', balance: presentBalance(balance) });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

// POST /api/leave/employee/:employeeId/resolve-deficit was the old banner
// (2 annual leave days per deficit day, no duplicate check). Deficit
// settlement and penalties now live on the deficit card:
// /api/attendance/employee/:id/deficit-period/... (2026-11-12).
router.post('/employee/:employeeId/resolve-deficit', requireUserOrAdminKey('leave.write'), (req, res) => {
  res.status(410).json({
    status: 'ERROR',
    message: 'Deficit penalties are decided on the Deficit card (settlement and penalty are separate, confirmed decisions).',
  });
});

// GET /api/leave/employee/:employeeId/outstanding-adjustments
router.get('/employee/:employeeId/outstanding-adjustments',
  requireUserOrAdminKey('leave.read'), requireEmployeeAccess(),
  async (req, res) => {
    try {
      res.json({
        status: 'SUCCESS',
        adjustments: await L.listOutstandingAdjustments(req.params.employeeId),
        outstandingDays: await L.outstandingDays(req.params.employeeId),
      });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

// Who cannot be assessed at all, and why. Under an anniversary-based year an
// employee with no start date has no computable balance, and that needs to be
// visible rather than showing as zero.
router.get('/blocked', requireUserOrAdminKey('leave.read'), async (req, res) => {
  const visible = await rbac.accessibleEmployeeIds(req.auth);
  // The .filter used to run on the results of an async .map, i.e. on promises,
  // which are always truthy - so every active employee was reported as blocked.
  // Resolve first, then filter.
  const resolved = await Promise.all(
    (await db.prepare('SELECT id, name FROM employees WHERE active = 1').all())
      .filter(e => visible.includes(e.id))
      .map(async e => ({ employee: e, year: await L.holidayYearFor(e.id) })),
  );
  const rows = resolved.filter(x => x.year.blocked);

  res.json({
    status: 'SUCCESS',
    blocked: rows.map(x => ({
      employeeId: x.employee.id,
      employeeName: x.employee.name,
      reason: x.year.reason,
      message: x.year.message,
    })),
  });
});

// ---------------------------------------------------------------------------
// Carry Forward & Anniversary Rollover Endpoints
// ---------------------------------------------------------------------------

router.get('/carry-forward/approaching',
  requireUserOrAdminKey('leave.read'),
  async (req, res) => {
    try {
      const today = String(req.query.date || T.dateKey());
      const list = await cache.swr(`leave:approaching:${today}`, 60 * 1000, () => L.employeesApproachingAnniversary(today));
      res.json({ status: 'SUCCESS', employees: list });
    } catch (err) {
      res.status(500).json({ status: 'ERROR', message: err.message });
    }
  });

router.post('/carry-forward/record',
  requireUserOrAdminKey('leave.approve'),
  async (req, res) => {
    const { employeeId, approvedDays, notes } = req.body || {};
    if (!employeeId) {
      return res.status(400).json({ status: 'ERROR', message: 'employeeId is required.' });
    }
    if (!await rbac.canAccessEmployee(req.auth, employeeId)) {
      return res.status(403).json({ status: 'ERROR', message: 'Access denied.' });
    }

    try {
      const actor = req.auth.kind === 'admin' ? 'admin' : `user:${req.auth.id}`;
      const record = await L.recordCarryForwardApproval({
        employeeId,
        approvedDays: Number(approvedDays),
        notes,
        actor,
      });

      const updatedBalance = await L.balanceFor(employeeId);
      res.json({
        status: 'SUCCESS',
        message: Number(approvedDays) > 0
          ? `${approvedDays} day(s) approved for carry forward.`
          : 'Carry forward rejected; unused leave will lapse at cycle end.',
        record,
        balance: presentBalance(updatedBalance),
      });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

router.get('/employee/:employeeId/cycles',
  requireUserOrAdminKey('leave.read'), requireEmployeeAccess(),
  async (req, res) => {
    try {
      const cycles = await L.historicalCyclesFor(req.params.employeeId);
      const balance = await L.balanceFor(req.params.employeeId);
      res.json({
        status: 'SUCCESS',
        employeeId: req.params.employeeId,
        currentBalance: presentBalance(balance),
        cycles,
      });
    } catch (err) {
      res.status(500).json({ status: 'ERROR', message: err.message });
    }
  });

// The HR dashboard's statement dialog reads its own field names
// (MonthlyLeaveReport in dashboard/src/lib/types.ts); the phone reads the
// domain's. The domain fields are kept, the dashboard's added alongside.
async function presentMonthlyReportForDashboard(employeeId, r) {
  if (!r || r.blocked) return r;
  const e = await db.prepare('SELECT name, role, employee_number FROM employees WHERE id = ?').get(employeeId);
  const months = r.availableMonths || [];
  // Months in cycle order (the list is newest first): index 1 = the cycle's first month.
  const ordered = [...months].reverse();
  const indexOf = (key) => Math.max(1, ordered.findIndex(m => m.monthKey === key) + 1);
  const suff = r.requestedLeaveSufficiency || {};
  const adj = r.monthAdjustments || {};
  return {
    ...r,
    employeeName: e?.name || '',
    role: e?.role || '',
    employeeNumber: e?.employee_number || null,
    monthLabel: r.monthName,
    monthIndex: indexOf(r.monthKey),
    totalMonthsInCycle: 12,
    totalAnnualEntitlement: r.annualEntitlementDays,
    leaveTakenAnnual: r.leaveAlreadyTaken,
    paidLeaveUsedAnnual: r.paidLeaveUsed?.cycleTotal ?? 0,
    unpaidLeaveTakenAnnual: r.unpaidLeaveTaken?.cycleTotal ?? 0,
    remainingLeaveBalance: r.remainingAnnualLeave,
    leaveAccruedToDate: r.accruedUpToMonth,
    plainEnglishSummary: r.summaryExplanation,
    plainEnglishDetail: r.approvedCarryForwardDays
      ? `Includes ${r.approvedCarryForwardDays} day(s) carried forward from the previous cycle.`
      : `Cycle ${r.cycleStartDate} to ${r.cycleEndDate}; renews on ${r.nextRenewalDate}.`,
    monthWindow: {
      startDate: r.monthStart,
      endDate: r.monthEnd,
      workingDaysInMonth: null,
      leaveTakenInMonth: Math.round(((r.paidLeaveUsed?.thisMonth || 0) + (r.unpaidLeaveTaken?.thisMonth || 0)) * 100) / 100,
      paidLeaveInMonth: r.paidLeaveUsed?.thisMonth ?? 0,
      unpaidLeaveInMonth: r.unpaidLeaveTaken?.thisMonth ?? 0,
    },
    requestedLeaveSufficiency: {
      ...suff,
      hasPendingRequests: Boolean(suff.hasRequestedLeave),
      totalPendingDays: suff.pendingDays || 0,
      currentlyEntitledPaidLeave: r.currentlyEntitledPaidLeave,
      status: suff.hasRequestedLeave ? suff.status : 'NONE_PENDING',
      pendingRequests: (suff.pendingRequests || []).map(p => ({
        ...p, leaveType: p.typeName, totalDays: p.days, reducesEntitlement: true, status: 'PENDING',
      })),
    },
    monthAdjustmentsSummary: { totalDays: adj.totalDays || 0, count: adj.count || 0 },
    monthAdjustments: (adj.items || []).map(a => ({
      id: a.id, adjustmentDate: a.date, days: a.days, reason: a.description, createdAt: a.createdBy || undefined,
    })),
    monthOptions: months.map(m => ({
      monthKey: m.monthKey, monthLabel: m.label, monthIndex: indexOf(m.monthKey), isCurrentMonth: Boolean(m.isCurrent),
    })),
  };
}

router.get('/employee/:employeeId/monthly-report',
  requireUserOrAdminKey('leave.read'), requireEmployeeAccess(),
  async (req, res) => {
    try {
      const { month } = req.query;
      const report = await presentMonthlyReportForDashboard(req.params.employeeId,
        await L.monthlyReportFor(req.params.employeeId, { monthKey: month }));
      res.json({
        status: 'SUCCESS',
        employeeId: req.params.employeeId,
        report,
      });
    } catch (err) {
      res.status(500).json({ status: 'ERROR', message: err.message });
    }
  });

// ---------------------------------------------------------------------------
// Designated Bank Holidays / Public Holidays
// ---------------------------------------------------------------------------

// Accessible to employees (mobile app) & HR/Admin
router.get('/bank-holidays', async (req, res, next) => {
  if (req.dashboardAuthorized) return next();
  const supplied = req.headers['x-admin-key'];
  if (supplied && config.adminApiKey && safeEqual(supplied, config.adminApiKey)) {
    return next();
  }

  const authHeader = req.headers.authorization || '';
  const token = (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null)
    || req.headers['x-device-token']
    || req.headers['x-session-token'];

  if (!token) {
    return res.status(401).json({ status: 'ERROR', code: 'NO_TOKEN', message: 'Authentication required.' });
  }

  // 1. Check if token belongs to an enrolled mobile device
  const tokenHash = sha256(token);
  const isDevice = await db.prepare('SELECT 1 FROM device_tokens WHERE token_hash = ?').get(tokenHash);
  if (isDevice) {
    return requireDevice(req, res, next);
  }

  // 2. Otherwise authenticate as dashboard user session
  return requireUserOrAdminKey('leave.read')(req, res, next);
}, async (req, res) => {
  try {
    const year = req.query.year ? Number(req.query.year) : null;
    const list = await holidays.listBankHolidays(year);
    res.json({
      status: 'SUCCESS',
      year: year || new Date().getFullYear(),
      count: list.length,
      holidays: list,
    });
  } catch (err) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// Strictly HR / Admin only: update/configure the 5 designated bank holidays for a year
router.post('/bank-holidays/year/:year', requireUserOrAdminKey('leave.write'), async (req, res) => {
  try {
    const year = Number(req.params.year);
    const { holidays: holidayList } = req.body;
    if (!Array.isArray(holidayList)) {
      return res.status(400).json({ status: 'ERROR', message: 'Holidays array is required.' });
    }
    const updated = await holidays.setYearBankHolidays(year, holidayList);
    res.json({
      status: 'SUCCESS',
      message: `Successfully configured ${updated.length} bank holidays for ${year}.`,
      holidays: updated,
    });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

// Strictly HR / Admin only: save/upsert a single bank holiday
router.post('/bank-holidays', requireUserOrAdminKey('leave.write'), async (req, res) => {
  try {
    const holiday = await holidays.saveBankHoliday(req.body);
    res.json({
      status: 'SUCCESS',
      holiday,
    });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

// Strictly HR / Admin only: delete a bank holiday
router.delete('/bank-holidays/:id', requireUserOrAdminKey('leave.write'), async (req, res) => {
  try {
    const result = await holidays.deleteBankHoliday(req.params.id);
    res.json({
      status: 'SUCCESS',
      ...result,
    });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

module.exports = router;
