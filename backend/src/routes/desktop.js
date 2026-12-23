// Desktop Workstation Agent API Routes
//
// Ingests heartbeats from the Tauri / Rust Desktop Agent on Windows & macOS.
// Tracks active work minutes, screen lock states (with 5-minute grace period),
// idle time, manual breaks, and unapproved process anomaly alerts.

const express = require('express');
const router = express.Router();
const crypto = require('crypto');

const { db, tx, audit } = require('../db');
const { requireDevice, requireAdmin } = require('../middleware/auth');
const presence = require('../domain/presence');
const attendance = require('../domain/attendance');
const schedule = require('../domain/schedule');
const T = require('../util/time');
const { config } = require('../config');
const liveFrame = require('../lib/liveFrame');
const liveDoorbell = require('../lib/liveDoorbell');
const liveView = require('../domain/liveView');

let orgSettingsCache = new Map();
let orgSettingsCacheExpires = 0;

async function getOrgSetting(key, defaultValue) {
  const now = Date.now();
  if (now > orgSettingsCacheExpires) {
    try {
      const rows = await db.prepare('SELECT key, value FROM org_settings').all();
      orgSettingsCache.clear();
      for (const r of rows) {
        orgSettingsCache.set(r.key, r.value);
      }
      orgSettingsCacheExpires = now + 60 * 1000;
    } catch (_) {}
  }
  return orgSettingsCache.has(key) ? orgSettingsCache.get(key) : defaultValue;
}

async function ensureLiveStreamTable() {
  // No-op. These tables and columns are created by migrations (025 backfilled
  // them; pg/schema.sql has them). Creating them at request time took an
  // exclusive lock on live tables: on 2026-10-07 an ALTER TABLE employees
  // queued behind a long transaction and every query on employees queued
  // behind it, so the API returned 500s until it was cleared.
}

async function ensureScreenshotsTable() {
  // No-op. These tables and columns are created by migrations (025 backfilled
  // them; pg/schema.sql has them). Creating them at request time took an
  // exclusive lock on live tables: on 2026-10-07 an ALTER TABLE employees
  // queued behind a long transaction and every query on employees queued
  // behind it, so the API returned 500s until it was cleared.
}

/**
 * The daily target the widget shows, judged the way the attendance engine
 * judges a day: the schedule's full day (day_equivalent_minutes, 8h by
 * default), which already includes the permitted break. "Worked" here is time
 * present, so a break inside the allowance is part of it; a break longer than
 * the allowance extends the day by the excess.
 *
 * It used to be a fixed 450 (7h 30m) compared against time present including
 * the break, which told people their day was done 30 minutes early.
 */
function shiftProgress(sched, workedMinutes, excessBreakMinutes = 0) {
  // The scheduled shift itself (start to end, e.g. 11:00-19:00 = 8h), which
  // includes the break. A pattern's day_equivalent_minutes is the working
  // time excluding the break (7h 30m here), so it can't be used on its own.
  const shiftLength = sched && sched.scheduledEndAt && sched.scheduledStartAt
    ? Math.round((sched.scheduledEndAt - sched.scheduledStartAt) / 60000) : 0;
  const target = (sched && sched.flexibleHours && sched.flexibleTargetMinutes)
    ? Number(sched.flexibleTargetMinutes)
    : (shiftLength > 0
      ? shiftLength
      : (Number(sched && sched.dayEquivalentMinutes) || 450) + (Number(sched && sched.permittedBreakMinutes) || 30));
  const excess = Math.max(0, Math.round(Number(excessBreakMinutes) || 0));
  const credited = Math.max(0, (Number(workedMinutes) || 0) - excess);
  const remaining = Math.max(0, target - credited);
  return {
    targetMinutes: target,
    breakIncludedMinutes: Number(sched && sched.permittedBreakMinutes) || 30,
    excessBreakMinutes: excess,
    percent: Math.min(100, Math.round((credited / target) * 100)),
    remainingMinutes: remaining,
    remainingFormatted: `${Math.floor(remaining / 60)}h ${remaining % 60}m`,
  };
}

/**
 * The widget's shift figures, straight from the shared day view
 * (attendance.buildDayView) so the laptop shows exactly what the phone and the
 * dashboard show. Falls back to shiftProgress only if the day couldn't be
 * derived.
 */
function shiftFromDay(day, sched) {
  if (!day) return shiftProgress(sched, 0);
  const remaining = day.remainingMinutes;
  return {
    targetMinutes: day.targetMinutes,
    breakIncludedMinutes: day.permittedBreakMinutes,
    // Already reflected in progress (break counts only up to the allowance);
    // 0 so no client subtracts it a second time.
    excessBreakMinutes: 0,
    percent: day.progressPercent,
    remainingMinutes: remaining,
    remainingFormatted: `${Math.floor(remaining / 60)}h ${remaining % 60}m`,
  };
}

// Heartbeat log for diagnosing laptop overcounting: the last 200 heartbeats
// per device, in memory (one server; lost on restart, which is fine for a
// diagnostic). Read with GET /api/desktop/debug/heartbeats/:deviceId (admin).
const HEARTBEAT_LOG_SIZE = 200;
const heartbeatLog = new Map();
function logHeartbeat(deviceId, entry) {
  let list = heartbeatLog.get(deviceId);
  if (!list) { list = []; heartbeatLog.set(deviceId, list); }
  list.push(entry);
  if (list.length > HEARTBEAT_LOG_SIZE) list.splice(0, list.length - HEARTBEAT_LOG_SIZE);
}

/**
 * Normalizes a raw domain/URL into a clean lowercase hostname (strips protocol,
 * credentials, port, path, query, fragment, and leading "www.").
 */
function sanitizeDomainName(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let clean = raw.trim();
  if (!clean) return null;
  if (/^[a-z]+:\/\//i.test(clean)) {
    try {
      const u = new URL(clean);
      clean = u.hostname || '';
    } catch {
      clean = clean.replace(/^[a-z]+:\/\//i, '');
    }
  }
  let host = clean.split('/')[0].split('?')[0].split('#')[0].split(':')[0].trim().replace(/\.+$/, '').toLowerCase();
  if (host.startsWith('www.') && host.length > 4) host = host.slice(4);
  if (!host || (!host.includes('.') && host !== 'localhost' && host !== 'local-file')) return null;
  if (/[\s@\\]/.test(host) || host.length > 253) return null;
  return host;
}

/**
 * Extracts `{ domain, browser }` from formatted labels like "github.com (Chrome)".
 */
function extractDomainFromAppLabel(appLabel) {
  const m = /^([^\s()]+)\s+\((Chrome|Edge|Firefox|Brave|Safari|Arc|Opera|Vivaldi|Browser)\)$/i.exec(String(appLabel || '').trim());
  if (!m) return null;
  const domain = sanitizeDomainName(m[1]);
  if (!domain) return null;
  return { domain, browser: m[2] };
}

function isBogusProcessOrAppString(s) {
  const lower = String(s || '').toLowerCase();
  return (
    lower.includes('[ null ]') ||
    lower.includes('bundle path=') ||
    lower.includes('executable path=') ||
    lower.includes('!cgsconnection') ||
    lower.includes('arch=!!none')
  );
}

function normalizeIncomingAppName(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed || isBogusProcessOrAppString(trimmed)) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'whatsapp.root' || lower === 'whatsapp.exe') return 'WhatsApp';
  if (lower === 'worksync' || lower === 'worksync.exe' || lower === 'office-tracker-desktop' || lower === 'office-tracker-desktop.exe') {
    return 'WorkSync';
  }
  return trimmed;
}

const selectClockOut = db.prepare(`
  SELECT id, source, occurred_at, created_at, created_by FROM attendance_events
  WHERE employee_id = ? AND date_key = ? AND event_type = 'CLOCK_OUT' AND voided_at IS NULL
  ORDER BY occurred_at DESC LIMIT 1
`);

/**
 * When offline-queued heartbeats arrive after `jobs.autoClockOut` already closed
 * the day at an earlier pre-outage `lastActiveAt` (e.g. internet dropped at 18:30
 * while the employee worked until 19:00, and heartbeats replay later that night
 * or the next morning), advance the SYSTEM clock-out's `occurred_at` to match the
 * newly verified activity so no false early-departure deficit remains.
 */
async function reconcileReplaySystemClockOut(clockOutRow, targetDateKey, eventAtMs, targetSched) {
  if (!clockOutRow || clockOutRow.source !== 'SYSTEM') return;
  const flexOrOt = Boolean(targetSched && (targetSched.flexibleHours || targetSched.overtimeCounted));
  const capMs = flexOrOt
    ? T.endOfDay(targetDateKey)
    : (targetSched && targetSched.scheduledEndAt ? targetSched.scheduledEndAt : eventAtMs);
  const nextOutAt = Math.min(eventAtMs, capMs);
  if (nextOutAt > Number(clockOutRow.occurred_at || 0)) {
    await db.prepare('UPDATE attendance_events SET occurred_at = ? WHERE id = ?')
      .run(nextOutAt, clockOutRow.id);
    clockOutRow.occurred_at = nextOutAt;
  }
}

const selectLastIdleSpan = db.prepare(`
  SELECT id, end_at FROM workstation_idle_spans
  WHERE device_id = ? AND date_key = ? AND kind <> 'CONFIRMED' ORDER BY end_at DESC LIMIT 1
`);

// Stretches the employee confirmed they were there ("Are you there?" -> Yes):
// stored as kind CONFIRMED and never idle.
const selectConfirmedSpans = db.prepare(`
  SELECT start_at, end_at FROM workstation_idle_spans
  WHERE device_id = ? AND date_key = ? AND kind = 'CONFIRMED' AND end_at > ? AND start_at < ?
`);

function subtractRanges(list, cut) {
  let out = list;
  for (const [c, d] of cut) {
    const next = [];
    for (const [a, b] of out) {
      if (d <= a || c >= b) { next.push([a, b]); continue; }
      if (c > a) next.push([a, c]);
      if (d < b) next.push([d, b]);
    }
    out = next;
  }
  return out;
}

/** Ranges inside [from, to] that are never idle: prayer ranges (Friday hour, daily namaz windows) and confirmed stretches. */
async function idleExemptRanges(deviceId, dateKey, from, to) {
  const out = [];
  for (const [pa, pb] of schedule.prayerRanges(dateKey)) {
    if (pb > from && pa < to) out.push([Math.max(from, pa), Math.min(to, pb)]);
  }
  for (const c of await selectConfirmedSpans.all(deviceId, dateKey, from, to)) {
    out.push([Math.max(from, Number(c.start_at)), Math.min(to, Number(c.end_at))]);
  }
  return out;
}

/** Milliseconds of [from, to] that are never idle (overlaps counted once). */
async function idleExemptMs(deviceId, dateKey, from, to) {
  if (!(to > from)) return 0;
  const rest = subtractRanges([[from, to]], await idleExemptRanges(deviceId, dateKey, from, to));
  return (to - from) - rest.reduce((n, [a, b]) => n + (b - a), 0);
}

const selectBreakEndedBetween = db.prepare(`
  SELECT 1 FROM break_records WHERE employee_id = ? AND ended_at > ? AND ended_at <= ? LIMIT 1
`);

