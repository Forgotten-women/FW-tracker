// Centralized Notifications Engine. Spec Section 22.
//
// Manages targeted notifications for both employees (mobile push & feed) and
// HR / Administrators (dashboard drawer, badges, and real-time SSE broadcasts).

const crypto = require('crypto');
const { db, audit } = require('../db');
const events = require('../events');
const T = require('../util/time');

let hasDedupeColumn = null;
async function supportsDedupeColumn() {
  if (hasDedupeColumn !== null) return hasDedupeColumn;
  try {
    const row = await db.prepare(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'notifications' AND column_name = 'dedupe_key' LIMIT 1"
    ).get();
    hasDedupeColumn = Boolean(row);
  } catch {
    hasDedupeColumn = false;
  }
  return hasDedupeColumn;
}

/**
 * Creates a notification record and broadcasts it over SSE.
 *
 * When `dedupeKey` is supplied, the notification is durably deduplicated in
 * PostgreSQL (`ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`).
 * If another tick or process already created the notification for that key,
 * this returns `{ duplicate: true, ... }` and suppresses both SSE and email.
 *
 * @param {Object} opts
 * @param {string|null} opts.employeeId - If set, targets the employee.
 * @param {string|null} opts.userId - If set, targets a specific HR user; if both employeeId and userId are null, targets all HR users.
 * @param {string} opts.category - LEAVE | CORRECTION | ABSENCE | DOCUMENT | WARNING | HR_ALERT | ATTENDANCE | BREAK
 * @param {string} opts.title - Short descriptive title.
 * @param {string} opts.body - Actionable details (falls back to opts.message if provided).
 * @param {string} [opts.severity='info'] - info | warning | urgent
 * @param {string|null} [opts.link=null] - Deep link or action identifier (e.g. '/leave', 'corr_123', 'doc_456').
 * @param {string|null} [opts.dedupeKey=null] - Optional durable idempotency key (e.g. 'checkout-reminder:emp_1:2026-12-17').
 * @param {boolean} [opts.sendEmail=true] - Whether to also trigger email delivery when targeted to an employee.
 * @param {number} [opts.nowMs=T.now()] - Timestamp
 */
