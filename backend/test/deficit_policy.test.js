// Company deficit policy (2026-12): deficit = minutes late (beyond the 10 min
// grace) + minutes left early + extra break minutes. Overtime / extra time never
// counts and never offsets. HR's own manual time is the only credit. A settled
// day, once stored, can only go DOWN when re-derived, never up.

const test = require('node:test');
const assert = require('node:assert');

const { useTestDatabase, prepareDatabase, dropDatabase } = require('./helpers/pg');
useTestDatabase('deficit_policy');
test.before(prepareDatabase);

const { db } = require('../src/db');
const A = require('../src/domain/attendance');
const P = require('../src/domain/presence');
const T = require('../src/util/time');

const MIN = 60 * 1000;
const OFFICE_IP = '192.168.18.59';
const MON = '2026-08-24', TUE = '2026-08-25', WED = '2026-08-26';   // working days (mon-fri)

const at = (day, hhmm) => T.wallClockToEpoch(day, hhmm);
const afterDay = (day) => T.endOfDay(day) + MIN;                      // a moment after the day ended

async function makeEmployee(id, { flexible = false } = {}) {
  await db.prepare(
    'INSERT INTO employees (id, name, role, active, created_at, updated_at) VALUES (?,?,?,1,?,?) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name'
  ).run(id, 'Test ' + id, 'Engineering', T.now(), T.now());
  if (flexible) await db.prepare('UPDATE employees SET flexible_hours = 1, flexible_target_minutes = 480 WHERE id = ?').run(id);
  return id;
}

async function present(employeeId, day, from, to, stepMin = 5) {
  for (let t = at(day, from); t <= at(day, to); t += stepMin * MIN) {
    await P.recordEvent({ employeeId, source: 'APP', srcIp: OFFICE_IP, observedAt: t });
  }
  await P.recordEvent({ employeeId, source: 'APP', srcIp: OFFICE_IP, observedAt: at(day, to) });
}

const summary = (emp, day) => db.prepare('SELECT * FROM attendance_daily_summary WHERE employee_id = ? AND date_key = ?').get(emp, day);
const ledger = (emp) => db.prepare('SELECT entry_type, minutes_delta, balance_after FROM attendance_deficit_ledger WHERE employee_id = ? ORDER BY created_at, id').all(emp);

test.after(dropDatabase);

// --- 1. break offset no longer forgives lateness -----------------------------

test('no break taken and a full day does NOT forgive lateness (11:20 arrival = 10 min deficit)', async () => {
  const emp = await makeEmployee('dp_nobreak_1120');
  await present(emp, WED, '11:20', '19:20');
  const d = await A.deriveDay(emp, WED, afterDay(WED));
  assert.equal(d.lateMinutes, 10);
  assert.equal(d.recoveredLateMinutes, 0);
  assert.equal(d.netLateMinutes, 10);
  assert.equal(d.dailyDeficitMinutes, 10);
  assert.equal(d.ledgerDeficitMinutes, 10);
  assert.equal(d.isLateOccurrence, true);
  assert.equal(d.attendanceStatus, 'LATE');
});

test('the old offset trigger (shift minutes topped up to 480 by manual presence time) no longer forgives lateness', async () => {
  const emp = await makeEmployee('dp_nobreak_topped');
  await present(emp, WED, '11:20', '19:00');                 // 460 min in the shift
  await db.prepare(`INSERT INTO attendance_days (employee_id, date_key, adjustment_minutes, adjustment_note, derived_at)
    VALUES (?, ?, 20, 'manual presence time', ?) ON CONFLICT(employee_id, date_key) DO UPDATE SET adjustment_minutes = excluded.adjustment_minutes`).run(emp, WED, T.now());
  const d = await A.deriveDay(emp, WED, afterDay(WED));
  assert.ok(d.presenceWorkedMinutes >= 480, 'the shift minutes now reach 480, which used to switch the offset on');
  assert.equal(d.totalBreakMinutesTaken, 0);
  assert.equal(d.recoveredLateMinutes, 0);
  assert.equal(d.dailyDeficitMinutes, 10);
});

test('arriving 11:30 with no break and staying late still owes the full 20 min', async () => {
  const emp = await makeEmployee('dp_nobreak_1130');
  await present(emp, WED, '11:30', '20:30');
  const d = await A.deriveDay(emp, WED, afterDay(WED));
  assert.equal(d.netLateMinutes, 20);
  assert.equal(d.dailyDeficitMinutes, 20);
});