/** Adds [startAt, endAt] to the device's idle spans, extending the last one if they touch. */
async function recordIdleSpan({ deviceId, employeeId, dateKey, startAt, endAt, kind, nowMs }) {
  // The Friday prayer hour and confirmed stretches are never idle: store only the rest.
  const pieces = subtractRanges([[startAt, endAt]], await idleExemptRanges(deviceId, dateKey, startAt, endAt));
  for (const [a, b] of pieces) {
    if (b > a) await storeIdleSpan({ deviceId, employeeId, dateKey, startAt: a, endAt: b, kind, nowMs });
  }
}

async function storeIdleSpan({ deviceId, employeeId, dateKey, startAt, endAt, kind, nowMs }) {
  const last = await selectLastIdleSpan.get(deviceId, dateKey);
  if (last && Number(last.end_at) >= startAt - 90 * 1000) {
    await db.prepare('UPDATE workstation_idle_spans SET end_at = GREATEST(end_at, ?), updated_at = ? WHERE id = ?')
      .run(endAt, nowMs, last.id);
  } else {
    await db.prepare(`
      INSERT INTO workstation_idle_spans (id, device_id, employee_id, date_key, start_at, end_at, kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('idl_' + crypto.randomBytes(8).toString('hex'), deviceId, employeeId, dateKey, startAt, endAt, kind, nowMs, nowMs);
  }
}

/**
 * Today's namaz for the agent's notification: name, epoch ms, the time shown,
 * and when the protected window ends. Only on a working day, not on leave,
 * and only prayers inside the employee's shift (the agent also checks).
 */
function namazForAgent(dateKey, sched, onLeave) {
  if (!sched || !sched.isWorkingDay || onLeave) return [];
  try {
    const start = sched.scheduledStartAt || 0;
    const end = sched.scheduledEndAt || Infinity;
    return require('../domain/namaz').namazWindows(dateKey)
      .filter(w => w.at >= start && w.at < end)
      // A Maghrib close to the end of the shift never reaches past it: the
      // shift still ends at its time (7:00 PM) and nothing after it is credited.
      .map(w => ({ name: w.name, at: w.at, until: Math.min(w.until, end), time: T.displayTime(w.at).replace(/:00 /, ' ') }));
  } catch (_) {
    return [];
  }
}

// A laptop that kept working while off the office network (the office Wi-Fi
// dropped, a hotspot) and is back on it. Its OFF_NETWORK heartbeats since its
// last office sighting become presence where they connect to office presence
// without a gap: forward from the last office sighting and back from now,
// every step at most 3 minutes. A laptop that slept, was locked or switched
// off sent nothing, so that part stays a gap; one that never came back to
// office Wi-Fi (taken home) is never filled.
const OFF_NETWORK_MAX_STEP_MS = 3 * 60 * 1000;
async function fillOffNetworkStretch({ employeeId, deviceId, dateKey, nowMs }) {
  const dayStart = T.startOfDay(dateKey);
  const last = await db.prepare(`SELECT MAX(observed_at) AS t FROM presence_events
    WHERE employee_id = ? AND device_id = ? AND location = 'OFFICE' AND observed_at >= ? AND observed_at < ?`).get(employeeId, deviceId, dayStart, nowMs);
  const anchor = Number(last && last.t) || 0;
  if (!anchor) return 0;
  const off = (await db.prepare(`SELECT observed_at FROM presence_events
    WHERE employee_id = ? AND device_id = ? AND location = 'OFF_NETWORK' AND observed_at > ? AND observed_at < ?
    ORDER BY observed_at`).all(employeeId, deviceId, anchor, nowMs)).map(r => Number(r.observed_at));
  if (!off.length) return 0;
  const keep = new Set();
  let prev = anchor;
  for (const t of off) { if (t - prev > OFF_NETWORK_MAX_STEP_MS) break; keep.add(t); prev = t; }
  let next = nowMs;
  for (let i = off.length - 1; i >= 0; i--) { if (next - off[i] > OFF_NETWORK_MAX_STEP_MS) break; keep.add(off[i]); next = off[i]; }
  for (const t of [...keep].sort((a, b) => a - b)) {
    // One second on: the OFF_NETWORK row holds this second's dedupe key.
    await presence.recordEvent({
      employeeId, deviceId, source: 'DESKTOP_AGENT', observedAt: t + 1000, location: 'OFFICE',
      note: 'Desktop Agent (off office Wi-Fi, reconciled)',
    });
  }
  return keep.size;
}

// ---------------------------------------------------------------------------
// POST /api/desktop/presence-confirm - "Are you there?" -> "Yes, I'm here"
//
// The agent asks after 10 minutes without input; answered within the next 10
// minutes, the whole stretch [from, to] is not idle (a meeting, a call). It is
// stored as a CONFIRMED span: existing idle spans inside it are cut out, the
// laptop counters move those seconds from idle to active, and later heartbeats
// carrying idle seconds from inside it are credited as active.
// ---------------------------------------------------------------------------
router.post('/presence-confirm', requireDevice, async (req, res) => {
  const { employeeId, deviceId } = req.auth;
  const nowMs = T.now();
  const from = Number(req.body && req.body.from);
  const to = Math.min(Number(req.body && req.body.to) || nowMs, nowMs);
  if (!Number.isFinite(from) || !(to > from)) {
    return res.status(400).json({ status: 'ERROR', message: 'from and to (epoch ms) are required.' });
  }
  // Only a just-answered stretch: ending now-ish, at most 10 + 10 minutes long (+ slack).
  if (nowMs - to > 2 * 60 * 1000 || to - from > 25 * 60 * 1000) {
    return res.status(400).json({ status: 'ERROR', message: 'The prompt has expired.' });
  }
  const dateKey = T.dateKey(to);
  const start = Math.max(from, T.startOfDay(dateKey));
  const onBreak = await db.prepare('SELECT 1 FROM break_records WHERE employee_id = ? AND ended_at IS NULL').get(employeeId);
  if (onBreak) return res.status(409).json({ status: 'ERROR', message: 'On break.' });

  let movedSec = 0;
  await tx(async () => {
    const spans = await db.prepare(`SELECT * FROM workstation_idle_spans
      WHERE device_id = ? AND date_key = ? AND kind <> 'CONFIRMED' AND end_at > ? AND start_at < ?`).all(deviceId, dateKey, start, to);
    for (const sp of spans) {
      const a = Number(sp.start_at), b = Number(sp.end_at);
      movedSec += Math.round((Math.min(b, to) - Math.max(a, start)) / 1000);
      if (a < start && b > to) {
        await db.prepare('UPDATE workstation_idle_spans SET end_at = ?, updated_at = ? WHERE id = ?').run(start, nowMs, sp.id);
        await db.prepare(`INSERT INTO workstation_idle_spans (id, device_id, employee_id, date_key, start_at, end_at, kind, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('idl_' + crypto.randomBytes(8).toString('hex'), deviceId, employeeId, dateKey, to, b, sp.kind, nowMs, nowMs);
      } else if (a < start) {
        await db.prepare('UPDATE workstation_idle_spans SET end_at = ?, updated_at = ? WHERE id = ?').run(start, nowMs, sp.id);
      } else if (b > to) {
        await db.prepare('UPDATE workstation_idle_spans SET start_at = ?, updated_at = ? WHERE id = ?').run(to, nowMs, sp.id);
      } else {
        // Kept, zero-length: the row stays as a record.
        await db.prepare('UPDATE workstation_idle_spans SET end_at = start_at, updated_at = ? WHERE id = ?').run(nowMs, sp.id);
      }
    }
    await db.prepare(`INSERT INTO workstation_idle_spans (id, device_id, employee_id, date_key, start_at, end_at, kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?)`).run('idl_' + crypto.randomBytes(8).toString('hex'), deviceId, employeeId, dateKey, start, to, nowMs, nowMs);
    if (movedSec > 0) {
      await db.prepare(`UPDATE workstation_sessions
        SET active_seconds = active_seconds + LEAST(idle_seconds, ?), idle_seconds = GREATEST(0, idle_seconds - ?), updated_at = ?
        WHERE device_id = ? AND session_date = ?`).run(movedSec, movedSec, nowMs, deviceId, dateKey);
    }
  });
  try { await presence.recomputeDay(employeeId, dateKey, nowMs); } catch (_) {}
  res.json({ status: 'SUCCESS', confirmedSeconds: Math.round((to - start) / 1000), movedIdleSeconds: movedSec });
});

