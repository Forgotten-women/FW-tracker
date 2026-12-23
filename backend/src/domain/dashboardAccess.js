// Per-tab access control for the HR dashboard.
//
// Every dashboard user gets, for each tab, one of:  none | view | edit.
//
//   super_admin  every tab at edit, plus the Access Control screen
//   full_access  every tab at edit, no Access Control screen
//   restricted   only the tabs listed in user_tab_access (configurable by a
//                super admin): "view" is read-only, "edit" allows changes
//
// The server enforces this on every request (see middleware/dashboardGate.js);
// the dashboard only uses the same data to hide what the user cannot open.
//
// This file is pure (no database access) so it can be unit-tested directly.

const TABS = [
  { id: 'overview',     label: 'Live Workforce' },
  { id: 'workstations', label: 'Workstations & Screen Capture' },
  { id: 'leave',        label: 'Leave & Holidays' },
  { id: 'disciplinary', label: 'Disciplinary & Warnings' },
  { id: 'documents',    label: 'Document Vault & KYC' },
  { id: 'complaints',   label: 'Employee Concerns' },
  { id: 'workforce',    label: 'Workforce Directory' },
  { id: 'payroll',      label: 'Payroll Prep' },
  { id: 'ota',          label: 'App Releases & OTA' },
  { id: 'settings',     label: 'Settings & Email' },
];
const TAB_IDS = TABS.map(t => t.id);
const LEVELS = ['none', 'view', 'edit'];
const RANK = { none: 0, view: 1, edit: 2 };

const FULL_ROLES = ['super_admin', 'full_access'];
// Roles that may see the whole workforce (employee scoping, see rbac.js).
const DASHBOARD_ROLES = ['super_admin', 'full_access', 'restricted', 'hr'];

/** tab id -> 'none'|'view'|'edit' for a user, from role ids and stored rows. */
function tabLevelsFor(roles = [], rows = []) {
  const levels = Object.fromEntries(TAB_IDS.map(id => [id, 'none']));
  if (roles.some(r => FULL_ROLES.includes(r))) {
    for (const id of TAB_IDS) levels[id] = 'edit';
    return levels;
  }
  // The old built-in 'hr' role predates tabs: it keeps working as full access.
  if (roles.includes('hr')) {
    for (const id of TAB_IDS) levels[id] = 'edit';
    return levels;
  }
  for (const r of rows) {
    if (levels[r.tab_id] !== undefined && RANK[r.level] > RANK[levels[r.tab_id]]) {
      levels[r.tab_id] = r.level;
    }
  }
  return levels;
}

const hasAnyTab = levels => TAB_IDS.some(id => levels[id] !== 'none');
const isFullAccess = levels => TAB_IDS.every(id => levels[id] === 'edit');
const canManageAccess = roles => roles.includes('super_admin');

// --- legacy permissions ------------------------------------------------------
// Older handlers check named permissions (employee.salary.read ...). These are
// derived from the tab levels, so a user never holds a sensitive permission the
// tabs do not give them. Payroll/bank/salary come ONLY from the Payroll tab.

const PERMS = {
  overview:     { view: ['report.read', 'attendance.read', 'employee.read', 'hr.alerts.read'],
                  edit: ['attendance.write', 'attendance.correction.review', 'attendance.import', 'hr.reviews.manage'] },
  workstations: { view: ['employee.read', 'attendance.read'], edit: ['device.manage'] },
  leave:        { view: ['leave.read', 'employee.read'], edit: ['leave.approve', 'leave.write'] },
  disciplinary: { view: ['warning.read', 'employee.read'], edit: ['warning.issue'] },
  documents:    { view: ['document.read', 'employee.identity.read', 'employee.medical.read', 'employee.read'],
                  edit: ['document.write'] },
  complaints:   { view: ['complaint.read'], edit: ['complaint.write'] },
  workforce:    { view: ['employee.read', 'employee.personal.read', 'employee.nextofkin.read'],
                  edit: ['employee.write', 'device.manage'] },
  payroll:      { view: ['payroll.read', 'employee.salary.read', 'employee.bank.read', 'employee.read'],
                  edit: ['payroll.approve', 'employee.salary.write'] },
  ota:          { view: ['report.read'], edit: ['device.manage'] },
  settings:     { view: ['settings.read'], edit: ['settings.write', 'audit.read'] },
};

function legacyPermissions(levels) {
  const out = new Set();
  for (const id of TAB_IDS) {
    const lv = levels[id];
    if (lv === 'none' || !PERMS[id]) continue;
    for (const p of PERMS[id].view) out.add(p);
    if (lv === 'edit') for (const p of PERMS[id].edit) out.add(p);
  }
  return out;
}

// --- route -> tab map --------------------------------------------------------
// First match wins, so more specific prefixes come first. `tabs` is "any of":
// a shared endpoint (an employee's day, used by two tabs) opens for a user who
// holds the needed level on at least one of them. `core: true` means any
// signed-in dashboard user. A path that matches nothing is allowed only for
// full-access users; everyone else is refused (default deny).