// --- grace: the first 10 minutes are not deficit; lateness counts only beyond start+10 -----

test('10-minute grace: 11:10 is 0 late, 11:11 is 1 minute, 11:20 is 10 (counted beyond grace)', async () => {
  const rows = [['dp_grace_1110', '11:10', 0], ['dp_grace_1111', '11:11', 1], ['dp_grace_1120', '11:20', 10]];
  for (const [id, arrive, expected] of rows) {
    const emp = await makeEmployee(id);
    await present(emp, WED, arrive, '19:00');
    const d = await A.deriveDay(emp, WED, afterDay(WED));
    assert.equal(d.schedule.graceMinutes, 10);
    assert.equal(d.lateMinutes, expected, `${arrive} -> ${expected}`);
    assert.equal(d.dailyDeficitMinutes, expected);
    assert.equal(d.isLateOccurrence, expected > 0);
  }
});

// --- 2. extra time never offsets ----------------------------------------------

test('overtime does not offset lateness, early leave or break excess', async () => {
  const emp = await makeEmployee('dp_overtime');
  await present(emp, WED, '11:20', '21:00');
  const d = await A.deriveDay(emp, WED, afterDay(WED));
  assert.equal(d.overtimeMinutes, 120);
  assert.equal(d.dailyDeficitMinutes, 10, 'late 10 only; two hours extra change nothing');
});

test('weekly/monthly short minutes are per-day: extra on one day does not cancel a short day', async () => {
  const emp = await makeEmployee('dp_weekly', { flexible: true }); // flexible hours can work past the shift window
  await present(emp, MON, '11:00', '18:00');   // 420 worked: 60 short
  await present(emp, TUE, '09:00', '19:00');   // 600 worked: 120 extra
  await A.recomputeDay(emp, MON, afterDay(MON));
  await A.recomputeDay(emp, TUE, afterDay(TUE));
  const m = await A.calculateWorkingHoursMetrics(emp, TUE);
  assert.equal(m.weekly.shortMinutes, 60, 'Monday stays 60 short; Tuesday extra is not netted against it');
  assert.equal(m.weekly.isTargetMet, false);
  // Month: Monday 60 short + every other working day so far with no record is a full day short (480);
  // Tuesday's 120 extra is not netted off.
  assert.equal(m.monthly.shortMinutes, 60 + (m.monthly.workingDaysSoFarCount - 2) * 480);
  assert.ok(m.weekly.additionalMinutes >= 120, 'extra is informational only');
});

// --- 3. flexible-hours employee unchanged --------------------------------------

test('flexible-hours employee: deficit still measured on the shift window, flexible target untouched', async () => {
  const emp = await makeEmployee('dp_flex', { flexible: true });
  await present(emp, WED, '11:20', '19:00');
  const d = await A.deriveDay(emp, WED, afterDay(WED));
  assert.equal(d.schedule.flexibleHours, true);
  assert.equal(d.day.flexibleTargetMinutes, 480);
  assert.equal(d.netLateMinutes, 10);
  assert.equal(d.dailyDeficitMinutes, 10);
});

// --- 4. HR credit unchanged ----------------------------------------------------

test('HR credit still covers lateness it fully covers', async () => {
  const emp = await makeEmployee('dp_hr_full');
  await present(emp, WED, '11:20', '19:00');
  await A.adjustBalance({ employeeId: emp, dateKey: WED, minutes: -10, reason: 'arrived on time', actor: 'hr' });
  const d = await A.deriveDay(emp, WED, afterDay(WED));
  assert.equal(d.approvedAdjustmentMinutes, -10);
  assert.equal(d.recoveredLateMinutes, 10);
  assert.equal(d.netLateMinutes, 0);
  assert.equal(d.dailyDeficitMinutes, 0);
  assert.equal(d.ledgerDeficitMinutes, 10, 'the ledger still posts the gross day; HR row carries the credit');
  assert.equal(d.attendanceStatus, 'RECOVERED');
});

test('HR credit smaller than the lateness reduces the day deficit only', async () => {
  const emp = await makeEmployee('dp_hr_part');
  await present(emp, WED, '11:20', '19:00');
  await A.adjustBalance({ employeeId: emp, dateKey: WED, minutes: -4, reason: 'partial', actor: 'hr' });
  const d = await A.deriveDay(emp, WED, afterDay(WED));
  assert.equal(d.netLateMinutes, 10);
  assert.equal(d.dailyDeficitMinutes, 6);
});

