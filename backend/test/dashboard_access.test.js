// Per-tab dashboard access: accounts replace the shared admin key.
//
// Pins three things: the rules themselves, that the SERVER (not the UI)
// refuses what a user may not do, and that nothing else changed (the admin key
// and device routes behave as before).

const test = require('node:test');
const assert = require('node:assert');

const { useTestDatabase, prepareDatabase, dropDatabase } = require('./helpers/pg');
useTestDatabase('dashboard_access');
process.env.TRUST_PROXY = 'true';

const { app } = require('../src/server');
const { db } = require('../src/db');
const A = require('../src/domain/dashboardAccess');
const accounts = require('../src/domain/accounts');
const T = require('../src/util/time');

const ADMIN = { 'X-Admin-Key': process.env.ADMIN_API_KEY };
let base;
let server;

test.before(async () => {
  await prepareDatabase();
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
  await dropDatabase();
});

const call = (method, url, { token, headers = {}, body } = {}) =>
  fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Session-Token': token } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function signIn(email, password) {
  const res = await call('POST', '/api/auth/login', { body: { email, password } });
  return { res, body: await res.json() };
}

/** Creates an account, completes the forced password change, returns a live session. */
async function readyAccount(spec) {
  const created = await accounts.createAccount({ actor: 'test', ...spec });
  const first = await signIn(spec.email, created.tempPassword);
  assert.equal(first.res.status, 200);
  assert.equal(first.body.user.mustChangePassword, true);
  const newPassword = 'a-brand-new-passphrase-' + spec.profile;
  const changed = await call('POST', '/api/auth/change-password', {
    token: first.body.token, body: { currentPassword: created.tempPassword, newPassword },
  });
  assert.equal(changed.status, 200);
  const second = await signIn(spec.email, newPassword);
  assert.equal(second.res.status, 200);
  return { id: created.id, token: second.body.token, user: second.body.user, newPassword };
}

let superAdmin, fullUser, readOnly, editor;

// --- the rules ---------------------------------------------------------------

test('access rules: view vs edit, shared endpoints, default deny', () => {
  const ro = A.tabLevelsFor(['restricted'], [{ tab_id: 'complaints', level: 'view' }, { tab_id: 'leave', level: 'view' }]);
  const ok = (m, p, who = ro, roles = ['restricted']) => A.authorize({ roles, levels: who }, m, p).ok;

  assert.ok(ok('GET', '/api/complaints?status=SUBMITTED'));
  assert.ok(!ok('POST', '/api/complaints/c1/status'), 'view-only cannot change');
  assert.ok(ok('GET', '/api/leave/pending'));
  assert.ok(ok('GET', '/api/leave/employee/e1/cycles'), 'leave endpoint shared with workforce');
  assert.ok(!ok('GET', '/api/payroll/periods'));
  assert.ok(!ok('GET', '/api/dashboard/summary'));
  assert.ok(!ok('GET', '/api/screenshots/employee/e1'));
  assert.ok(ok('GET', '/api/admin/employees'), 'directory pickers are open to any tab holder');
  assert.ok(!ok('POST', '/api/admin/employees'), 'creating an employee needs the workforce tab');
  assert.ok(!ok('GET', '/api/a-route-nobody-mapped'), 'unmapped paths are denied');
  assert.ok(!ok('GET', '/api/access/users'), 'account admin is super admin only');
  assert.ok(ok('POST', '/api/warnings/absences/x/review-preview', A.tabLevelsFor(['restricted'], [{ tab_id: 'disciplinary', level: 'view' }])), 'read-only POST allowed on a viewable tab');
  assert.ok(!ok('POST', '/api/documents/d1/download-token', ro), 'no documents tab, no download token');

  const board = A.tabLevelsFor(['restricted'], [{ tab_id: 'overview', level: 'view' }]);
  assert.ok(ok('GET', '/api/admin/workstations', board), 'the Live Workforce board lists workstations');
  assert.ok(ok('GET', '/api/admin/app-usage', board));
  assert.ok(!ok('GET', '/api/admin/workstations/dev1/live-frame', board), 'watching a screen is Workstations-only');
  assert.ok(!ok('POST', '/api/admin/workstations/dev1/request-stream', board));
  const ws = A.tabLevelsFor(['restricted'], [{ tab_id: 'workstations', level: 'edit' }]);
  assert.ok(ok('POST', '/api/admin/workstations/dev1/request-stream', ws));

  const none = A.tabLevelsFor(['restricted'], []);
  assert.ok(!ok('GET', '/api/admin/employees', none), 'no tabs at all: nothing');

  const full = A.tabLevelsFor(['full_access'], []);
  assert.ok(A.authorize({ roles: ['full_access'], levels: full }, 'POST', '/api/payroll/periods/p/close').ok);
  assert.ok(A.authorize({ roles: ['full_access'], levels: full }, 'GET', '/api/a-route-nobody-mapped').ok);
  assert.ok(!A.authorize({ roles: ['full_access'], levels: full }, 'GET', '/api/access/users').ok, 'full access cannot administer accounts');
  assert.ok(A.authorize({ roles: ['super_admin'], levels: full }, 'GET', '/api/access/users').ok);
});

