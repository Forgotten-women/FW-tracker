// Account administration for the dashboard: create people, set what they can
// open, reset passwords, switch accounts off. Used by routes/access.js and by
// the provisioning script.

const crypto = require('crypto');
const { db, tx, audit } = require('../db');
const T = require('../util/time');
const rbac = require('./rbac');
const dashAccess = require('./dashboardAccess');

const PROFILES = ['super_admin', 'full_access', 'restricted'];

class AccessError extends Error {
  constructor(message, code = 'BAD_REQUEST', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Look-alike-free temporary password, e.g. "k7m2p-Qr4xT-9hNvc-Wz3aD". */
function generateTempPassword() {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const parts = [];
    for (let w = 0; w < 4; w++) {
      let s = '';
      for (let i = 0; i < 5; i++) s += alphabet[crypto.randomInt(alphabet.length)];
      parts.push(s);
    }
    const pw = parts.join('-');
    if (rbac.passwordProblems(pw).length === 0) return pw;
  }
}

function profileOf(roles) {
  if (roles.includes('super_admin')) return 'super_admin';
  if (roles.includes('full_access') || roles.includes('hr')) return 'full_access';
  return 'restricted';
}

function cleanTabs(tabs) {
  const out = [];
  for (const t of Array.isArray(tabs) ? tabs : []) {
    if (!t || !dashAccess.TAB_IDS.includes(t.tab)) throw new AccessError(`Unknown tab: ${t && t.tab}`);
    if (t.level === 'none') continue;
    if (!['view', 'edit'].includes(t.level)) throw new AccessError(`Bad level for ${t.tab}: ${t.level}`);
    out.push({ tab: t.tab, level: t.level });
  }
  return out;
}

async function activeSuperAdmins(excludeUserId = null) {
  return (await db.prepare(`
    SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id
    WHERE ur.role_id = 'super_admin' AND u.active = 1
  `).all()).map(r => r.id).filter(id => id !== excludeUserId);
}

async function listAccounts() {
  const users = await db.prepare(`
    SELECT id, email, display_name, employee_id, active, must_change_password,
           failed_attempts, locked_until, last_login_at, created_at
    FROM users ORDER BY display_name
  `).all();
  const roleRows = await db.prepare('SELECT user_id, role_id FROM user_roles').all();
  const tabRows = await db.prepare('SELECT user_id, tab_id, level FROM user_tab_access').all();
  const nowMs = T.now();
  return users.map(u => {
    const roles = roleRows.filter(r => r.user_id === u.id).map(r => r.role_id);
    const rows = tabRows.filter(r => r.user_id === u.id);
    return {
      id: u.id,
      email: u.email,
      displayName: u.display_name,
      employeeId: u.employee_id || null,
      active: !!u.active,
      profile: profileOf(roles),
      tabs: dashAccess.tabLevelsFor(roles, rows),
      mustChangePassword: !!u.must_change_password,
      locked: !!(u.locked_until && Number(u.locked_until) > nowMs),
      lastLoginAt: u.last_login_at ? Number(u.last_login_at) : null,
      createdAt: Number(u.created_at),
    };
  });
}

async function writeAccess(userId, profile, tabs, actor, nowMs) {
  await db.prepare(`DELETE FROM user_roles WHERE user_id = ? AND role_id IN ('super_admin','full_access','restricted','hr')`).run(userId);
  await db.prepare('INSERT INTO user_roles (user_id, role_id, granted_at, granted_by) VALUES (?,?,?,?) ON CONFLICT DO NOTHING')
    .run(userId, profile, nowMs, actor);
  await db.prepare('DELETE FROM user_tab_access WHERE user_id = ?').run(userId);
  if (profile === 'restricted') {
    for (const t of tabs) {
      await db.prepare(`INSERT INTO user_tab_access (user_id, tab_id, level, updated_at, updated_by) VALUES (?,?,?,?,?)`)
        .run(userId, t.tab, t.level, nowMs, actor);
    }
  }
}

async function createAccount({ email, displayName, profile, tabs = [], employeeId = null, actor }) {
  if (!PROFILES.includes(profile)) throw new AccessError('Choose Super admin, Full access or Restricted.');
  const cleaned = cleanTabs(tabs);
  if (profile === 'restricted' && cleaned.length === 0) {
    throw new AccessError('A restricted account needs at least one tab switched on.');
  }
  if (await db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?)').get(String(email || '').trim())) {
    throw new AccessError('An account with that email already exists.', 'DUPLICATE', 409);
  }
  const tempPassword = generateTempPassword();
  const user = await rbac.createUser({
    email, displayName, password: tempPassword, roles: [], employeeId,
    mustChangePassword: true, actor,
  });
  await tx(async () => {
    await writeAccess(user.id, profile, cleaned, actor, T.now());
    await audit({ actor, action: 'ACCOUNT_ACCESS_SET', targetType: 'user', targetId: user.id,
      after: { profile, tabs: cleaned } });
  });
  return { id: user.id, email: user.email, displayName: user.displayName, profile, tempPassword };
}