// ---------------------------------------------------------------------------
// POST /api/desktop/heartbeat
// ---------------------------------------------------------------------------
router.post('/heartbeat', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const {
    eventId = null,
    observedAt = null,
    activeSeconds = 60,
    idleSeconds = 0,
    currentIdleSeconds = 0,
    lockState = 'UNLOCKED', // 'LOCKED', 'UNLOCKED', 'SLEEPING'
    lockDurationSeconds = 0,
    connectedBssid = null,
    ssid = null,
    connectedSsid = null,
    visibleOfficeBssids = [],
    currentWifiMac = null,
    localIp = null,
    isManualBreak = false,
  } = req.body || {};

  const effectiveSsid = ssid || connectedSsid || null;
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);
  const rawObservedAt = observedAt != null ? Number(observedAt) : null;
  const hasValidObservedAt = Number.isFinite(rawObservedAt)
    && rawObservedAt > 0
    && rawObservedAt <= nowMs + 2 * 60 * 1000
    && rawObservedAt >= nowMs - 7 * 24 * 60 * 60 * 1000;
  const eventAtMs = hasValidObservedAt ? Math.min(Math.round(rawObservedAt), nowMs) : nowMs;
  const isHistoricalReplay = hasValidObservedAt && (nowMs - eventAtMs) > 2 * 60 * 1000;
  const targetDateKey = T.dateKey(eventAtMs);
  const srcIp = req.ip || req.socket.remoteAddress || '';

  // 1. Idempotency Check (Guard against duplicate processing on retries/network glitches)
  if (eventId) {
    try {
      const dedupe = await db.prepare('SELECT event_id FROM desktop_heartbeat_dedupe WHERE event_id = ?').get(eventId);
      if (dedupe) {
        const sessionRow = await db.prepare('SELECT * FROM workstation_sessions WHERE device_id = ? AND session_date = ?').get(deviceId, dateKey);
        return res.json({
          status: 'SUCCESS',
          idempotentDuplicate: true,
          inOffice: sessionRow ? sessionRow.in_office === 1 : false,
          today: {
            dateKey,
            activeSeconds: sessionRow ? sessionRow.active_seconds : 0,
            unverifiedSeconds: sessionRow ? (sessionRow.unverified_seconds || 0) : 0,
            idleSeconds: sessionRow ? sessionRow.idle_seconds : 0,
            breakSeconds: sessionRow ? sessionRow.break_seconds : 0,
            onBreak: sessionRow ? sessionRow.status === 'ON_BREAK' : false,
          },
        });
      }
      await db.prepare('INSERT INTO desktop_heartbeat_dedupe (event_id, device_id, received_at) VALUES (?, ?, ?)')
        .run(eventId, deviceId, nowMs);
    } catch (_) {}
  }

  // 2. Working Hours Window & BYOD App Tracking Toggle
  const sched = await schedule.resolve(employeeId, dateKey);
  const flexibleOrOvertime = Boolean(sched.flexibleHours || sched.overtimeCounted);
  const shiftStartThreshold = sched.flexibleHours
    ? T.startOfDay(dateKey)
    : ((sched.scheduledStartAt || nowMs) - 15 * 60 * 1000);
  const shiftEndThreshold = flexibleOrOvertime
    ? T.endOfDay(dateKey)
    : ((sched.scheduledEndAt || nowMs) + 15 * 60 * 1000);
  // Approved full-day leave: the laptop being on is not work. Treated exactly
  // like outside hours (nothing credited, no presence), which every agent
  // version already understands.
  const leaveToday = sched.isWorkingDay ? await schedule.leaveOn(employeeId, dateKey) : null;
  const onLeave = Boolean(leaveToday && leaveToday.fullDay);
  // Once clocked out (End shift, HR, or automatic clock-out) the day is over —
  // except when a flexible-hours or overtime-counted employee returns to active
  // work later the same evening after an offline post-shift auto-close!
  let clockOutRow = await selectClockOut.get(employeeId, dateKey);
  const sentActiveForResume = Math.max(0, parseInt(activeSeconds, 10) || 0);
  if (
    !isHistoricalReplay
    && clockOutRow
    && sched.flexibleHours
    && clockOutRow.source === 'SYSTEM'
    && clockOutRow.created_by === 'system:offline-shift-end'
    && sentActiveForResume > 0
    && lockState !== 'LOCKED'
    && lockState !== 'SLEEPING'
    && !onLeave
    && nowMs < T.endOfDay(dateKey)
  ) {
    const resumed = await attendance.resumeDay(employeeId, {
      nowMs,
      actor: 'system:flexible-evening-return',
      byHr: false,
      creditGap: false,
    });
    if (resumed && resumed.ok) {
      clockOutRow = null;
    }
  }
  const clockedOut = Boolean(clockOutRow);
  const isWithinWorkingHours = sched.isWorkingDay && !onLeave && !clockedOut
    && (nowMs >= shiftStartThreshold && nowMs <= shiftEndThreshold);
  const outsideWorkingHours = !isWithinWorkingHours;

  // Target day evaluation (equals today for live heartbeats, or the past day/minute
  // for offline-queued heartbeats replayed with `observedAt` after an outage).
  const targetSched = targetDateKey === dateKey ? sched : await schedule.resolve(employeeId, targetDateKey);
  const targetFlexibleOrOvertime = Boolean(targetSched.flexibleHours || targetSched.overtimeCounted);
  const targetShiftStartThreshold = targetSched.flexibleHours
    ? T.startOfDay(targetDateKey)
    : ((targetSched.scheduledStartAt || eventAtMs) - 15 * 60 * 1000);
  const targetShiftEndThreshold = targetFlexibleOrOvertime
    ? T.endOfDay(targetDateKey)
    : ((targetSched.scheduledEndAt || eventAtMs) + 15 * 60 * 1000);
  const targetLeave = targetDateKey === dateKey
    ? leaveToday
    : (targetSched.isWorkingDay ? await schedule.leaveOn(employeeId, targetDateKey) : null);
  const targetOnLeave = Boolean(targetLeave && targetLeave.fullDay);
  const targetClockOutRow = targetDateKey === dateKey
    ? clockOutRow
    : await selectClockOut.get(employeeId, targetDateKey);
  let targetClockedOut = Boolean(targetClockOutRow);
  if (isHistoricalReplay && targetClockOutRow) {
    if (targetClockOutRow.source === 'SYSTEM' && eventAtMs < Number(targetClockOutRow.created_at || Infinity)) {
      // System auto-clock-out happened AFTER this offline-queued interval was worked
      targetClockedOut = false;
    } else {
      targetClockedOut = eventAtMs > Number(targetClockOutRow.occurred_at || 0);
    }
  }
  const targetWithinWorkingHours = targetSched.isWorkingDay && !targetOnLeave && !targetClockedOut
    && (eventAtMs >= targetShiftStartThreshold && eventAtMs <= targetShiftEndThreshold);
  const targetOutsideWorkingHours = !targetWithinWorkingHours;

  const empRow = await db.prepare('SELECT app_tracking_enabled, screenshot_enabled, screenshot_interval_minutes, screenshot_mode, work_mode, remote_allowed FROM employees WHERE id = ?').get(employeeId);
  const appTrackingEnabled = empRow ? (empRow.app_tracking_enabled !== 0) : true;
  const screenshotEnabled = empRow ? (empRow.screenshot_enabled === 1) : false;
  const screenshotIntervalMinutes = empRow ? (parseInt(empRow.screenshot_interval_minutes, 10) || 5) : 5;
  const screenshotMode = empRow ? (empRow.screenshot_mode || 'ACTIVE_ONLY') : 'ACTIVE_ONLY';
  // Approved work from home makes an office-based employee remote for the day.
  const isRemoteWorker = Boolean(empRow && (empRow.work_mode === 'REMOTE' || empRow.work_mode === 'HYBRID' || empRow.remote_allowed === 1))
    || await schedule.wfhOn(employeeId, targetDateKey);

  // 3. In-Office Verification (Multi-Signal: Direct BSSID, Air Proximity Beacon, Office Subnet, Office SSID)
  const locationVerdict = presence.classifyLocation({
    bssid: connectedBssid,
    ssid: effectiveSsid,
    visibleOfficeBssids,
    srcIp,
    localIp,
    source: 'APP',
  });
  const inOffice = locationVerdict === 'OFFICE';
  const isVerifiedWork = inOffice || isRemoteWorker;

  // 4. Settings
  const idleThresholdMins = parseInt(await getOrgSetting('idle_threshold_minutes', '5'), 10) || 5;
  const lockGraceMins = parseInt(await getOrgSetting('lock_screen_grace_minutes', '5'), 10) || 5;
  const approvedProcesses = await getOrgSetting('approved_work_processes', '');

  // Check if employee has an active break in progress (e.g. from mobile app or HR).
  // A break left open on an earlier day is closed first: otherwise it makes
  // every heartbeat count as break time indefinitely.
  try { await attendance.closeStaleBreaks(employeeId, nowMs); } catch (_) {}
  const activeBreak = isHistoricalReplay
    ? await db.prepare(
      'SELECT * FROM break_records WHERE employee_id = ? AND date_key = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at > ?) LIMIT 1'
    ).get(employeeId, targetDateKey, eventAtMs, eventAtMs)
    : await db.prepare(
      'SELECT * FROM break_records WHERE employee_id = ? AND ended_at IS NULL'
    ).get(employeeId);
  const breakRecordTaken = await db.prepare(
    'SELECT id FROM break_records WHERE employee_id = ? AND date_key = ? AND ended_at IS NOT NULL LIMIT 1'
  ).get(employeeId, targetDateKey);

  // 5. Determine current status
  let status = 'ACTIVE';
  if (targetClockedOut) {
    status = 'CHECKED_OUT';
  } else if (targetOutsideWorkingHours) {
    status = 'OUTSIDE_HOURS';
  } else if (activeBreak || (isManualBreak && !breakRecordTaken)) {
    status = 'ON_BREAK';
  } else if (lockState === 'LOCKED' || lockState === 'SLEEPING') {
    // If locked longer than the 5-minute grace period, switch to AWAY
    if (lockDurationSeconds > (lockGraceMins * 60)) {
      status = 'AWAY';
    } else {
      status = 'ACTIVE'; // Count the first 5 minutes as active work
    }
  } else if (currentIdleSeconds >= (idleThresholdMins * 60) || (idleSeconds >= 55 && activeSeconds <= 5)) {
    status = 'IDLE';
  }
  // Friday prayers (13:00-14:00 office time): idle or locked counts as active.
  // Also the 15 minutes after each daily namaz (no button to press: idle or a
  // locked laptop in that window counts as working). A break stays a break.
  const inPrayerHour = schedule.prayerRangesOverlapMs(targetDateKey, eventAtMs - 1, eventAtMs) > 0;
  if (inPrayerHour && (status === 'IDLE' || status === 'AWAY')) status = 'ACTIVE';

  // 6. Retroactive Arrival Reconciliation & Presence Logging
  // If this device was actively working earlier this morning while not yet verified
  // (e.g. while Windows was still on phone hotspot), and is now confirmed IN_OFFICE:
  // backfill a presence event at the original session creation time so true arrival is credited.
  const existing = await db.prepare('SELECT * FROM workstation_sessions WHERE device_id = ? AND session_date = ?').get(deviceId, targetDateKey);
  let reconciledActiveSeconds = 0;

  // Arrival before the working window opens (e.g. laptop started at 10:20 for
  // an 11:00 shift, when the window opens at 10:45): record the sighting so the
  // day's first-in is when the employee actually came in. Nothing is credited:
  // worked time still starts at the shift start (attendance.buildDayView) and
  // the laptop counters stay untouched outside hours. Only someone at the
  // laptop counts: unlocked, and either real input or the start-up probe the
  // agent sends right after login; and only from 3 hours before the shift, so
  // a laptop left on overnight can't fake an arrival.
  const sentActive = Math.max(0, parseInt(activeSeconds, 10) || 0);
  const isStartupProbe = Number(activeSeconds) === 0 && Number(idleSeconds) === 0;
  const earlyArrival = inOffice && targetSched.isWorkingDay && !targetOnLeave && !targetClockedOut && targetSched.scheduledStartAt
    && eventAtMs < targetShiftStartThreshold && eventAtMs >= targetSched.scheduledStartAt - 3 * 60 * 60 * 1000
    && lockState !== 'LOCKED' && lockState !== 'SLEEPING'
    && (sentActive > 0 || isStartupProbe);
  if (earlyArrival) {
    try {
      await presence.recordEvent({
        employeeId, deviceId, source: 'DESKTOP_AGENT', srcIp, localIp,
        bssid: connectedBssid, ssid: effectiveSsid, visibleOfficeBssids, mac: currentWifiMac,
        observedAt: eventAtMs, location: 'OFFICE', note: 'Desktop Agent (arrival before shift)',
      });
      await presence.recomputeDay(employeeId, targetDateKey, nowMs);
    } catch (_) {}
  }

  if (isVerifiedWork && !targetOutsideWorkingHours) {
    if (inOffice && existing && (existing.in_office === 0 || (Number(existing.unverified_seconds || 0) > 0))) {
      const sessionAgeMs = eventAtMs - Number(existing.created_at);
      const twoHoursMs = 2 * 60 * 60 * 1000;
      if (sessionAgeMs > 60000 && sessionAgeMs <= twoHoursMs) {
        try {
          await presence.recordEvent({
            employeeId,
            deviceId,
            source: 'DESKTOP_AGENT',
            srcIp,
            localIp,
            bssid: connectedBssid,
            ssid: effectiveSsid,
            visibleOfficeBssids,
            mac: currentWifiMac,
            observedAt: Number(existing.created_at),
            location: 'OFFICE',
            note: 'Desktop Agent (Arrival Reconciled)',
          });
        } catch (_) {}
      }
      reconciledActiveSeconds = Number(existing.unverified_seconds || 0);
    }

    // Back on office Wi-Fi after working off it (the office network dropped,
    // a hotspot): the unbroken stretch becomes presence (fillOffNetworkStretch).
    if (inOffice) {
      try { await fillOffNetworkStretch({ employeeId, deviceId, dateKey: targetDateKey, nowMs: eventAtMs }); } catch (err) {
        console.error('[desktop/heartbeat] off-network fill:', err.message);
      }
    }

    if (status === 'ACTIVE' || status === 'IDLE') {
      try {
        if (isHistoricalReplay && targetClockOutRow && targetClockOutRow.source === 'SYSTEM') {
          await reconcileReplaySystemClockOut(targetClockOutRow, targetDateKey, eventAtMs, targetSched);
        }
        await presence.recordEvent({
          employeeId,
          deviceId,
          source: 'DESKTOP_AGENT',
          srcIp,
          localIp,
          bssid: connectedBssid,
          ssid: effectiveSsid,
          visibleOfficeBssids,
          mac: currentWifiMac,
          observedAt: eventAtMs,
          location: inOffice ? 'OFFICE' : 'REMOTE_VERIFIED',
          note: `Desktop Agent (${status}${isHistoricalReplay ? ' - Offline Synced' : ''}${inOffice ? '' : ' - Remote'})`,
        });
        await presence.recomputeDay(employeeId, targetDateKey, nowMs);
      } catch (_) {}
    }
  } else if (!targetOutsideWorkingHours && (status === 'ACTIVE' || status === 'IDLE')) {
    // In use but not on the office network (and not remote): recorded as
    // OFF_NETWORK, which never counts as presence by itself. If the laptop
    // comes back onto office Wi-Fi without a break in its heartbeats, that
    // stretch is filled in (fillOffNetworkStretch); otherwise it stays a gap.
    try {
      await presence.recordEvent({
        employeeId, deviceId, source: 'DESKTOP_AGENT', srcIp, localIp,
        bssid: connectedBssid, ssid: effectiveSsid, visibleOfficeBssids, mac: currentWifiMac,
        observedAt: eventAtMs, location: 'OFF_NETWORK', note: `Desktop Agent (${status} - off office network)`,
      });
    } catch (_) {}
  }

  // 7. Upsert workstation session for targetDateKey
  const sessionId = `ws_${deviceId}_${targetDateKey}_${crypto.randomUUID().slice(0, 8)}`;
  const numActive = Math.max(0, parseInt(activeSeconds, 10) || 0);
  const numIdle = Math.max(0, parseInt(idleSeconds, 10) || 0);
  // Explicit zeros are the agent's start-up / sync status probe and carry no
  // time; only a heartbeat that omitted both fields falls back to 60s (the
  // defaults above). This used to turn every probe into a phantom minute of
  // break or idle time.
  const batchTotal = numActive + numIdle;

  let effectiveActive = 0;
  let effectiveIdle = 0;
  let effectiveBreak = 0;
  let addUnverified = 0;

  if (targetOutsideWorkingHours) {
    // Outside working hours: do not credit shift worked minutes
    effectiveActive = 0;
    effectiveIdle = 0;
    effectiveBreak = 0;
  } else if (status === 'ON_BREAK') {
    effectiveBreak = batchTotal;
  } else if (status === 'AWAY' || status === 'IDLE') {
    effectiveIdle = batchTotal;
  } else {
    // ACTIVE
    if (isVerifiedWork) {
      effectiveActive = numActive + reconciledActiveSeconds;
      addUnverified = 0;
    } else {
      // Not verified in office yet: preserve work in unverified_seconds rather than permanently losing it
      effectiveActive = 0;
      addUnverified = numActive;
    }
    effectiveIdle = numIdle;
  }

  // Idle seconds that fall inside the Friday prayer hour are credited as active
  // (or unverified, like any active time off the office network).
  if (effectiveIdle > 0) {
    const prevAt = !isHistoricalReplay && existing && existing.last_heartbeat_at ? Number(existing.last_heartbeat_at) : null;
    const spanMs = Math.min(batchTotal * 1000 || 60000, prevAt ? Math.max(0, eventAtMs - prevAt) : 60000, 15 * 60000);
    // Friday prayer hour and confirmed ("Are you there?" -> Yes) stretches.
    const prayerIdle = Math.min(effectiveIdle, Math.round((await idleExemptMs(deviceId, targetDateKey, eventAtMs - spanMs, eventAtMs)) / 1000));
    if (prayerIdle > 0) {
      effectiveIdle -= prayerIdle;
      if (isVerifiedWork) effectiveActive += prayerIdle; else addUnverified += prayerIdle;
    }
  }

  const inOfficeFlag = inOffice ? 1 : (isRemoteWorker ? 2 : 0);

  logHeartbeat(deviceId, {
    at: eventAtMs,
    receivedAt: isHistoricalReplay ? nowMs : undefined,
    sinceLastSeconds: existing && existing.last_heartbeat_at ? Math.round((eventAtMs - Number(existing.last_heartbeat_at)) / 1000) : null,
    sentActive: numActive, sentIdle: numIdle,
    status, eventId: eventId || null,
    version: String(req.get('x-agent-version') || '').slice(0, 32) || null,
    credited: { active: effectiveActive, idle: effectiveIdle, break: effectiveBreak, unverified: addUnverified },
  });

  // Laptop counters can never exceed the time that has actually passed since
  // the session began (+2 min slack). If an earlier offline heartbeat replays
  // after a later live heartbeat already created the session row, anchor the
  // session start to the earliest observed interval start so queued work is not
  // falsely clipped while still bounding total credited time to wall-clock elapsed.
  const earliestSessionStartMs = isHistoricalReplay
    ? Math.max(T.startOfDay(targetDateKey), eventAtMs - Math.min(Math.max(batchTotal, 60), 120) * 1000)
    : eventAtMs;
  if (existing) {
    const counted = Number(existing.active_seconds || 0) + Number(existing.idle_seconds || 0)
      + Number(existing.break_seconds || 0) + Number(existing.unverified_seconds || 0);
    const effectiveStartMs = Math.min(Number(existing.created_at), earliestSessionStartMs);
    const effectiveEndMs = Math.max(eventAtMs, Math.min(nowMs, T.endOfDay(targetDateKey)));
    const allowed = Math.max(0, Math.floor((effectiveEndMs - effectiveStartMs) / 1000) + 120 - counted);
    const adding = effectiveActive + effectiveIdle + effectiveBreak + addUnverified;
    if (adding > allowed) {
      const f = adding > 0 ? allowed / adding : 0;
      effectiveActive = Math.floor(effectiveActive * f);
      effectiveIdle = Math.floor(effectiveIdle * f);
      effectiveBreak = Math.floor(effectiveBreak * f);
      addUnverified = Math.floor(addUnverified * f);
    }
  } else {
    const cap = 120;
    const adding = effectiveActive + effectiveIdle + effectiveBreak + addUnverified;
    if (adding > cap) {
      const f = cap / adding;
      effectiveActive = Math.floor(effectiveActive * f);
      effectiveIdle = Math.floor(effectiveIdle * f);
      effectiveBreak = Math.floor(effectiveBreak * f);
      addUnverified = Math.floor(addUnverified * f);
    }
  }

  // Real idle intervals. A heartbeat the server judged IDLE (no input 5+ min)
  // or AWAY (locked 5+ min) is idle for the whole interval since this
  // laptop's previous heartbeat. Worked time subtracts these spans
  // (attendance.buildDayView).
  //
  // An ACTIVE heartbeat can still carry idle seconds: the minute in which the
  // 5-minute mark passed, and the minute the person came back, are part idle
  // and part active. Those seconds used to reach idle_seconds (the dashboard's
  // Telemetry figure) but no span, so every away period lost up to ~2 minutes
  // of idle from the day view and a short one was missed entirely. An idle
  // stretch needs 5 minutes without input before it, so it can't sit in the
  // middle of an interval: it is at the START when idle was already running
  // (the previous heartbeat ended idle, or a break ended in this interval)
  // and at the END otherwise.
  if (!targetOutsideWorkingHours && (status === 'IDLE' || status === 'AWAY' || (status === 'ACTIVE' && numIdle > 0))) {
    try {
      const prevAt = !isHistoricalReplay && existing && existing.last_heartbeat_at ? Number(existing.last_heartbeat_at) : null;
      const intervalMs = Math.min(batchTotal * 1000 || 60000, prevAt ? Math.max(0, eventAtMs - prevAt) : 60000, 15 * 60000);
      if (status !== 'ACTIVE') {
        await recordIdleSpan({ deviceId, employeeId, dateKey: targetDateKey, startAt: eventAtMs - intervalMs, endAt: eventAtMs, kind: status, nowMs });
      } else {
        const idleMs = Math.min(numIdle * 1000, intervalMs);
        const intervalStart = eventAtMs - intervalMs;
        const lastSpan = await selectLastIdleSpan.get(deviceId, targetDateKey);
        const idleWasRunning = (lastSpan && Number(lastSpan.end_at) >= intervalStart - 2000)
          || Boolean(await selectBreakEndedBetween.get(employeeId, intervalStart, eventAtMs));
        // The first heartbeat of the day, or one after a long silence, comes
        // from a laptop that was off or asleep: its idle seconds are that
        // sleep, before the person sat down, and its active seconds are the
        // last part. (Placing that idle at the end marked people idle, and not
        // counting, in their first minute every morning.)
        const sleptBefore = !isHistoricalReplay && (!prevAt || eventAtMs - prevAt > 3 * 60000);
        let startAt, endAt;
        if (sleptBefore) {
          endAt = eventAtMs - numActive * 1000;
          startAt = Math.max(endAt - Math.min(numIdle * 1000, 15 * 60000), prevAt || 0);
        } else {
          startAt = idleWasRunning ? intervalStart : eventAtMs - idleMs;
          endAt = startAt + idleMs;
        }
        if (endAt > startAt) {
          await recordIdleSpan({ deviceId, employeeId, dateKey: targetDateKey, startAt, endAt, kind: 'IDLE', nowMs });
        }
      }
    } catch (err) {
      console.error('[desktop/heartbeat] idle span error:', err.message);
    }
  }

  // Optional Native Windows GetIfTable2 interface traffic counters
  const netStats = req.body?.netStats && typeof req.body.netStats === 'object' ? req.body.netStats : null;
  const addNetRxBytes = netStats ? Math.max(0, parseInt(netStats.rxBytes, 10) || 0) : 0;
  const addNetTxBytes = netStats ? Math.max(0, parseInt(netStats.txBytes, 10) || 0) : 0;

  try {
    if (existing) {
      const keepStatus = isHistoricalReplay && existing.status === 'CHECKED_OUT' ? existing.status : status;
      await db.prepare(`
        UPDATE workstation_sessions
        SET status = ?,
            active_seconds = active_seconds + ?,
            idle_seconds = idle_seconds + ?,
            break_seconds = break_seconds + ?,
            unverified_seconds = CASE WHEN ? = 1 THEN 0 ELSE COALESCE(unverified_seconds, 0) + ? END,
            lock_state = CASE WHEN ? >= COALESCE(last_heartbeat_at, 0) THEN ? ELSE lock_state END,
            connected_bssid = COALESCE(?, connected_bssid),
            in_office = CASE WHEN ? IN (1, 2) THEN ? ELSE in_office END,
            created_at = LEAST(created_at, ?),
            last_heartbeat_at = GREATEST(COALESCE(last_heartbeat_at, 0), ?),
            updated_at = ?
        WHERE id = ?
      `).run(
        keepStatus,
        effectiveActive,
        effectiveIdle,
        effectiveBreak,
        isVerifiedWork ? 1 : 0,
        addUnverified,
        eventAtMs,
        lockState,
        connectedBssid,
        inOfficeFlag,
        inOfficeFlag,
        earliestSessionStartMs,
        eventAtMs,
        nowMs,
        existing.id
      );
    } else {
      await db.prepare(`
        INSERT INTO workstation_sessions (
          id, device_id, employee_id, status, session_date,
          active_seconds, idle_seconds, break_seconds, unverified_seconds, lock_state,
          connected_bssid, in_office, last_heartbeat_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionId,
        deviceId,
        employeeId,
        status,
        targetDateKey,
        effectiveActive,
        effectiveIdle,
        effectiveBreak,
        addUnverified,
        lockState,
        connectedBssid,
        inOfficeFlag,
        eventAtMs,
        earliestSessionStartMs,
        nowMs
      );
    }
    if ((addNetRxBytes > 0 || addNetTxBytes > 0) && isVerifiedWork && targetWithinWorkingHours) {
      await db.prepare(`
        UPDATE workstation_sessions
        SET net_rx_bytes = COALESCE(net_rx_bytes, 0) + ?,
            net_tx_bytes = COALESCE(net_tx_bytes, 0) + ?
        WHERE device_id = ? AND session_date = ?
      `).run(addNetRxBytes, addNetTxBytes, deviceId, targetDateKey).catch(() => {});
    }
    if (isHistoricalReplay && (effectiveActive > 0 || effectiveIdle > 0)) {
      await attendance.recomputeDay(employeeId, targetDateKey, nowMs).catch(() => {});
    }
  } catch (err) {
    console.error('[desktop/heartbeat] session update error:', err);
  }

  // 8. Record Application & Domain-Level Website Usage
  //    Recorded whenever the employee is doing verified work (in-office OR remote/WFH),
  //    active, within working/flexible hours, and app tracking is enabled.
  const entries = [];
  const domainEntries = [];
  if (isVerifiedWork && status === 'ACTIVE' && targetWithinWorkingHours && appTrackingEnabled) {
    const appBreakdown = req.body?.appBreakdown;
    let hasBreakdownEntries = false;
    if (appBreakdown && typeof appBreakdown === 'object') {
      const merged = new Map();
      for (const [name, secs] of Object.entries(appBreakdown)) {
        const trimmed = normalizeIncomingAppName(name);
        const s = parseInt(secs, 10) || 0;
        if (trimmed && trimmed !== 'unknown.exe' && s > 0) {
          merged.set(trimmed, (merged.get(trimmed) || 0) + s);
          hasBreakdownEntries = true;
        }
      }
      for (const [name, seconds] of merged.entries()) {
        entries.push({ name, seconds });
      }
    }
    if (!hasBreakdownEntries) {
      const singleApp = normalizeIncomingAppName(req.body?.currentApp);
      if (singleApp && singleApp !== 'unknown.exe') {
        entries.push({ name: singleApp, seconds: effectiveActive || 60 });
      } else if (effectiveActive > 0) {
        entries.push({ name: 'Desktop Active', seconds: effectiveActive });
      }
    }

    // Structured domain-level telemetry (Chromium Extension + Native Windows ETW/IP-Helper)
    const rawDomains = req.body?.domainBreakdown;
    if (Array.isArray(rawDomains)) {
      for (const item of rawDomains) {
        if (!item || typeof item !== 'object') continue;
        const cleanDomain = sanitizeDomainName(item.domain);
        const appLabel = String(item.appName || 'Browser').trim().slice(0, 64) || 'Browser';
        const secs = Math.max(0, parseInt(item.seconds, 10) || 0);
        const rx = Math.max(0, parseInt(item.bytesRx, 10) || 0);
        const tx = Math.max(0, parseInt(item.bytesTx, 10) || 0);
        const conns = Math.max(0, parseInt(item.connectionsCount, 10) || 0);
        const srcRaw = String(item.source || 'EXTENSION').toUpperCase();
        const source = ['EXTENSION', 'ETW_NET', 'TITLE'].includes(srcRaw) ? srcRaw : 'EXTENSION';
        if (cleanDomain && secs > 0) {
          domainEntries.push({ domain: cleanDomain, appName: appLabel, source, seconds: secs, bytesRx: rx, bytesTx: tx, connectionsCount: conns });
        }
      }
    }

    // Backfill structured domain rows if an older agent sent "domain.com (Chrome)" in appBreakdown without domainBreakdown
    if (domainEntries.length === 0) {
      for (const e of entries) {
        const parsed = extractDomainFromAppLabel(e.name);
        if (parsed) {
          domainEntries.push({
            domain: parsed.domain,
            appName: parsed.browser,
            source: 'TITLE',
            seconds: e.seconds,
            bytesRx: 0,
            bytesTx: 0,
            connectionsCount: 0,
          });
        }
      }
    }
  }

  for (const entry of entries) {
    const appUsageId = `app_${deviceId}_${targetDateKey}_${crypto.createHash('md5').update(entry.name).digest('hex').slice(0, 8)}`;
    try {
      const existingApp = await db.prepare('SELECT id, active_seconds FROM workstation_app_usage WHERE device_id = ? AND session_date = ? AND app_name = ?').get(deviceId, targetDateKey, entry.name);
      if (existingApp) {
        await db.prepare(`
          UPDATE workstation_app_usage
          SET active_seconds = active_seconds + ?, last_used_at = GREATEST(COALESCE(last_used_at, 0), ?)
          WHERE id = ?
        `).run(entry.seconds, eventAtMs, existingApp.id);
      } else {
        await db.prepare(`
          INSERT INTO workstation_app_usage (id, employee_id, device_id, session_date, app_name, active_seconds, last_used_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(appUsageId, employeeId, deviceId, targetDateKey, entry.name, entry.seconds, eventAtMs);
      }
    } catch (err) {
      console.error('[desktop/heartbeat] app_usage error:', err);
    }
  }

  for (const dEntry of domainEntries) {
    const domId = `dom_${deviceId}_${targetDateKey}_${crypto.createHash('md5').update(`${dEntry.domain}|${dEntry.appName}`).digest('hex').slice(0, 10)}`;
    try {
      await db.prepare(`
        INSERT INTO workstation_domain_usage (
          id, employee_id, device_id, session_date, domain, app_name, source,
          active_seconds, bytes_rx, bytes_tx, connections_count, last_visited_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (device_id, session_date, domain, app_name) DO UPDATE SET
          active_seconds = workstation_domain_usage.active_seconds + EXCLUDED.active_seconds,
          bytes_rx = workstation_domain_usage.bytes_rx + EXCLUDED.bytes_rx,
          bytes_tx = workstation_domain_usage.bytes_tx + EXCLUDED.bytes_tx,
          connections_count = GREATEST(workstation_domain_usage.connections_count, EXCLUDED.connections_count),
          source = CASE WHEN EXCLUDED.source = 'EXTENSION' THEN 'EXTENSION' ELSE workstation_domain_usage.source END,
          last_visited_at = GREATEST(workstation_domain_usage.last_visited_at, EXCLUDED.last_visited_at)
      `).run(
        domId,
        employeeId,
        deviceId,
        targetDateKey,
        dEntry.domain,
        dEntry.appName,
        dEntry.source,
        dEntry.seconds,
        dEntry.bytesRx,
        dEntry.bytesTx,
        dEntry.connectionsCount,
        eventAtMs,
      );
    } catch (err) {
      // Tolerate environments where migration 044 has not yet run
      if (!String(err?.message || '').includes('workstation_domain_usage')) {
        console.error('[desktop/heartbeat] domain_usage error:', err.message);
      }
    }
  }

  // 9. Fetch updated daily summary and sync break records
  const sessionRow = await db.prepare('SELECT * FROM workstation_sessions WHERE device_id = ? AND session_date = ?').get(deviceId, dateKey);

  const breakRecords = await db.prepare(`
    SELECT * FROM break_records WHERE employee_id = ? AND date_key = ? ORDER BY started_at ASC
  `).all(employeeId, dateKey);

  let totalBreakSecondsFromRecords = 0;
  let hasOpenBreak = false;
  let breakAlreadyTaken = false;
  let openBreakRecord = null;

  for (const br of breakRecords) {
    if (br.ended_at) {
      const mins = br.actual_minutes != null ? br.actual_minutes : Math.round((br.ended_at - br.started_at) / 60000);
      totalBreakSecondsFromRecords += (mins * 60);
      breakAlreadyTaken = true;
    } else {
      hasOpenBreak = true;
      openBreakRecord = br;
      const elapsedSecs = Math.max(0, Math.round((nowMs - br.started_at) / 1000));
      totalBreakSecondsFromRecords += elapsedSecs;
    }
  }

  const effectiveBreakSeconds = Math.max(sessionRow ? (sessionRow.break_seconds || 0) : 0, totalBreakSecondsFromRecords);

  if (sessionRow && (sessionRow.break_seconds || 0) < effectiveBreakSeconds) {
    try {
      await db.prepare('UPDATE workstation_sessions SET break_seconds = ? WHERE id = ?').run(effectiveBreakSeconds, sessionRow.id);
    } catch (_) {}
  }

  const breakPermittedMinutes = openBreakRecord ? (openBreakRecord.permitted_minutes || 30) : (sched.permittedBreakMinutes || 30);
  const breakStartedAt = openBreakRecord ? openBreakRecord.started_at : null;
  const breakRemainingSeconds = openBreakRecord
    ? Math.max(0, (breakPermittedMinutes * 60) - Math.round((nowMs - openBreakRecord.started_at) / 1000))
    : 0;

  // Office presence time (phone app + Wi-Fi/BSSID verification) -- a
  // deliberately separate figure from this agent's own activeSeconds above.
  // The desktop agent only knows keyboard/mouse activity on THIS machine;
  // presence is tracked independently via presence_events and is what the HR
  // dashboard and payroll actually use. Surfaced here so the desktop widget
  // can show both side by side instead of an employee only ever seeing the
  // (often lower) workstation-only figure with no context for the gap.
  // Every "today" figure comes from the shared day view, the same object the
  // phone and the dashboard display. The legacy fields below are filled from
  // it too, so agents older than 1.0.58 (which compute their own figures from
  // activeSeconds / officePresenceMinutes) show the same worked time.
  let officePresenceMinutes = null;
  let officePresenceFormatted = null;
  let shift = shiftProgress(sched, 0);
  let dayDerived = null;
  let day = null;
  try {
    dayDerived = await attendance.deriveDay(employeeId, dateKey, nowMs);
    day = dayDerived.day;
    officePresenceMinutes = day.workedMinutes;
    officePresenceFormatted = day.workedFormatted;
    shift = shiftFromDay(day, sched);
  } catch (err) {
    console.error('[desktop/heartbeat] day view failed:', err.message);
  }

  // Check if an authorized HR stream request is active (requested within last 25s)
  const liveScreenDisabled = await liveView.isDisabledForEmployee(employeeId, nowMs).catch(() => false);
  let liveStreamRequested = false;
  if (!liveScreenDisabled) {
    try {
      const isLeaseActive = await liveView.leaseActive(deviceId, nowMs, { fresh: true });
      if (isLeaseActive && !outsideWorkingHours && !hasOpenBreak && !isManualBreak) {
        liveStreamRequested = true;
      }
    } catch (_) {}
  }

  res.json({
    status: 'SUCCESS',
    workstationStatus: status,
    inOffice,
    locationVerdict,
    appTrackingEnabled,
    outsideWorkingHours,
    onLeave,
    // Today's namaz the agent notifies for (Islamabad, Hanafi Asr), so each
    // laptop shows its notification at the exact minute (domain/namaz.js).
    namaz: namazForAgent(dateKey, sched, onLeave),
    // What this laptop's time is being booked as right now, so the widget can
    // say plainly when it isn't counting (instead of ticking a local counter
    // the server never credits, then snapping back to the real figure).
    // COUNTED only when the shared day view is actually counting. Before the
    // shift starts (worked time counts from the shift start) a verified laptop
    // is BEFORE_SHIFT: agents up to 1.0.57 tick a local timer only on COUNTED,
    // so this stops them showing seconds that snap back to 0 every heartbeat.
    creditState: outsideWorkingHours ? 'OUTSIDE_HOURS'
      : status === 'ON_BREAK' ? 'ON_BREAK'
      : status === 'AWAY' ? 'AWAY'
      : status === 'IDLE' ? 'IDLE'
      : !isVerifiedWork ? 'UNVERIFIED'
      : (day && !day.counting)
        ? ((day.shiftStartAt && nowMs < day.shiftStartAt) ? 'BEFORE_SHIFT' : 'NOT_COUNTING')
      : 'COUNTED',
    liveStreamRequested,
    // Where to listen for an instant live-view request (see lib/liveDoorbell.js).
    // null when Supabase Realtime isn't configured or live screen is disabled for this employee.
    liveView: {
      protocol: 2,
      disabled: liveScreenDisabled,
      realtime: liveScreenDisabled ? null : liveDoorbell.clientConfigFor(deviceId),
    },
    shiftWindow: {
      isWorkingDay: sched.isWorkingDay,
      startTime: sched.startTime,
      endTime: sched.endTime,
    },
    today: {
      dateKey,
      checkInTime: day ? day.checkIn : null,
      // Worked time, for older agents that display max(activeSeconds, presence).
      activeSeconds: day ? day.workedMinutes * 60 : 0,
      laptopActiveSeconds: sessionRow ? sessionRow.active_seconds : 0,
      unverifiedSeconds: sessionRow ? (sessionRow.unverified_seconds || 0) : 0,
      idleSeconds: day ? day.idleMinutes * 60 : 0,
      breakSeconds: day ? day.breakMinutes * 60 : effectiveBreakSeconds,
      onBreak: Boolean(hasOpenBreak),
      breakAlreadyTaken: breakAlreadyTaken && !hasOpenBreak,
      breakPermittedMinutes,
      breakStartedAt,
      breakRemainingSeconds,
      officePresenceMinutes,
      officePresenceFormatted,
      shiftTargetMinutes: shift.targetMinutes,
      shiftBreakIncludedMinutes: shift.breakIncludedMinutes,
      shiftExcessBreakMinutes: shift.excessBreakMinutes,
      shiftProgressPercent: shift.percent,
      shiftRemainingMinutes: shift.remainingMinutes,
      shiftRemainingFormatted: shift.remainingFormatted,
      // The shared day view (1.0.58+ display only this).
      day,
    },
    policy: {
      idleThresholdMinutes: idleThresholdMins,
      lockScreenGraceMinutes: lockGraceMins,
      approvedWorkProcesses: approvedProcesses,
      screenshotPolicy: {
        // Off on a leave day: nobody should be watched while not at work.
        enabled: screenshotEnabled && !onLeave,
        intervalMinutes: screenshotIntervalMinutes,
        mode: screenshotMode,
      },
    },
  });
});

