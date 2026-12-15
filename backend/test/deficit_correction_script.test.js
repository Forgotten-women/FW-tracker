// scripts/correct-deficit-to-policy.js: dry-run writes nothing, apply is reduce-only,
// leaves HR rows and below-policy days alone, keeps the balance chain consistent, is idempotent.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { useTestDatabase, prepareDatabase, dropDatabase } = require('./helpers/pg');
useTestDatabase('deficit_correction_script');
test.before(prepareDatabase);
test.after(dropDatabase);

const { Client } = require('pg');
const S = require('../scripts/correct-deficit-to-policy');

let client;
test.before(async () => {
  await prepareDatabase();
  client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  await client.query(`SET search_path TO ${process.env.PG_SCHEMA}`);
  await client.query(`INSERT INTO employees (id, name, role, active, created_at, updated_at) VALUES ('e1','Ann','x',1,1,1),('e2','Bo','x',1,1,1)`);
  const sum = (e, d, late, early, ex, unauth, deficit) => client.query(
    `INSERT INTO attendance_daily_summary (employee_id,date_key,is_working_day,late_minutes,early_departure_minutes,excess_break_minutes,unauthorised_missing_minutes,daily_deficit_minutes,derived_at)
     VALUES ($1,$2,1,$3,$4,$5,$6,$7,1)`, [e, d, late, early, ex, unauth, deficit]);
  const led = (id, e, d, type, delta, bal, t) => client.query(
    `INSERT INTO attendance_deficit_ledger (id,employee_id,date_key,entry_type,minutes_delta,balance_after,created_at,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'t')`,
    [id, e, d, type, delta, bal, t]);
  // e1: day A above policy (10 late + 50 unauth = 60), day B below policy (stored 0, components 20, e.g. HR credit), day C above (0+0+0 +30 unauth)
  await sum('e1', '2026-10-01', 10, 0, 0, 50, 60);
  await sum('e1', '2026-10-02', 20, 0, 0, 0, 0);
  await sum('e1', '2026-10-03', 0, 0, 0, 30, 30);
  await led('l1', 'e1', '2026-10-01', 'DAILY_DEFICIT', 60, 60, 100);
  await led('l2', 'e1', '2026-10-02', 'DAILY_DEFICIT', 20, 80, 200);
  await led('l3', 'e1', '2026-10-02', 'HR_ADJUSTMENT', -20, 60, 300);
  await led('l4', 'e1', '2026-10-03', 'DAILY_DEFICIT', 30, 90, 400);
  // e2: already at policy
  await sum('e2', '2026-10-01', 5, 5, 5, 0, 15);
  await led('m1', 'e2', '2026-10-01', 'DAILY_DEFICIT', 15, 15, 100);
});
test.after(async () => { if (client) await client.end(); });

const snapshot = async () => ({
  s: (await client.query('SELECT employee_id,date_key,daily_deficit_minutes FROM attendance_daily_summary ORDER BY 1,2')).rows,
  l: (await client.query('SELECT id,entry_type,minutes_delta,balance_after FROM attendance_deficit_ledger ORDER BY id')).rows,
});

test('dry-run reports the reductions and writes nothing', async () => {
  const before = await snapshot();
  const r = await S.run(client, { apply: false });
  assert.deepEqual(await snapshot(), before);
  assert.equal(r.mode, 'DRY-RUN');
  assert.equal(r.totals.days, 2);
  assert.equal(r.totals.dailyMinutesRemoved, 80);
  assert.equal(r.employees.length, 1);
  assert.equal(r.employees[0].balanceBefore, 90);
  assert.equal(r.employees[0].balanceAfter, 10, '90 - 50 - 30, chained');
  assert.equal(r.checks.noEmployeeBalanceIncreased, true);
});

test('apply is reduce-only, appends CORRECTION rows, leaves HR/below-policy rows alone, and is idempotent', async () => {
  const before = await snapshot();
  const r = await S.run(client, { apply: true });
  const after = await snapshot();
  assert.equal(r.checks.hrAndOtherNonDailyRowsUnchanged, true);
  assert.equal(r.checks.ledgerRowsAdded, 2);

  const d = Object.fromEntries(after.s.map(x => [`${x.employee_id}|${x.date_key}`, Number(x.daily_deficit_minutes)]));
  assert.equal(d['e1|2026-10-01'], 10);
  assert.equal(d['e1|2026-10-02'], 0, 'below policy: untouched');
  assert.equal(d['e1|2026-10-03'], 0);
  assert.equal(d['e2|2026-10-01'], 15, 'at policy: untouched');
  for (let i = 0; i < before.s.length; i++) assert.ok(Number(after.s[i].daily_deficit_minutes) <= Number(before.s[i].daily_deficit_minutes));

  // existing rows byte-identical; two new CORRECTION rows chained 90 -> 40 -> 10
  for (const row of before.l) assert.deepEqual(after.l.find(x => x.id === row.id), row);
  const added = (await client.query(`SELECT entry_type, minutes_delta, balance_after FROM attendance_deficit_ledger WHERE created_by='policy-correction-script' ORDER BY created_at`)).rows;
  assert.deepEqual(added.map(x => [x.entry_type, Number(x.minutes_delta), Number(x.balance_after)]), [['CORRECTION', -50, 40], ['CORRECTION', -30, 10]]);

  const again = await S.run(client, { apply: true });
  assert.equal(again.totals.days, 0, 'second run finds nothing');
  assert.deepEqual(await snapshot(), after);
});

test('apply is refused without a fresh backup file', () => {
  assert.throws(() => S.checkBackup(null, Date.now()), /--backup-file/);
  assert.throws(() => S.checkBackup('/nonexistent/x.json', Date.now()), /not found/);
  const f = path.join(os.tmpdir(), 'fresh_backup_test.json');
  fs.writeFileSync(f, '{}');
  assert.ok(S.checkBackup(f, Date.now()).bytes > 0);
  assert.throws(() => S.checkBackup(f, Date.now() + 25 * 3600 * 1000), /older than 24h/);
  fs.unlinkSync(f);
});

test('planDay never plans a day at or below policy, nor a ledger cut below policy', () => {
  assert.equal(S.planDay({ late_minutes: 5, early_departure_minutes: 0, excess_break_minutes: 0, daily_deficit_minutes: 5 }, 5), null);
  const p = S.planDay({ late_minutes: 10, early_departure_minutes: 0, excess_break_minutes: 0, daily_deficit_minutes: 60 }, 12);
  assert.equal(p.ledgerReduce, 2, 'ledger only held 12: cut to 10 (policy), not below');
});