async function updateAccess(userId, { profile, tabs = [] }, actor) {
  const user = await db.prepare('SELECT id, active FROM users WHERE id = ?').get(userId);
  if (!user) throw new AccessError('No such account.', 'NOT_FOUND', 404);
  if (!PROFILES.includes(profile)) throw new AccessError('Choose Super admin, Full access or Restricted.');
  const cleaned = cleanTabs(tabs);
  if (profile === 'restricted' && cleaned.length === 0) {
    throw new AccessError('A restricted account needs at least one tab switched on.');
  }
  const before = profileOf(await rbac.rolesFor(userId));
  if (before === 'super_admin' && profile !== 'super_admin' && (await activeSuperAdmins(userId)).length === 0) {
    throw new AccessError('This is the last super admin. Make someone else a super admin first.', 'LAST_ADMIN', 409);
  }
  if (actor === `user:${userId}` && before === 'super_admin' && profile !== 'super_admin') {
    throw new AccessError('You cannot remove your own super admin access.', 'SELF_DEMOTION', 409);
  }
  await tx(async () => {
    await writeAccess(userId, profile, cleaned, actor, T.now());
    await audit({ actor, action: 'ACCOUNT_ACCESS_SET', targetType: 'user', targetId: userId,
      before: { profile: before }, after: { profile, tabs: cleaned } });
  });
  return { id: userId, profile };
}

async function resetPassword(userId, actor) {
  const user = await db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  if (!user) throw new AccessError('No such account.', 'NOT_FOUND', 404);
  const tempPassword = generateTempPassword();
  await tx(async () => {
    await db.prepare(`UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0,
                      locked_until = NULL, updated_at = ? WHERE id = ?`)
      .run(rbac.hashPassword(tempPassword), T.now(), userId);
    await rbac.revokeAllSessions(userId);
    await audit({ actor, action: 'ACCOUNT_PASSWORD_RESET', targetType: 'user', targetId: userId });
  });
  return { id: userId, tempPassword };
}

async function setActive(userId, active, actor) {
  const user = await db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  if (!user) throw new AccessError('No such account.', 'NOT_FOUND', 404);
  if (!active) {
    if (actor === `user:${userId}`) throw new AccessError('You cannot switch off your own account.', 'SELF_DEACTIVATION', 409);
    const roles = await rbac.rolesFor(userId);
    if (roles.includes('super_admin') && (await activeSuperAdmins(userId)).length === 0) {
      throw new AccessError('This is the last super admin.', 'LAST_ADMIN', 409);
    }
  }
  await tx(async () => {
    await db.prepare('UPDATE users SET active = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, T.now(), userId);
    if (!active) await rbac.revokeAllSessions(userId);
    await audit({ actor, action: active ? 'ACCOUNT_ENABLED' : 'ACCOUNT_DISABLED', targetType: 'user', targetId: userId });
  });
  return { id: userId, active };
}

module.exports = {
  PROFILES, AccessError, generateTempPassword, profileOf,
  listAccounts, createAccount, updateAccess, resetPassword, setActive,
};
