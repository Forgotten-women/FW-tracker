// The attendance engine. Spec sections 7, 8, 9.1 and 12.
//
// Presence answers "was this phone on the office network". Attendance answers
// the HR questions: were they late, how late, did they overrun their break, did
// they leave early, and what does that add up to.
//
// Everything here is DERIVED from presence sessions plus explicit events, so a
// day can be recomputed after a correction or a rule change. Nothing is
// mutated in place.
//
// The governing constraint is spec section 29: the software calculates what the
// policy says, it does not become the policy. So this module produces numbers
// and referrals. It never issues a warning, never changes pay, and never
// touches anyone's leave balance.

const crypto = require('crypto');
const { db, tx, audit } = require('../db');
const { config } = require('../config');
const P = require('./presence');
const schedule = require('./schedule');
const T = require('../util/time');

const MIN = 60 * 1000;

// ---------------------------------------------------------------------------
// Breaks
// ---------------------------------------------------------------------------

const selectBreaks = db.prepare(`
  SELECT * FROM break_records
  WHERE employee_id = ? AND date_key = ?
  ORDER BY started_at ASC
`);

const insertBreak = db.prepare(`
  INSERT INTO break_records
    (id, employee_id, date_key, started_at, ended_at, permitted_minutes,
     actual_minutes, excess_minutes, created_at)
  VALUES (@id, @employee_id, @date_key, @started_at, @ended_at, @permitted_minutes,
          @actual_minutes, @excess_minutes, @created_at)
`);

const selectOpenBreak = db.prepare(`
  SELECT * FROM break_records
  WHERE employee_id = ? AND ended_at IS NULL
  ORDER BY started_at DESC LIMIT 1
`);

// A break left open from an earlier day. One break per day, never spanning
// midnight, so an open one from before today can only mean "End break" never
// reached the server (on 2026-10-01 the laptops' DNS failed mid-break). Left
// alone it made every later heartbeat count as break time for days: the
// employee showed as not arrived while working.
const selectStaleBreaks = db.prepare(`
  SELECT * FROM break_records
  WHERE ended_at IS NULL AND date_key < ? AND (employee_id = ? OR ?::text IS NULL)
`);

/**
 * Closes breaks still open from before today, at the end of their permitted
 * allowance: when the person actually came back is unknown, and a request that
 * failed should not cost them excess break. The day is re-derived and the
 * closure audited. Pass employeeId to limit it to one person.
 */
async function closeStaleBreaks(employeeId = null, nowMs = T.now()) {
  const today = T.dateKey(nowMs);
  const stale = await selectStaleBreaks.all(today, employeeId, employeeId);
  for (const b of stale) {
    const permitted = Number(b.permitted_minutes) || 30;
    const endedAt = Number(b.started_at) + permitted * MIN;
    await db.prepare(
      'UPDATE break_records SET ended_at = ?, actual_minutes = ?, excess_minutes = 0 WHERE id = ? AND ended_at IS NULL'
    ).run(endedAt, permitted, b.id);
    await audit({
      actor: 'system', action: 'BREAK_AUTO_CLOSED',
      targetType: 'employee', targetId: b.employee_id,
      after: { breakId: b.id, dateKey: b.date_key, endedAt },
      note: 'Break was still open on a later day; closed at the end of the permitted allowance.',
    });
    try { await recomputeDay(b.employee_id, b.date_key, nowMs); } catch (_) {}
  }
  return stale.length;
}

/**
 * Ends the employee's working day: a CLOCK_OUT attendance event (once per
 * day), any open break closed, the day's laptop sessions marked CHECKED_OUT.
 * After it nothing more is credited that day (buildDayView stops at the
 * clock-out, and the desktop heartbeat stops crediting).
 *
 * Used by "End shift" on the laptop and by the automatic clock-out after the
 * shift (jobs.autoClockOut). Returns null if the day was already clocked out.
 */
async function clockOut(employeeId, {
  atMs = T.now(), dateKey = T.dateKey(atMs), source = 'SYSTEM', deviceId = null, actor = 'system',
  nowMs = T.now(), capOpenBreak = false,
} = {}) {
  const existing = await db.prepare(`
    SELECT id FROM attendance_events
    WHERE employee_id = ? AND date_key = ? AND event_type = 'CLOCK_OUT' AND voided_at IS NULL LIMIT 1
  `).get(employeeId, dateKey);
  if (existing) return null;

  const open = await db.prepare(
    'SELECT started_at, permitted_minutes FROM break_records WHERE employee_id = ? AND date_key = ? AND ended_at IS NULL'
  ).get(employeeId, dateKey);
  if (open) {
    // A person clocking out ends their break then. The automatic clock-out
    // (capOpenBreak) can't know when they came back, so it closes the break
    // no later than its allowance rather than charging hours of excess.
    const allowanceEnd = Number(open.started_at) + (Number(open.permitted_minutes) || 30) * MIN;
    const endAt = capOpenBreak ? Math.min(atMs, allowanceEnd, nowMs) : atMs;
    await endBreak(employeeId, Math.max(Number(open.started_at), endAt));
  }

  const id = 'ae_' + crypto.randomBytes(8).toString('hex');
  await db.prepare(`
    INSERT INTO attendance_events
      (id, employee_id, date_key, occurred_at, event_type, source, device_id, created_at, created_by)
    VALUES (?, ?, ?, ?, 'CLOCK_OUT', ?, ?, ?, ?)
  `).run(id, employeeId, dateKey, atMs, source, deviceId, nowMs, actor);
  await db.prepare(`UPDATE workstation_sessions SET status = 'CHECKED_OUT', updated_at = ? WHERE employee_id = ? AND session_date = ?`)
    .run(nowMs, employeeId, dateKey);
  await recomputeDay(employeeId, dateKey, nowMs);
  return { id, atMs, dateKey };
}

/**
 * Why an employee's OWN clock-out (laptop End shift, phone clock-out) can't be
 * a real end of the day right now, or null if it can. Refused before the shift
 * has started or within its first hour, and before they have been seen at all
 * today. People pressed End shift on arriving (25 Sep - 7 Oct, every time
 * within 25 minutes of 11:00, often before any presence); once End shift became
 * a real clock-out that ended their working day before it began. HR's and the
 * automatic clock-out don't go through this.
 */
const SELF_CLOCK_OUT_EARLIEST_MS = 60 * MIN;

async function selfClockOutRefusal(employeeId, nowMs = T.now()) {
  const dateKey = T.dateKey(nowMs);
  const d = await deriveDay(employeeId, dateKey, nowMs);
  const s = d.schedule || {};
  if (s.isWorkingDay && s.scheduledStartAt && nowMs < s.scheduledStartAt + SELF_CLOCK_OUT_EARLIEST_MS) {
    const from = T.displayTime(s.scheduledStartAt + SELF_CLOCK_OUT_EARLIEST_MS);
    return {
      reason: 'TOO_EARLY',
      message: `Your shift only started at ${T.displayTime(s.scheduledStartAt)}, so End shift isn't available until ${from}. If you really need to leave, ask HR.`,
    };
  }
  if (!d.firstInAt) {
    return { reason: 'NOT_ARRIVED', message: "You haven't been recorded as arrived today, so there is no shift to end." };
  }
  return null;
}

// Only a clock-out the employee made themselves (or an offline post-shift auto-close
// on a flexible/overtime day) can be resumed by them; one by HR or the hard 1-hour
// post-shift automatic clock-out only by HR.
const SELF_CLOCK_OUT_SOURCES = ['DESKTOP_AGENT', 'MOBILE_APP'];
const RESUME_UNTIL_AFTER_SHIFT_MS = 60 * 60 * 1000;
const RESUME_PRESENCE_STEP_MS = 5 * MIN;

/**
 * Reopen today's working day after a clock-out: the CLOCK_OUT is voided
 * (audited) and the day counts again from now. Until the automatic clock-out
 * time (shift end + 1 h for fixed shifts, or end of day for flexible/overtime),
 * after which the automatic clock-out would close it again at once.
 *
 * An employee may undo their own End shift, or reopen an offline post-shift
 * auto-clock-out (`created_by = 'system:offline-shift-end'`) when they have
 * `flexibleHours` or `overtimeCounted` enabled. HR (byHr) may reopen any
 * clock-out, and with creditGap records the person as present from the
 * clock-out until now (presence entered by HR every 5 minutes, so it forms one
 * session) for when they were working all along. Without it the time between
 * the clock-out and the resume is not counted (nothing was recorded then).
 */
async function resumeDay(employeeId, { nowMs = T.now(), actor = 'employee', byHr = false, creditGap = false } = {}) {
  const dateKey = T.dateKey(nowMs);
  const out = await db.prepare(`
    SELECT id, source, occurred_at, created_by FROM attendance_events
    WHERE employee_id = ? AND date_key = ? AND event_type = 'CLOCK_OUT' AND voided_at IS NULL
    ORDER BY occurred_at DESC LIMIT 1
  `).get(employeeId, dateKey);
  if (!out) {
    return { ok: false, reason: 'NOT_CLOCKED_OUT', message: byHr ? 'This shift is not ended, so there is nothing to resume.' : 'Your shift is not ended, so there is nothing to resume.' };
  }
  const s = await schedule.resolve(employeeId, dateKey);
  const allowEveningResume = Boolean(s.flexibleHours || s.overtimeCounted);
  const isResumableOfflineClose = allowEveningResume && out.source === 'SYSTEM' && out.created_by === 'system:offline-shift-end';

  if (!byHr && !SELF_CLOCK_OUT_SOURCES.includes(out.source) && !isResumableOfflineClose) {
    return { ok: false, reason: 'NOT_YOURS', message: 'Your day was closed by HR or automatically, so only HR can reopen it.' };
  }
  const latestResumeAt = allowEveningResume
    ? T.endOfDay(dateKey)
    : ((s.scheduledEndAt || 0) + RESUME_UNTIL_AFTER_SHIFT_MS);
  if (!s.isWorkingDay || !s.scheduledEndAt || nowMs >= latestResumeAt) {
    return {
      ok: false, reason: 'SHIFT_OVER',
      message: byHr
        ? 'The shift is over (past the automatic clock-out time), so it can no longer be resumed. Use Add Manual Time or a correction instead.'
        : 'Your shift is over, so it can no longer be resumed. Ask HR if this is wrong.',
    };
  }
  const who = byHr ? 'HR' : 'the employee';
  await db.prepare('UPDATE attendance_events SET voided_at = ?, voided_reason = ? WHERE id = ?')
    .run(nowMs, `Shift resumed by ${who}`, out.id);
  await db.prepare(`UPDATE workstation_sessions SET status = 'ACTIVE', updated_at = ? WHERE employee_id = ? AND session_date = ?`)
    .run(nowMs, employeeId, dateKey);

  let credited = 0;
  if (byHr && creditGap) {
    // From the clock-out (not before the shift start) up to now.
    const from = Math.max(Number(out.occurred_at), s.scheduledStartAt || Number(out.occurred_at));
    for (let t = from; t < nowMs; t += RESUME_PRESENCE_STEP_MS) {
      await P.recordEvent({ employeeId, source: 'ADMIN', location: 'OFFICE', observedAt: t, note: 'Shift resumed by HR: present since the clock-out' });
      credited++;
    }
    await P.recordEvent({ employeeId, source: 'ADMIN', location: 'OFFICE', observedAt: nowMs, note: 'Shift resumed by HR: present since the clock-out' });
    await P.recomputeDay(employeeId, dateKey, nowMs);
  }

  await audit({
    actor, action: 'SHIFT_RESUMED', targetType: 'employee', targetId: employeeId,
    after: { dateKey, voidedClockOut: out.id, clockOutSource: out.source, creditedSinceClockOut: Boolean(byHr && creditGap) },
    note: byHr ? 'Working day reopened by HR' : 'End shift undone by the employee the same day',
  });
  await recomputeDay(employeeId, dateKey, nowMs);
  return { ok: true, dateKey, voidedClockOutAt: Number(out.occurred_at), creditedFrom: byHr && creditGap ? Number(out.occurred_at) : null, presenceEntries: credited };
}