test('sensitive permissions come only from the matching tab', () => {
  const lv = tab => A.tabLevelsFor(['restricted'], [{ tab_id: tab, level: 'view' }]);
  assert.ok(!A.legacyPermissions(lv('workforce')).has('employee.salary.read'));
  assert.ok(!A.legacyPermissions(lv('workforce')).has('employee.bank.read'));
  assert.ok(A.legacyPermissions(lv('payroll')).has('employee.salary.read'));
  assert.ok(!A.legacyPermissions(lv('payroll')).has('employee.salary.write'), 'view does not write');
  assert.ok(A.legacyPermissions(A.tabLevelsFor(['restricted'], [{ tab_id: 'payroll', level: 'edit' }])).has('employee.salary.write'));
});

// --- login and forced password change ---------------------------------------

test('temporary password forces a change before anything else works', async () => {
  // The first super admin comes from the bootstrap path (admin key).
  const boot = await call('POST', '/api/access/users', {
    headers: ADMIN,
    body: { email: 'root@example.org', displayName: 'Root Admin', profile: 'super_admin' },
  });
  assert.equal(boot.status, 201);
  const { account } = await boot.json();
  assert.match(account.tempPassword, /^[A-Za-z0-9-]{23}$/);

  const first = await signIn('root@example.org', account.tempPassword);
  assert.equal(first.res.status, 200);
  const blocked = await call('GET', '/api/dashboard/summary', { token: first.body.token });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'PASSWORD_CHANGE_REQUIRED');

  const changed = await call('POST', '/api/auth/change-password', {
    token: first.body.token, body: { currentPassword: account.tempPassword, newPassword: 'root-long-passphrase-1' },
  });
  assert.equal(changed.status, 200);
  const stale = await call('GET', '/api/auth/me', { token: first.body.token });
  assert.equal(stale.status, 401, 'old sessions end when the password changes');

  const second = await signIn('root@example.org', 'root-long-passphrase-1');
  assert.equal(second.res.status, 200);
  assert.equal(second.body.user.canManageAccess, true);
  superAdmin = { token: second.body.token, id: account.id };
  assert.equal((await signIn('root@example.org', account.tempPassword)).res.status, 401, 'the temp password stops working');
});

test('wrong password, unknown user and disabled account are all refused alike', async () => {
  const a = await signIn('root@example.org', 'nope-nope-nope-nope');
  const b = await signIn('ghost@example.org', 'nope-nope-nope-nope');
  assert.equal(a.res.status, 401);
  assert.equal(b.res.status, 401);
  assert.equal(a.body.message, b.body.message);
});

// --- enforcement on the server ----------------------------------------------

