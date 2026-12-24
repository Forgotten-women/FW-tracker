#!/usr/bin/env node
// One-off data correction: bring stored deficits that are ABOVE company policy
// down to policy. Policy: deficit = late + early leave + extra break; nothing else.
//
// What it changes (and nothing else):
//   * attendance_daily_summary.daily_deficit_minutes, for working days whose stored
//     deficit is HIGHER than late_minutes + early_departure_minutes + excess_break_minutes
//     (the surplus is the "unauthorised missing time" that old code added). The day is
//     set to exactly that component sum.
//   * attendance_deficit_ledger: ONE appended CORRECTION row per affected day (negative
//     delta, never below the day's component sum), with balance_after chained from the
//     employee's latest row. Existing ledger rows are never edited or deleted, so past
//     point-in-time balances (payroll snapshots) are untouched.
//
// What it never touches: days at or below policy, HR_ADJUSTMENT / HR_OPENING_BALANCE /
// SETTLEMENT rows, HR credit logic, the lateness grace setting, any other table.
//
// Safety:
//   * DRY-RUN by default: the whole run is inside BEGIN READ ONLY and rolled back.
//   * --apply needs --backup-file <path> (an existing, non-empty file modified in the last
//     24h: the backup you took) and CONFIRM_TARGET=<db host> in the environment.
//   * One transaction. Reduce-only: aborts (ROLLBACK) if any day or balance would rise,
//     if any HR row / non-target ledger row differs afterwards, or on any other surprise.
//   * Idempotent: it selects only days still above policy, so a second run changes nothing.
//
// Usage (from backend/):
//   DATABASE_URL=... node scripts/correct-deficit-to-policy.js                  # dry-run
//   node scripts/correct-deficit-to-policy.js --env-file ../deploy/backend.env  # dry-run, URL read from file
//   node scripts/correct-deficit-to-policy.js --apply --backup-file /path/backup.json   (CONFIRM_TARGET=<host>)
// Options: --out <file.json> writes the full per-employee/per-day report.

const fs = require('fs');
const crypto = require('crypto');

const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const BACKUP_NOTICE = `
  BACKUP REQUIRED BEFORE --apply
  Take a fresh backup of attendance_daily_summary and attendance_deficit_ledger (a full DB
  dump, or at minimum those two tables as JSON/SQL) immediately before applying, then pass it:
      --backup-file <path-to-that-backup>      (must exist, be non-empty, and be < 24h old)
  This script does not take the backup for you.
`;

function parseArgs(argv) {
  const a = { apply: false, backupFile: null, envFile: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--apply') a.apply = true;
    else if (k === '--backup-file') a.backupFile = argv[++i];
    else if (k === '--env-file') a.envFile = argv[++i];
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error(`Unknown argument: ${k}`);
  }
  return a;
}

function loadUrl(envFile) {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL.trim();
  if (envFile) {
    const line = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).find(l => l.startsWith('DATABASE_URL='));
    if (line) return line.slice('DATABASE_URL='.length).trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('DATABASE_URL is not set (env var or --env-file).');
}

function hostOf(url) { try { return new URL(url).host; } catch { return 'unknown'; } }

function checkBackup(file, nowMs) {
  if (!file) throw new Error('--apply requires --backup-file.\n' + BACKUP_NOTICE);
  let st;
  try { st = fs.statSync(file); } catch { throw new Error(`Backup file not found: ${file}\n${BACKUP_NOTICE}`); }
  if (!st.isFile() || st.size === 0) throw new Error(`Backup file is empty or not a file: ${file}`);
  if (nowMs - st.mtimeMs > BACKUP_MAX_AGE_MS) throw new Error(`Backup file is older than 24h (${new Date(st.mtimeMs).toISOString()}): take a fresh one.`);
  return { file, bytes: st.size, modified: new Date(st.mtimeMs).toISOString() };
}

/**
 * Pure planner. `days`: summary rows above policy; `ledgerByDay`: Map key `emp|day` -> posted minutes
 * (DAILY_DEFICIT + CORRECTION); returns per-day plan with the reductions.
 */
