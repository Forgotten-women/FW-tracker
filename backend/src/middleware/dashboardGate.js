// Server-side enforcement of per-tab dashboard access.
//
// Runs before every /api router. A request carrying an X-Session-Token (an
// account login) is authenticated here and checked against the user's tab
// access; the rest of the API then treats it as already authorised. Requests
// without that header (devices, sensors, the legacy admin key, CI) pass
// through untouched, so nothing else changes behaviour.
//
// Default-deny: a path that no tab claims is refused unless the user has full
// access, so a route added later is closed to restricted users until it is
// mapped in domain/dashboardAccess.js.

const rbac = require('../domain/rbac');
const dashAccess = require('../domain/dashboardAccess');

function deny(res, status, code, message, extra = {}) {
  return res.status(status).json({ status: 'ERROR', code, message, ...extra });
}

async function dashboardGate(req, res, next) {
  const token = req.headers['x-session-token'];
  if (!token) return next();

  // /api/auth/* does its own authentication (login has no session yet, and a
  // user who must change their password has to reach change-password).
  const path = req.originalUrl.split('?')[0];
  if (path === '/api/auth' || path.startsWith('/api/auth/')) return next();

  let user;
  try {
    user = await rbac.resolveSession(token);
  } catch (err) {
    return next(err);
  }
  if (!user) return deny(res, 401, 'NO_SESSION', 'Your session has ended. Please sign in again.');

  if (user.mustChangePassword) {
    return deny(res, 403, 'PASSWORD_CHANGE_REQUIRED', 'Change your temporary password to continue.');
  }

  const decision = dashAccess.authorize(
    { roles: user.roles, levels: user.tabAccess }, req.method, path,
  );
  if (!decision.ok) {
    const labels = decision.tabs
      .map(id => dashAccess.TABS.find(t => t.id === id)?.label || id);
    const what = decision.needed === 'edit' ? 'make changes in' : 'view';
    const message = decision.reason === 'ACCESS_ADMIN_ONLY'
      ? 'Only a super admin can manage accounts and access.'
      : labels.length
        ? `You do not have access to ${what} ${labels.join(' / ')}.`
        : 'You do not have access to this part of the dashboard.';
    return deny(res, 403, 'FORBIDDEN', message, { reason: decision.reason, tabs: decision.tabs });
  }

  req.dashboardAuthorized = true;
  req.auth = { kind: 'user', actor: `user:${user.id}`, ...user };
  next();
}

module.exports = { dashboardGate };