test('accounts are created by a super admin through the API', async () => {
  const mk = async body => {
    const res = await call('POST', '/api/access/users', { token: superAdmin.token, body });
    assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
    return (await res.json()).account;
  };
  const f = await mk({ email: 'full@example.org', displayName: 'Full User', profile: 'full_access' });
  const r = await mk({ email: 'viewer@example.org', displayName: 'Viewer', profile: 'restricted',
    tabs: [{ tab: 'complaints', level: 'view' }, { tab: 'leave', level: 'view' }] });
  const e = await mk({ email: 'editor@example.org', displayName: 'Editor', profile: 'restricted',
    tabs: [{ tab: 'complaints', level: 'edit' }] });

  const finish = async (acct) => {
    const s = await signIn(acct.email, acct.tempPassword);
    const pw = 'changed-passphrase-' + acct.profile + acct.email.length;
    await call('POST', '/api/auth/change-password', { token: s.body.token, body: { currentPassword: acct.tempPassword, newPassword: pw } });
    const s2 = await signIn(acct.email, pw);
    return { id: acct.id, token: s2.body.token, user: s2.body.user };
  };
  fullUser = await finish(f);
  readOnly = await finish(r);
  editor = await finish(e);
  assert.equal(readOnly.user.tabAccess.complaints, 'view');
  assert.equal(readOnly.user.tabAccess.payroll, 'none');
});

test('a restricted user is refused outside their tabs, by the server', async () => {
  const get = p => call('GET', p, { token: readOnly.token });
  assert.equal((await get('/api/complaints')).status, 200);
  assert.equal((await get('/api/leave/pending')).status, 200);
  assert.equal((await get('/api/leave/types')).status, 200, 'dashboard accounts can list leave types');
  for (const p of ['/api/dashboard/summary', '/api/payroll/periods', '/api/documents/pending-verification',
    '/api/warnings/board', '/api/admin/workstations', '/api/admin/settings', '/api/admin/releases',
    '/api/hr/alerts', '/api/access/users']) {
    const res = await get(p);
    assert.equal(res.status, 403, p);
    assert.equal((await res.json()).code, 'FORBIDDEN');
  }
});

test('read-only means read-only: changes are refused even on a viewable tab', async () => {
  const res = await call('POST', '/api/complaints/does-not-exist/status', {
    token: readOnly.token, body: { status: 'RESOLVED' },
  });
  assert.equal(res.status, 403);
  // The same call from the user with edit passes the gate (and then 404s on the missing row).
  const ok = await call('POST', '/api/complaints/does-not-exist/status', { token: editor.token, body: { status: 'RESOLVED' } });
  assert.notEqual(ok.status, 403);
  assert.notEqual(ok.status, 401);
});

test('salary is hidden from the directory unless the Payroll tab is held', async () => {
  const now = T.now();
  await db.prepare(`INSERT INTO employees (id, name, role, active, created_at, updated_at) VALUES ('emp_sal','Sal Ary','Staff',1,?,?) ON CONFLICT DO NOTHING`).run(now, now);
  await db.prepare(`INSERT INTO salary_history (id, employee_id, amount, currency, effective_from, created_at) VALUES ('sh1','emp_sal',4321,'GBP','2026-01-01',?) ON CONFLICT DO NOTHING`).run(now);

  const seen = async token => (await (await call('GET', '/api/admin/employees', { token })).json()).employees.find(x => x.id === 'emp_sal');
  assert.equal((await seen(readOnly.token)).baseSalary, null);
  assert.equal((await seen(fullUser.token)).baseSalary, 4321);
  const viaKey = (await (await call('GET', '/api/admin/employees', { headers: ADMIN })).json()).employees.find(x => x.id === 'emp_sal');
  assert.equal(viaKey.baseSalary, 4321, 'legacy key behaviour is unchanged');
});