function planDay(row, posted) {
  const comp = Number(row.late_minutes) + Number(row.early_departure_minutes) + Number(row.excess_break_minutes);
  const stored = Number(row.daily_deficit_minutes);
  if (!(stored > comp)) return null;                       // at or below policy: leave exactly as is
  const dailyReduce = stored - comp;
  // The ledger posted the gross day; take the same surplus off, but never below the component sum
  // and never when the ledger holds nothing (e.g. days locked by an HR opening balance).
  const ledgerReduce = posted > comp ? Math.min(dailyReduce, posted - comp) : 0;
  return { stored, comp, dailyReduce, posted, ledgerReduce };
}

async function run(client, { apply, nowMs = Date.now(), derivedBefore = null }) {
  const q = (sql, p) => client.query(sql, p).then(r => r.rows);
  const n = (v) => Number(v) || 0;

  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    // Lock the two tables for the duration of an apply so nothing posts between plan and write.
    // A bounded wait: when a recurring caller (the policy guard) cannot get the lock it aborts
    // and tries again on its next pass instead of queueing behind someone's long write.
    if (apply) await client.query("SET LOCAL lock_timeout = '5s'");
    if (apply) await client.query('LOCK TABLE attendance_daily_summary, attendance_deficit_ledger IN SHARE ROW EXCLUSIVE MODE');

    const emps = new Map((await q('SELECT id, name FROM employees')).map(e => [e.id, e.name]));

    const before = {
      ledgerRows: n((await q('SELECT COUNT(*) c FROM attendance_deficit_ledger'))[0].c),
      hrChecksum: (await q(`SELECT md5(COALESCE(string_agg(id || ':' || minutes_delta || ':' || balance_after || ':' || date_key || ':' || created_at, ',' ORDER BY id), '')) h, COUNT(*) c
                            FROM attendance_deficit_ledger WHERE entry_type NOT IN ('DAILY_DEFICIT','CORRECTION')`))[0],
      summaryTotal: n((await q('SELECT COALESCE(SUM(daily_deficit_minutes),0) s FROM attendance_daily_summary'))[0].s),
    };
    const perEmpBefore = new Map((await q(`SELECT employee_id, COALESCE(SUM(daily_deficit_minutes),0) s FROM attendance_daily_summary GROUP BY 1`)).map(r => [r.employee_id, n(r.s)]));

    // The latest balance per employee, exactly as balanceFor() reads it.
    const latest = new Map((await q(`SELECT DISTINCT ON (employee_id) employee_id, balance_after, created_at, id
                                      FROM attendance_deficit_ledger ORDER BY employee_id, created_at DESC, id DESC`))
      .map(r => [r.employee_id, { balance: Math.max(0, n(r.balance_after)), createdAt: n(r.created_at) }]));
    const balanceBefore = new Map([...latest].map(([k, v]) => [k, v.balance]));

    const posted = new Map((await q(`SELECT employee_id, date_key, COALESCE(SUM(minutes_delta),0) m
                                      FROM attendance_deficit_ledger WHERE entry_type IN ('DAILY_DEFICIT','CORRECTION') GROUP BY 1,2`))
      .map(r => [`${r.employee_id}|${r.date_key}`, n(r.m)]));

    const hasCandidates = await q(`
      SELECT employee_id, date_key, daily_deficit_minutes, late_minutes, early_departure_minutes, excess_break_minutes,
             unauthorised_missing_minutes, approved_adjustment_minutes, derived_at
      FROM attendance_daily_summary
      WHERE is_working_day = 1
        AND daily_deficit_minutes > late_minutes + early_departure_minutes + excess_break_minutes
        AND ($1::bigint IS NULL OR derived_at <= $1::bigint)
      ORDER BY employee_id, date_key`, [derivedBefore]);

    const hrCreditDays = new Set((await q(`SELECT employee_id, date_key FROM attendance_deficit_ledger WHERE entry_type = 'HR_ADJUSTMENT'`))
      .map(r => `${r.employee_id}|${r.date_key}`));

    const plans = [];
    for (const row of hasCandidates) {
      const p = planDay(row, posted.get(`${row.employee_id}|${row.date_key}`) || 0);
      if (p) plans.push({ employeeId: row.employee_id, dateKey: row.date_key, unauth: n(row.unauthorised_missing_minutes),
        hrCreditOnDay: hrCreditDays.has(`${row.employee_id}|${row.date_key}`), derivedAt: n(row.derived_at), ...p });
    }

    // Apply (or simulate in the READ ONLY tx's memory) day by day, employee chain in date order.
    const byEmp = new Map();
    for (const p of plans) { if (!byEmp.has(p.employeeId)) byEmp.set(p.employeeId, []); byEmp.get(p.employeeId).push(p); }

    const newLedger = [];
    let seq = 0;
    for (const [emp, list] of byEmp) {
      let bal = latest.has(emp) ? latest.get(emp).balance : 0;
      const baseTs = Math.max(nowMs, latest.has(emp) ? latest.get(emp).createdAt + 1 : 0);
      for (const p of list) {
        p.dailyAfter = p.comp;
        if (p.ledgerReduce > 0) {
          const after = Math.max(0, bal - p.ledgerReduce);
          p.ledgerDelta = -p.ledgerReduce;
          p.balanceBeforeRow = bal; p.balanceAfterRow = after;
          newLedger.push({
            id: 'def_' + crypto.randomBytes(8).toString('hex'), employee_id: emp, date_key: p.dateKey, entry_type: 'CORRECTION',
            minutes_delta: -p.ledgerReduce, balance_after: after,
            whole_days_after: Math.floor(after / 480), carry_forward_after: after % 480,
            description: `Policy correction ${p.dateKey}: ${p.posted} -> ${p.posted - p.ledgerReduce} min (unauthorised missing time is not deficit)`,
            created_at: baseTs + (seq++), created_by: 'policy-correction-script',
          });
          bal = after;
        } else { p.ledgerDelta = 0; }
      }
      latest.set(emp, { balance: bal, createdAt: baseTs + seq });
    }

    // ---- Reduce-only guards (run in dry-run too, on the plan) ----
    for (const p of plans) {
      if (!(p.dailyAfter <= p.stored)) throw new Error(`ABORT: day would not go down ${p.employeeId} ${p.dateKey}`);
      if (p.dailyAfter < p.comp) throw new Error(`ABORT: day would go below policy ${p.employeeId} ${p.dateKey}`);
      if (p.ledgerDelta > 0) throw new Error(`ABORT: ledger delta positive ${p.employeeId} ${p.dateKey}`);
    }
    for (const [emp, v] of latest) {
      if (!(v.balance <= (balanceBefore.get(emp) ?? 0))) throw new Error(`ABORT: balance would rise for ${emp}`);
    }
    for (const r of newLedger) if (r.minutes_delta >= 0 || r.entry_type !== 'CORRECTION') throw new Error('ABORT: bad ledger row');

    if (apply) {
      for (const p of plans) {
        const r = await client.query(
          `UPDATE attendance_daily_summary SET daily_deficit_minutes = $3
           WHERE employee_id = $1 AND date_key = $2 AND daily_deficit_minutes = $4
             AND daily_deficit_minutes > late_minutes + early_departure_minutes + excess_break_minutes`,
          [p.employeeId, p.dateKey, p.comp, p.stored]);
        if (r.rowCount !== 1) throw new Error(`ABORT: row changed under us ${p.employeeId} ${p.dateKey}`);
      }
      for (const r of newLedger) {
        await client.query(
          `INSERT INTO attendance_deficit_ledger (id, employee_id, date_key, entry_type, minutes_delta, balance_after, whole_days_after, carry_forward_after, description, created_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [r.id, r.employee_id, r.date_key, r.entry_type, r.minutes_delta, r.balance_after, r.whole_days_after, r.carry_forward_after, r.description, r.created_at, r.created_by]);
      }
    }

    // ---- Verification (reads back inside the same transaction) ----
    const after = {
      ledgerRows: n((await q('SELECT COUNT(*) c FROM attendance_deficit_ledger'))[0].c),
      hrChecksum: (await q(`SELECT md5(COALESCE(string_agg(id || ':' || minutes_delta || ':' || balance_after || ':' || date_key || ':' || created_at, ',' ORDER BY id), '')) h, COUNT(*) c
                            FROM attendance_deficit_ledger WHERE entry_type NOT IN ('DAILY_DEFICIT','CORRECTION')`))[0],
      summaryTotal: n((await q('SELECT COALESCE(SUM(daily_deficit_minutes),0) s FROM attendance_daily_summary'))[0].s),
    };
    const perEmpAfter = new Map((await q(`SELECT employee_id, COALESCE(SUM(daily_deficit_minutes),0) s FROM attendance_daily_summary GROUP BY 1`)).map(r => [r.employee_id, n(r.s)]));
    const balanceAfterDb = new Map((await q(`SELECT DISTINCT ON (employee_id) employee_id, balance_after FROM attendance_deficit_ledger ORDER BY employee_id, created_at DESC, id DESC`))
      .map(r => [r.employee_id, Math.max(0, n(r.balance_after))]));

    const checks = {
      hrAndOtherNonDailyRowsUnchanged: before.hrChecksum.h === after.hrChecksum.h && before.hrChecksum.c === after.hrChecksum.c,
      hrAdjustmentRows: n(before.hrChecksum.c),
      noEmployeeDailyTotalIncreased: [...perEmpAfter].every(([e, v]) => v <= (perEmpBefore.get(e) ?? 0)),
      noEmployeeBalanceIncreased: [...balanceAfterDb].every(([e, v]) => v <= (balanceBefore.get(e) ?? 0)),
      ledgerRowsAdded: after.ledgerRows - before.ledgerRows,
      onlyCorrectionRowsAdded: true,
    };
    if (apply) {
      if (!checks.hrAndOtherNonDailyRowsUnchanged) throw new Error('ABORT: HR / non-daily ledger rows differ after the write');
      if (!checks.noEmployeeDailyTotalIncreased) throw new Error('ABORT: an employee daily total rose');
      if (!checks.noEmployeeBalanceIncreased) throw new Error('ABORT: an employee balance rose');
      if (checks.ledgerRowsAdded !== newLedger.length) throw new Error('ABORT: unexpected ledger row count');
      // Chain consistency of every appended row, as stored.
      for (const [emp] of byEmp) {
        const rows = await q(`SELECT minutes_delta, balance_after, created_by FROM attendance_deficit_ledger WHERE employee_id = $1 ORDER BY created_at, id`, [emp]);
        let prev = null;
        for (const r of rows) {
          if (r.created_by === 'policy-correction-script' && prev !== null && n(r.balance_after) !== Math.max(0, prev + n(r.minutes_delta))) throw new Error(`ABORT: chain broken for ${emp}`);
          prev = n(r.balance_after);
        }
      }
    } else {
      // Dry-run: nothing was written, so "after" equals "before" in the DB; the plan carries the projection.
      checks.noEmployeeDailyTotalIncreased = plans.every(p => p.dailyAfter <= p.stored);
      checks.noEmployeeBalanceIncreased = [...latest].every(([e, v]) => v.balance <= (balanceBefore.get(e) ?? 0));
      checks.ledgerRowsAdded = newLedger.length;
      checks.hrAndOtherNonDailyRowsUnchanged = true; // none of the planned writes touch non-DAILY/CORRECTION rows (asserted above)
    }

    // ---- Report ----
    const settle = new Map();
    for (const t of ['attendance_deficit_settlements', 'attendance_deficit_penalties']) {
      for (const r of await q(`SELECT employee_id, COUNT(*) c FROM ${t} GROUP BY 1`)) settle.set(r.employee_id, (settle.get(r.employee_id) || 0) + n(r.c));
    }
    const employees = [];
    for (const [emp, list] of byEmp) {
      employees.push({
        employeeId: emp, name: emps.get(emp) || emp,
        daysAffected: list.length,
        dailyMinutesRemoved: list.reduce((s, p) => s + p.dailyReduce, 0),
        ledgerMinutesRemoved: list.reduce((s, p) => s - p.ledgerDelta, 0),
        dailyTotalBefore: perEmpBefore.get(emp) ?? 0,
        dailyTotalAfter: (perEmpBefore.get(emp) ?? 0) - list.reduce((s, p) => s + p.dailyReduce, 0),
        balanceBefore: balanceBefore.get(emp) ?? 0,
        balanceAfter: latest.get(emp).balance,
        daysWithHrCredit: list.filter(p => p.hrCreditOnDay).length,
        settlementOrPenaltyRecords: settle.get(emp) || 0,
      });
    }
    employees.sort((a, b) => b.dailyMinutesRemoved - a.dailyMinutesRemoved);
    const totals = {
      employees: employees.length, days: plans.length,
      dailyMinutesRemoved: plans.reduce((s, p) => s + p.dailyReduce, 0),
      ledgerMinutesRemoved: plans.reduce((s, p) => s - p.ledgerDelta, 0),
      daysWithNoLedgerReduction: plans.filter(p => p.ledgerReduce === 0).length,
      summaryTotalBefore: before.summaryTotal,
      summaryTotalAfter: before.summaryTotal - plans.reduce((s, p) => s + p.dailyReduce, 0),
      balanceTotalBefore: [...balanceBefore.values()].reduce((s, v) => s + v, 0),
      balanceTotalAfter: [...latest].reduce((s, [, v]) => s + v.balance, 0) + [...balanceBefore].filter(([e]) => !latest.has(e)).reduce((s, [, v]) => s + v, 0),
    };

    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { mode: apply ? 'APPLIED' : 'DRY-RUN', totals, checks, employees, days: plans };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(0, 36).join('\n')); return; }
  const url = loadUrl(args.envFile);
  const host = hostOf(url);
  if (args.apply) {
    const b = checkBackup(args.backupFile, Date.now());
    if (process.env.CONFIRM_TARGET !== host) throw new Error(`--apply writes to ${host}. Re-run with CONFIRM_TARGET=${host}.`);
    console.log(`Backup accepted: ${b.file} (${b.bytes} bytes, modified ${b.modified})`);
  } else {
    console.log(`DRY-RUN against ${host} (read-only transaction, nothing is written).`);
    console.log(BACKUP_NOTICE);
  }
  const { Client } = require('pg');
  const local = /(localhost|127\.0\.0\.1)/.test(url);
  const client = new Client({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false } });
  await client.connect();
  let result;
  try { result = await run(client, { apply: args.apply }); } finally { await client.end(); }
  if (args.out) fs.writeFileSync(args.out, JSON.stringify(result, null, 2));
  const { totals, checks, employees } = result;
  console.log(`\n${result.mode}: ${totals.days} days / ${totals.employees} employees`);
  console.log(JSON.stringify(totals));
  console.log(JSON.stringify(checks));
  console.table(employees.map(e => ({ name: e.name, days: e.daysAffected, dailyRemoved: e.dailyMinutesRemoved, ledgerRemoved: e.ledgerMinutesRemoved,
    dailyBefore: e.dailyTotalBefore, dailyAfter: e.dailyTotalAfter, balBefore: e.balanceBefore, balAfter: e.balanceAfter, hrDays: e.daysWithHrCredit, settl: e.settlementOrPenaltyRecords })));
}

module.exports = { run, planDay, parseArgs, checkBackup };

if (require.main === module) {
  main().catch(e => { console.error('\n' + String(e.message).replace(/postgres(ql)?:\/\/\S+/g, '<db-url>')); process.exit(1); });
}