async function notify({
  employeeId = null,
  userId = null,
  category,
  title,
  body,
  message,
  severity = 'info',
  link = null,
  dedupeKey = null,
  sendEmail = true,
  nowMs = T.now(),
}) {
  const effectiveBody = body !== undefined && body !== null ? String(body) : String(message || '');
  const id = 'ntf_' + crypto.randomBytes(8).toString('hex');
  const cleanDedupeKey = dedupeKey ? String(dedupeKey).trim() : null;

  if (cleanDedupeKey && await supportsDedupeColumn()) {
    const inserted = await db.prepare(`
      INSERT INTO notifications (id, employee_id, user_id, category, title, body, severity, link, dedupe_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
      RETURNING id
    `).get(id, employeeId, userId, category, title, effectiveBody, severity, link, cleanDedupeKey, nowMs);

    if (!inserted || !inserted.id) {
      return {
        id: null,
        duplicate: true,
        dedupeKey: cleanDedupeKey,
        employeeId,
        userId,
        category,
        title,
        body: effectiveBody,
      };
    }
  } else {
    if (cleanDedupeKey) {
      // Fallback check if migration 044 has not run yet in an older environment
      const existing = await db.prepare(`
        SELECT id FROM notifications
        WHERE employee_id IS NOT DISTINCT FROM ? AND category = ? AND title = ? AND created_at >= ?
        LIMIT 1
      `).get(employeeId, category, title, T.startOfDay(T.dateKey(nowMs)));
      if (existing) {
        return {
          id: existing.id,
          duplicate: true,
          dedupeKey: cleanDedupeKey,
          employeeId,
          userId,
          category,
          title,
          body: effectiveBody,
        };
      }
    }
    await db.prepare(`
      INSERT INTO notifications (id, employee_id, user_id, category, title, body, severity, link, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, employeeId, userId, category, title, effectiveBody, severity, link, nowMs);
  }

  const payload = {
    id,
    employeeId,
    userId,
    category,
    title,
    body: effectiveBody,
    severity,
    link,
    dedupeKey: cleanDedupeKey,
    createdAt: nowMs,
    at: T.displayTime(nowMs),
    date: T.dateKey(nowMs),
    read: false,
    dismissed: false,
  };

  // Broadcast in real-time over SSE for live desktop dashboard reception
  try {
    events.broadcast('NOTIFICATION', payload);
  } catch (_) {}

  // If targeted to an employee, dispatch notification email in background if configured
  if (employeeId && sendEmail !== false && category !== 'BREAK') {
    try {
      const mailer = require('./mailer');
      mailer.sendNotificationEmail({
        employeeId,
        category,
        title,
        body: effectiveBody,
        severity,
        link,
        nowMs,
      }).catch(err => {
        console.warn('[notifications] Email dispatch warning:', err?.message);
      });
    } catch (_) {}
  }

  return payload;
}

/**
 * When the employee's newest live notification was created (epoch ms), or 0.
 * Returned with every phone ping so the phone only fetches its notification
 * list when something new has arrived, instead of on every ping.
 */
async function latestForEmployee(employeeId) {
  const row = await db.prepare(
    'SELECT MAX(created_at) AS at FROM notifications WHERE employee_id = ? AND dismissed_at IS NULL'
  ).get(employeeId);
  return Number(row && row.at) || 0;
}

/**
 * Lists notifications for an employee.
 */
async function listForEmployee(employeeId, { includeDismissed = false, limit = 100 } = {}) {
  const rows = await db.prepare(`
    SELECT * FROM notifications
    WHERE employee_id = ? ${includeDismissed ? '' : 'AND dismissed_at IS NULL'}
    ORDER BY created_at DESC LIMIT ?
  `).all(employeeId, limit);

  const unreadCount = (await db.prepare(`
    SELECT COUNT(*) c FROM notifications
    WHERE employee_id = ? AND read_at IS NULL AND dismissed_at IS NULL
  `).get(employeeId)).c;

  return {
    unreadCount,
    notifications: rows.map(present),
  };
}

/**
 * Lists notifications for HR / Admins.
 * If userId is provided, returns user-specific and broadcast HR notifications.
 */
async function listForHr(userId = null, { includeDismissed = false, limit = 100 } = {}) {
  const rows = userId
    ? await db.prepare(`
        SELECT * FROM notifications
        WHERE (user_id = ? OR (user_id IS NULL AND employee_id IS NULL))
        ${includeDismissed ? '' : 'AND dismissed_at IS NULL'}
        ORDER BY created_at DESC LIMIT ?
      `).all(userId, limit)
    : await db.prepare(`
        SELECT * FROM notifications
        WHERE employee_id IS NULL
        ${includeDismissed ? '' : 'AND dismissed_at IS NULL'}
        ORDER BY created_at DESC LIMIT ?
      `).all(limit);

  const unreadCount = userId
    ? (await db.prepare(`
        SELECT COUNT(*) c FROM notifications
        WHERE (user_id = ? OR (user_id IS NULL AND employee_id IS NULL))
          AND read_at IS NULL AND dismissed_at IS NULL
      `).get(userId)).c
    : (await db.prepare(`
        SELECT COUNT(*) c FROM notifications
        WHERE employee_id IS NULL AND read_at IS NULL AND dismissed_at IS NULL
      `).get()).c;

  return {
    unreadCount,
    notifications: rows.map(present),
  };
}

/**
 * Marks notifications as read.
 */
async function markAsRead({ id = null, employeeId = null, userId = null, nowMs = T.now() } = {}) {
  if (id) {
    if (employeeId) {
      await db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND employee_id = ? AND read_at IS NULL')
        .run(nowMs, id, employeeId);
    } else if (userId) {
      await db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND (user_id = ? OR user_id IS NULL) AND read_at IS NULL')
        .run(nowMs, id, userId);
    } else {
      await db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL')
        .run(nowMs, id);
    }
  } else {
    // Mark all unread as read
    if (employeeId) {
      await db.prepare('UPDATE notifications SET read_at = ? WHERE employee_id = ? AND read_at IS NULL')
        .run(nowMs, employeeId);
    } else if (userId) {
      await db.prepare('UPDATE notifications SET read_at = ? WHERE (user_id = ? OR user_id IS NULL) AND read_at IS NULL')
        .run(nowMs, userId);
    } else {
      await db.prepare('UPDATE notifications SET read_at = ? WHERE employee_id IS NULL AND read_at IS NULL')
        .run(nowMs);
    }
  }
}

/**
 * Dismisses a notification (hides from feed).
 */
async function dismiss({ id, employeeId = null, userId = null, nowMs = T.now() }) {
  if (employeeId) {
    await db.prepare('UPDATE notifications SET dismissed_at = ? WHERE id = ? AND employee_id = ?')
      .run(nowMs, id, employeeId);
  } else if (userId) {
    await db.prepare('UPDATE notifications SET dismissed_at = ? WHERE id = ? AND (user_id = ? OR user_id IS NULL)')
      .run(nowMs, id, userId);
  } else {
    await db.prepare('UPDATE notifications SET dismissed_at = ? WHERE id = ?')
      .run(nowMs, id);
  }
}

function present(n) {
  return {
    id: n.id,
    employeeId: n.employee_id,
    userId: n.user_id,
    category: n.category,
    title: n.title,
    body: n.body,
    severity: n.severity,
    link: n.link,
    at: T.displayTime(n.created_at),
    date: T.dateKey(n.created_at),
    createdAt: n.created_at,
    read: !!n.read_at,
    dismissed: !!n.dismissed_at,
  };
}

module.exports = {
  notify,
  latestForEmployee,
  listForEmployee,
  listForHr,
  markAsRead,
  dismiss,
  present,
};
