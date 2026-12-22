// Verification tests for:
// 1. Domain-level website & network telemetry ingest (/api/desktop/heartbeat -> /api/admin/app-usage & app-backlog)
// 2. Smart offline post-shift auto-clock-out (standard & flexible shifts) suppressing 7:05 PM reminders
// 3. Durable notification deduplication + single-email-per-reminder guarantee

const test = require('node:test');
const assert = require('node:assert/strict');

const { useTestDatabase, prepareDatabase, dropDatabase } = require('./helpers/pg');
useTestDatabase('domain_and_offline_clockout');

const { app } = require('../src/server');
const { db } = require('../src/db');
const jobs = require('../src/jobs');
const N = require('../src/domain/notifications');
const T = require('../src/util/time');

const ADMIN = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
const DATE = '2026-09-23'; // Wednesday in Asia/Karachi (11:00 - 19:00 default shift)
const at = (hhmm) => T.wallClockToEpoch(DATE, hhmm);
let clock = at('11:00');
const realNow = T.now;

let server;
let base;

test.before(async () => {
  T.now = () => clock;
  await prepareDatabase();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  T.now = realNow;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await dropDatabase();
});

async function json(method, url, { headers = {}, body } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function enrolEmployee(name, { flexibleHours = false, flexibleTargetMinutes = 480, workEmail = null, personalEmail = null } = {}) {
  const emp = await json('POST', '/api/admin/employees', {
    headers: ADMIN,
    body: { name, role: 'Engineer' },
  });
  const employeeId = emp.body.employee.id;

  await db.prepare(`
    UPDATE employees
    SET flexible_hours = ?, flexible_target_minutes = ?, work_email = ?
    WHERE id = ?
  `).run(flexibleHours ? 1 : 0, flexibleHours ? flexibleTargetMinutes : null, workEmail, employeeId);

  if (personalEmail) {
    await db.prepare(`
      INSERT INTO employee_personal (employee_id, personal_email, updated_at, updated_by)
      VALUES (?, ?, ?, 'test')
      ON CONFLICT (employee_id) DO UPDATE SET personal_email = EXCLUDED.personal_email
    `).run(employeeId, personalEmail, clock);
  }

  const code = await json('POST', `/api/admin/employees/${employeeId}/enrollment-code`, { headers: ADMIN });
  const laptop = await json('POST', '/api/enroll', {
    body: { code: code.body.code, platform: 'windows', model: 'ThinkPad X1' },
  });
  const code2 = await json('POST', `/api/admin/employees/${employeeId}/enrollment-code`, { headers: ADMIN });
  const phone = await json('POST', '/api/enroll', {
    body: { code: code2.body.code, platform: 'android', model: 'Pixel 9' },
  });

  return {
    employeeId,
    laptop: { Authorization: `Bearer ${laptop.body.token}` },
    phone: { Authorization: `Bearer ${phone.body.token}` },
  };
}

test('ingests structured domainBreakdown + GetIfTable2 netStats and strips URL paths/queries', async () => {
  clock = at('11:05');
  const p = await enrolEmployee('Domain Tracker Dev');

  const hb = await json('POST', '/api/desktop/heartbeat', {
    headers: p.laptop,
    body: {
      eventId: 'evt_dom_1',
      activeSeconds: 60,
      idleSeconds: 0,
      lockState: 'UNLOCKED',
      lockDurationSeconds: 0,
      localIp: '192.168.18.75',
      currentApp: 'github.com (Chrome)',
      appBreakdown: {
        'github.com (Chrome)': 40,
        'docs.google.com (Edge)': 20,
      },
      domainBreakdown: [
        {
          domain: 'https://www.github.com/Forgotten-women/FW-tracker/pull/42?token=secret#files',
          appName: 'Chrome',
          source: 'EXTENSION',
          seconds: 40,
          bytesRx: 128000,
          bytesTx: 32000,
          connectionsCount: 4,
        },
        {
          domain: 'docs.google.com',
          appName: 'Edge',
          source: 'ETW_NET',
          seconds: 20,
          bytesRx: 64000,
          bytesTx: 16000,
          connectionsCount: 2,
        },
      ],
      netStats: {
        rxBytes: 192000,
        txBytes: 48000,
        activeConnections: 12,
      },
    },
  });
  assert.equal(hb.status, 200);

  const usage = await json('GET', `/api/admin/app-usage?date=${DATE}`, { headers: ADMIN });
  assert.equal(usage.status, 200);
  const empDomains = (usage.body.domainUsage || []).filter((d) => d.employeeId === p.employeeId);
  assert.equal(empDomains.length, 2);

  const gh = empDomains.find((d) => d.domain === 'github.com');
  assert.ok(gh, 'github.com must be sanitized to bare hostname with no path or secret query params');
  assert.equal(gh.browser, 'Chrome');
  assert.equal(gh.source, 'EXTENSION');
  assert.equal(gh.activeSeconds, 40);
  assert.equal(gh.bytesRx, 128000);
  assert.equal(gh.bytesTx, 32000);

  const backlog = await json('GET', `/api/admin/employees/${p.employeeId}/app-backlog?startDate=${DATE}&endDate=${DATE}`, {
    headers: ADMIN,
  });
  assert.equal(backlog.status, 200);
  assert.equal(backlog.body.topDomains.length, 2);
  assert.equal(backlog.body.topDomains[0].domain, 'github.com');
});

test('standard shift employee who goes offline before/at shift end is auto-clocked out immediately and receives NO 7:05 PM reminder', async () => {
  clock = at('11:02');
  const p = await enrolEmployee('Left Office At 18:55', {
    workEmail: 'leftoffice@forgottenwomen.org',
    personalEmail: 'leftoffice.personal@gmail.com',
  });

  // Work in office until 18:55, then close laptop and leave
  await json('POST', '/api/desktop/heartbeat', {
    headers: p.laptop,
    body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.77' },
  });
  clock = at('18:55');
  await json('POST', '/api/desktop/heartbeat', {
    headers: p.laptop,
    body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.77' },
  });

  // At 19:00 (shift end), employee has been offline for 5 mins -> autoClockOut closes immediately!
  clock = at('19:00');
  await jobs.autoClockOut(clock);

  const outs = await db.prepare(
    "SELECT source, occurred_at, created_by FROM attendance_events WHERE employee_id = ? AND date_key = ? AND event_type = 'CLOCK_OUT' AND voided_at IS NULL"
  ).all(p.employeeId, DATE);
  assert.equal(outs.length, 1, 'offline employee should be auto-clocked out at shift end without waiting until 20:00');
  assert.equal(outs[0].created_by, 'system:offline-shift-end');

  // At 19:05, reminder sweep runs -> must NOT create any Clock-Out Reminder notification!
  clock = at('19:05');
  await jobs.sendAttendanceReminders(clock);

  const reminders = await db.prepare(
    "SELECT * FROM notifications WHERE employee_id = ? AND title LIKE '%Clock-Out%'"
  ).all(p.employeeId);
  assert.equal(reminders.length, 0, 'offline auto-clocked-out employee must receive zero clock-out reminders');
});

test('everyone still online is auto-clocked out 5 minutes after shift end at the shift end time, with no clock-out reminder', async () => {
  clock = at('11:02');
  const p = await enrolEmployee('Still Online At Shift End', {
    workEmail: 'stillonline@forgottenwomen.org',
  });
  for (const t of ['11:02', '18:58', '19:02']) {
    clock = at(t);
    await json('POST', '/api/desktop/heartbeat', {
      headers: p.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.79' },
    });
  }
  const clockOuts = () => db.prepare(
    "SELECT occurred_at, created_by FROM attendance_events WHERE employee_id = ? AND date_key = ? AND event_type = 'CLOCK_OUT' AND voided_at IS NULL"
  ).all(p.employeeId, DATE);

  // 4 minutes after shift end and still online: not closed yet.
  clock = at('19:04');
  await jobs.autoClockOut(clock);
  assert.equal((await clockOuts()).length, 0, 'online employee is not closed before the 5-minute mark');

  // 5 minutes after shift end: closed, recorded at the shift end time.
  clock = at('19:05');
  await jobs.autoClockOut(clock);
  const outs = await clockOuts();
  assert.equal(outs.length, 1, 'closed 5 minutes after the shift ended');
  assert.equal(Number(outs[0].occurred_at), at('19:00'), 'clock-out is recorded at the shift end time');

  await jobs.sendAttendanceReminders(clock);
  const reminders = await db.prepare(
    "SELECT * FROM notifications WHERE employee_id = ? AND title LIKE '%Clock-Out%'"
  ).all(p.employeeId);
  assert.equal(reminders.length, 0, 'no clock-out reminder is ever sent');
});

test('flexible-hours employee is auto-clocked out 5 minutes after shift end like everyone else, gets no reminder, and the close is final', async () => {
  clock = at('14:00');
  const flex = await enrolEmployee('Flexible Evening Worker', {
    flexibleHours: true,
    flexibleTargetMinutes: 480,
  });

  // Worked 14:00 -> 19:04 (only ~5 hours so far, less than 480m target)
  for (const t of ['14:00', '16:00', '18:55', '19:04']) {
    clock = at(t);
    const r = await json('POST', '/api/desktop/heartbeat', {
      headers: flex.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.88' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.outsideWorkingHours, false, `flexible heartbeat at ${t} must be accepted inside working hours`);
  }

  // At 19:05 (5 minutes after shift end) everyone is closed, flexible hours included, and nobody gets a reminder.
  clock = at('19:05');
  await jobs.autoClockOut(clock);
  await jobs.sendAttendanceReminders(clock);

  const reminders = await db.prepare(
    "SELECT * FROM notifications WHERE employee_id = ? AND title LIKE '%Clock-Out%'"
  ).all(flex.employeeId);
  assert.equal(reminders.length, 0, 'no clock-out reminder is ever sent');

  const activeOut = await db.prepare(
    "SELECT id, created_by FROM attendance_events WHERE employee_id = ? AND date_key = ? AND event_type = 'CLOCK_OUT' AND voided_at IS NULL"
  ).all(flex.employeeId, DATE);
  assert.equal(activeOut.length, 1, 'flexible employee is closed 5 minutes after shift end');
  assert.equal(activeOut[0].created_by, 'system:auto-clock-out');

  // The 5-minute close is final: opening the laptop later that evening does not reopen the day.
  clock = at('20:30');
  const eveningHb = await json('POST', '/api/desktop/heartbeat', {
    headers: flex.laptop,
    body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.88' },
  });
  assert.equal(eveningHb.status, 200);
  assert.notEqual(eveningHb.body.workstationStatus, 'ACTIVE', 'a day closed by the 5-minute auto clock-out stays closed');
});

test('durable dedupeKey prevents duplicate Clock-Out reminder notifications and duplicate emails across concurrent calls', async (t) => {
  clock = at('11:05');
  const p = await enrolEmployee('Still In Office At 19:05', {
    workEmail: 'stillhere@forgottenwomen.org',
    personalEmail: 'stillhere.personal@gmail.com',
  });

  // Enable OAuth email notifications to capture sent emails
  for (const [k, v] of [
    ['email_notifications_enabled', '1'],
    ['email_delivery_method', 'oauth'],
    ['email_oauth_refresh_token', 'fake-refresh'],
    ['email_oauth_access_token', 'fake-access'],
    ['email_oauth_token_expiry', String(Date.now() + 3600_000)],
    ['email_oauth_account_email', 'hr@forgottenwomen.org'],
  ]) {
    await db.prepare(`
      INSERT INTO org_settings (key, value, updated_at, updated_by)
      VALUES (?, ?, ?, 'test')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `).run(k, v, clock);
  }

  const origFetch = global.fetch;
  const graphCalls = [];
  t.after(() => { global.fetch = origFetch; });
  global.fetch = async (url, opts) => {
    if (String(url) === 'https://graph.microsoft.com/v1.0/me/sendMail') {
      graphCalls.push(JSON.parse(opts.body));
      return { status: 202, ok: true, text: async () => '' };
    }
    return origFetch(url, opts);
  };

  // Concurrent notify calls with the same dedupeKey (simulating two backend instances firing 19s apart)
  const dedupeKey = `checkout-reminder:${p.employeeId}:${DATE}`;
  const [n1, n2, n3] = await Promise.all([
    N.notify({
      employeeId: p.employeeId,
      category: 'ATTENDANCE',
      title: '🔔 Clock-Out Reminder',
      body: 'Please clock out.',
      dedupeKey,
      nowMs: at('19:05'),
    }),
    N.notify({
      employeeId: p.employeeId,
      category: 'ATTENDANCE',
      title: '🔔 Clock-Out Reminder',
      body: 'Please clock out.',
      dedupeKey,
      nowMs: at('19:05') + 19000,
    }),
    N.notify({
      employeeId: p.employeeId,
      category: 'ATTENDANCE',
      title: '🔔 Clock-Out Reminder',
      body: 'Please clock out.',
      dedupeKey,
      nowMs: at('19:05') + 38000,
    }),
  ]);

  // Allow background email promise to settle
  await new Promise((r) => setTimeout(r, 100));

  const createdCount = [n1, n2, n3].filter((x) => !x.duplicate).length;
  assert.equal(createdCount, 1, 'exactly one notification should win the Postgres unique dedupe_key');

  const rows = await db.prepare(
    'SELECT * FROM notifications WHERE employee_id = ? AND dedupe_key = ?'
  ).all(p.employeeId, dedupeKey);
  assert.equal(rows.length, 1, 'only 1 row in notifications table');
  assert.equal(graphCalls.length, 1, 'only 1 email dispatched (never twice)');
  assert.deepEqual(
    graphCalls[0].message.toRecipients.map((r) => r.emailAddress.address),
    ['stillhere@forgottenwomen.org'],
    'ATTENDANCE reminders send solely to primary work_email when present',
  );
});

test('HR can inspect, reduce (55m -> 30m), and clear (0m) break time for today or any past date, removing excess-break deficit and syncing workstation break_seconds', async () => {
  const PAST_DATE = '2026-09-22'; // Tuesday (yesterday relative to DATE)
  const pastAt = (hhmm) => T.wallClockToEpoch(PAST_DATE, hhmm);

  // 1. Simulate a past day with a 55-minute break (25m excess break deficit)
  clock = pastAt('11:00');
  const p = await enrolEmployee('Overran Break Employee');
  for (let t = pastAt('11:00'); t <= pastAt('13:00'); t += 5 * 60000) {
    clock = t;
    await json('POST', '/api/desktop/heartbeat', {
      headers: p.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.90' },
    });
  }

  // Start break at 13:00 and end at 13:55 (55m taken, 30m permitted -> 25m excess)
  clock = pastAt('13:00');
  const startRes = await json('POST', '/api/attendance/break/start', { headers: p.phone });
  assert.equal(startRes.status, 201);

  clock = pastAt('13:55');
  const endRes = await json('POST', '/api/attendance/break/end', { headers: p.phone });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.body.actualMinutes, 55);
  assert.equal(endRes.body.excessMinutes, 25);

  for (let t = pastAt('14:00'); t <= pastAt('19:00'); t += 10 * 60000) {
    clock = t;
    await json('POST', '/api/desktop/heartbeat', {
      headers: p.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.90' },
    });
  }

  // Roll over past day into settled ledger
  clock = at('12:00');
  await require('../src/domain/attendance').recomputeDay(p.employeeId, PAST_DATE, clock);

  const inspectBefore = await json('GET', `/api/shifts/breaks/${p.employeeId}/${PAST_DATE}`, { headers: ADMIN });
  assert.equal(inspectBefore.status, 200);
  assert.equal(inspectBefore.body.totalActualMinutes, 55);
  assert.equal(inspectBefore.body.totalExcessMinutes, 25);

  const wsBeforeReduce = await db.prepare(
    'SELECT active_seconds, break_seconds FROM workstation_sessions WHERE employee_id = ? AND session_date = ?'
  ).get(p.employeeId, PAST_DATE);

  // 2. HR reduces the historical break on 2026-09-22 from 55m down to 30m (crediting the 25m tail back as worked)
  const reduceRes = await json('POST', '/api/shifts/manual-break', {
    headers: ADMIN,
    body: {
      employeeId: p.employeeId,
      dateKey: PAST_DATE,
      breakMinutes: 30,
      action: 'SET',
      creditReducedAsWorked: true,
      reason: 'Forgot to press Resume Work after 30m lunch break',
    },
  });
  assert.equal(reduceRes.status, 200, JSON.stringify(reduceRes.body));
  assert.equal(reduceRes.body.previousBreakMinutes, 55);
  assert.equal(reduceRes.body.breakRecord.actualMinutes, 30);
  assert.equal(reduceRes.body.breakRecord.excessMinutes, 0);

  const summaryAfterReduce = await db.prepare(
    'SELECT break_minutes, excess_break_minutes, daily_deficit_minutes, worked_minutes FROM attendance_daily_summary WHERE employee_id = ? AND date_key = ?'
  ).get(p.employeeId, PAST_DATE);
  assert.equal(Number(summaryAfterReduce.break_minutes), 30, 'past day break_minutes reduced from 55 to 30');
  assert.equal(Number(summaryAfterReduce.excess_break_minutes), 0, '25m excess break deficit completely removed');
  assert.equal(Number(summaryAfterReduce.daily_deficit_minutes), 0, 'settled daily deficit reduced to 0');

  const wsAfterReduce = await db.prepare(
    'SELECT active_seconds, break_seconds FROM workstation_sessions WHERE employee_id = ? AND session_date = ?'
  ).get(p.employeeId, PAST_DATE);
  assert.equal(Number(wsAfterReduce.break_seconds), 1800, 'workstation break_seconds synced down to 30m (1800s)');
  assert.equal(
    Number(wsAfterReduce.active_seconds),
    Number(wsBeforeReduce.active_seconds) + 25 * 60,
    'reducing break by 25m with creditReducedAsWorked balances workstation active_seconds upward by 1500s',
  );

  // 2b. HR increases break from 30m to 40m -> active_seconds balances downward by 10m (600s)
  const increaseRes = await json('POST', '/api/shifts/manual-break', {
    headers: ADMIN,
    body: {
      employeeId: p.employeeId,
      dateKey: PAST_DATE,
      breakMinutes: 40,
      action: 'SET',
      reason: 'Adjusted break duration to 40m',
    },
  });
  assert.equal(increaseRes.status, 200);
  const wsAfterIncrease = await db.prepare(
    'SELECT active_seconds, break_seconds FROM workstation_sessions WHERE employee_id = ? AND session_date = ?'
  ).get(p.employeeId, PAST_DATE);
  assert.equal(Number(wsAfterIncrease.break_seconds), 2400);
  assert.equal(
    Number(wsAfterIncrease.active_seconds),
    Number(wsAfterReduce.active_seconds) - 10 * 60,
    'increasing break by 10m balances workstation active_seconds downward by 600s',
  );

  // 3. Today: employee accidentally starts a break -> HR clears it to 0m
  clock = at('13:10');
  await json('POST', '/api/desktop/heartbeat', {
    headers: p.laptop,
    body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.90' },
  });
  const accidentalStart = await json('POST', '/api/desktop/break', {
    headers: p.laptop,
    body: { onBreak: true },
  });
  assert.equal(accidentalStart.status, 200);

  clock = at('13:22');
  const clearRes = await json('POST', '/api/shifts/manual-break', {
    headers: ADMIN,
    body: {
      employeeId: p.employeeId,
      dateKey: DATE,
      breakMinutes: 0,
      action: 'CLEAR',
      creditReducedAsWorked: true,
      reason: 'Pressed break by mistake',
    },
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.body.breakRecord, null);

  const inspectAfterClear = await json('GET', `/api/shifts/breaks/${p.employeeId}/${DATE}`, { headers: ADMIN });
  assert.equal(inspectAfterClear.body.totalActualMinutes, 0);
  assert.equal(inspectAfterClear.body.breaks.length, 0);

  // Employee can now still take their legitimate break later today since accidental break was cleared!
  clock = at('14:00');
  const realBreak = await json('POST', '/api/attendance/break/start', { headers: p.phone });
  assert.equal(realBreak.status, 201, 'clearing accidental break restores ability to take legitimate break today');
});

test('connectivity-resilient time & early-leave deficit: offline replay heals mid-day/evening outages, polling jitter causes 0 early-leave deficit, and genuine early leave still counts', async () => {
  const A = require('../src/domain/attendance');
  const OUTAGE_DAY = '2026-09-21'; // Monday
  const NEXT_DAY = '2026-09-22';   // Tuesday
  const dayAt = (d, hhmmss) => {
    const parts = hhmmss.split(':');
    const baseMs = T.wallClockToEpoch(d, `${parts[0]}:${parts[1]}`);
    return baseMs + (parts[2] ? Number(parts[2]) * 1000 : 0);
  };

  // --- Scenario A: Shahid pattern (verified workstation active_seconds bridges a mid-day presence ping hole) ---
  clock = dayAt(OUTAGE_DAY, '10:55');
  const shahid = await enrolEmployee('Shahid Active Laptop');
  // Morning presence 11:00-11:25 (25m) and afternoon 12:20-19:00 (400m) -> 55m presence hole 11:25-12:20
  for (let t = dayAt(OUTAGE_DAY, '11:00'); t <= dayAt(OUTAGE_DAY, '11:25'); t += 5 * 60000) {
    clock = t;
    await json('POST', '/api/desktop/heartbeat', {
      headers: shahid.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.91' },
    });
  }
  for (let t = dayAt(OUTAGE_DAY, '12:20'); t <= dayAt(OUTAGE_DAY, '19:00'); t += 5 * 60000) {
    clock = t;
    await json('POST', '/api/desktop/heartbeat', {
      headers: shahid.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.91' },
    });
  }
  // Simulate an older v1.1.13 agent that credited 479m (28,740s) of verified active work across the 480m shift
  await db.prepare(
    'UPDATE workstation_sessions SET active_seconds = ?, in_office = 1, created_at = ?, last_heartbeat_at = ? WHERE employee_id = ? AND session_date = ?'
  ).run(479 * 60, dayAt(OUTAGE_DAY, '11:00'), dayAt(OUTAGE_DAY, '19:00'), shahid.employeeId, OUTAGE_DAY);

  const shahidDerived = await A.deriveDay(shahid.employeeId, OUTAGE_DAY, dayAt(OUTAGE_DAY, '20:00'));
  assert.ok(shahidDerived.workedMinutes >= 478, `expected verified laptop active work (>=478m), got ${shahidDerived.workedMinutes}m`);
  assert.ok(shahidDerived.unauthorisedMissingMinutes <= 2, `expected bridged gap <=2m, got ${shahidDerived.unauthorisedMissingMinutes}m`);
  assert.equal(shahidDerived.dailyDeficitMinutes, 0);

  // --- Scenario B: Internet drops at 18:30 while employee works until 19:00, autoClockOut runs at 19:02,
  //                 and offline-queued heartbeats replay the NEXT MORNING with observedAt ---
  clock = dayAt(OUTAGE_DAY, '11:00');
  const eveningOutage = await enrolEmployee('Evening Outage Worker');
  for (let t = dayAt(OUTAGE_DAY, '11:00'); t <= dayAt(OUTAGE_DAY, '18:30'); t += 10 * 60000) {
    clock = t;
    await json('POST', '/api/desktop/heartbeat', {
      headers: eveningOutage.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.92' },
    });
  }
  // At 19:03 server sees employee offline since 18:30 and auto-clocks them out at 18:30, settling day overnight with 30m early-leave deficit
  clock = dayAt(OUTAGE_DAY, '19:03');
  await jobs.autoClockOut(clock);
  clock = dayAt(NEXT_DAY, '01:00');
  const beforeReplay = await A.recomputeDay(eveningOutage.employeeId, OUTAGE_DAY, clock);
  assert.equal(beforeReplay.earlyDepartureMinutes, 30, 'before offline replay arrives, server only knows up to 18:30');

  // Next morning at 10:55, laptop reconnects and replays the 30 queued offline heartbeats (18:31..19:00) with observedAt!
  clock = dayAt(NEXT_DAY, '10:55');
  for (let m = 1; m <= 30; m++) {
    const obs = dayAt(OUTAGE_DAY, '18:30') + m * 60000;
    const replayRes = await json('POST', '/api/desktop/heartbeat', {
      headers: eveningOutage.laptop,
      body: {
        eventId: `evt_outage_${m}`,
        observedAt: obs,
        activeSeconds: 60,
        idleSeconds: 0,
        lockState: 'UNLOCKED',
        lockDurationSeconds: 0,
        localIp: '192.168.18.92',
      },
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.today.dateKey, NEXT_DAY, 'response today block stays on current live day');
  }

  const afterReplay = await db.prepare(
    'SELECT worked_minutes, early_departure_minutes, daily_deficit_minutes FROM attendance_daily_summary WHERE employee_id = ? AND date_key = ?'
  ).get(eveningOutage.employeeId, OUTAGE_DAY);
  assert.equal(Number(afterReplay.early_departure_minutes), 0, 'replayed offline heartbeats clear false 30m early-departure deficit');
  assert.equal(Number(afterReplay.daily_deficit_minutes), 0, 'daily deficit healed to 0');
  assert.ok(Number(afterReplay.worked_minutes) >= 478, `full 8h day worked (${afterReplay.worked_minutes}m)`);
  const healedBalance = await A.balanceFor(eveningOutage.employeeId, clock, false);
  assert.equal(healedBalance.balanceMinutes, 0, 'settled deficit ledger corrected back to 0');

  // --- Scenario C: Final heartbeat at 18:58:52 (68s before 19:00 polling cadence, no manual clock-out) -> 0 early departure ---
  clock = dayAt(OUTAGE_DAY, '11:00');
  const jitterEmp = await enrolEmployee('Polling Jitter Employee');
  for (let t = dayAt(OUTAGE_DAY, '11:00'); t <= dayAt(OUTAGE_DAY, '18:50'); t += 10 * 60000) {
    clock = t;
    await json('POST', '/api/desktop/heartbeat', {
      headers: jitterEmp.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.93' },
    });
  }
  clock = dayAt(OUTAGE_DAY, '18:58:52');
  await json('POST', '/api/desktop/heartbeat', {
    headers: jitterEmp.laptop,
    body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.93' },
  });
  const jitterDerived = await A.deriveDay(jitterEmp.employeeId, OUTAGE_DAY, dayAt(OUTAGE_DAY, '20:00'));
  assert.equal(jitterDerived.earlyDepartureMinutes, 0, '68s heartbeat polling jitter before 19:00 causes 0 early-leave deficit');
  assert.equal(jitterDerived.dailyDeficitMinutes, 0);

  // --- Scenario D: Genuine early departure at 18:20 (40m early) still counts 40m deficit ---
  clock = dayAt(OUTAGE_DAY, '11:00');
  const earlyLeaver = await enrolEmployee('Genuine Early Leaver');
  for (let t = dayAt(OUTAGE_DAY, '11:00'); t <= dayAt(OUTAGE_DAY, '18:20'); t += 10 * 60000) {
    clock = t;
    await json('POST', '/api/desktop/heartbeat', {
      headers: earlyLeaver.laptop,
      body: { activeSeconds: 60, idleSeconds: 0, lockState: 'UNLOCKED', lockDurationSeconds: 0, localIp: '192.168.18.94' },
    });
  }
  const earlyDerived = await A.deriveDay(earlyLeaver.employeeId, OUTAGE_DAY, dayAt(OUTAGE_DAY, '20:00'));
  assert.equal(earlyDerived.earlyDepartureMinutes, 40, 'genuine 40m early departure still counts');
  assert.equal(earlyDerived.dailyDeficitMinutes, 40);
});