async function startBreak(employeeId, atMs = T.now()) {
  await closeStaleBreaks(employeeId, atMs);
  const open = await selectOpenBreak.get(employeeId);
  if (open) {
    return { ok: false, reason: 'ALREADY_ON_BREAK', startedAt: open.started_at };
  }
  const dateKey = T.dateKey(atMs);

  // Spec: Each employee is entitled to one 30-minute break per working day.
  // Once taken or started, they cannot retake, restart, or reset the break.
  const existingBreaks = await selectBreaks.all(employeeId, dateKey);
  if (existingBreaks.length > 0) {
    return {
      ok: false,
      reason: 'BREAK_ALREADY_USED',
      message: 'You have already used your permitted 30-minute break for today. Only one break is permitted per working day.',
    };
  }

  const s = await schedule.resolve(employeeId, dateKey);
  const id = 'brk_' + crypto.randomBytes(8).toString('hex');

  await insertBreak.run({
    id, employee_id: employeeId, date_key: dateKey,
    started_at: atMs, ended_at: null,
    permitted_minutes: s.permittedBreakMinutes,
    actual_minutes: null, excess_minutes: 0,
    created_at: T.now(),
  });

  return {
    ok: true, breakId: id, startedAt: atMs,
    permittedMinutes: s.permittedBreakMinutes,
    // So the app can warn before the break overruns rather than after.
    dueBackAt: atMs + s.permittedBreakMinutes * MIN,
  };
}

async function endBreak(employeeId, atMs = T.now()) {
  await closeStaleBreaks(employeeId, atMs);
  const open = await selectOpenBreak.get(employeeId);
  if (!open) return { ok: false, reason: 'NOT_ON_BREAK' };

  const actual = Math.max(0, Math.round((atMs - open.started_at) / MIN));
  // Spec 12: only the EXCESS enters the deficit ledger. Finishing a break early
  // earns nothing back, and taking the full 30 minutes costs nothing.
  const excess = Math.max(0, actual - open.permitted_minutes);

  await db.prepare(
    'UPDATE break_records SET ended_at = ?, actual_minutes = ?, excess_minutes = ? WHERE id = ?'
  ).run(atMs, actual, excess, open.id);

  return {
    ok: true, breakId: open.id,
    actualMinutes: actual,
    permittedMinutes: open.permitted_minutes,
    excessMinutes: excess,
  };
}

// ---------------------------------------------------------------------------
// Daily derivation
// ---------------------------------------------------------------------------

const selectManualEvents = db.prepare(`
  SELECT * FROM attendance_events
  WHERE employee_id = ? AND date_key = ? AND voided_at IS NULL
  ORDER BY occurred_at ASC
`);

const selectApprovedAdjustment = db.prepare(`
  SELECT COALESCE(SUM(minutes_delta), 0) AS mins
  FROM attendance_deficit_ledger
  WHERE employee_id = ? AND date_key = ? AND entry_type = 'HR_ADJUSTMENT'
`);

// ---------------------------------------------------------------------------
// The day view: ONE definition of "today" for the phone, laptop and dashboard
//
// Each app used to compute its own figure from different server fields (four
// "worked today" formulas between them), so the same person showed three
// different numbers. Rules confirmed by Forgotten Women on 2026-10-05:
//   - worked counts from the shift start (early arrival shows as check-in only)
//     and stops at the shift end or a clock-out;
//   - declared break is not worked, whether or not the phone pinged during it;
//     it counts towards the target up to the permitted allowance;
//   - laptop idle (IDLE: no input for 5+ min, AWAY: locked 5+ min) is not
//     worked, measured from real idle spans, never inside a break;
//   - target = the scheduled shift (11:00-19:00 = 480, break included).
// Deficit, lateness and payroll rules are NOT changed by this.
// ---------------------------------------------------------------------------

const selectIdleSpans = db.prepare(`
  SELECT start_at, end_at, kind FROM workstation_idle_spans
  WHERE employee_id = ? AND date_key = ? ORDER BY start_at
`);
const selectLaptopActive = db.prepare(`
  SELECT
    COALESCE(SUM(active_seconds), 0) AS s,
    COALESCE(SUM(CASE WHEN in_office IN (1, 2) THEN active_seconds ELSE 0 END), 0) AS verified_s,
    MIN(CASE WHEN in_office IN (1, 2) AND active_seconds > 0 THEN created_at ELSE NULL END) AS first_verified_at,
    MAX(CASE WHEN in_office IN (1, 2) AND active_seconds > 0 THEN last_heartbeat_at ELSE NULL END) AS last_verified_at
  FROM workstation_sessions
  WHERE employee_id = ? AND session_date = ?
`);

// Interval helpers. Lists are [start, end] pairs in epoch ms.
function mergeIntervals(list) {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}
function clipIntervals(list, from, to) {
  return mergeIntervals(list.map(([a, b]) => [Math.max(a, from), Math.min(b, to)]));
}
function intersectIntervals(A, B) {
  const out = [];
  let i = 0, j = 0;
  while (i < A.length && j < B.length) {
    const a = Math.max(A[i][0], B[j][0]);
    const b = Math.min(A[i][1], B[j][1]);
    if (b > a) out.push([a, b]);
    if (A[i][1] < B[j][1]) i++; else j++;
  }
  return out;
}
function subtractIntervals(A, B) {
  const out = [];
  for (const [a0, b0] of A) {
    let cur = a0;
    for (const [c, d] of B) {
      if (d <= cur || c >= b0) continue;
      if (c > cur) out.push([cur, c]);
      cur = Math.max(cur, d);
      if (cur >= b0) break;
    }
    if (cur < b0) out.push([cur, b0]);
  }
  return out;
}
const totalMs = (list) => list.reduce((acc, [a, b]) => acc + (b - a), 0);
const toMinutes = (ms) => Math.round(ms / MIN);

// How long before a daily namaz someone must still have been seen for its
// window to cover them stepping out (a person out since long before is absent).
const NAMAZ_LEAD_MS = 10 * MIN;

/** Milliseconds of the gap [from, to] (which began at gapStart) excused by prayer ranges. */
function prayerGapExemptMs(dateKey, gapStart, from, to) {
  const friday = schedule.prayerWindow(dateKey);
  const ranges = schedule.prayerRanges(dateKey).filter(([a, b]) =>
    (friday && a === friday[0] && b === friday[1]) || gapStart >= a - NAMAZ_LEAD_MS);
  let cur = from;
  let total = 0;
  for (const [a, b] of ranges) {
    const st = Math.max(cur, a);
    const en = Math.min(to, b);
    if (en > st) { total += en - st; cur = en; }
  }
  return total;
}

/**
 * Builds the shared day view from what deriveDay already loaded. Pure.
 * `s` is the schedule actually in force for the day (half-day leave applied).
 */