// ---------------------------------------------------------------------------
// POST /api/desktop/sync-batch
// Flushes offline-queued heartbeats chronologically with idempotency protection
// ---------------------------------------------------------------------------
router.post('/sync-batch', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const { events = [] } = req.body || {};

  if (!Array.isArray(events) || events.length === 0) {
    return res.json({ status: 'SUCCESS', syncedEventIds: [] });
  }

  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);
  const srcIp = req.ip || req.socket.remoteAddress || '';
  const sched = await schedule.resolve(employeeId, dateKey);

  const syncedEventIds = [];
  // Days whose presence changed: each is recomputed after the batch (a queue
  // can hold yesterday's heartbeats, not only today's).
  const daysToRecompute = new Set();
  // Each event is judged by ITS day's schedule and remote status, not today's.
  const workRow = await db.prepare('SELECT work_mode, remote_allowed FROM employees WHERE id = ?').get(employeeId);
  const remoteByMode = Boolean(workRow && (workRow.work_mode === 'REMOTE' || workRow.work_mode === 'HYBRID' || workRow.remote_allowed === 1));
  const dayInfo = new Map();
  const infoFor = async (dk) => {
    if (!dayInfo.has(dk)) {
      dayInfo.set(dk, {
        sched: dk === dateKey ? sched : await schedule.resolve(employeeId, dk),
        remote: remoteByMode || await schedule.wfhOn(employeeId, dk),
      });
    }
    return dayInfo.get(dk);
  };

  // Sort events chronologically to preserve accurate playback
  const sortedEvents = [...events].sort(
    (a, b) => (Number(a.observedAt || a.createdAt || a.created_at || 0) - Number(b.observedAt || b.createdAt || b.created_at || 0))
  );

  for (const evt of sortedEvents) {
    const eventId = evt.eventId || evt.event_id;
    if (eventId) {
      const dedupe = await db.prepare('SELECT event_id FROM desktop_heartbeat_dedupe WHERE event_id = ?').get(eventId);
      if (dedupe) {
        syncedEventIds.push(eventId);
        continue;
      }
      try {
        await db.prepare('INSERT INTO desktop_heartbeat_dedupe (event_id, device_id, received_at) VALUES (?, ?, ?)')
          .run(eventId, deviceId, nowMs);
      } catch (_) {}
    }

    const evtObserved = Number(evt.observedAt || evt.createdAt || evt.created_at || nowMs);
    const evtDateKey = T.dateKey(evtObserved);
    const effectiveSsid = evt.ssid || evt.connectedSsid || null;

    // Verify location based on BSSID, SSID, and over-the-air beacon snapshot stored in the offline payload
    const locationVerdict = presence.classifyLocation({
      bssid: evt.connectedBssid,
      ssid: effectiveSsid,
      visibleOfficeBssids: evt.visibleOfficeBssids || [],
      srcIp,
      localIp: evt.localIp,
      source: 'APP',
    });
    const inOffice = locationVerdict === 'OFFICE';
    const { sched: evSched, remote: isRemote } = await infoFor(evtDateKey);
    // A remote / WFH employee's queued work counts from their own network, as
    // their live heartbeats do (it used to be parked as unverified and lost).
    const verified = inOffice || isRemote;

    const numActive = Math.max(0, parseInt(evt.activeSeconds || evt.active_seconds, 10) || 0);
    const numIdle = Math.max(0, parseInt(evt.idleSeconds || evt.idle_seconds, 10) || 0);

    const evFlexOrOt = Boolean(evSched.flexibleHours || evSched.overtimeCounted);
    const shiftStart = evSched.flexibleHours ? T.startOfDay(evtDateKey) : ((evSched.scheduledStartAt || evtObserved) - 15 * 60 * 1000);
    const shiftEnd = evFlexOrOt ? T.endOfDay(evtDateKey) : ((evSched.scheduledEndAt || evtObserved) + 15 * 60 * 1000);
    const isWithinHours = evSched.isWorkingDay && (evtObserved >= shiftStart && evtObserved <= shiftEnd);

    let effectiveActive = 0;
    let addUnverified = 0;

    if (verified && isWithinHours) {
      effectiveActive = numActive;
      try {
        const evOut = await selectClockOut.get(employeeId, evtDateKey);
        if (evOut && evOut.source === 'SYSTEM' && evtObserved < Number(evOut.created_at || Infinity)) {
          await reconcileReplaySystemClockOut(evOut, evtDateKey, evtObserved, evSched);
        }
        await presence.recordEvent({
          employeeId,
          deviceId,
          source: 'APP',
          srcIp,
          localIp: evt.localIp,
          bssid: evt.connectedBssid,
          ssid: effectiveSsid,
          visibleOfficeBssids: evt.visibleOfficeBssids || [],
          observedAt: evtObserved,
          location: inOffice ? 'OFFICE' : 'REMOTE_VERIFIED',
          note: `Desktop Agent (Offline Synced${inOffice ? '' : ' - Remote'})`,
        });
        daysToRecompute.add(evtDateKey);
      } catch (_) {}
    } else if (!verified && isWithinHours) {
      addUnverified = numActive;
    }

    // Idle inside the Friday prayer hour counts as active, as in the live heartbeat.
    let idleToAdd = numIdle;
    const prayerIdle = Math.min(numIdle, Math.round((await idleExemptMs(deviceId, evtDateKey, evtObserved - (numActive + numIdle) * 1000, evtObserved)) / 1000));
    if (prayerIdle > 0 && isWithinHours) {
      idleToAdd -= prayerIdle;
      if (verified) effectiveActive += prayerIdle; else addUnverified += prayerIdle;
    }

    const existing = await db.prepare('SELECT * FROM workstation_sessions WHERE device_id = ? AND session_date = ?').get(deviceId, evtDateKey);
    if (existing) {
      await db.prepare(`
        UPDATE workstation_sessions
        SET active_seconds = active_seconds + ?,
            idle_seconds = idle_seconds + ?,
            unverified_seconds = CASE WHEN ? = 1 THEN 0 ELSE COALESCE(unverified_seconds, 0) + ? END,
            last_heartbeat_at = ?,
            updated_at = ?
        WHERE id = ?
      `).run(effectiveActive, idleToAdd, verified ? 1 : 0, addUnverified, nowMs, nowMs, existing.id);
    } else {
      const sessionId = `ws_${deviceId}_${evtDateKey}_${crypto.randomUUID().slice(0, 8)}`;
      await db.prepare(`
        INSERT INTO workstation_sessions (
          id, device_id, employee_id, status, session_date,
          active_seconds, idle_seconds, break_seconds, unverified_seconds, lock_state,
          connected_bssid, in_office, last_heartbeat_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sessionId, deviceId, employeeId, 'ACTIVE', evtDateKey,
        effectiveActive, idleToAdd, 0, addUnverified, 'UNLOCKED',
        evt.connectedBssid, inOffice ? 1 : (isRemote ? 2 : 0), nowMs, evtObserved, nowMs
      );
    }

    if (eventId) syncedEventIds.push(eventId);
  }

  for (const dk of daysToRecompute) {
    try {
      await presence.recomputeDay(employeeId, dk, nowMs);
    } catch (_) {}
  }

  const sessionRow = await db.prepare('SELECT * FROM workstation_sessions WHERE device_id = ? AND session_date = ?').get(deviceId, dateKey);
  const emp = await db.prepare('SELECT app_tracking_enabled FROM employees WHERE id = ?').get(employeeId);
  const appTrackingEnabled = emp ? emp.app_tracking_enabled !== 0 : true;

  const shiftStart = (sched.scheduledStartAt || nowMs) - 15 * 60 * 1000;
  const shiftEnd = (sched.scheduledEndAt || nowMs) + 15 * 60 * 1000;
  const leaveToday = sched.isWorkingDay ? await schedule.leaveOn(employeeId, dateKey) : null;
  const onLeave = Boolean(leaveToday && leaveToday.fullDay);
  const isWithinWorkingHours = sched.isWorkingDay && !onLeave && (nowMs >= shiftStart && nowMs <= shiftEnd);
  const outsideWorkingHours = !isWithinWorkingHours;

  // Same shared day view as the heartbeat (see there).
  let officePresenceMinutes = null;
  let officePresenceFormatted = null;
  let shift = shiftProgress(sched, 0);
  let day = null;
  try {
    day = (await attendance.deriveDay(employeeId, dateKey, nowMs)).day;
    officePresenceMinutes = day.workedMinutes;
    officePresenceFormatted = day.workedFormatted;
    shift = shiftFromDay(day, sched);
  } catch (_) {}

  res.json({
    status: 'SUCCESS',
    syncedEventIds,
    count: syncedEventIds.length,
    appTrackingEnabled,
    outsideWorkingHours,
    onLeave,
    namaz: namazForAgent(dateKey, sched, onLeave),
    today: {
      dateKey,
      activeSeconds: day ? day.workedMinutes * 60 : 0,
      laptopActiveSeconds: sessionRow ? sessionRow.active_seconds : 0,
      unverifiedSeconds: sessionRow ? (sessionRow.unverified_seconds || 0) : 0,
      idleSeconds: day ? day.idleMinutes * 60 : 0,
      officePresenceMinutes,
      officePresenceFormatted,
      shiftTargetMinutes: shift.targetMinutes,
      shiftBreakIncludedMinutes: shift.breakIncludedMinutes,
      shiftExcessBreakMinutes: shift.excessBreakMinutes,
      shiftProgressPercent: shift.percent,
      shiftRemainingMinutes: shift.remainingMinutes,
      shiftRemainingFormatted: shift.remainingFormatted,
      day,
    },
  });
});

// ---------------------------------------------------------------------------
// POST /api/desktop/break
// ---------------------------------------------------------------------------
router.post('/break', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const { onBreak = true, reason = '', startedAt: reqStartedAt } = req.body || {};
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);
  const newStatus = onBreak ? 'ON_BREAK' : 'ACTIVE';

  let breakStartedAt = null;
  let breakPermittedMinutes = 30;
  let breakDueBackAt = null;

  let atMs = nowMs;
  if (reqStartedAt && Number.isFinite(Number(reqStartedAt))) {
    const customAt = Number(reqStartedAt);
    if (customAt <= nowMs && customAt >= (nowMs - 60 * 60 * 1000)) {
      atMs = customAt;
    }
  }

  const A = require('../domain/attendance');
  const events = require('../events');
  try {
    if (onBreak) {
      const result = await A.startBreak(employeeId, atMs);
      if (!result.ok) {
        return res.status(400).json({
          status: 'ERROR',
          code: result.reason,
          message: result.message || 'You have already taken your permitted 30-minute break for today. Only one break is permitted per working day.',
        });
      }
      breakStartedAt = result.startedAt || atMs;
      breakPermittedMinutes = result.permittedMinutes || 30;
      breakDueBackAt = result.dueBackAt || (atMs + breakPermittedMinutes * 60 * 1000);
    } else {
      const result = await A.endBreak(employeeId, nowMs);
      if (!result.ok && result.reason !== 'NOT_ON_BREAK') {
        return res.status(400).json({
          status: 'ERROR',
          code: result.reason,
          message: 'Could not resume work.',
        });
      }
    }
    await A.recomputeDay(employeeId, dateKey, nowMs);
    const P = require('../domain/presence');
    await P.recomputeDay(employeeId, dateKey, nowMs);

    await db.prepare(`
      UPDATE workstation_sessions
      SET status = ?, updated_at = ?
      WHERE employee_id = ? AND session_date = ?
    `).run(newStatus, nowMs, employeeId, dateKey);

    await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
      .run(nowMs, onBreak ? 'MANUAL_BREAK_STARTED' : 'MANUAL_BREAK_ENDED', employeeId, employeeName, reason || (onBreak ? 'Employee paused work session' : 'Employee resumed work session'));

    try {
      events.broadcast('PRESENCE_UPDATED', { employeeId, dateKey });
    } catch (_) {}
    await liveDoorbell.ringDesktopsOf(employeeId, { exceptDeviceId: deviceId });
  } catch (err) {
    console.warn('[desktop/break] break state sync note:', err.message);
    return res.status(500).json({ status: 'ERROR', message: err.message });
  }

  res.json({
    status: 'SUCCESS',
    workstationStatus: newStatus,
    onBreak,
    breakStartedAt,
    breakPermittedMinutes,
    breakDueBackAt,
  });
});

// ---------------------------------------------------------------------------
// GET /api/desktop/break-state
// Read-only: what the agent asks when its doorbell says the break changed on
// another device (the phone). Writes nothing, unlike a heartbeat.
// ---------------------------------------------------------------------------
router.get('/break-state', requireDevice, async (req, res) => {
  const { employeeId } = req.auth;
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);
  try {
    const [open, taken, sched] = await Promise.all([
      // Today's only: a break left open on an earlier day is not a break now.
      db.prepare('SELECT * FROM break_records WHERE employee_id = ? AND date_key = ? AND ended_at IS NULL').get(employeeId, dateKey),
      db.prepare('SELECT id FROM break_records WHERE employee_id = ? AND date_key = ? AND ended_at IS NOT NULL LIMIT 1').get(employeeId, dateKey),
      schedule.resolve(employeeId, dateKey),
    ]);
    const permitted = open ? (open.permitted_minutes || 30) : (sched.permittedBreakMinutes || 30);
    res.json({
      status: 'SUCCESS',
      onBreak: Boolean(open),
      breakAlreadyTaken: Boolean(taken) && !open,
      breakStartedAt: open ? Number(open.started_at) : null,
      breakPermittedMinutes: permitted,
      breakDueBackAt: open ? Number(open.started_at) + permitted * 60 * 1000 : null,
      breakRemainingSeconds: open
        ? Math.max(0, permitted * 60 - Math.round((nowMs - Number(open.started_at)) / 1000))
        : null,
    });
  } catch (err) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/desktop/agent-stopped
// Sent by the agent when someone chooses Exit. The agent may be closed -- it
// is the employee's machine -- but the gap must be on the record rather than
// looking like missing data: it lands in the movements feed HR already reads,
// and the day's workstation status says the agent was stopped.
// ---------------------------------------------------------------------------
router.post('/agent-stopped', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);
  const reason = String((req.body && req.body.reason) || 'Exited from the tray menu').slice(0, 200);
  try {
    await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
      .run(nowMs, 'DESKTOP_AGENT_STOPPED', employeeId, employeeName, reason);
    await db.prepare(`
      UPDATE workstation_sessions SET status = 'AGENT_STOPPED', updated_at = ?
      WHERE device_id = ? AND session_date = ?
    `).run(nowMs, deviceId, dateKey);
    await audit({
      actor: `device:${deviceId}`, action: 'DESKTOP_AGENT_STOPPED',
      targetType: 'employee', targetId: employeeId, note: reason,
    });
    try {
      require('../events').broadcast('PRESENCE_UPDATED', { employeeId, dateKey });
    } catch (_) {}
    res.json({ status: 'SUCCESS' });
  } catch (err) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/desktop/unpair
// The agent's hidden developer option: this laptop gives up its pairing so it
// can be paired again with a fresh code. Revokes only THIS device (the phone is
// untouched) and leaves it on the record. A device whose token is already
// invalid can't call this; it simply clears its pairing locally.
// ---------------------------------------------------------------------------
router.post('/unpair', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const nowMs = T.now();
  try {
    await tx(async () => {
      await db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowMs, deviceId);
      await db.prepare('UPDATE device_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL').run(nowMs, deviceId);
      await require('../domain/bindings').revokeForDevice(deviceId, 'Unpaired from the desktop agent');
      await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
        .run(nowMs, 'DESKTOP_AGENT_UNPAIRED', employeeId, employeeName, 'Laptop unpaired from the desktop agent (developer option)');
      await audit({
        actor: `device:${deviceId}`, action: 'DESKTOP_AGENT_UNPAIRED',
        targetType: 'employee', targetId: employeeId,
        note: 'Unpaired from the agent\'s developer option',
      });
    });
    res.json({ status: 'SUCCESS' });
  } catch (err) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/desktop/debug/heartbeats/:deviceId  (admin)
// What each recent heartbeat sent and what was credited (before the cap), to
// find where laptop counters exceed wall-clock time.
// ---------------------------------------------------------------------------
router.get('/debug/heartbeats/:deviceId', requireAdmin, (req, res) => {
  res.json({ status: 'SUCCESS', heartbeats: heartbeatLog.get(req.params.deviceId) || [] });
});

// ---------------------------------------------------------------------------
// POST /api/desktop/resume
// Undo a mistaken End shift the same day (see attendance.resumeDay).
// ---------------------------------------------------------------------------
router.post('/resume', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const nowMs = T.now();
  try {
    const r = await attendance.resumeDay(employeeId, { nowMs, actor: `device:${deviceId}` });
    if (!r.ok) return res.status(409).json({ status: 'ERROR', code: r.reason, message: r.message });
    await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
      .run(nowMs, 'SHIFT_RESUMED', employeeId, employeeName, 'Employee resumed the shift from the Desktop Agent');
    res.json({ status: 'SUCCESS', message: 'Shift resumed.', resumedAt: T.displayTime(nowMs) });
  } catch (err) {
    console.error('[desktop/resume] error:', err);
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/desktop/checkout
// ---------------------------------------------------------------------------
router.post('/checkout', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);

  try {
    // An End shift on arrival or before the shift (people pressed it every
    // morning on arriving) is refused rather than ending the day.
    const refusal = await attendance.selfClockOutRefusal(employeeId, nowMs);
    if (refusal) {
      await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
        .run(nowMs, 'END_SHIFT_REFUSED', employeeId, employeeName, `End shift from the Desktop Agent refused: ${refusal.message}`);
      return res.status(409).json({ status: 'ERROR', code: refusal.reason, message: refusal.message });
    }

    const sessionRow = await db.prepare(
      'SELECT id FROM workstation_sessions WHERE device_id = ? AND session_date = ?'
    ).get(deviceId, dateKey);

    if (sessionRow) {
      await db.prepare(
        "UPDATE workstation_sessions SET status = 'CHECKED_OUT', updated_at = ? WHERE id = ?"
      ).run(nowMs, sessionRow.id);
    }

    // A real clock-out, so every app agrees the day is over and nothing more
    // is credited. (It used to record a presence event, which only extended
    // the day.)
    await attendance.clockOut(employeeId, {
      atMs: nowMs, dateKey, source: 'DESKTOP_AGENT', deviceId, actor: `device:${deviceId}`, nowMs,
    });

    await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
      .run(nowMs, 'SHIFT_CHECKED_OUT', employeeId, employeeName, 'Employee completed shift via Desktop Agent');

    res.json({
      status: 'SUCCESS',
      message: 'Checked out shift successfully.',
      checkedOutAt: T.displayTime(nowMs),
    });
  } catch (err) {
    console.error('[desktop/checkout] error:', err);
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/desktop/anomaly
// ---------------------------------------------------------------------------
router.post('/anomaly', requireDevice, async (req, res) => {
  const { employeeId, employeeName, deviceId } = req.auth;
  const { processName, windowTitle, durationSeconds = 0, notes = '' } = req.body || {};

  if (!processName) {
    return res.status(400).json({ status: 'ERROR', message: 'processName is required' });
  }
  if (isBogusProcessOrAppString(processName)) {
    return res.status(200).json({ status: 'IGNORED', reason: 'system_null_asn' });
  }

  const nowMs = T.now();
  const anomalyId = 'anom_' + crypto.randomBytes(8).toString('hex');

  try {
    await db.prepare(`
      INSERT INTO process_anomalies (
        id, employee_id, device_id, process_name, window_title, duration_seconds, detected_at, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      anomalyId,
      employeeId,
      deviceId,
      String(processName).slice(0, 100),
      windowTitle ? String(windowTitle).slice(0, 200) : null,
      parseInt(durationSeconds, 10) || 0,
      nowMs,
      notes ? String(notes).slice(0, 300) : null
    );

    await db.prepare('INSERT INTO movements (at, type, employee_id, employee_name, details) VALUES (?,?,?,?,?)')
      .run(nowMs, 'UNAPPROVED_PROCESS_ALERT', employeeId, employeeName, `Unapproved process "${processName}" active for ${Math.round(durationSeconds / 60)}m`);
  } catch (err) {
    console.error('[desktop/anomaly] insert error:', err);
  }

  res.status(201).json({ status: 'SUCCESS', anomalyId });
});