const CORE = { core: true };
const ROUTES = [
  { prefix: '/api/admin/sse-ticket',            ...CORE },
  { prefix: '/api/notifications',               ...CORE },
  // Name pickers appear on every tab. Salary fields are stripped in the handler
  // unless the user holds the Payroll tab.
  { prefix: '/api/admin/employees', methods: ['GET'], exact: true, ...CORE },

  { prefix: '/api/dashboard/summary',           tabs: ['overview'] },
  { prefix: '/api/dashboard',                   tabs: ['overview', 'workforce'] },
  { prefix: '/api/hr',                          tabs: ['overview'] },
  { prefix: '/api/admin/export',                tabs: ['overview'] },
  { prefix: '/api/attendance/corrections',      tabs: ['overview'] },
  { prefix: '/api/attendance/live',             tabs: ['overview'] },
  { prefix: '/api/attendance/logs',             tabs: ['overview'] },
  { prefix: '/api/attendance/employee',         tabs: ['overview', 'workforce'] },
  { prefix: '/api/reports/period-adjustment',   tabs: ['overview', 'payroll'] },
  { prefix: '/api/reports',                     tabs: ['overview'] },

  // Watching or stopping a live screen is Workstations-only; the plain list of
  // workstations and app usage also feeds the Live Workforce board.
  { re: /^\/api\/admin\/workstations\/[^/]+\/(live-frame|request-stream|stop-stream)(\/|$)/, tabs: ['workstations'] },
  { prefix: '/api/admin/anomalies',             tabs: ['workstations', 'overview'] },
  { prefix: '/api/admin/app-usage',             tabs: ['workstations', 'overview'] },
  { prefix: '/api/admin/workstations',          tabs: ['workstations', 'overview'] },
  { prefix: '/api/admin/screenshots',           tabs: ['workstations'] },
  { prefix: '/api/screenshots',                 tabs: ['workstations'] },
  { prefix: '/api/admin/devices',               tabs: ['workstations', 'workforce'] },

  { prefix: '/api/leave',                       tabs: ['leave', 'workforce'] },
  { prefix: '/api/warnings/absences',           tabs: ['disciplinary', 'leave', 'overview'] },
  { prefix: '/api/warnings',                    tabs: ['disciplinary'] },
  { prefix: '/api/documents',                   tabs: ['documents', 'workforce'] },
  { prefix: '/api/complaints',                  tabs: ['complaints'] },

  { prefix: '/api/admin/employees',             tabs: ['workforce', 'overview'] },
  { prefix: '/api/admin/former-employees',      tabs: ['workforce'] },
  { prefix: '/api/people',                      tabs: ['workforce', 'overview'] },
  { prefix: '/api/shifts',                      tabs: ['workforce', 'settings'] },

  { prefix: '/api/payroll',                     tabs: ['payroll'] },

  { prefix: '/api/admin/releases',              tabs: ['ota'] },
  { prefix: '/api/releases',                    tabs: ['ota'] },
  { prefix: '/api/admin/email',                 tabs: ['settings'] },
  { prefix: '/api/admin/settings',              tabs: ['settings'] },

  // Account administration: super admins only (checked separately).
  { prefix: '/api/access',                      superOnly: true },
];

// POSTs that only READ. A read-only user may call these on a tab they can view.
const READ_ONLY_POSTS = [
  /\/review-preview$/,
  /\/deficit-period\/(settle|penalty)\/preview$/,
  /\/download-token$/,
];

function matchRoute(path, method = 'GET') {
  const m = String(method).toUpperCase();
  for (const r of ROUTES) {
    if (r.methods && !r.methods.includes(m)) continue;
    if (r.re) { if (r.re.test(path)) return r; continue; }
    const hit = r.exact ? path === r.prefix : (path === r.prefix || path.startsWith(r.prefix + '/'));
    if (hit) return r;
  }
  return null;
}

/** 'view' for reads, 'edit' for anything that changes data. */
function neededLevel(method, path) {
  const m = String(method).toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'view';
  if (m === 'POST' && READ_ONLY_POSTS.some(re => re.test(path))) return 'view';
  return 'edit';
}

/**
 * Decides whether a user may make a request.
 * Returns { ok, needed, tabs, reason } - `tabs` is what would have satisfied it.
 */
function authorize({ roles, levels }, method, rawPath) {
  const path = String(rawPath).split('?')[0].replace(/\/+$/, '') || '/';
  const needed = neededLevel(method, path);
  const route = matchRoute(path, method);

  if (route && route.superOnly) {
    return canManageAccess(roles)
      ? { ok: true, needed, tabs: [] }
      : { ok: false, needed, tabs: [], reason: 'ACCESS_ADMIN_ONLY' };
  }
  if (route && route.core) {
    return hasAnyTab(levels)
      ? { ok: true, needed, tabs: [] }
      : { ok: false, needed, tabs: [], reason: 'NO_TABS' };
  }
  if (!route) {
    // Unmapped path: only full access.
    return isFullAccess(levels)
      ? { ok: true, needed, tabs: [] }
      : { ok: false, needed, tabs: [], reason: 'NOT_MAPPED' };
  }
  const ok = route.tabs.some(t => RANK[levels[t]] >= RANK[needed]);
  return { ok, needed, tabs: route.tabs, reason: ok ? null : 'TAB_FORBIDDEN' };
}

module.exports = {
  TABS, TAB_IDS, LEVELS, FULL_ROLES, DASHBOARD_ROLES, READ_ONLY_POSTS, ROUTES,
  tabLevelsFor, hasAnyTab, isFullAccess, canManageAccess,
  legacyPermissions, authorize, neededLevel, matchRoute,
};
