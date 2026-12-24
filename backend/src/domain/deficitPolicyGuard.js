'use strict';

// Deficit policy guard.
//
// Company policy (2026-12): a day's deficit is late + early leave + extra break,
// nothing else (idle and unauthorised-missing time are recorded, never counted).
//
// Why a guard exists: a second, older copy of the backend (the retired Vercel
// deployment, cron `0 19 * * *`) still shares this database and finalises each
// closed day at midnight with the pre-policy formula, writing the "gap with no
// declared break" minutes back into the deficit and the ledger. Until that copy
// is switched off at its source, this guard puts every such day back to policy
// within a minute or two of it happening.
//
// It reuses the reviewed, reduce-only correction from
// scripts/correct-deficit-to-policy.js: a day only ever goes DOWN to its
// component sum, the ledger gets an appended CORRECTION row (never an edit),
// HR rows are untouched, and the run aborts and rolls back on any surprise.

const { db, audit } = require('../db');
const { getPool } = require('../db/pg/client');
const correction = require('../../scripts/correct-deficit-to-policy');

// Leave a day alone for this long after it was written: whoever is writing it
// may still be inside its own multi-step update.
const SETTLE_MS = 2 * 60 * 1000;

const countAbovePolicy = db.prepare(`
  SELECT COUNT(*) AS c FROM attendance_daily_summary
  WHERE is_working_day = 1
    AND daily_deficit_minutes > late_minutes + early_departure_minutes + excess_break_minutes
    AND derived_at <= ?
`);

/**
 * Brings any day above policy back to policy. Cheap when there is nothing to do
 * (one count query). Returns { days, minutes } corrected, or null if nothing ran.
 */
async function enforce(nowMs = Date.now()) {
  const row = await countAbovePolicy.get(nowMs - SETTLE_MS);
  if (!row || !Number(row.c)) return null;

  const client = await getPool().connect();
  let result;
  try {
    result = await correction.run(client, { apply: true, nowMs, derivedBefore: nowMs - SETTLE_MS });
  } finally {
    client.release();
  }
  const { days, dailyMinutesRemoved } = result.totals;
  if (days > 0) {
    console.log(`[policy-guard] ${days} day(s) were above policy and were corrected (${dailyMinutesRemoved} min removed)`);
    try {
      await audit({
        actor: 'system:policy-guard', action: 'DEFICIT_POLICY_CORRECTION', targetType: 'attendance_daily_summary', targetId: 'batch',
        after: { days, minutesRemoved: dailyMinutesRemoved, employees: result.totals.employees },
        note: 'Deficit = late + early + extra break only; unauthorised missing time is not deficit',
      });
    } catch (_) {}
  }
  return { days, minutes: dailyMinutesRemoved };
}

module.exports = { enforce, SETTLE_MS };