// ---------------------------------------------------------------------------
// GET /api/desktop/status
// ---------------------------------------------------------------------------
router.get('/status', requireDevice, async (req, res) => {
  const { employeeId, employeeName, employeeRole, deviceId } = req.auth;
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);

  const sessionRow = await db.prepare('SELECT * FROM workstation_sessions WHERE device_id = ? AND session_date = ?').get(deviceId, dateKey);
  const idleThresholdMins = parseInt(await getOrgSetting('idle_threshold_minutes', '5'), 10) || 5;
  const lockGraceMins = parseInt(await getOrgSetting('lock_screen_grace_minutes', '5'), 10) || 5;
  const approvedProcesses = await getOrgSetting('approved_work_processes', '');

  res.json({
    status: 'SUCCESS',
    employee: { id: employeeId, name: employeeName, role: employeeRole },
    deviceId,
    workstation: sessionRow || {
      status: 'OFFLINE',
      active_seconds: 0,
      idle_seconds: 0,
      break_seconds: 0,
      in_office: 0,
      lock_state: 'UNLOCKED',
    },
    policy: {
      idleThresholdMinutes: idleThresholdMins,
      lockScreenGraceMinutes: lockGraceMins,
      approvedWorkProcesses: approvedProcesses,
    },
  });
});

