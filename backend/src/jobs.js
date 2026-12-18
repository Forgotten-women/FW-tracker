// Scheduled maintenance.
//
// The original had one 30s interval (checkDepartures) that mutated shared state
// and only ever looked at the current day, so sessions left open across
// midnight were never closed. There was no retention policy and no backup.

const { db, tx, audit, backup } = require('./db');
const { config } = require('./config');
const P = require('./domain/presence');
const bindings = require('./domain/bindings');
const A = require('./domain/attendance');
const W = require('./domain/warnings');
const L = require('./domain/leave');
const AL = require('./domain/alerts');
const N = require('./domain/notifications');
const PR = require('./domain/payroll');
const schedule = require('./domain/schedule');
const events = require('./events');
const T = require('./util/time');
const { claimOnce, swap } = require('./lib/dedupe');

const TICK_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const insertMovement = db.prepare(
  'INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)'
);

// ---------------------------------------------------------------------------
// Departure detection
// ---------------------------------------------------------------------------

// Status is derived, so nothing needs to be "marked" away - but a DEPARTED
// movement entry still has to be emitted once, when the transition happens.
//
// The previous-status comparison is stored via lib/dedupe.js's swap() (Redis
// with an in-memory fallback), not a bare in-memory Map -- on Vercel, each
// invocation of this tick can land on a different Lambda instance with no
// memory of the previous one, so a plain Map's `prev` was undefined far more
// often than not, meaning most real transitions were silently never detected
// (the `prev === undefined` guard below exists specifically to avoid firing
// a false DEPARTED event on a cold instance's first-ever look at an
// employee, but on Vercel almost every tick looked "cold").
const TRANSITION_TTL_SECONDS = 20 * 60 * 60; // covers the rest of a working day

async function detectTransitions(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);
  const employees = await db.prepare('SELECT id, name FROM employees WHERE active = 1').all();

  for (const emp of employees) {
    const d = await P.deriveDay(emp.id, todayKey, nowMs);
    const prev = await swap('transition-status', emp.id, d.status, TRANSITION_TTL_SECONDS);

    if (prev === undefined || prev === d.status) continue;

    if (d.status === 'AWAY' && (prev === 'IN_OFFICE' || prev === 'GRACE_PERIOD')) {
      await insertMovement.run(nowMs, 'DEPARTED', emp.id, emp.name,
        `No activity for ${config.gracePeriodMinutes} mins`);
      events.broadcast('MOVEMENT', {
        type: 'DEPARTED', employeeId: emp.id, employeeName: emp.name,
        time: T.displayTime(nowMs),
      });
    }
    await P.recomputeDay(emp.id, todayKey, nowMs);
    // Keeps late minutes, break excess and the deficit in step with presence,
    // so the HR dashboard is never a tick behind the live board.
    await A.recomputeDay(emp.id, todayKey, nowMs);
  }
}

// ---------------------------------------------------------------------------
// Day rollover
// ---------------------------------------------------------------------------

/**
 * At local midnight, finalise the day that just ended.
 *
 * Sessions are already bounded by the day window in the derivation, so nothing
 * can run away here - this marks the day closed and recomputes it one last
 * time so the cached row is final.
 *
 * Idempotency is checked against audit_log rather than an in-memory pointer:
 * on Vercel this can be invoked by a cron hit landing on any Lambda instance,
 * with no memory of a prior tick, so an in-process "have I already rolled
 * today over" flag would never advance and this would silently never run in
 * production (this is exactly what was happening -- see
 * backend/src/routes/cron.js). A durable check makes repeated/concurrent
 * invocations for the same day a safe no-op instead.
 */