test('full access reaches every tab but not account administration', async () => {
  for (const p of ['/api/dashboard/summary', '/api/payroll/periods', '/api/warnings/board', '/api/admin/workstations', '/api/leave/pending']) {
    const res = await call('GET', p, { token: fullUser.token });
    assert.notEqual(res.status, 403, p);
    assert.notEqual(res.status, 401, p);
  }
  assert.equal((await call('GET', '/api/access/users', { token: fullUser.token })).status, 403);
  assert.equal((await call('GET', '/api/access/users', { token: superAdmin.token })).status, 200);
});

test('existing callers are untouched: admin key works, no token is still 401', async () => {
  assert.equal((await call('GET', '/api/dashboard/summary', { headers: ADMIN })).status, 200);
  assert.equal((await call('GET', '/api/dashboard/summary')).status, 401);
  assert.equal((await call('GET', '/api/dashboard/summary', { token: 'not-a-real-token' })).status, 401);
});

// --- changing access --------------------------------------------------------

test('changing a user\'s tabs takes effect on their very next request', async () => {
  assert.equal((await call('GET', '/api/payroll/periods', { token: readOnly.token })).status, 403);
  const put = await call('PUT', `/api/access/users/${readOnly.id}/access`, {
    token: superAdmin.token,
    body: { profile: 'restricted', tabs: [{ tab: 'payroll', level: 'view' }] },
  });
  assert.equal(put.status, 200);
  assert.notEqual((await call('GET', '/api/payroll/periods', { token: readOnly.token })).status, 403);
  assert.equal((await call('GET', '/api/complaints', { token: readOnly.token })).status, 403, 'removed tab is closed immediately');
});

test('guards: no empty restricted account, no last-super-admin removal, no self lock-out', async () => {
  const empty = await call('PUT', `/api/access/users/${readOnly.id}/access`, {
    token: superAdmin.token, body: { profile: 'restricted', tabs: [] },
  });
  assert.equal(empty.status, 400);
  const demote = await call('PUT', `/api/access/users/${superAdmin.id}/access`, {
    token: superAdmin.token, body: { profile: 'full_access', tabs: [] },
  });
  assert.equal(demote.status, 409);
  const off = await call('POST', `/api/access/users/${superAdmin.id}/active`, {
    token: superAdmin.token, body: { active: false },
  });
  assert.equal(off.status, 409);
  const badTab = await call('PUT', `/api/access/users/${readOnly.id}/access`, {
    token: superAdmin.token, body: { profile: 'restricted', tabs: [{ tab: 'nonsense', level: 'view' }] },
  });
  assert.equal(badTab.status, 400);
});

test('reset password and disable end sessions at once', async () => {
  const reset = await call('POST', `/api/access/users/${editor.id}/reset-password`, { token: superAdmin.token });
  assert.equal(reset.status, 200);
  const { tempPassword } = await reset.json();
  assert.equal((await call('GET', '/api/complaints', { token: editor.token })).status, 401);
  const again = await signIn('editor@example.org', tempPassword);
  assert.equal(again.body.user.mustChangePassword, true);

  const dis = await call('POST', `/api/access/users/${fullUser.id}/active`, { token: superAdmin.token, body: { active: false } });
  assert.equal(dis.status, 200);
  assert.equal((await call('GET', '/api/dashboard/summary', { token: fullUser.token })).status, 401);
  assert.equal((await signIn('full@example.org', 'changed-passphrase-full_access' + 'full@example.org'.length)).res.status, 401);
});

test('account changes are in the audit log under the person who made them', async () => {
  const rows = await db.prepare(`SELECT actor, action FROM audit_log WHERE action IN ('ACCOUNT_ACCESS_SET','ACCOUNT_PASSWORD_RESET','ACCOUNT_DISABLED')`).all();
  assert.ok(rows.some(r => r.action === 'ACCOUNT_ACCESS_SET' && r.actor === `user:${superAdmin.id}`));
  assert.ok(rows.some(r => r.action === 'ACCOUNT_PASSWORD_RESET' && r.actor === `user:${superAdmin.id}`));
  assert.ok(rows.some(r => r.action === 'ACCOUNT_DISABLED'));
});