// Base64 JPEG ceiling for one live frame. The agent targets well under this;
// the cap keeps one oversized frame from blowing Upstash's per-request limit.
const MAX_FRAME_BASE64_CHARS = 900 * 1024;

function agentVersionOf(req) {
  const v = String(req.get('x-agent-version') || '').trim();
  return /^[0-9A-Za-z.+-]{1,32}$/.test(v) ? v : null;
}

// ---------------------------------------------------------------------------
// GET /api/desktop/stream-status
// Asked by the agent when its doorbell rings (agent v1.0.32+), or on a timer
// by older agents, to find out whether HR is actually waiting for a stream.
// ---------------------------------------------------------------------------
router.get('/stream-status', requireDevice, async (req, res) => {
  const { employeeId, deviceId } = req.auth;
  const nowMs = T.now();

  try {
    if (await liveView.isDisabledForEmployee(employeeId, nowMs)) {
      return res.json({ status: 'SUCCESS', liveStreamRequested: false, isPermitted: false, disabled: true });
    }
    // Always fresh here: this is the call that starts a stream, so a lease
    // cached from before the request was made must not answer "no".
    const requested = await liveView.leaseActive(deviceId, nowMs, { fresh: true });
    if (!requested) {
      // The idle case (older agents ask every 20s): one query, nothing else.
      return res.json({ status: 'SUCCESS', liveStreamRequested: false });
    }
    const permission = await liveView.permission(employeeId, deviceId, nowMs);
    const liveStreamRequested = Boolean(permission.isPermitted);

    // "Laptop notified" for the viewer.
    await liveFrame.setAck(deviceId, nowMs);

    res.json({
      status: 'SUCCESS',
      liveStreamRequested,
      isPermitted: permission.isPermitted,
      onBreak: permission.onBreak,
      outsideWorkingHours: permission.outsideWorkingHours,
    });
  } catch (err) {
    res.json({ status: 'SUCCESS', liveStreamRequested: false });
  }
});