async function rollover(nowMs = T.now()) {
  const closedKey = T.dateKey(nowMs - DAY_MS);

  const already = await db.prepare(
    "SELECT 1 FROM audit_log WHERE action = 'DAY_ROLLOVER' AND target_id = ? LIMIT 1"
  ).get(closedKey);
  if (already) return;

  const employees = await db.prepare('SELECT id, name FROM employees WHERE active = 1').all();
  let closed = 0;

  await tx(async () => {
    for (const emp of employees) {
      const d = await P.recomputeDay(emp.id, closedKey, nowMs);
      // Settles the day's deficit into the ledger now that it can no longer
      // change. Posting it while the day was still running would have written
      // a figure that kept moving.
      await A.recomputeDay(emp.id, closedKey, nowMs);
      if (d.status === 'NOT_CHECKED_IN') continue;
      await db.prepare('UPDATE attendance_days SET closed = 1 WHERE employee_id = ? AND date_key = ?')
        .run(emp.id, closedKey);
      closed++;
      if (d.exceededCap) {
        // A capped session almost always means a phone was left in the office.
        // Flagged rather than quietly recorded as a normal day.
        await insertMovement.run(nowMs, 'NEEDS_REVIEW', emp.id, emp.name,
          `${closedKey}: session exceeded the ${config.maxSessionMinutes} min cap`);
      }
    }
    await audit({ actor: 'system', action: 'DAY_ROLLOVER', targetType: 'date', targetId: closedKey,
            after: { closedDays: closed } });
  });
  

  // No in-memory map to clear anymore (see detectTransitions above) -- the
  // per-employee "last known status" now lives in Redis with its own TTL, so
  // it ages out on its own rather than needing an explicit reset here.
  console.log(`[jobs] rolled over ${closedKey}: ${closed} employee-day(s) closed`);
  
  try {
    const absRes = await W.scanDailyAbsences(closedKey, nowMs);
    if (absRes && absRes.detectedCount > 0) {
      console.log(`[jobs] rollover absence scan flagged ${absRes.detectedCount} no-show(s) for ${closedKey}`);
    }
  } catch (e) {
    console.error('[jobs] rollover absence scan error:', e.message);
  }

  events.broadcast('DAY_ROLLOVER', { closedDate: closedKey });
}

// ---------------------------------------------------------------------------
// Warning evaluation
// ---------------------------------------------------------------------------

let lastWarningSweepKey = null;

/**
 * Raises lateness referrals and ages out expired warnings.
 *
 * Runs once a day rather than every minute: a referral is about a monthly
 * count, not a live signal, and re-evaluating constantly would only burn CPU.
 * evaluateLateness is idempotent regardless.
 */
