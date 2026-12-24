// domain/deficitPolicyGuard: any closed day that comes out above policy (late + early + extra break)
// is put back to policy by the maintenance tick; fresh rows wait a moment; it is reduce-only and idempotent.

const test = require('node:test');
const assert = require('node:assert');

const { useTestDatabase, prepareDatabase, dropDatabase } = require('./helpers/pg');
useTestDatabase('deficit_policy_guard');
test.before(prepareDatabase);
test.after(dropDatabase);

const { db } = require('../src/db');
const guard = require('../src/domain/deficitPolicyGuard');

const NOW = Date.UTC(2026, 11, 24, 19, 30);

async function seed() {
  await db.prepare(`INSERT INTO employees (id, name, role, active, created_at, updated_at) VALUES ('g1','Gia','x',1,1,1)`).run();
  const sum = (d, late, early, ex, unauth, deficit, derivedAt) => db.prepare(
    `INSERT INTO attendance_daily_summary (employee_id,date_key,is_working_day,late_minutes,early_departure_minutes,excess_break_minutes,unauthorised_missing_minutes,daily_deficit_minutes,derived_at)
     VALUES ('g1',?,1,?,?,?,?,?,?)`).run(d, late, early, ex, unauth, deficit, derivedAt);
  const led = (id, d, type, delta, bal, t) => db.prepare(
    `INSERT INTO attendance_deficit_ledger (id,employee_id,date_key,entry_type,minutes_delta,balance_after,created_at,created_by) VALUES (?,'g1',?,?,?,?,?,'t')`).run(id, d, type, delta, bal, t);
  // old row above policy (5 late + 40 gap time), settled long ago
  await sum('2026-12-20', 5, 0, 0, 40, 45, NOW - 3600e3);
  await led('a1', '2026-12-20', 'DAILY_DEFICIT', 45, 45, 100);
  // a row written one minute ago by "the other instance": must wait
  await sum('2026-12-21', 0, 0, 0, 30, 30, NOW - 60e3);
  await led('a2', '2026-12-21', 'DAILY_DEFICIT', 30, 75, 200);
  // a day already at policy
  await sum('2026-12-19', 10, 0, 0, 0, 10, NOW - 3600e3);
}

const deficitOf = async (d) => Number((await db.prepare(`SELECT daily_deficit_minutes m FROM attendance_daily_summary WHERE employee_id='g1' AND date_key=?`).get(d)).m);
const balance = async () => Number((await db.prepare(`SELECT balance_after b FROM attendance_deficit_ledger WHERE employee_id='g1' ORDER BY created_at DESC, id DESC LIMIT 1`).get()).b);

test('corrects a settled day above policy, leaves a just-written one for the next pass', async () => {
  await seed();
  const r = await guard.enforce(NOW);
  assert.deepEqual(r, { days: 1, minutes: 40 });
  assert.equal(await deficitOf('2026-12-20'), 5, 'back to late 5 + early 0 + break 0');
  assert.equal(await deficitOf('2026-12-21'), 30, 'written a minute ago: not touched yet');
  assert.equal(await deficitOf('2026-12-19'), 10, 'at policy: untouched');
  assert.equal(await balance(), 35, '75 - 40, chained from the latest balance');
  const added = (await db.prepare(`SELECT entry_type, minutes_delta FROM attendance_deficit_ledger WHERE created_by='policy-correction-script'`).all());
  assert.deepEqual(added.map(x => [x.entry_type, Number(x.minutes_delta)]), [['CORRECTION', -40]]);
});

test('picks the fresh row up once it has settled, and is idempotent after that', async () => {
  const later = NOW + guard.SETTLE_MS + 60e3;
  const r = await guard.enforce(later);
  assert.deepEqual(r, { days: 1, minutes: 30 });
  assert.equal(await deficitOf('2026-12-21'), 0);
  assert.equal(await balance(), 5);
  assert.equal(await guard.enforce(later + 60e3), null, 'nothing above policy: no work, no writes');
  const audit = await db.prepare(`SELECT COUNT(*) c FROM audit_log WHERE action='DEFICIT_POLICY_CORRECTION'`).get();
  assert.equal(Number(audit.c), 2);
});