// ---------------------------------------------------------------------------
// POST /api/desktop/live-hello
// The agent reports what it supports when its doorbell subscription comes up,
// so the viewer can say "this laptop runs an older agent" instead of spinning.
// ---------------------------------------------------------------------------
router.post('/live-hello', requireDevice, async (req, res) => {
  const { deviceId } = req.auth;
  const body = req.body || {};
  await liveFrame.setAgentInfo(deviceId, {
    version: agentVersionOf(req),
    doorbell: Boolean(body.doorbell),
    capture: typeof body.capture === 'string' ? body.capture.slice(0, 24) : null,
  });
  res.json({ status: 'SUCCESS' });
});

// ---------------------------------------------------------------------------
// POST /api/desktop/stream-frame
// Ingests real-time transient screen frames from the workstation agent.
//
// Body: { frameBase64 } for a new frame, or { keepalive: true } when the
// screen hasn't changed since the last frame. The response's `continue` tells
// the agent whether anyone is still watching, so it needs no separate status
// polling while streaming and stops within a frame of the viewer closing.
// ---------------------------------------------------------------------------
router.post('/stream-frame', requireDevice, async (req, res) => {
  const { employeeId, deviceId } = req.auth;
  const { frameBase64, keepalive } = req.body || {};
  const nowMs = T.now();

  let cleanFrame = null;
  if (!keepalive) {
    if (!frameBase64 || typeof frameBase64 !== 'string') {
      return res.status(400).json({ status: 'ERROR', message: 'frameBase64 string is required.' });
    }
    cleanFrame = frameBase64.trim();
    const isValidImage = (cleanFrame.startsWith('/9j/') || cleanFrame.startsWith('iVBOR') || cleanFrame.startsWith('data:image/')) && cleanFrame.length > 200;
    if (!isValidImage) {
      return res.status(400).json({ status: 'ERROR', message: 'Invalid or unsupported image frame format.' });
    }
    if (cleanFrame.length > MAX_FRAME_BASE64_CHARS) {
      return res.status(413).json({ status: 'ERROR', message: 'Frame too large; send a smaller or lower-quality frame.', continue: true });
    }
  }

  try {
    // Privacy Safeguard: reject frames immediately if employee is on break or outside office hours
    const permission = await liveView.permission(employeeId, deviceId, nowMs);
    if (!permission.isPermitted) {
      await liveFrame.clearFrame(deviceId);
      return res.json({
        status: 'PAUSED',
        continue: false,
        reason: permission.disabled ? 'DISABLED' : (permission.onBreak ? 'ON_BREAK' : 'OUTSIDE_HOURS'),
        message: 'Workstation screen telemetry paused for privacy.'
      });
    }

    const watching = await liveView.leaseActive(deviceId, nowMs);
    if (!watching) {
      await liveFrame.clearFrame(deviceId);
      return res.json({ status: 'SUCCESS', continue: false });
    }

    // The frame bytes go to Redis, never Postgres -- see lib/liveFrame.js.
    if (cleanFrame) {
      await liveFrame.setFrame(deviceId, cleanFrame, nowMs);
    } else {
      await liveFrame.markAlive(deviceId, nowMs);
    }

    res.json({ status: 'SUCCESS', continue: true });
  } catch (err) {
    console.error('[desktop/stream-frame] error:', err);
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/desktop/screenshot
// Ingests periodic screen captures, uploads to Supabase S3, and records metadata
// ---------------------------------------------------------------------------
router.post('/screenshot', requireDevice, async (req, res) => {
  const { employeeId, deviceId } = req.auth;
  const { frameBase64, activeApp = null, windowTitle = null, captureStatus = 'SUCCESS' } = req.body || {};
  const nowMs = T.now();
  const dateKey = T.dateKey(nowMs);

  if (!frameBase64 || typeof frameBase64 !== 'string') {
    return res.status(400).json({ status: 'ERROR', message: 'frameBase64 string is required.' });
  }

  let cleanBase64 = frameBase64.trim();
  let mimeType = 'image/jpeg';
  if (cleanBase64.startsWith('data:image/jpeg;base64,')) {
    cleanBase64 = cleanBase64.slice('data:image/jpeg;base64,'.length);
  } else if (cleanBase64.startsWith('data:image/png;base64,')) {
    cleanBase64 = cleanBase64.slice('data:image/png;base64,'.length);
    mimeType = 'image/png';
  }

  const isValidImage = (cleanBase64.startsWith('/9j/') || cleanBase64.startsWith('iVBOR')) && cleanBase64.length > 200;
  if (!isValidImage) {
    return res.status(400).json({ status: 'ERROR', message: 'Invalid or unsupported image format.' });
  }

  // Privacy Safeguard: reject frames if employee is on break or outside working hours
  const activeBreak = await db.prepare(
    'SELECT id FROM break_records WHERE employee_id = ? AND ended_at IS NULL'
  ).get(employeeId);

  const sched = await schedule.resolve(employeeId, dateKey);
  const shiftStartThreshold = (sched.scheduledStartAt || nowMs) - 15 * 60 * 1000;
  const shiftEndThreshold = (sched.scheduledEndAt || nowMs) + 15 * 60 * 1000;
  const isWithinWorkingHours = sched.isWorkingDay && (nowMs >= shiftStartThreshold && nowMs <= shiftEndThreshold);

  if (activeBreak || !isWithinWorkingHours) {
    return res.json({
      status: 'PAUSED',
      reason: activeBreak ? 'ON_BREAK' : 'OUTSIDE_HOURS',
      message: 'Workstation screen capture paused for privacy.'
    });
  }

  try {
    await ensureScreenshotsTable();
    const buffer = Buffer.from(cleanBase64, 'base64');
    const fileSizeBytes = buffer.length;
    const shotId = `shot_${employeeId}_${nowMs}_${crypto.randomUUID().slice(0, 6)}`;
    const ext = mimeType === 'image/png' ? 'png' : 'jpg';
    const storageKey = `screenshots/${employeeId}/${dateKey}/${nowMs}_${deviceId}.${ext}`;

    const storage = require('../domain/storage');
    const saveResult = await storage.saveScreenshot({
      key: storageKey,
      buffer,
      mimeType,
    });

    await db.prepare(`
      INSERT INTO workstation_screenshots (
        id, employee_id, device_id, date_key, captured_at,
        storage_path, file_size_bytes, mime_type, active_app,
        window_title, capture_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      shotId, employeeId, deviceId, dateKey, nowMs,
      saveResult.storageKey || storageKey, fileSizeBytes, mimeType,
      activeApp, windowTitle, captureStatus, nowMs
    );

    res.json({
      status: 'SUCCESS',
      shotId,
      fileSizeBytes,
      storagePath: storageKey,
    });
  } catch (err) {
    console.error('[desktop/screenshot] error:', err);
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

module.exports = router;