async function evaluateWarnings(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);
  if (lastWarningSweepKey === todayKey) return;
  lastWarningSweepKey = todayKey;

  try {
    const expired = await W.expireWarnings(nowMs);
    if (expired) {
      console.log(`[jobs] ${expired} warning(s) expired - still counted toward escalation history`);
    }

    const raised = await W.evaluateAll(todayKey, nowMs);
    for (const r of raised) {
      const emp = await db.prepare('SELECT name FROM employees WHERE id = ?').get(r.employeeId);
      // A referral, not a warning. The wording matters because this text is
      // what HR sees first.
      await insertMovement.run(nowMs, 'WARNING_TRIGGER', r.employeeId, emp?.name || null,
        'Lateness threshold reached - referred to HR for review');
      events.broadcast('WARNING_TRIGGER', {
        employeeId: r.employeeId,
        employeeName: emp?.name || null,
        triggerId: r.triggerId,
        time: T.displayTime(nowMs),
      });
    }
    if (raised.length) console.log(`[jobs] ${raised.length} lateness referral(s) raised for HR review`);
  } catch (err) {
    console.error('[jobs] warning evaluation failed:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Leave accrual
// ---------------------------------------------------------------------------

let lastAccrualKey = null;

/**
 * Credits monthly leave accrual. Runs once a day; accrue() is idempotent, so
 * the exact tick it lands on does not matter.
 *
 * Employees who cannot be assessed are LOGGED rather than skipped silently.
 * Under an anniversary-based holiday year an employee with no start date has no
 * computable balance, and quietly showing them zero days would be worse than
 * saying so.
 */
async function accrueLeave(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);
  if (lastAccrualKey === todayKey) return;
  lastAccrualKey = todayKey;

  try {
    // 1. Execute anniversary rollovers (crediting approved carry-over, lapsing remainder)
    // and send 14-day cycle-end notifications
    const ro = await L.checkAndRolloverAll(todayKey);
    if (ro.rolledOverCount) console.log(`[jobs] leave anniversary rolled over for ${ro.rolledOverCount} employee(s)`);
    if (ro.notifiedCount) console.log(`[jobs] 14-day leave renewal advisory sent to ${ro.notifiedCount} employee(s)`);

    // 2. Accrue monthly entitlements
    const r = await L.accrueAll(todayKey);
    if (r.accrued) console.log(`[jobs] leave accrued for ${r.accrued} employee(s)`);
    if (r.blocked.length) {
      console.log(
        `[jobs] leave accrual BLOCKED for ${r.blocked.length} employee(s) - ` +
        'no employment start date, so their holiday year cannot be worked out',
      );
    }
  } catch (err) {
    console.error('[jobs] leave accrual failed:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Advanced HR alerts (spec 22)
// ---------------------------------------------------------------------------

let lastAlertKey = null;

// Notifies HR of contract, probation, document and review dates coming due.
// Once a day; notifyHr is keyed on (alert, value) so it never re-notifies the
// same date.
async function notifyHrAlerts(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);
  if (lastAlertKey === todayKey) return;
  lastAlertKey = todayKey;
  try {
    const r = await AL.notifyHr(todayKey, nowMs);
    if (r.notified) console.log(`[jobs] ${r.notified} HR alert(s) notified`);
  } catch (err) {
    console.error('[jobs] HR alert notification failed:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Monthly payroll run
// ---------------------------------------------------------------------------

/**
 * Opens the calendar month's payroll period and, on the first tick after its
 * cut-off, generates the deductions and hands the run to HR for review. It
 * never approves anything: approval is always a person (payroll.approve, see
 * approveRun() in domain/payroll.js).
 *
 * Deliberately NOT gated by an in-memory "already ran today" key like the
 * jobs around it: on Vercel that key is per-instance and nearly always cold,
 * and the job does not need one. Its idempotency lives in the database - the
 * unique constraint on a period's dates, and a conditional OPEN -> IN_REVIEW
 * transition under an advisory lock - so two instances ticking at once cannot
 * both act. An ordinary tick costs two indexed SELECTs.
 */
async function payrollRun(nowMs = T.now()) {
  try {
    const r = await PR.runPayrollAutomation({ nowMs });
    if (r.opened.created) console.log(`[jobs] payroll period opened: ${r.opened.name} (cut-off ${r.opened.cutoffDate})`);
    for (const g of r.generated) {
      console.log(`[jobs] payroll run ready for review: ${g.name} - ${g.createdCount} deduction(s) generated, `
        + `${g.attentionCount} need a decision`);
    }
  } catch (err) {
    console.error('[jobs] payroll run failed:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

let lastRetentionKey = null;

/**
 * Prune raw sensor data past its retention window.
 *
 * attendance_days is NEVER pruned - it is the payroll record. Only the raw
 * event stream and the hashed unknown-device table age out. The old system had
 * no retention at all: it kept the MAC of every visitor and neighbour phone
 * indefinitely, in a git-tracked file.
 */
/**
 * Automatic clock-out:
 * 1. Immediate offline post-shift close: As soon as an employee's scheduled
 *    shift has ended (`nowMs >= s.scheduledEndAt`) and they are confirmed
 *    offline (either their device explicitly transitioned to REMOTE/OFF_NETWORK,
 *    or neither phone/sensor nor desktop workstation has sent a live heartbeat
 *    in the last OFFLINE_POST_SHIFT_MS), they are clocked out automatically at
 *    their last active timestamp (capped at scheduledEndAt for fixed non-overtime
 *    shifts, or actual lastActiveAt for flexible/overtime shifts) so they never
 *    receive false post-shift clock-out reminder emails or mobile alerts.
 *    - For `flexibleHours` employees who have NOT yet completed their daily
 *      `flexibleTargetMinutes`, we allow a 30-minute offline buffer after their
 *      last activity before auto-closing (and if they return later that evening,
 *      their next active workstation heartbeat automatically resumes the day).
 * 2. Hard 1-hour safety cap (`AUTO_CLOCK_OUT_AFTER_MS = 60 min`): For regular
 *    fixed-shift employees (neither `flexibleHours` nor `overtimeCounted`), if a
 *    phone or laptop was left behind on office Wi-Fi, close the day 1 hour after
 *    shift end so an open session cannot spill overnight.
 */
const AUTO_CLOCK_OUT_AFTER_MS = 60 * 60 * 1000;
const OFFLINE_POST_SHIFT_MS = 4 * 60 * 1000;
const WORKSTATION_LIVE_MS = 3 * 60 * 1000;
const FLEXIBLE_INCOMPLETE_OFFLINE_MS = 30 * 60 * 1000;

async function isEmployeeOfflineAt(employeeId, dateKey, presenceDay, nowMs) {
  const lastVerifiedAt = Number(presenceDay?.lastActiveAt || 0);

  // Check if any workstation session for today is actively heartbeating
  const liveWs = await db.prepare(`
    SELECT last_heartbeat_at, status, lock_state
    FROM workstation_sessions
    WHERE employee_id = ? AND session_date = ? AND status IN ('ACTIVE', 'ON_BREAK')
    ORDER BY last_heartbeat_at DESC LIMIT 1
  `).get(employeeId, dateKey);

  if (liveWs && liveWs.lock_state !== 'LOCKED' && liveWs.lock_state !== 'SLEEPING') {
    const wsAge = nowMs - Number(liveWs.last_heartbeat_at || 0);
    if (wsAge <= WORKSTATION_LIVE_MS) {
      return { offline: false, reason: 'workstation_live', lastSeenAt: Math.max(lastVerifiedAt, Number(liveWs.last_heartbeat_at || 0)) };
    }
  }

  // Check if an explicit off-office sighting (phone switched to LTE/home Wi-Fi) arrived AFTER the last office sighting
  if (lastVerifiedAt > 0) {
    const leftNetwork = await db.prepare(`
      SELECT observed_at, location
      FROM presence_events
      WHERE employee_id = ? AND observed_at > ? AND location IN ('REMOTE', 'OFF_NETWORK')
      ORDER BY observed_at DESC LIMIT 1
    `).get(employeeId, lastVerifiedAt);

    if (leftNetwork) {
      return { offline: true, reason: 'left_office_network', lastSeenAt: lastVerifiedAt, offlineDurationMs: Math.max(0, nowMs - lastVerifiedAt) };
    }
  }

  const lastAnyAt = Math.max(
    lastVerifiedAt,
    liveWs ? Number(liveWs.last_heartbeat_at || 0) : 0,
  );
  const offlineDurationMs = lastAnyAt > 0 ? Math.max(0, nowMs - lastAnyAt) : Infinity;

  if (presenceDay?.status === 'AWAY' || offlineDurationMs >= OFFLINE_POST_SHIFT_MS) {
    return { offline: true, reason: 'no_recent_signal', lastSeenAt: lastAnyAt, offlineDurationMs };
  }

  return { offline: false, reason: 'presence_recent', lastSeenAt: lastAnyAt, offlineDurationMs };
}

async function autoClockOut(nowMs = T.now()) {
  const dateKey = T.dateKey(nowMs);
  const candidates = await db.prepare(`
    SELECT e.id, e.name FROM employees e
    WHERE e.active = 1
      AND NOT EXISTS (
        SELECT 1 FROM attendance_events ae
        WHERE ae.employee_id = e.id AND ae.date_key = ? AND ae.event_type = 'CLOCK_OUT' AND ae.voided_at IS NULL
      )
  `).all(dateKey);
  let done = 0;
  for (const e of candidates) {
    try {
      const s = await schedule.resolve(e.id, dateKey);
      if (!s.isWorkingDay || !s.scheduledEndAt || nowMs < s.scheduledEndAt) continue;
      const leave = await schedule.leaveOn(e.id, dateKey);
      if (leave && leave.fullDay) continue;
      const d = await P.deriveDay(e.id, dateKey, nowMs);
      if (!d.firstInAt) continue;                       // never arrived: nothing to close

      const flexibleOrOvertime = Boolean(s.flexibleHours || s.overtimeCounted);
      const pastHardSafetyCap = !flexibleOrOvertime && nowMs >= s.scheduledEndAt + AUTO_CLOCK_OUT_AFTER_MS;
      const offlineCheck = await isEmployeeOfflineAt(e.id, dateKey, d, nowMs);

      let shouldClose = false;
      let actor = 'system:auto-clock-out';
      let note = 'No clock-out an hour after the shift ended';

      if (pastHardSafetyCap) {
        shouldClose = true;
      } else if (offlineCheck.offline) {
        if (s.flexibleHours) {
          // Check if flexible target has been reached; if not, give a 30-min offline grace
          // before closing (and desktop heartbeat can auto-resume if they return before midnight).
          const attDay = await A.deriveDay(e.id, dateKey, nowMs);
          const targetMins = Number(s.flexibleTargetMinutes) || Number(s.dayEquivalentMinutes) || 480;
          const hitTarget = (attDay?.day?.progressMinutes || 0) >= targetMins;
          const nearMidnight = nowMs >= T.endOfDay(dateKey) - 5 * 60 * 1000;
          if (hitTarget || nearMidnight || offlineCheck.offlineDurationMs >= FLEXIBLE_INCOMPLETE_OFFLINE_MS) {
            shouldClose = true;
            actor = 'system:offline-shift-end';
            note = hitTarget
              ? 'Flexible shift target completed and employee went offline'
              : 'Employee offline after flexible core shift window';
          }
        } else {
          // Standard or overtime shift: shift has ended AND employee is offline -> close immediately
          shouldClose = true;
          actor = 'system:offline-shift-end';
          note = 'Employee went offline after shift end';
        }
      } else if (s.flexibleHours && nowMs >= T.endOfDay(dateKey) - 5 * 60 * 1000) {
        shouldClose = true;
        actor = 'system:auto-clock-out';
        note = 'End-of-day automatic clock-out for flexible shift';
      }

      if (!shouldClose) continue;

      const rawLastSeen = Number(d.lastActiveAt || offlineCheck.lastSeenAt || s.scheduledEndAt);
      const cappedAt = flexibleOrOvertime
        ? Math.min(rawLastSeen, nowMs)
        : Math.min(rawLastSeen, s.scheduledEndAt);
      const atMs = Math.max(cappedAt, Number(d.firstInAt));

      const r = await A.clockOut(e.id, {
        atMs, dateKey, source: 'SYSTEM', actor,
        nowMs, capOpenBreak: true,
      });
      if (!r) continue;
      done++;
      await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
        .run(nowMs, 'SHIFT_AUTO_CLOCKED_OUT', e.id, e.name, `Clocked out automatically at ${T.displayTime(r.atMs)} (${offlineCheck.offline ? 'offline post-shift' : 'post-shift cap'})`);
      await audit({
        actor: 'system', action: 'AUTO_CLOCK_OUT', targetType: 'employee', targetId: e.id,
        after: { dateKey, clockedOutAt: r.atMs, trigger: actor },
        note,
      });
    } catch (err) {
      console.error(`[jobs] auto clock-out failed for ${e.id}:`, err.message);
    }
  }
  if (done) console.log(`[jobs] auto clock-out: ${done} employee(s)`);
  return done;
}

async function retention(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);
  if (lastRetentionKey === todayKey) return;
  lastRetentionKey = todayKey;

  const eventCutoff = nowMs - (config.retention.presenceEventDays || 90) * DAY_MS;
  const unknownCutoff = nowMs - (config.retention.unknownDeviceDays || 7) * DAY_MS;

  await tx(async () => {
    const ev = await db.prepare('DELETE FROM presence_events WHERE observed_at < ?').run(eventCutoff);
    const un = await db.prepare('DELETE FROM unknown_devices WHERE last_seen_at < ?').run(unknownCutoff);
    if (ev.changes || un.changes) {
      await audit({
        actor: 'system', action: 'RETENTION_PRUNE',
        after: { presenceEvents: ev.changes, unknownDevices: un.changes },
        note: `events older than ${config.retention.presenceEventDays}d, unknown devices older than ${config.retention.unknownDeviceDays}d`,
      });
      console.log(`[jobs] retention: pruned ${ev.changes} events, ${un.changes} unknown devices`);
    }
  });
  
}

// ---------------------------------------------------------------------------
// Backup
// ---------------------------------------------------------------------------

let lastBackupKey = null;

async function nightlyBackup(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);
  if (lastBackupKey === todayKey) return;
  lastBackupKey = todayKey;
  try {
    const p = await backup();
    await audit({ actor: 'system', action: 'BACKUP_CREATED', note: p });
    console.log(`[jobs] backup written: ${p}`);
  } catch (err) {
    console.error('[jobs] backup FAILED:', err.message);
  }
}

// ---------------------------------------------------------------------------
// Attendance Reminder Notifications (spec requirement: notify if auto-attendance fails)
// ---------------------------------------------------------------------------
//
// Check-in reminder: fires at 11:10 AM (the moment grace expires) if no check-in
// has been recorded yet for a scheduled working day.
//
// Check-out reminder: fires at 7:05 PM (5 mins after shift end) if no manual
// clock-out event has been recorded.
//
// Both fire ONCE per employee per day. Tracking is via claimOnce (Redis,
// shared across instances, see lib/dedupe.js) keyed on "employeeId:dateKey"
// -- NOT an in-memory Set. Vercel Cron can invoke this on a different,
// possibly cold, Lambda instance every time it fires, so an in-memory Set
// only ever deduped within one warm container's lifetime: in production this
// meant an employee could get the same "you haven't checked in" or
// "clock-out reminder" notification resent every time the cron tick landed
// on a fresh container, for as long as the condition kept being true.
const REMINDER_TTL_SECONDS = 20 * 60 * 60; // comfortably covers the rest of a working day

async function sendAttendanceReminders(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);

  const employees = await db.prepare('SELECT id, name FROM employees WHERE active = 1').all();

  for (const emp of employees) {
    try {
      const s = await schedule.resolve(emp.id, todayKey);

      // Skip weekends, public holidays, and non-working days for this employee.
      if (!s.isWorkingDay) continue;

      // -----------------------------------------------------------------------
      // 1. Check-In Reminder — at grace expiry (11:10 AM)
      // -----------------------------------------------------------------------
      if (nowMs >= s.latestOnTimeAt) {
        const leave = await schedule.leaveOn(emp.id, todayKey);
        if (leave && leave.fullDay) continue;

        // Derive today's attendance to check if any check-in exists.
        const day = await A.deriveDay(emp.id, todayKey, nowMs);

        if (!day.firstInAt) {
          // No check-in recorded at all — send the reminder, durably deduplicated in Postgres + Redis.
          const dedupeKey = `checkin-reminder:${emp.id}:${todayKey}`;
          const claimed = await claimOnce('checkin-reminder', `${emp.id}:${todayKey}`, REMINDER_TTL_SECONDS);
          if (claimed) {
            const ntf = await N.notify({
              employeeId: emp.id,
              category: 'ATTENDANCE',
              title: '⏰ Attendance Not Recorded',
              body: 'Your check-in has not been detected yet today. If you have arrived, please ensure your phone is connected to the office Wi-Fi. If the sensor failed, open the app to confirm your attendance.',
              severity: 'warning',
              link: '/attendance',
              dedupeKey,
              nowMs,
            });
            if (!ntf.duplicate) {
              console.log(`[jobs] check-in reminder sent → ${emp.name} (${emp.id}) for ${todayKey}`);
            }
          }
        }
      }

      // -----------------------------------------------------------------------
      // 2. Check-Out Reminder — 5 mins after scheduled end (only if STILL ONLINE
      //    and NOT actively working a flexible/overtime shift)
      // -----------------------------------------------------------------------
      const checkOutReminderAt = s.scheduledEndAt + 5 * 60 * 1000; // +5 mins
      if (nowMs >= checkOutReminderAt) {
        // Check if a CLOCK_OUT attendance event exists for today.
        const clockOutEvent = await db.prepare(`
          SELECT id FROM attendance_events
          WHERE employee_id = ? AND date_key = ? AND event_type = 'CLOCK_OUT' AND voided_at IS NULL
          LIMIT 1
        `).get(emp.id, todayKey);

        if (!clockOutEvent) {
          // Verify presence & online state: if the employee already left / went offline,
          // autoClockOut handles closing their shift silently — NEVER nag an offline employee!
          const pDay = await P.deriveDay(emp.id, todayKey, nowMs);
          if (pDay.firstInAt) {
            const offlineCheck = await isEmployeeOfflineAt(emp.id, todayKey, pDay, nowMs);
            if (offlineCheck.offline) {
              // Immediately auto-clock them out right now instead of sending any reminder
              await autoClockOut(nowMs);
              continue;
            }

            // If this employee has flexible hours and hasn't finished their daily target,
            // or has overtime_counted and is actively working at their workstation, do not nag them at 7:05 PM.
            const day = await A.deriveDay(emp.id, todayKey, nowMs);
            if (s.flexibleHours) {
              const targetMins = Number(s.flexibleTargetMinutes) || Number(s.dayEquivalentMinutes) || 480;
              if ((day?.day?.progressMinutes || 0) < targetMins) {
                continue;
              }
            }
            if (s.overtimeCounted && offlineCheck.reason === 'workstation_live') {
              continue;
            }

            // Still online in the office past shift end without clocking out — send at most ONCE (durably deduplicated).
            const dedupeKey = `checkout-reminder:${emp.id}:${todayKey}`;
            const claimed = await claimOnce('checkout-reminder', `${emp.id}:${todayKey}`, REMINDER_TTL_SECONDS);
            if (claimed) {
              const endLabel = T.displayTime(s.scheduledEndAt);
              const ntf = await N.notify({
                employeeId: emp.id,
                category: 'ATTENDANCE',
                title: '🔔 Clock-Out Reminder',
                body: `Your scheduled shift ended at ${endLabel} and your device is still detected online without a clock-out. If you have finished your working day, please clock out from the app so your attendance is accurately logged.`,
                severity: 'info',
                link: '/attendance',
                dedupeKey,
                nowMs,
              });
              if (!ntf.duplicate) {
                console.log(`[jobs] clock-out reminder sent → ${emp.name} (${emp.id}) for ${todayKey}`);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error(`[jobs] attendance reminder error for employee ${emp.id}:`, err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// Break Reminder Notifications
// ---------------------------------------------------------------------------
// 1. 5 minutes before break ends: "You have 5 minutes left on your break."
// 2. Once 30-minute break is completed: "Your 30-minute break period has been completed."
//
// Deduped via claimOnce (Redis-backed, see top of file) rather than an
// in-memory Set, for the same cross-instance reason as the attendance
// reminders above -- a break record's id is stable for its lifetime, so it
// makes a fine dedup key.
const BREAK_REMINDER_TTL_SECONDS = 2 * 60 * 60; // a break never lasts anywhere near this long

async function sendBreakReminders(nowMs = T.now()) {
  try {
    const activeBreaks = await db.prepare(`
      SELECT b.*, e.name AS employee_name
      FROM break_records b
      JOIN employees e ON e.id = b.employee_id
      WHERE b.ended_at IS NULL
    `).all();

    for (const br of activeBreaks) {
      const elapsedMins = (nowMs - br.started_at) / 60000;

      // 5 minutes remaining reminder (at minute 25 of 30)
      if (elapsedMins >= 25 && elapsedMins < 30) {
        const claimed = await claimOnce('break-5m-reminder', br.id, BREAK_REMINDER_TTL_SECONDS);
        if (claimed) {
          await N.notify({
            employeeId: br.employee_id,
            category: 'BREAK',
            title: 'Break Reminder',
            body: 'You have 5 minutes left on your break.',
            dedupeKey: `break-5m-reminder:${br.id}`,
            sendEmail: false,
            nowMs,
          });
          console.log(`[jobs] 5m break reminder sent → ${br.employee_name} (${br.employee_id})`);
        }
      }

      // Break ended reminder (at minute 30)
      if (elapsedMins >= 30) {
        const claimed = await claimOnce('break-ended-reminder', br.id, BREAK_REMINDER_TTL_SECONDS);
        if (claimed) {
          await N.notify({
            employeeId: br.employee_id,
            category: 'BREAK',
            title: 'Break Completed',
            body: 'Your 30-minute break period has been completed. Please return to work to avoid deficit time.',
            dedupeKey: `break-ended-reminder:${br.id}`,
            sendEmail: false,
            nowMs,
          });
          console.log(`[jobs] break completed reminder sent → ${br.employee_name} (${br.employee_id})`);
        }
      }
    }
  } catch (err) {
    console.error('[jobs] sendBreakReminders error:', err.message);
  }
}

let lastAbsenceScanKey = null;

async function scanAbsences(nowMs = T.now()) {
  const todayKey = T.dateKey(nowMs);
  if (lastAbsenceScanKey === todayKey) return;
  lastAbsenceScanKey = todayKey;

  try {
    const result = await W.scanDailyAbsences(todayKey, nowMs);
    if (result && result.detectedCount > 0) {
      console.log(`[jobs] absence sweep flagged ${result.detectedCount} suspected no-show(s) for ${todayKey}`);
    }
  } catch (err) {
    console.error('[jobs] absence sweep failed:', err.message);
  }
}

// ---------------------------------------------------------------------------

let timer = null;
let tickInFlight = false;
const MAINTENANCE_LOCK_KEY_1 = 847291;
const MAINTENANCE_LOCK_KEY_2 = 104729;

/**
 * Runs `fn` under a session-level PostgreSQL advisory lock so if two backend
 * processes (e.g. OCI production + a leftover Vercel cron or staging process)
 * point at the same database, only ONE can execute maintenance jobs at a time.
 */
async function withMaintenanceLeaderLock(fn) {
  let pgPool = null;
  try {
    pgPool = require('./db/pg/client').getPool();
  } catch {
    return fn();
  }
  const client = await pgPool.connect();
  let locked = false;
  try {
    const res = await client.query('SELECT pg_try_advisory_lock($1, $2) AS locked', [MAINTENANCE_LOCK_KEY_1, MAINTENANCE_LOCK_KEY_2]);
    locked = Boolean(res.rows?.[0]?.locked);
    if (!locked) {
      return;
    }
    return await fn();
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [MAINTENANCE_LOCK_KEY_1, MAINTENANCE_LOCK_KEY_2]);
      } catch (_) {}
    }
    client.release();
  }
}

/**
 * The full maintenance sweep: rollover, MAC-binding expiry, transitions,
 * warnings, absence scan, reminders, leave accrual, HR alerts, payroll run,
 * retention, backup. Shared between the self-hosted setInterval loop below (every 60s;
 * each individual job's own idempotency guard makes the extra calls cheap
 * no-ops) and the Vercel Cron endpoint (backend/src/routes/cron.js), which
 * has no persistent process to run a loop in and instead calls this once
 * per invocation.
 */
async function runMaintenanceTick(nowMs = T.now()) {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    await withMaintenanceLeaderLock(async () => {
      // First, so nobody past their final employment date is expected at work today.
      try { await require('./domain/people').applyScheduledFormerEmployees(nowMs); } catch (err) { console.error('[jobs] former employees failed:', err.message); }
      await rollover(nowMs);
      // Its own guard: a stuck break silently books whole days as break time.
      try { await A.closeStaleBreaks(null, nowMs); } catch (err) { console.error('[jobs] closeStaleBreaks failed:', err.message); }
      try { await autoClockOut(nowMs); } catch (err) { console.error('[jobs] autoClockOut failed:', err.message); }
      // Before transitions, so an employee whose binding has just lapsed is
      // evaluated against the new reality rather than a stale one.
      const expired = await bindings.expireStale(nowMs);
      if (expired) console.log(`[jobs] ${expired} MAC binding(s) expired without reconfirmation`);
      await detectTransitions(nowMs);
      await evaluateWarnings(nowMs);
      await scanAbsences(nowMs);
      await sendAttendanceReminders(nowMs);
      await sendBreakReminders(nowMs);
      await accrueLeave(nowMs);
      await notifyHrAlerts(nowMs);
      // After rollover and the absence scan, so the day before the cut-off is
      // settled and its suspected no-shows are on the preflight.
      await payrollRun(nowMs);
      await retention(nowMs);
      void await nightlyBackup(nowMs);
    });
  } catch (err) {
    // A failing maintenance tick must never take the server (or the cron
    // request) down.
    console.error('[jobs] tick failed:', err.message);
  } finally {
    tickInFlight = false;
  }
}

async function start() {
  // Prime the status map so the first tick does not emit a burst of spurious
  // DEPARTED entries for everyone who is legitimately away.
  await detectTransitions(T.now());

  timer = setInterval(() => runMaintenanceTick(T.now()), TICK_MS);
  timer.unref();
  console.log(`[jobs] maintenance running every ${TICK_MS / 1000}s (rollover, retention, backup)`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, rollover, retention, autoClockOut, isEmployeeOfflineAt, detectTransitions, evaluateWarnings, scanAbsences, accrueLeave, notifyHrAlerts, payrollRun, nightlyBackup, sendAttendanceReminders, runMaintenanceTick };
