// Deficit card penalty choices: the original three stay as they were, and two more are
// available: Option 3 (1 annual leave day, no pay deduction) and Option 4 (1 day pay
// deduction, no annual leave).

const test = require('node:test');
const assert = require('node:assert');

const { useTestDatabase, prepareDatabase, dropDatabase } = require('./helpers/pg');
useTestDatabase('deficit_penalty_options');

const { db } = require('../src/db');
const L = require('../src/domain/leave');
const DP = require('../src/domain/deficitPeriods');
const T = require('../src/util/time');

test.before(prepareDatabase);
test.after(dropDatabase);

const BASE = DP.PERIODS_FROM;
const NEXT = DP.nextPeriod(BASE);
const at = (dateKey) => T.endOfDay(dateKey) - 3_600_000;
const NOW = at(DP.periodBounds(NEXT).start) + 86_400_000 * 3;
const rand = () => Math.random().toString(16).slice(2, 10);

async function makeEmployee(id) {
  await db.prepare('INSERT INTO employees (id, name, role, active, created_at, updated_at) VALUES (?,?,?,1,?,?) ON CONFLICT (id) DO NOTHING')
    .run(id, 'Test ' + id, 'Engineering', T.now(), T.now());
  await db.prepare(`INSERT INTO employment_records (id, employee_id, job_title, employment_type, start_date, effective_from, created_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING`).run('er_' + id, id, 'Engineer', 'Full-time', '2024-01-15', '2024-01-15', T.now());
  return id;
}
async function postDeficit(employeeId, minutes, dateKey) {
  const prev = await db.prepare('SELECT balance_after FROM attendance_deficit_ledger WHERE employee_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(employeeId);
  const bal = Math.max(0, Number(prev?.balance_after || 0) + minutes);
  await db.prepare(`INSERT INTO attendance_deficit_ledger
    (id, employee_id, date_key, entry_type, minutes_delta, balance_after, whole_days_after, carry_forward_after, description, created_at, created_by)
    VALUES (?,?,?, 'DAILY_DEFICIT', ?, ?, ?, ?, 'Attendance deficit', ?, 'system')`)
    .run('def_' + rand(), employeeId, dateKey, minutes, bal, Math.floor(bal / 480), bal % 480, at(dateKey));
}

test('the card offers five choices: no penalty and Options 1 to 4, the first three unchanged', async () => {
  const emp = await makeEmployee('emp_po_list');
  await postDeficit(emp, 480, `${BASE}-10`);
  const v = await DP.periodView(emp, BASE, NOW);
  assert.deepEqual(v.penaltyOptions.map(o => [o.option, o.alDays, o.payDays]), [
    ['NONE', 0, 0], ['OPTION_1', 1, 1], ['OPTION_2', 2, 0], ['OPTION_3', 1, 0], ['OPTION_4', 0, 1],
  ]);
  assert.equal(v.penaltyOptions[3].label, '1 annual leave day, no pay deduction');
  assert.equal(v.penaltyOptions[4].label, '1 day pay deduction, no annual leave');
});

test('Option 3 takes 1 annual leave day and proposes no pay deduction', async () => {
  const emp = await makeEmployee('emp_po_3');
  await postDeficit(emp, 480, `${BASE}-10`);
  const today = T.dateKey();
  await L.accrue(emp, today);
  const before = (await L.balanceFor(emp, today)).availableDays;
  const r = await DP.applyPenalty({ employeeId: emp, periodKey: BASE, option: 'OPTION_3', reason: 'Deficit', actor: 'user:hr', approvedBy: 'HR Manager', nowMs: NOW });
  assert.equal(r.view.period.penalty.alDays, 1);
  assert.equal(r.view.period.penalty.payDays, 0);
  assert.equal(Math.round((before - (await L.balanceFor(emp, today)).availableDays) * 100) / 100, 1);
  const pay = await DP.unclaimedPenaltyPay({ employeeId: emp, throughDate: DP.periodBounds(NEXT).end, adjustmentType: 'ATTENDANCE_PENALTY_PAY' });
  assert.equal(pay.length, 0);
});

test('Option 4 proposes 1 day of pay and leaves the annual leave balance alone', async () => {
  const emp = await makeEmployee('emp_po_4');
  await postDeficit(emp, 480, `${BASE}-10`);
  const today = T.dateKey();
  await L.accrue(emp, today);
  const before = (await L.balanceFor(emp, today)).availableDays;
  const r = await DP.applyPenalty({ employeeId: emp, periodKey: BASE, option: 'OPTION_4', reason: 'Deficit', actor: 'user:hr', approvedBy: 'HR Manager', nowMs: NOW });
  assert.equal(r.view.period.penalty.alDays, 0);
  assert.equal(r.view.period.penalty.payDays, 1);
  assert.equal((await L.balanceFor(emp, today)).availableDays, before, 'no annual leave taken');
  const pay = await DP.unclaimedPenaltyPay({ employeeId: emp, throughDate: DP.periodBounds(NEXT).end, adjustmentType: 'ATTENDANCE_PENALTY_PAY' });
  assert.equal(pay.length, 1);
  assert.equal(pay[0].payDays, 1);
  await assert.rejects(
    DP.applyPenalty({ employeeId: emp, periodKey: BASE, option: 'OPTION_3', reason: 'again', actor: 'user:hr', approvedBy: 'HR', nowMs: NOW }),
    err => err.code === 'PENALTY_ALREADY_APPLIED',
  );
});

test('an unknown option is refused', async () => {
  const emp = await makeEmployee('emp_po_bad');
  await assert.rejects(DP.penaltyPreview({ employeeId: emp, periodKey: BASE, option: 'OPTION_5', nowMs: NOW }), err => err.code === 'INVALID');
});