function buildDayView({
  employeeId, dateKey, s, presence, breaks, manualIn, manualOut, onLeave,
  idleSpans, laptopActiveSeconds, laptopVerifiedActiveSeconds = 0,
  laptopFirstVerifiedAt = null, laptopLastVerifiedAt = null, nowMs,
}) {
  const dayStart = T.startOfDay(dateKey);
  const dayEnd = T.endOfDay(dateKey);
  const isToday = nowMs >= dayStart && nowMs < dayEnd;
  const shift = s.isWorkingDay && s.scheduledStartAt && s.scheduledEndAt;
  const flexibleHours = Boolean(s.flexibleHours);
  const shiftLengthMinutes = shift ? toMinutes(s.scheduledEndAt - s.scheduledStartAt) : 0;
  const targetMinutes = shift
    ? (flexibleHours ? (Number(s.flexibleTargetMinutes) || s.dayEquivalentMinutes || 480) : shiftLengthMinutes)
    : 0;
  const permittedBreakMinutes = Number(s.permittedBreakMinutes ?? 30);
  const clockOutAt = manualOut ? Number(manualOut.occurred_at) : null;

  // The window worked time is counted in.
  // Flexible-hours employees can work extra hours anytime in the day (00:00-23:59);
  // regular employees are clipped to their scheduled shift window.
  const winStart = (shift && !flexibleHours) ? s.scheduledStartAt : dayStart;
  let winEnd = Math.min((shift && !flexibleHours) ? s.scheduledEndAt : dayEnd, nowMs);
  if (clockOutAt) winEnd = Math.min(winEnd, clockOutAt);

  const sessions = mergeIntervals((presence.sessions || []).map(x => [Number(x.start), Number(x.end)]));
  let P_ = winEnd > winStart ? clipIntervals(sessions, winStart, winEnd) : [];
  // Friday prayers (schedule.prayerWindow, 13:00-14:00 office time): the hour is
  // worked for anyone at work that day, between when they were first and last
  // seen. Going out for prayers, a break or a locked laptop in it costs nothing.
  // The same holds for the 15 minutes after each daily namaz (Zuhr, Asr,
  // Maghrib: schedule.prayerRanges), so stepping out to pray isn't missing time.
  const prayer = schedule.prayerWindow(dateKey);
  const prayerRanges = schedule.prayerRanges(dateKey);
  let prayerFill = [];
  if (prayerRanges.length && sessions.length && winEnd > winStart) {
    for (const [pa, pb] of prayerRanges) {
      // A daily namaz window covers someone who stepped out for it: present in
      // the 10 minutes before the prayer. (Out since long before: still absent.)
      const isFriday = prayer && pa === prayer[0] && pb === prayer[1];
      if (!isFriday && !sessions.some(([a, b]) => b >= pa - NAMAZ_LEAD_MS && a <= pa)) continue;
      const from = Math.max(pa, sessions[0][0], winStart);
      const to = Math.min(pb, sessions[sessions.length - 1][1], winEnd);
      if (to > from) {
        prayerFill = mergeIntervals([...prayerFill, ...subtractIntervals([[from, to]], P_)]);
        P_ = mergeIntervals([...P_, [from, to]]);
      }
    }
  }
  const B_all = mergeIntervals(breaks.map(b => [Number(b.started_at), b.ended_at ? Number(b.ended_at) : nowMs]));
  const B_ = winEnd > winStart ? subtractIntervals(clipIntervals(B_all, winStart, winEnd), prayer ? [prayer] : []) : [];
  // Idle inside any prayer range is not idle either (breaks: only the Friday hour above).
  // Nor is a stretch the employee confirmed ("Are you there?" -> Yes: kind CONFIRMED).
  const confirmed = mergeIntervals((idleSpans || []).filter(x => x.kind === 'CONFIRMED')
    .map(x => [Number(x.start_at), Number(x.end_at)]));
  const I_raw = subtractIntervals(
    mergeIntervals((idleSpans || []).filter(x => x.kind !== 'CONFIRMED').map(x => [Number(x.start_at), Number(x.end_at)])),
    mergeIntervals([...prayerRanges, ...confirmed]),
  );
  const I_ = subtractIntervals(intersectIntervals(I_raw, P_), B_);

  const presentMs = totalMs(P_);
  const breakInPresenceMs = totalMs(intersectIntervals(P_, B_));
  const idleMs = totalMs(I_);
  const adjustment = Number(presence.adjustmentMinutes || 0);

  // Rounded parts first, then worked from them, so what each app shows adds
  // up exactly: worked = present - break - idle (+ HR adjustments).
  let presentMinutes = toMinutes(presentMs);
  let idleMinutes = toMinutes(idleMs);
  let breakMinutes = toMinutes(totalMs(B_));
  let workedMinutes = Math.max(0, presentMinutes - toMinutes(breakInPresenceMs) - idleMinutes + adjustment);
  let bridgedLaptopMinutes = 0;

  // Bridge verified workstation active continuity across mid-day presence holes
  // (e.g. an internet/Wi-Fi drop where offline heartbeats credited verified
  // active_seconds on an older agent without backdated presence timestamps).
  const verifiedSec = Number(laptopVerifiedActiveSeconds || 0);
  if (!onLeave && verifiedSec > 0 && sessions.length > 0 && winEnd > winStart) {
    const firstRawAt = Math.min(sessions[0][0], Number(laptopFirstVerifiedAt) || sessions[0][0]);
    const lastRawAt = Math.max(sessions[sessions.length - 1][1], Number(laptopLastVerifiedAt) || 0);
    const spanStart = Math.max(winStart, firstRawAt);
    const spanEnd = Math.min(winEnd, lastRawAt);
    if (spanEnd > spanStart) {
      const earliestCreditAt = (shift && !flexibleHours) ? (s.scheduledStartAt - 15 * MIN) : dayStart;
      const latestCreditAt = (shift && !flexibleHours) ? (s.scheduledEndAt + 15 * MIN) : dayEnd;
      const preWinPossibleMs = Math.max(0, Math.min(winStart, lastRawAt) - Math.max(earliestCreditAt, firstRawAt));
      const postWinPossibleMs = Math.max(0, Math.min(latestCreditAt, lastRawAt) - winEnd);
      const inWindowVerifiedMs = Math.max(0, verifiedSec * 1000 - preWinPossibleMs - postWinPossibleMs);

      const B_span = clipIntervals(B_, spanStart, spanEnd);
      const I_span = subtractIntervals(clipIntervals(I_raw, spanStart, spanEnd), B_span);
      const spanCeilingMs = Math.max(0, (spanEnd - spanStart) - totalMs(B_span) - totalMs(I_span));
      const laptopBackedWorked = Math.max(0, toMinutes(Math.min(inWindowVerifiedMs, spanCeilingMs)) + adjustment);
      if (laptopBackedWorked > workedMinutes) {
        bridgedLaptopMinutes = laptopBackedWorked - workedMinutes;
        workedMinutes = laptopBackedWorked;
        presentMinutes = Math.max(presentMinutes, workedMinutes + toMinutes(breakInPresenceMs) + idleMinutes - adjustment);
      }
    }
  }

  if (onLeave) { workedMinutes = 0; breakMinutes = 0; presentMinutes = 0; idleMinutes = 0; bridgedLaptopMinutes = 0; }

  // DISPLAY ONLY (rings, widgets, "remaining"). Never feeds a deficit, ledger row or payroll figure:
  // the break allowance counted here is not an offset against lateness.
  const progressMinutes = workedMinutes + Math.min(breakMinutes, permittedBreakMinutes);
  const progressPercent = targetMinutes > 0 ? Math.min(100, Math.round((progressMinutes / targetMinutes) * 100)) : 0;
  const remainingMinutes = Math.max(0, targetMinutes - progressMinutes);
  const overtimeMinutes = shift && !onLeave
    ? toMinutes(totalMs(clipIntervals(sessions, s.scheduledEndAt, Math.min(nowMs, dayEnd))))
    : 0;

  const onBreak = breaks.some(b => b.ended_at === null);
  const idleNow = I_raw.some(([, b]) => b >= nowMs - 90 * 1000);
  const presentNow = presence.status === 'IN_OFFICE' || presence.status === 'GRACE_PERIOD';
  const counting = Boolean(
    isToday && shift && !onLeave && !clockOutAt && !onBreak && !idleNow && presentNow
    && (flexibleHours || (nowMs >= s.scheduledStartAt && nowMs < s.scheduledEndAt)),
  );

  const checkInAt = manualIn ? Number(manualIn.occurred_at) : (presence.firstInAt || null);
  const lastSeenAt = clockOutAt || presence.lastActiveAt || null;
  const show = (ms) => (ms ? T.displayTime(ms) : null);

  const view = {
    employeeId, dateKey,
    asOf: nowMs,
    counting,
    checkInAt, checkIn: show(checkInAt),
    checkInSetByHr: Boolean(manualIn),
    lastSeenAt, lastSeen: show(lastSeenAt),
    checkedOut: Boolean(clockOutAt), checkedOutAt: clockOutAt, checkedOutTime: show(clockOutAt),
    // The employee ended the shift themselves (or an offline post-shift close
    // can still be resumed on a flexible/overtime day): the laptop offers "Resume shift".
    canResume: Boolean(
      clockOutAt && isToday && shift && manualOut
      && (
        (['DESKTOP_AGENT', 'MOBILE_APP'].includes(manualOut.source) && nowMs < ((flexibleHours || s.overtimeCounted) ? dayEnd : s.scheduledEndAt + 60 * 60 * 1000))
        || ((flexibleHours || s.overtimeCounted) && manualOut.source === 'SYSTEM' && manualOut.created_by === 'system:offline-shift-end' && nowMs < dayEnd)
      ),
    ),
    shiftStartAt: shift ? s.scheduledStartAt : null,
    shiftEndAt: shift ? s.scheduledEndAt : null,
    shiftStart: s.startTime || null, shiftEnd: s.endTime || null,
    targetMinutes,
    presentMinutes,
    breakMinutes,
    permittedBreakMinutes,
    idleMinutes,
    workedMinutes,
    workedFormatted: T.formatMinutes(workedMinutes),
    progressMinutes,
    progressPercent,
    remainingMinutes,
    overtimeMinutes,
    overtimeCounted: Boolean(s.overtimeCounted),
    flexibleHours,
    flexibleTargetMinutes: flexibleHours ? targetMinutes : null,
    onBreak,
    onLeave: Boolean(onLeave),
    isWorkingDay: Boolean(s.isWorkingDay),
    laptop: { activeMinutes: Math.round(Number(laptopActiveSeconds || 0) / 60) },
    // Minutes of prayer ranges (Friday hour, daily namaz windows) counted as worked with no presence recorded.
    prayerMinutes: toMinutes(totalMs(prayerFill)),
  };
  Object.defineProperty(view, '_bridgedMinutes', { value: bridgedLaptopMinutes, enumerable: false });
  return view;
}

/**
 * Derive one employee-day.
 *
 * Pure: reads, computes, returns. Persisting is a separate step so the same
 * calculation can be previewed without writing anything.
 */
/**
 * A day HR entered from its own records (source HR_RECORDS), from before the
 * tracker recorded the employee: with no tracked presence that day, HR's
 * clock-in/clock-out pairs ARE the presence (in -> out, and in -> out again
 * after a gap such as "out 1pm, back 5pm"). A day with any tracked presence is
 * left to the tracker: HR's clock times then only override first-in/last-seen
 * as any HR correction does.
 */
function hrRecordedPresence(presence, manual) {
  if ((presence.sessions || []).length) return presence;
  const hr = manual.filter(e => e.source === 'HR_RECORDS' && (e.event_type === 'CLOCK_IN' || e.event_type === 'CLOCK_OUT'));
  const sessions = [];
  let open = null;
  for (const e of hr) {
    const at = Number(e.occurred_at);
    if (e.event_type === 'CLOCK_IN') open = open ?? at;
    else if (open !== null && at > open) { sessions.push({ start: open, end: at }); open = null; }
  }
  if (!sessions.length) return presence;
  const sessionMinutes = sessions.reduce((n, x) => n + Math.round((x.end - x.start) / MIN), 0);
  return {
    ...presence,
    firstInAt: sessions[0].start,
    lastActiveAt: sessions[sessions.length - 1].end,
    sessions,
    totalMinutes: Math.max(0, sessionMinutes + (presence.adjustmentMinutes || 0)),
    status: 'HR_RECORDS', statusLabel: 'Present (HR records)',
    lastSource: 'HR_RECORDS',
  };
}