// --- 5. re-derive can never increase ----------------------------------------------

test('a settled day re-derived at a HIGHER figure keeps its stored deficit and ledger', async () => {
  const emp = await makeEmployee('dp_noraise');
  await present(emp, WED, '11:20', '19:00');
  await A.recomputeDay(emp, WED, afterDay(WED));
  assert.equal(Number((await summary(emp, WED)).daily_deficit_minutes), 10);
  const before = await ledger(emp);
  assert.equal(before.length, 1);

  // A break that overran is added afterwards: re-derivation would now say 10 + 30.
  await db.prepare(`INSERT INTO break_records (id, employee_id, date_key, started_at, ended_at, permitted_minutes, actual_minutes, excess_minutes, created_at)
    VALUES ('brk_dp1', ?, ?, ?, ?, 30, 60, 30, ?)`).run(emp, WED, at(WED, '14:00'), at(WED, '15:00'), T.now());
  const preview = await A.deriveDay(emp, WED, afterDay(WED) + MIN);
  assert.equal(preview.dailyDeficitMinutes, 40, 'the pure derivation would be higher');

  await A.recomputeDay(emp, WED, afterDay(WED) + 2 * MIN);
  const row = await summary(emp, WED);
  assert.equal(Number(row.daily_deficit_minutes), 10, 'stored deficit did not rise');
  assert.equal(Number(row.excess_break_minutes), 0);
  assert.deepEqual(await ledger(emp), before, 'no ledger row was added');
  assert.equal((await A.balanceFor(emp, afterDay(WED), false)).balanceMinutes, 10);
});

test('a settled day re-derived LOWER is reduced, with a CORRECTION and a consistent balance chain', async () => {
  const emp = await makeEmployee('dp_lower');
  await present(emp, WED, '11:20', '19:00');
  await db.prepare(`INSERT INTO break_records (id, employee_id, date_key, started_at, ended_at, permitted_minutes, actual_minutes, excess_minutes, created_at)
    VALUES ('brk_dp2', ?, ?, ?, ?, 30, 60, 30, ?)`).run(emp, WED, at(WED, '14:00'), at(WED, '15:00'), T.now());
  await A.recomputeDay(emp, WED, afterDay(WED));
  assert.equal(Number((await summary(emp, WED)).daily_deficit_minutes), 40);

  await db.prepare("DELETE FROM break_records WHERE id = 'brk_dp2'").run();
  await A.recomputeDay(emp, WED, afterDay(WED) + MIN);
  assert.equal(Number((await summary(emp, WED)).daily_deficit_minutes), 10);
  const rows = await ledger(emp);
  assert.deepEqual(rows.map(r => [r.entry_type, Number(r.minutes_delta), Number(r.balance_after)]),
    [['DAILY_DEFICIT', 40, 40], ['CORRECTION', -30, 10]]);
});

test('postDeficit never posts an increase for a day the ledger already holds', async () => {
  const emp = await makeEmployee('dp_postdeficit');
  await A.postDeficit(emp, WED, 10, T.now());
  const r = await A.postDeficit(emp, WED, 50, T.now());
  assert.equal(r, null);
  assert.equal((await A.balanceFor(emp, T.now(), false)).balanceMinutes, 10);
});

test('a day still running (not yet settled) may change freely', async () => {
  const emp = await makeEmployee('dp_running');
  await present(emp, TUE, '11:20', '15:00');
  const midday = at(TUE, '15:00');
  await A.recomputeDay(emp, TUE, midday);
  const first = Number((await summary(emp, TUE)).daily_deficit_minutes);
  await db.prepare(`INSERT INTO break_records (id, employee_id, date_key, started_at, ended_at, permitted_minutes, actual_minutes, excess_minutes, created_at)
    VALUES ('brk_dp3', ?, ?, ?, ?, 30, 60, 30, ?)`).run(emp, TUE, at(TUE, '13:00'), at(TUE, '14:00'), T.now());
  await A.recomputeDay(emp, TUE, midday + 5 * MIN);
  assert.ok(Number((await summary(emp, TUE)).daily_deficit_minutes) >= first + 30);
});