async function deriveDay(employeeId, dateKey = T.dateKey(), nowMs = T.now()) {
  let s = await schedule.resolve(employeeId, dateKey);
  const leave = s.isWorkingDay ? await schedule.leaveOn(employeeId, dateKey) : null;
  let presence = await P.deriveDay(employeeId, dateKey, nowMs);
  const breaks = await selectBreaks.all(employeeId, dateKey);
  const manual = await selectManualEvents.all(employeeId, dateKey);
  presence = hrRecordedPresence(presence, manual);
  const idleSpans = await selectIdleSpans.all(employeeId, dateKey);
  const laptopRow = (await selectLaptopActive.get(employeeId, dateKey)) || {};
  const laptopActive = Number(laptopRow.s || 0);
  const laptopVerifiedActive = Number(laptopRow.verified_s || 0);
  const laptopFirstVerifiedAt = laptopRow.first_verified_at != null ? Number(laptopRow.first_verified_at) : null;
  const laptopLastVerifiedAt = laptopRow.last_verified_at != null ? Number(laptopRow.last_verified_at) : null;

  const dayStart = T.startOfDay(dateKey);
  const dayEnd = T.endOfDay(dateKey);
  const isToday = nowMs >= dayStart && nowMs < dayEnd;

  // A manual HR clock-in overrides the sensor-derived one. HR correcting a
  // record is the highest-authority statement about what happened.
  const manualIn = manual.find(e => e.event_type === 'CLOCK_IN');
  const manualOut = [...manual].reverse().find(e => e.event_type === 'CLOCK_OUT');

  const firstIn = manualIn ? manualIn.occurred_at : presence.firstInAt;
  const lastSeen = manualOut ? manualOut.occurred_at : presence.lastActiveAt;

  // Half-day leave: only the other half of the shift is expected. Morning off
  // moves the start (and lateness) to midday; afternoon off moves the end.
  // Applied before anything is measured so worked time, the target and
  // lateness all use the same half-day window.
  if (leave && leave.half && s.isWorkingDay && s.scheduledStartAt && s.scheduledEndAt) {
    const mid = s.scheduledStartAt + Math.round((s.scheduledEndAt - s.scheduledStartAt) / 2);
    s = leave.half === 'FIRST_HALF'
      ? { ...s, scheduledStartAt: mid, latestOnTimeAt: mid + (s.graceMinutes || 0) * MIN + 59999 }
      : { ...s, scheduledEndAt: mid };
    s.dayEquivalentMinutes = Math.round((s.dayEquivalentMinutes || 480) / 2);
  } else if (leave && leave.hourly && leave.startTime && leave.endTime && s.isWorkingDay && s.scheduledStartAt && s.scheduledEndAt) {
    const [sh, sm] = leave.startTime.split(':').map(Number);
    const [eh, em] = leave.endTime.split(':').map(Number);
    const leaveStartMs = T.startOfDay(dateKey) + (sh * 60 + sm) * MIN;
    const leaveEndMs = T.startOfDay(dateKey) + (eh * 60 + em) * MIN;
    if (leaveEndMs >= s.scheduledEndAt) {
      s = { ...s, scheduledEndAt: Math.min(s.scheduledEndAt, leaveStartMs) };
    }
    if (leaveStartMs <= s.scheduledStartAt) {
      s = {
        ...s,
        scheduledStartAt: Math.max(s.scheduledStartAt, leaveEndMs),
        latestOnTimeAt: Math.max(s.scheduledStartAt, leaveEndMs) + (s.graceMinutes || 0) * MIN + 59999,
      };
    }
    const leaveMins = leave.minutes || Math.max(0, Math.round((leaveEndMs - leaveStartMs) / MIN));
    s.dayEquivalentMinutes = Math.max(0, (s.dayEquivalentMinutes || 480) - leaveMins);
  }

  const day = buildDayView({
    employeeId, dateKey, s, presence, breaks, manualIn, manualOut,
    onLeave: Boolean(leave && leave.fullDay),
    idleSpans,
    laptopActiveSeconds: laptopActive,
    laptopVerifiedActiveSeconds: laptopVerifiedActive,
    laptopFirstVerifiedAt,
    laptopLastVerifiedAt,
    nowMs,
  });

  // Presence inside the shift window, before break and idle are taken off.
  // Informational only (presenceWorkedMinutes); it plays no part in the deficit.
  // Everything shown as "worked" is day.workedMinutes.
  let shiftWorkedMinutes = 0;
  if (s.isWorkingDay && s.scheduledStartAt) {
    shiftWorkedMinutes = (presence.sessions || []).reduce((acc, sess) => {
      const start = Math.max(sess.start, s.scheduledStartAt);
      const end = s.scheduledEndAt ? Math.min(sess.end, s.scheduledEndAt) : sess.end;
      if (end <= start) return acc;
      return acc + Math.max(0, Math.round((end - start) / MIN));
    }, 0);
    shiftWorkedMinutes = Math.max(0, shiftWorkedMinutes + (presence.adjustmentMinutes || 0) + (day.prayerMinutes || 0));
  } else {
    shiftWorkedMinutes = presence.totalMinutes;
  }

  const base = {
    employeeId,
    dateKey,
    schedule: s,
    isWorkingDay: s.isWorkingDay,
    firstInAt: firstIn,
    lastSeenAt: lastSeen,
    presenceStatus: presence.status,
    presenceSource: presence.lastSource,
    sensorCarried: presence.sensorCarried,
    // What every app shows as worked (see buildDayView).
    workedMinutes: day.workedMinutes,
    presenceWorkedMinutes: shiftWorkedMinutes,
    day,
    rawPresenceMinutes: presence.totalMinutes,
    adjustmentMinutes: presence.adjustmentMinutes || 0,
    sessions: presence.sessions,
    presence,
    breaks: breaks.map(b => ({
      startedAt: b.started_at,
      endedAt: b.ended_at,
      actualMinutes: b.actual_minutes,
      permittedMinutes: b.permitted_minutes,
      excessMinutes: b.excess_minutes,
      open: b.ended_at === null,
    })),
    lateMinutes: 0,
    recoveredLateMinutes: 0,
    netLateMinutes: 0,
    overtimeMinutes: 0,
    isLateOccurrence: false,
    excessBreakMinutes: 0,
    earlyDepartureMinutes: 0,
    unauthorisedMissingMinutes: 0,
    approvedAdjustmentMinutes: 0,
    dailyDeficitMinutes: 0,
    ledgerDeficitMinutes: 0,
    attendanceStatus: 'PENDING',
    leaveRequestId: leave ? leave.requestId : null,
    needsReview: [],
  };

  // A rest day, public holiday or office closure produces no deficit at all.
  if (!s.isWorkingDay) {
    return {
      ...base,
      attendanceStatus: 'NON_WORKING_DAY',
      nonWorkingReason: s.nonWorkingReason,
    };
  }

  // Approved leave: the person was not due in, so nothing is late, missing or
  // worked, even if a laptop or phone was on and reporting.
  if (leave && leave.fullDay) {
    return { ...base, workedMinutes: 0, attendanceStatus: 'ON_LEAVE' };
  }

  if (!firstIn) {
    return {
      ...base,
      // Deliberately not "unauthorised absence". That determination belongs to
      // the absence engine, which must also check approved leave before
      // accusing anyone of anything. Spec 10.1.
      attendanceStatus: isToday ? 'PENDING' : 'NO_ATTENDANCE_RECORDED',
    };
  }

  // --- late arrival (spec 8.1, 9.1) ----------------------------------------
  //
  // 10 minutes grace allowed: arrivals up to 11:10 are on time (0 late minutes, 0 deficit).
  // Arrivals from 11:11 onwards are late, and the deficit is measured beyond grace
  // (e.g., at 11:11, deficit is 1 min; at 11:12, deficit is 2 mins).
  // HR can excuse a day's lateness (a LATE_EXCUSED event, e.g. its own records
  // show the person on time): the arrival time stays as recorded, nothing is late.
  const lateExcused = manual.some(e => e.event_type === 'LATE_EXCUSED');
  const isLateArrival = firstIn > s.latestOnTimeAt && !lateExcused;
  const graceEndMs = s.scheduledStartAt + (s.graceMinutes * MIN);
  const lateMinutes = isLateArrival
    ? Math.max(1, Math.round((firstIn - graceEndMs) / MIN))
    : 0;

  // --- excess break (spec 12) ----------------------------------------------
  // Break taken inside the Friday prayer hour doesn't use the allowance.
  const prayer = schedule.prayerWindow(dateKey);
  const prayerMins = (a, b) => (prayer ? Math.max(0, Math.round((Math.min(b, prayer[1]) - Math.max(a, prayer[0])) / MIN)) : 0);
  let excessBreakMinutes = 0;
  for (const b of breaks) {
    const end = b.ended_at === null ? nowMs : Number(b.ended_at);
    const inPrayer = prayerMins(Number(b.started_at), end);
    if (b.ended_at !== null && !inPrayer) { excessBreakMinutes += b.excess_minutes || 0; continue; }
    const taken = Math.max(0, Math.round((end - Number(b.started_at)) / MIN)) - inPrayer;
    excessBreakMinutes += Math.max(0, taken - b.permitted_minutes);
  }
  const openBreak = breaks.find(b => b.ended_at === null);

  // --- early departure ------------------------------------------------------
  // Only meaningful once the scheduled end has passed; someone still at their
  // desk at 3pm has not left early.
  //
  // Guard against connectivity / heartbeat cadence false positives:
  // - If the employee did NOT explicitly clock out early (i.e. no human CLOCK_OUT,
  //   or only a post-shift SYSTEM auto-clock-out), include verified workstation
  //   activity (`laptopLastVerifiedAt`) when determining the true last active time.
  // - Desktop heartbeats fire every ~60-75s and mobile background pings every ~2m,
  //   so a final sighting within 2 minutes of `scheduledEndAt` (without an explicit
  //   human early clock-out) is normal polling cadence, not an early departure.
  const isExplicitHumanClockOut = Boolean(manualOut && manualOut.source !== 'SYSTEM');
  const effectiveLastSeenForDeparture = isExplicitHumanClockOut
    ? Number(lastSeen || 0)
    : Math.max(Number(lastSeen || 0), Number(presence.lastActiveAt || 0), Number(laptopLastVerifiedAt || 0));
  let earlyDepartureMinutes = 0;
  if (!isToday || nowMs >= s.scheduledEndAt) {
    if (effectiveLastSeenForDeparture > 0 && effectiveLastSeenForDeparture < s.scheduledEndAt) {
      const departureGapMs = s.scheduledEndAt - effectiveLastSeenForDeparture;
      if (isExplicitHumanClockOut || departureGapMs > 2 * MIN) {
        earlyDepartureMinutes = Math.max(0, Math.round(departureGapMs / MIN));
      }
    }
  }

  // --- unauthorised missing time -------------------------------------------
  //
  // Gaps between presence sessions inside the scheduled day that no declared
  // break accounts for. This is the "+ Unauthorised Missing Time" term of spec
  // 8.1, and it is why declaring a break matters: an undeclared absence costs
  // the whole gap, a declared one costs only the excess.
  let unauthorisedMissingMinutes = 0;
  const sessions = presence.sessions;
  for (let i = 1; i < sessions.length; i++) {
    const gapStart = sessions[i - 1].end;
    const gapEnd = sessions[i].start;

    const from = Math.max(gapStart, s.scheduledStartAt);
    const to = Math.min(gapEnd, s.scheduledEndAt);
    if (to <= from) continue;

    const gapMinutes = Math.round((to - from) / MIN);
    const coveredByBreak = breaks.some(b =>
      b.started_at <= gapStart + 5 * MIN &&
      (b.ended_at === null || b.ended_at >= gapEnd - 5 * MIN)
    );
    // Stepping out inside a prayer range isn't missing time: the Friday hour,
    // and a daily namaz window when the gap began at most 10 minutes before it.
    if (!coveredByBreak) unauthorisedMissingMinutes += Math.max(0, gapMinutes - Math.round(prayerGapExemptMs(dateKey, gapStart, from, to) / MIN));
  }
  if (unauthorisedMissingMinutes > 0 && (day._bridgedMinutes || 0) > 0) {
    unauthorisedMissingMinutes = Math.max(0, unauthorisedMissingMinutes - (day._bridgedMinutes || 0));
  }

  // --- late arrival & break offset policy ----------------------------------
  // 1. Staying late past scheduled end (e.g. 7:00 PM / 19:00) does NOT offset morning lateness.
  //    (Overtime is recorded for visibility, but does not forgive late arrival).
  const overtimeMinutes = (lastSeen && lastSeen > s.scheduledEndAt)
    ? Math.max(0, Math.round((lastSeen - s.scheduledEndAt) / MIN))
    : 0;

  // 2. No break offset. Company policy (2026-12): deficit = late + early leave
  //    + extra break, nothing else. Neither an unused break allowance nor any
  //    extra time forgives lateness (the old "no break taken => up to 30 min of
  //    lateness forgiven" rule is removed). Only HR's own manual time (below)
  //    can cover lateness.
  const totalBreakMinutesTaken = breaks.reduce((sum, b) => {
    const mins = b.actual_minutes != null
      ? b.actual_minutes
      : (b.ended_at ? Math.max(0, Math.round((b.ended_at - b.started_at) / MIN)) : Math.max(0, Math.round((nowMs - b.started_at) / MIN)));
    return sum + Math.max(0, mins - prayerMins(Number(b.started_at), b.ended_at === null ? nowMs : Number(b.ended_at)));
  }, 0);

  const approvedAdjustmentMinutes = (await selectApprovedAdjustment.get(employeeId, dateKey)).mins || 0;
  const hrCredit = Math.abs(approvedAdjustmentMinutes);

  // 3. HR manual time that covers all of the remaining lateness (e.g. "arrived
  //    on time", the app was installed late) means the arrival is not counted
  //    as late. The credit pays the lateness first; what is left of it reduces
  //    the rest of the deficit. Partly covered lateness is still late.
  const lateAfterOffset = lateMinutes;
  const hrCoveredLateMinutes = lateAfterOffset > 0 && hrCredit >= lateAfterOffset ? lateAfterOffset : 0;

  const recoveredLateMinutes = hrCoveredLateMinutes;
  const netLateMinutes = Math.max(0, lateMinutes - recoveredLateMinutes);
  const isLateOccurrence = isLateArrival && netLateMinutes > 0;

  // Deficit calculation: what the day shows, after HR's manual time.
  // Unauthorised missing time (tracking gaps) is recorded and displayed for
  // HR visibility/review, but does NOT count towards deficit.
  // Deficit strictly counts: Late Arrival (beyond grace), Excess Break, and Early Departure.
  const dailyDeficitMinutes = Math.max(0,
    netLateMinutes
    + excessBreakMinutes
    + earlyDepartureMinutes
    - (hrCredit - hrCoveredLateMinutes)
  );
  // What the ledger posts for the day: the deficit BEFORE HR's manual time.
  // Manual time already reduces the balance through its own HR_ADJUSTMENT
  // row; posting the net figure as well credited it twice (Kishore's 134 min
  // on 19 Oct took 134 min off his older shortfall too).
  const ledgerDeficitMinutes = Math.max(0,
    lateAfterOffset + excessBreakMinutes + earlyDepartureMinutes);

  let attendanceStatus = 'PRESENT';
  if (isLateOccurrence) {
    attendanceStatus = 'LATE';
  } else if (isLateArrival && recoveredLateMinutes >= lateMinutes) {
    attendanceStatus = 'RECOVERED';
  }

  const needsReview = [];
  if (openBreak && !isToday) needsReview.push('Break was never ended');
  if (presence.exceededCap) needsReview.push('Session exceeded the maximum, phone may have been left in the office');
  if (unauthorisedMissingMinutes > 0) needsReview.push(`${unauthorisedMissingMinutes} min gap with no declared break`);

  return {
    ...base,
    lateMinutes,
    recoveredLateMinutes,
    netLateMinutes,
    overtimeMinutes,
    overtimeCounted: Boolean(s.overtimeCounted),
    countedOvertimeMinutes: s.overtimeCounted ? overtimeMinutes : 0,
    totalBreakMinutesTaken,
    isLateOccurrence,
    excessBreakMinutes,
    earlyDepartureMinutes,
    unauthorisedMissingMinutes,
    approvedAdjustmentMinutes,
    dailyDeficitMinutes,
    ledgerDeficitMinutes,
    attendanceStatus,
    lateExcused,
    onBreak: !!openBreak,
    breakDueBackAt: openBreak ? openBreak.started_at + openBreak.permitted_minutes * MIN : null,
    needsReview,
  };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

const upsertSummary = db.prepare(`
  INSERT INTO attendance_daily_summary
    (employee_id, date_key, scheduled_start, scheduled_end, is_working_day,
     first_clock_in, last_clock_out, worked_minutes, break_minutes,
     late_minutes, excess_break_minutes, early_departure_minutes,
     unauthorised_missing_minutes, approved_adjustment_minutes,
     daily_deficit_minutes, is_late_occurrence, attendance_status, leave_request_id, idle_minutes, derived_at)
  VALUES
    (@employee_id, @date_key, @scheduled_start, @scheduled_end, @is_working_day,
     @first_clock_in, @last_clock_out, @worked_minutes, @break_minutes,
     @late_minutes, @excess_break_minutes, @early_departure_minutes,
     @unauthorised_missing_minutes, @approved_adjustment_minutes,
     @daily_deficit_minutes, @is_late_occurrence, @attendance_status, @leave_request_id, @idle_minutes, @derived_at)
  ON CONFLICT(employee_id, date_key) DO UPDATE SET
    scheduled_start = excluded.scheduled_start,
    scheduled_end   = excluded.scheduled_end,
    is_working_day  = excluded.is_working_day,
    first_clock_in  = excluded.first_clock_in,
    last_clock_out  = excluded.last_clock_out,
    worked_minutes  = excluded.worked_minutes,
    break_minutes   = excluded.break_minutes,
    late_minutes    = excluded.late_minutes,
    excess_break_minutes = excluded.excess_break_minutes,
    early_departure_minutes = excluded.early_departure_minutes,
    unauthorised_missing_minutes = excluded.unauthorised_missing_minutes,
    approved_adjustment_minutes = excluded.approved_adjustment_minutes,
    daily_deficit_minutes = excluded.daily_deficit_minutes,
    is_late_occurrence = excluded.is_late_occurrence,
    attendance_status  = excluded.attendance_status,
    leave_request_id   = excluded.leave_request_id,
    idle_minutes       = excluded.idle_minutes,
    derived_at = excluded.derived_at
`);

/** Derive and persist. Returns the derived day. */
const selectSummaryRow = db.prepare(`
  SELECT daily_deficit_minutes, late_minutes, excess_break_minutes, early_departure_minutes,
         is_late_occurrence, attendance_status, derived_at
  FROM attendance_daily_summary WHERE employee_id = ? AND date_key = ?
`);

/**
 * "Never increase" guard. Once a day has been settled (derived after it ended),
 * re-deriving it -- by a script, a late sync, an HR edit, a nightly job --
 * may only keep or LOWER the stored deficit, never raise it. While the day is
 * still running (or its stored row is still the provisional intraday one) the
 * figure is free to move, because it has not been settled yet.
 * Pure: returns true when `row` is a settled day and `newDeficit` would raise it.
 */
function wouldRaiseSettledDay(row, dateKey, newDeficit) {
  if (!row) return false;
  const settled = Number(row.derived_at) >= T.endOfDay(dateKey);
  return settled && Number(newDeficit) > Number(row.daily_deficit_minutes);
}

async function recomputeDay(employeeId, dateKey = T.dateKey(), nowMs = T.now()) {
  const d = await deriveDay(employeeId, dateKey, nowMs);

  const prior = await selectSummaryRow.get(employeeId, dateKey);
  const keepStored = wouldRaiseSettledDay(prior, dateKey, d.dailyDeficitMinutes);

  await upsertSummary.run({
    employee_id: employeeId,
    date_key: dateKey,
    scheduled_start: d.schedule.startTime,
    scheduled_end: d.schedule.endTime,
    is_working_day: d.isWorkingDay ? 1 : 0,
    first_clock_in: d.firstInAt,
    last_clock_out: d.lastSeenAt,
    worked_minutes: d.workedMinutes,
    break_minutes: d.breaks.reduce((a, b) => a + (b.actualMinutes || 0), 0),
    // A settled day that would now come out higher keeps its stored deficit
    // columns as they are (see wouldRaiseSettledDay); everything else refreshes.
    late_minutes: keepStored ? Number(prior.late_minutes) : (d.netLateMinutes ?? d.lateMinutes ?? 0),
    excess_break_minutes: keepStored ? Number(prior.excess_break_minutes) : d.excessBreakMinutes,
    early_departure_minutes: keepStored ? Number(prior.early_departure_minutes) : d.earlyDepartureMinutes,
    unauthorised_missing_minutes: d.unauthorisedMissingMinutes,
    approved_adjustment_minutes: d.approvedAdjustmentMinutes,
    daily_deficit_minutes: keepStored ? Number(prior.daily_deficit_minutes) : d.dailyDeficitMinutes,
    is_late_occurrence: keepStored ? Number(prior.is_late_occurrence) : (d.isLateOccurrence ? 1 : 0),
    attendance_status: keepStored ? prior.attendance_status : d.attendanceStatus,
    leave_request_id: d.leaveRequestId || null,
    // Kept apart from the deficit: idle never changes pay by itself (HR decides).
    idle_minutes: d.isWorkingDay ? (d.day?.idleMinutes || 0) : 0,
    derived_at: nowMs,
  });

  // If the employee is present or has worked minutes, or the day is approved
  // leave (often recorded after the no-show was flagged), clear any unreviewed
  // suspected no-show records: the day is accounted for.
  if (d.firstInAt != null || d.workedMinutes > 0 || d.attendanceStatus === 'ON_LEAVE') {
    try {
      await db.prepare(`
        DELETE FROM absence_records
        WHERE employee_id = ? AND date_key = ? AND absence_type = 'SUSPECTED_NO_SHOW' AND status = 'PENDING_REVIEW'
      `).run(employeeId, dateKey);
    } catch (_) {}
  }

  // The ledger records the day's deficit once it is settled. Writing it while
  // the day is still running would post a figure that keeps changing.
  // postDeficit only writes the difference from what the ledger already holds
  // for the day, so calling it on every settled recompute is safe.
  const dayEnded = nowMs >= T.endOfDay(dateKey);
  if (dayEnded) {
    await postDeficit(employeeId, dateKey, d.ledgerDeficitMinutes || 0, nowMs);
  }

  return d;
}

// ---------------------------------------------------------------------------
// Deficit ledger (spec 8.2, 8.3)
// ---------------------------------------------------------------------------

// One deficit day is eight hours (HR requirements 2026-11-12, section 9),
// whatever the shift's own length. 26h 54m = 3 deficit days + 2h 54m, never
// rounded up.
const DEFICIT_DAY_MINUTES = 480;

const selectLatestLedger = db.prepare(`
  SELECT * FROM attendance_deficit_ledger
  WHERE employee_id = ? ORDER BY created_at DESC, id DESC LIMIT 1
`);

const selectLedgerForDay = db.prepare(`
  SELECT * FROM attendance_deficit_ledger
  WHERE employee_id = ? AND date_key = ? AND entry_type = 'DAILY_DEFICIT'
`);

// What the ledger currently holds for one day: the original posting plus its corrections.
const selectPostedForDay = db.prepare(`
  SELECT COALESCE(SUM(minutes_delta), 0) AS mins FROM attendance_deficit_ledger
  WHERE employee_id = ? AND date_key = ? AND entry_type IN ('DAILY_DEFICIT', 'CORRECTION')
`);

const insertLedger = db.prepare(`
  INSERT INTO attendance_deficit_ledger
    (id, employee_id, date_key, entry_type, minutes_delta, balance_after,
     whole_days_after, carry_forward_after, description, created_at, created_by)
  VALUES (@id, @employee_id, @date_key, @entry_type, @minutes_delta, @balance_after,
          @whole_days_after, @carry_forward_after, @description, @created_at, @created_by)
`);

/**
 * Current running balance, with the whole-day view spec 8.3 asks for.
 *
 * Both values are kept: 527 minutes is one whole-day equivalent PLUS 47 minutes
 * carried forward, not 1.1 days. They are derived from the balance rather than
 * stored separately, so they cannot drift apart.
 */
async function balanceFor(employeeId, nowMs = T.now(), includeToday = true) {
  const latest = await selectLatestLedger.get(employeeId);
  let balance = latest ? Math.max(0, latest.balance_after) : 0;

  if (includeToday) {
    const todayDateKey = T.dateKey(nowMs);
    const todaySettled = await selectLedgerForDay.get(employeeId, todayDateKey);
    // If today's deficit has not yet been settled into the ledger at end of day
    if (!todaySettled) {
      const todaySummary = await deriveDay(employeeId, todayDateKey, nowMs);
      // Gross, like the ledger: today's manual time is already on the ledger.
      balance += (todaySummary.ledgerDeficitMinutes || 0);
    }
  }

  const dayEquivalent = DEFICIT_DAY_MINUTES;
  return {
    balanceMinutes: balance,
    wholeDayEquivalents: Math.floor(balance / dayEquivalent),
    carryForwardMinutes: balance % dayEquivalent,
    dayEquivalentMinutes: dayEquivalent,
  };
}

const selectLedgerAsOf = db.prepare(`
  SELECT * FROM attendance_deficit_ledger
  WHERE employee_id = ? AND created_at < ?
  ORDER BY created_at DESC, id DESC LIMIT 1
`);

/**
 * Point-in-time deficit balance, for payroll: "as it stood through the end of
 * dateKey", not "right now" like balanceFor(). balanceFor always reads the
 * latest row regardless of when it was posted, which would leak deficit
 * accrued after a payroll period's end date (e.g. processing a September
 * period a few days into October) into that period's deduction.
 *
 * Bounded by created_at -- the ledger's real insertion order, which is what
 * balance_after is actually cumulative over -- rather than date_key: a
 * backdated HR_ADJUSTMENT or CORRECTION can carry an arbitrary date_key, but
 * its balance_after still reflects the running total at the moment it was
 * actually inserted, so date_key alone is not a safe cutoff.
 */
async function balanceAsOf(employeeId, dateKey) {
  const cutoffMs = T.endOfDay(dateKey);
  const row = await selectLedgerAsOf.get(employeeId, cutoffMs);
  const dayEquivalent = DEFICIT_DAY_MINUTES;

  if (!row) {
    return { balanceMinutes: 0, wholeDayEquivalents: 0, carryForwardMinutes: 0, dayEquivalentMinutes: dayEquivalent };
  }

  const balance = Math.max(0, row.balance_after);
  return {
    balanceMinutes: balance,
    // Re-derived from the row's own balance rather than trusting its stored
    // whole_days_after, in case dayEquivalentMinutes has changed since.
    wholeDayEquivalents: Math.floor(balance / dayEquivalent),
    carryForwardMinutes: balance % dayEquivalent,
    dayEquivalentMinutes: dayEquivalent,
  };
}

// HR's records set the shortfall balance up to a date (an HR_OPENING_BALANCE
// row, e.g. the 2026 attendance workbook up to 2 Oct). Days up to that date are
// settled by those records: recomputing one must not post a delta on top, or
// the balance would drift away from HR's figure.
const selectOpeningThrough = db.prepare(`
  SELECT MAX(date_key) AS d FROM attendance_deficit_ledger
  WHERE employee_id = ? AND entry_type = 'HR_OPENING_BALANCE'
`);

let ledgerIdSeq = 0;
function makeLedgerId(nowMs = T.now()) {
  ledgerIdSeq = (ledgerIdSeq + 1) & 0xfffff;
  const tsPart = Math.max(0, Math.floor(Number(nowMs) || 0)).toString(36).padStart(9, '0');
  const seqPart = ledgerIdSeq.toString(36).padStart(4, '0');
  return `def_${tsPart}_${seqPart}_${crypto.randomBytes(4).toString('hex')}`;
}

async function postDeficit(employeeId, dateKey, minutes, nowMs = T.now(), { createdBy = 'system' } = {}) {
  const lockedThrough = (await selectOpeningThrough.get(employeeId))?.d;
  if (lockedThrough && dateKey <= lockedThrough) return null;

  const existing = await selectLedgerForDay.get(employeeId, dateKey);
  // Recomputing a day must adjust by the difference from what the ledger
  // already holds for it -- the original posting PLUS every earlier
  // correction. Measuring against the original alone took the same minutes
  // off again on a second recalculation (Zoha Khan's 1 Oct: 630 -> 180 -> 40
  // posted -450 then -590 instead of -140, and the balance clamped to 0).
  const posted = existing ? Number((await selectPostedForDay.get(employeeId, dateKey)).mins) || 0 : 0;
  const delta = existing ? minutes - posted : minutes;
  if (existing && delta === 0) return null;
  // Never increase a day the ledger already holds: a recompute may only
  // lower it (negative CORRECTION). Same rule as the daily summary.
  if (existing && delta > 0) return null;

  // Settled balance only: today's provisional deficit is not on the ledger yet,
  // and folding it in would carry it into this past day's balance_after.
  const current = await balanceFor(employeeId, nowMs, false);
  const balanceAfter = Math.max(0, current.balanceMinutes + delta);
  const dayEquivalent = current.dayEquivalentMinutes;

  const entry = {
    id: makeLedgerId(nowMs),
    employee_id: employeeId,
    date_key: dateKey,
    entry_type: existing ? 'CORRECTION' : 'DAILY_DEFICIT',
    minutes_delta: delta,
    balance_after: balanceAfter,
    whole_days_after: Math.floor(balanceAfter / dayEquivalent),
    carry_forward_after: balanceAfter % dayEquivalent,
    description: existing
      ? `Recalculated ${dateKey}: ${posted} -> ${minutes} min`
      : `Attendance deficit for ${dateKey}`,
    created_at: nowMs,
    created_by: createdBy,
  };

  await insertLedger.run(entry);

  // Spec 8.3: reaching a whole-day equivalent "should create an HR action". It
  // deliberately does NOT alter salary, leave or discipline on its own.
  const crossedThreshold =
    Math.floor(balanceAfter / dayEquivalent) > Math.floor(current.balanceMinutes / dayEquivalent);

  return { entry, crossedThreshold, balanceAfter };
}

/** An explicit HR adjustment to the balance. Always attributed. */
async function adjustBalance({ employeeId, dateKey, minutes, reason, actor }) {
  if (!reason) throw new Error('An adjustment needs a reason.');
  const nowMs = T.now();
  const current = await balanceFor(employeeId, nowMs, false);
  const balanceAfter = Math.max(0, current.balanceMinutes + minutes);

  const entry = {
    id: makeLedgerId(nowMs),
    employee_id: employeeId,
    date_key: dateKey || T.dateKey(nowMs),
    entry_type: 'HR_ADJUSTMENT',
    minutes_delta: minutes,
    balance_after: balanceAfter,
    whole_days_after: Math.floor(balanceAfter / current.dayEquivalentMinutes),
    carry_forward_after: balanceAfter % current.dayEquivalentMinutes,
    description: reason,
    created_at: nowMs,
    created_by: actor,
  };
  await insertLedger.run(entry);
  // The payroll sheet is briefly cached; an HR balance change must show at once.
  try { require('./payroll').invalidatePayrollCache(); } catch (_) {}
  return entry;
}

/**
 * Adds an overall / bulk period attendance credit (Spec Section 13 & 14).
 * Adjusts the employee's running deficit ledger, records the period adjustment row,
 * and attributes the entry.
 */
const PERIOD_ADJUSTMENT_KINDS = ['EXTRA_TIME', 'DEFICIT_FIX'];

async function addPeriodAdjustment({ employeeId, periodStart, periodEnd, minutes, reason, actor, kind = 'EXTRA_TIME' }) {
  if (!PERIOD_ADJUSTMENT_KINDS.includes(kind)) throw new Error('Unknown adjustment kind.');
  if (!employeeId) throw new Error('employeeId is required.');
  if (!minutes || isNaN(Number(minutes)) || Number(minutes) <= 0) {
    throw new Error('Credit minutes must be a positive integer.');
  }
  if (!reason || !String(reason).trim()) {
    throw new Error('A reason is required.');
  }
  const nowMs = T.now();
  const id = 'padj_' + crypto.randomBytes(8).toString('hex');
  const creditMins = parseInt(minutes, 10);

  await tx(async () => {
    await db.prepare(`
      INSERT INTO attendance_period_adjustments
        (id, employee_id, period_start, period_end, credit_minutes, reason, created_at, created_by, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, employeeId, periodStart || T.dateKey(nowMs), periodEnd || T.dateKey(nowMs), creditMins, String(reason).trim(), nowMs, actor || 'HR', kind);

    // Reduce deficit balance in ledger
    await adjustBalance({
      employeeId,
      dateKey: periodEnd || T.dateKey(nowMs),
      minutes: -creditMins,
      reason: `${kind === 'DEFICIT_FIX' ? 'Deficit Fix' : 'Bulk Period Credit'}: ${String(reason).trim()}`,
      actor: actor || 'HR',
    });

    await audit({
      actor: actor || 'HR',
      action: 'ATTENDANCE_PERIOD_ADJUSTMENT',
      targetType: 'employee',
      targetId: employeeId,
      after: { kind, creditMinutes: creditMins, periodStart, periodEnd, reason: String(reason).trim() },
    });
  });

  try { require('./payroll').invalidatePayrollCache(); } catch (_) {}
  return { id, employeeId, kind, creditMinutes: creditMins, balance: await balanceFor(employeeId) };
}

async function listPeriodAdjustments(employeeId, periodStart = null, periodEnd = null) {
  let query = 'SELECT * FROM attendance_period_adjustments WHERE employee_id = ?';
  const params = [employeeId];
  if (periodStart && periodEnd) {
    query += ' AND NOT (period_end < ? OR period_start > ?)';
    params.push(periodStart, periodEnd);
  }
  query += ' ORDER BY created_at DESC';
  return await db.prepare(query).all(...params);
}

async function deletePeriodAdjustment(id, actor = 'HR') {
  const row = await db.prepare('SELECT * FROM attendance_period_adjustments WHERE id = ?').get(id);
  if (!row) throw new Error('No such period adjustment.');

  const nowMs = T.now();
  await tx(async () => {
    await db.prepare('DELETE FROM attendance_period_adjustments WHERE id = ?').run(id);

    // Reverse ledger credit (restore deficit)
    await adjustBalance({
      employeeId: row.employee_id,
      dateKey: row.period_end || T.dateKey(nowMs),
      minutes: Number(row.credit_minutes) || 0,
      reason: `Reversal of bulk period credit (${row.id})`,
      actor,
    });

    await audit({
      actor,
      action: 'ATTENDANCE_PERIOD_ADJUSTMENT_DELETED',
      targetType: 'employee',
      targetId: row.employee_id,
      before: { creditMinutes: row.credit_minutes, periodStart: row.period_start, periodEnd: row.period_end, reason: row.reason },
    });
  });

  try { require('./payroll').invalidatePayrollCache(); } catch (_) {}
  return { id, employeeId: row.employee_id, balance: await balanceFor(row.employee_id) };
}

// ---------------------------------------------------------------------------
// Lateness occurrences (spec 9.1, 9.6)
// ---------------------------------------------------------------------------

/**
 * The bounds of the current monitoring period.
 *
 * Spec 9.6 left the reset period undecided and warned against hard-coding it.
 * Forgotten Women confirmed CALENDAR_MONTH on 2026-08-27. An unconfigured value
 * still refuses rather than assuming, because guessing here silently decides
 * who receives a warning.
 */
function monitoringPeriod(dateKey = T.dateKey()) {
  const period = config.latenessMonitoringPeriod;
  const [y, m] = String(dateKey).split('-').map(Number);

  switch (period) {
    case 'CALENDAR_MONTH': {
      const from = `${y}-${String(m).padStart(2, '0')}-01`;
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return { period, from, to: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}` };
    }
    case 'ROLLING_30_DAYS': {
      const to = dateKey;
      const from = T.dateKey(T.startOfDay(dateKey) - 29 * 24 * 60 * MIN);
      return { period, from, to };
    }
    case 'CALENDAR_YEAR':
      return { period, from: `${y}-01-01`, to: `${y}-12-31` };
    case 'QUARTER': {
      const q = Math.floor((m - 1) / 3);
      const startMonth = q * 3 + 1;
      const endMonth = startMonth + 2;
      const lastDay = new Date(Date.UTC(y, endMonth, 0)).getUTCDate();
      return {
        period,
        from: `${y}-${String(startMonth).padStart(2, '0')}-01`,
        to: `${y}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
      };
    }
    default:
      return { period: 'UNSET', from: null, to: null, unresolved: true };
  }
}

const countLateInRange = db.prepare(`
  SELECT COUNT(*) c FROM attendance_daily_summary
  WHERE employee_id = ? AND is_late_occurrence = 1 AND date_key >= ? AND date_key <= ?
`);

const selectLateDates = db.prepare(`
  SELECT date_key, late_minutes, scheduled_start, scheduled_end, first_clock_in, last_clock_out, worked_minutes
  FROM attendance_daily_summary
  WHERE employee_id = ? AND is_late_occurrence = 1 AND date_key >= ? AND date_key <= ?
  ORDER BY date_key ASC
`);

/**
 * Lateness standing for the current monitoring period.
 *
 * Returns the numbers and the referral state. It does NOT create a warning -
 * spec 9.3 is explicit that an automatic alert and a formal warning are
 * different things, because a late record may later be corrected or authorised.
 */
/** Late occurrences for an employee between two dates (inclusive). */
async function countLateOccurrences(employeeId, from, to) {
  return Number((await countLateInRange.get(employeeId, from, to)).c) || 0;
}

async function latenessStatus(employeeId, dateKey = T.dateKey()) {
  const window = monitoringPeriod(dateKey);

  if (window.unresolved) {
    return {
      resolved: false,
      reason: 'latenessMonitoringPeriod is not configured',
      // Said plainly, because the alternative is silently picking a period and
      // deciding who gets disciplined.
      message: 'Lateness cannot be evaluated until the reset period is configured.',
    };
  }

  const allowed = config.latenessOccurrencesAllowed;
  const count = (await countLateInRange.get(employeeId, window.from, window.to)).c;
  const occurrences = await selectLateDates.all(employeeId, window.from, window.to);

  const remaining = Math.max(0, allowed - count);
  const thresholdReached = count > allowed;

  let level = 'OK';
  if (thresholdReached) level = 'THRESHOLD_REACHED';
  else if (count >= allowed) level = 'AT_LIMIT';
  else if (count > 0) level = 'APPROACHING';

  // The wording spec 9.2 asks the employee dashboard to show.
  let message;
  if (thresholdReached) {
    message = 'The lateness warning threshold has been reached. This has been referred to HR for review.';
  } else if (count >= allowed) {
    message = `You have reached ${count} late occurrences. If you are late again during the current monitoring period, a warning will be triggered.`;
  } else if (count > 0) {
    message = `You have been late ${count} time${count === 1 ? '' : 's'} during the current monitoring period. You have ${remaining} permitted late occurrence${remaining === 1 ? '' : 's'} remaining before the warning threshold is reached.`;
  } else {
    message = `No late occurrences during the current monitoring period. ${allowed} permitted.`;
  }

  return {
    resolved: true,
    periodType: window.period,
    periodFrom: window.from,
    periodTo: window.to,
    allowed,
    count,
    remaining,
    thresholdReached,
    level,
    message,
    occurrences: occurrences.map((o, idx) => ({
      index: idx + 1,
      date: o.date_key,
      lateMinutes: Number(o.late_minutes) || 0,
      scheduledStart: o.scheduled_start || null,
      scheduledEnd: o.scheduled_end || null,
      firstClockIn: o.first_clock_in ? T.displayTime(o.first_clock_in) : null,
      firstClockInMs: o.first_clock_in || null,
      lastClockOut: o.last_clock_out ? T.displayTime(o.last_clock_out) : null,
      workedMinutes: Number(o.worked_minutes) || 0,
      exceedsThreshold: (idx + 1) > allowed,
    })),
  };
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

function present(d) {
  const activeBreak = d.breaks.find(b => b.open);
  return {
    employeeId: d.employeeId,
    date: d.dateKey,
    isWorkingDay: d.isWorkingDay,
    nonWorkingReason: d.nonWorkingReason || null,
    scheduledStart: d.schedule.startTime,
    scheduledEnd: d.schedule.endTime,
    status: (d.presenceStatus === 'IN_OFFICE' || d.presenceStatus === 'GRACE_PERIOD')
      ? 'IN_OFFICE'
      : (d.presenceStatus || (d.attendanceStatus === 'PRESENT' ? 'IN_OFFICE' : d.attendanceStatus)),
    attendanceStatus: d.attendanceStatus,
    statusLabel: d.statusLabel || (d.attendanceStatus === 'PRESENT' ? 'Active in Office' : (d.attendanceStatus === 'CLOSED' ? 'Shift Ended' : (d.attendanceStatus || 'Not checked in'))),
    firstIn: d.firstInAt ? T.displayTime(d.firstInAt) : '--',
    lastSeen: d.lastSeenAt ? T.displayTime(d.lastSeenAt) : '--',
    worked: T.formatMinutes(d.workedMinutes),
    workedMinutes: d.workedMinutes,
    // The shared day view: what the phone, laptop and dashboard all display.
    day: d.day || null,
    presenceSource: d.presenceSource ? d.presenceSource.label : null,
    sensorCarried: d.sensorCarried,

    // The components shown separately, so the employee dashboard can
    // explain WHY a deficit exists rather than showing one bare number.
    deficit: {
      lateMinutes: d.lateMinutes,
      recoveredLateMinutes: d.recoveredLateMinutes || 0,
      netLateMinutes: d.netLateMinutes || 0,
      excessBreakMinutes: d.excessBreakMinutes,
      earlyDepartureMinutes: d.earlyDepartureMinutes,
      unauthorisedMissingMinutes: d.unauthorisedMissingMinutes,
      approvedAdjustmentMinutes: Math.abs(d.approvedAdjustmentMinutes || 0),
      totalMinutes: d.dailyDeficitMinutes,
      formatted: T.formatMinutes(d.dailyDeficitMinutes),
    },
    overtimeMinutes: d.overtimeMinutes || 0,
    recoveredLateMinutes: d.recoveredLateMinutes || 0,

    isLateOccurrence: d.isLateOccurrence,
    onBreak: Boolean(d.onBreak),
    breakDueBack: d.breakDueBackAt ? T.displayTime(d.breakDueBackAt) : null,
    breakDueBackAtMs: d.breakDueBackAt || null,
    activeBreakStartedAtMs: activeBreak ? activeBreak.startedAt : null,
    permittedBreakMinutes: activeBreak ? activeBreak.permittedMinutes : (d.schedule ? d.schedule.permittedBreakMinutes : 30),
    breakMinutesTaken: d.breaks.reduce((a, b) => a + (b.actualMinutes || 0), 0),
    breaks: d.breaks.map(b => ({
      from: T.displayTime(b.startedAt),
      to: b.endedAt ? T.displayTime(b.endedAt) : null,
      taken: b.actualMinutes === null ? null : `${b.actualMinutes} / ${b.permittedMinutes} mins`,
      actualMinutes: b.actualMinutes,
      permittedMinutes: b.permittedMinutes,
      excessMinutes: b.excessMinutes,
      open: b.open,
    })),
    sessions: d.sessions.map(s => ({
      from: T.displayTime(s.start),
      to: s.open ? 'now' : T.displayTime(s.end),
      duration: T.formatMinutes(s.minutes),
      minutes: s.minutes,
      open: s.open,
    })),
    needsReview: d.needsReview,
  };
}

// ---------------------------------------------------------------------------
// Multi-Period Working Hours Metrics (7:30h / 450m Target Policy)
// ---------------------------------------------------------------------------

function formatHoursMinutes(minutes) {
  const m = Math.round(minutes || 0);
  const sign = m < 0 ? '-' : '';
  const abs = Math.abs(m);
  const hrs = Math.floor(abs / 60);
  const remMins = abs % 60;
  return `${sign}${hrs}h ${String(remMins).padStart(2, '0')}m`;
}

/**
 * Calculates working hours metrics across Daily, Weekly, and Monthly windows.
 * Based on the policy of 8h 00m (480 mins) required working time per working day (11:00 AM - 7:00 PM, including 30m break).
 */
async function calculateWorkingHoursMetrics(employeeId, dateKey = T.dateKey(), existingDay = null) {
  const sched = await schedule.resolve(employeeId, dateKey);
  // The scheduled shift is the target (11:00-19:00 = 480, break included),
  // the same figure the day view uses. requiredWorkingMinutes was never set
  // by schedule.resolve, so every pattern used to fall back to config 480.
  const shiftLength = (sched.scheduledStartAt && sched.scheduledEndAt)
    ? Math.round((sched.scheduledEndAt - sched.scheduledStartAt) / MIN) : 0;
  const targetPerDay = shiftLength > 0 ? shiftLength : (config.office.requiredDailyWorkingMinutes || 480);

  const todayDay = existingDay || await deriveDay(employeeId, dateKey);
  const view = todayDay.day || null;
  const isWorkingDay = sched.isWorkingDay;
  // Today's figures come straight from the day view so the phone's ring,
  // the widget and the dashboard agree: progress = worked + break allowance.
  const dailyRequiredMinutes = view ? view.targetMinutes : (isWorkingDay ? targetPerDay : 0);
  const dailyWorkedMinutes = todayDay.workedMinutes || 0;
  const dailyProgressMinutes = view ? view.progressMinutes : dailyWorkedMinutes;
  const dailyShortMinutes = view ? view.remainingMinutes : Math.max(0, dailyRequiredMinutes - dailyWorkedMinutes);
  const dailyAdditionalMinutes = view ? view.overtimeMinutes : (sched.overtimeCounted ? Math.max(0, dailyWorkedMinutes - dailyRequiredMinutes) : 0);
  const dailyRecoveredMinutes = todayDay.recoveredLateMinutes || 0;

  // --- Week calculation (Monday through Sunday) ---
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = dt.getUTCDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const mondayMs = dt.getTime() + diffToMonday * 24 * 60 * 60 * 1000;
  const sundayMs = mondayMs + 6 * 24 * 60 * 60 * 1000;
  const weekStartKey = T.dateKey(mondayMs);
  const weekEndKey = T.dateKey(sundayMs);

  const weekWorkingDays = await schedule.workingDaysBetween(employeeId, weekStartKey, weekEndKey);
  const weekWorkingDaysSoFar = weekWorkingDays.filter(k => k <= dateKey);

  const weekRows = await db.prepare(`
    SELECT date_key, worked_minutes FROM attendance_daily_summary
    WHERE employee_id = ? AND date_key >= ? AND date_key <= ?
  `).all(employeeId, weekStartKey, weekEndKey);

  const weekWorkedMap = new Map();
  for (const r of weekRows) {
    weekWorkedMap.set(r.date_key, r.worked_minutes || 0);
  }
  // If today is in this week, use live todayDay workedMinutes
  weekWorkedMap.set(dateKey, dailyWorkedMinutes);

  // Policy: extra time never offsets a short day. The short figure is the sum
  // of each day's own shortfall; the extra figure is informational only.
  let weeklyWorkedMinutes = 0;
  let weeklyShortMinutes = 0;
  let weeklyAdditionalMinutes = 0;
  for (const k of weekWorkingDaysSoFar) {
    const w = weekWorkedMap.get(k) || 0;
    weeklyWorkedMinutes += w;
    weeklyShortMinutes += Math.max(0, targetPerDay - w);
    weeklyAdditionalMinutes += Math.max(0, w - targetPerDay);
  }

  const weeklyRequiredMinutes = weekWorkingDays.length * targetPerDay;
  const weeklyRequiredToDateMinutes = weekWorkingDaysSoFar.length * targetPerDay;

  // --- Month calculation (1st to last day of month) ---
  const monthStartKey = `${y}-${String(m).padStart(2, '0')}-01`;
  const lastDayOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const monthEndKey = `${y}-${String(m).padStart(2, '0')}-${String(lastDayOfMonth).padStart(2, '0')}`;

  const monthWorkingDays = await schedule.workingDaysBetween(employeeId, monthStartKey, monthEndKey);
  const monthWorkingDaysSoFar = monthWorkingDays.filter(k => k <= dateKey);

  const monthRows = await db.prepare(`
    SELECT date_key, worked_minutes FROM attendance_daily_summary
    WHERE employee_id = ? AND date_key >= ? AND date_key <= ?
  `).all(employeeId, monthStartKey, monthEndKey);

  const monthWorkedMap = new Map();
  for (const r of monthRows) {
    monthWorkedMap.set(r.date_key, r.worked_minutes || 0);
  }
  // Ensure today's live minutes are included
  monthWorkedMap.set(dateKey, dailyWorkedMinutes);

  let monthlyWorkedMinutes = 0;
  let monthlyShortMinutes = 0;
  let monthlyAdditionalMinutes = 0;
  for (const k of monthWorkingDaysSoFar) {
    const w = monthWorkedMap.get(k) || 0;
    monthlyWorkedMinutes += w;
    monthlyShortMinutes += Math.max(0, targetPerDay - w);
    monthlyAdditionalMinutes += Math.max(0, w - targetPerDay);
  }

  const monthlyRequiredMinutes = monthWorkingDays.length * targetPerDay;
  const monthlyRequiredToDateMinutes = monthWorkingDaysSoFar.length * targetPerDay;

  return {
    policy: {
      targetDailyHoursFormatted: formatHoursMinutes(targetPerDay),
      targetDailyMinutes: targetPerDay,
      officeWindow: `${sched.startTime} – ${sched.endTime}`,
    },
    daily: {
      dateKey,
      isWorkingDay,
      requiredMinutes: dailyRequiredMinutes,
      workedMinutes: dailyWorkedMinutes,
      progressMinutes: dailyProgressMinutes,
      shortMinutes: dailyShortMinutes,
      additionalMinutes: dailyAdditionalMinutes,
      recoveredMinutes: dailyRecoveredMinutes,
      formattedRequired: formatHoursMinutes(dailyRequiredMinutes),
      formattedWorked: formatHoursMinutes(dailyWorkedMinutes),
      formattedShort: formatHoursMinutes(dailyShortMinutes),
      formattedAdditional: formatHoursMinutes(dailyAdditionalMinutes),
      formattedRecovered: formatHoursMinutes(dailyRecoveredMinutes),
      isTargetMet: dailyProgressMinutes >= dailyRequiredMinutes,
      percent: view ? view.progressPercent
        : (dailyRequiredMinutes > 0 ? Math.min(100, Math.round((dailyWorkedMinutes / dailyRequiredMinutes) * 100)) : 100),
    },
    weekly: {
      weekStartKey,
      weekEndKey,
      workingDaysCount: weekWorkingDays.length,
      workingDaysSoFarCount: weekWorkingDaysSoFar.length,
      requiredMinutes: weeklyRequiredMinutes,
      requiredToDateMinutes: weeklyRequiredToDateMinutes,
      workedMinutes: weeklyWorkedMinutes,
      shortMinutes: weeklyShortMinutes,
      additionalMinutes: weeklyAdditionalMinutes,
      formattedRequired: formatHoursMinutes(weeklyRequiredMinutes),
      formattedRequiredToDate: formatHoursMinutes(weeklyRequiredToDateMinutes),
      formattedWorked: formatHoursMinutes(weeklyWorkedMinutes),
      formattedShort: formatHoursMinutes(weeklyShortMinutes),
      formattedAdditional: formatHoursMinutes(weeklyAdditionalMinutes),
      isTargetMet: weeklyShortMinutes === 0,
      percent: weeklyRequiredToDateMinutes > 0 ? Math.min(100, Math.round((weeklyWorkedMinutes / weeklyRequiredToDateMinutes) * 100)) : 100,
    },
    monthly: {
      monthKey: `${y}-${String(m).padStart(2, '0')}`,
      scheduledWorkingDays: monthWorkingDays.length,
      workingDaysSoFarCount: monthWorkingDaysSoFar.length,
      requiredMinutes: monthlyRequiredMinutes,
      requiredToDateMinutes: monthlyRequiredToDateMinutes,
      workedMinutes: monthlyWorkedMinutes,
      shortMinutes: monthlyShortMinutes,
      additionalMinutes: monthlyAdditionalMinutes,
      formattedRequired: formatHoursMinutes(monthlyRequiredMinutes),
      formattedRequiredToDate: formatHoursMinutes(monthlyRequiredToDateMinutes),
      formattedWorked: formatHoursMinutes(monthlyWorkedMinutes),
      formattedShort: formatHoursMinutes(monthlyShortMinutes),
      formattedAdditional: formatHoursMinutes(monthlyAdditionalMinutes),
      isTargetMet: monthlyShortMinutes === 0,
      percent: monthlyRequiredMinutes > 0 ? Math.min(100, Math.round((monthlyWorkedMinutes / monthlyRequiredMinutes) * 100)) : 100,
    },
  };
}

module.exports = {
  deriveDay, recomputeDay, present,
  startBreak, endBreak, closeStaleBreaks, clockOut, selfClockOutRefusal, resumeDay, buildDayView,
  balanceFor, balanceAsOf, postDeficit, adjustBalance, countLateOccurrences, DEFICIT_DAY_MINUTES, insertLedger,
  addPeriodAdjustment, listPeriodAdjustments, deletePeriodAdjustment,
  latenessStatus, monitoringPeriod,
  calculateWorkingHoursMetrics,
};
