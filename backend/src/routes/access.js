// Account and access administration. Super admins only (enforced by the
// dashboard gate, which maps /api/access to "super admin required"; the legacy
// admin key is accepted too, as the break-glass bootstrap).

const express = require('express');
const router = express.Router();

const { requireUserOrAdminKey } = require('../middleware/auth');
const dashAccess = require('../domain/dashboardAccess');
const accounts = require('../domain/accounts');
const rbac = require('../domain/rbac');

router.use(requireUserOrAdminKey());

function fail(res, err) {
  const status = err.status || 400;
  if (!err.status) console.error('[access]', err.message);
  res.status(status).json({ status: 'ERROR', code: err.code || 'BAD_REQUEST', message: err.message });
}

const actorOf = req => (req.auth && req.auth.actor) || 'admin-key';

router.get('/tabs', (req, res) => {
  res.json({ status: 'SUCCESS', tabs: dashAccess.TABS, profiles: accounts.PROFILES });
});

router.get('/users', async (req, res) => {
  try {
    res.json({ status: 'SUCCESS', users: await accounts.listAccounts() });
  } catch (err) { fail(res, err); }
});

router.post('/users', async (req, res) => {
  try {
    const { email, displayName, profile, tabs, employeeId } = req.body || {};
    const created = await accounts.createAccount({
      email, displayName, profile, tabs, employeeId: employeeId || null, actor: actorOf(req),
    });
    res.status(201).json({ status: 'SUCCESS', account: created });
  } catch (err) { fail(res, err); }
});

router.put('/users/:id/access', async (req, res) => {
  try {
    const { profile, tabs } = req.body || {};
    res.json({ status: 'SUCCESS', ...(await accounts.updateAccess(req.params.id, { profile, tabs }, actorOf(req))) });
  } catch (err) { fail(res, err); }
});

router.post('/users/:id/reset-password', async (req, res) => {
  try {
    res.json({ status: 'SUCCESS', ...(await accounts.resetPassword(req.params.id, actorOf(req))) });
  } catch (err) { fail(res, err); }
});

router.post('/users/:id/active', async (req, res) => {
  try {
    res.json({ status: 'SUCCESS', ...(await accounts.setActive(req.params.id, !!(req.body || {}).active, actorOf(req))) });
  } catch (err) { fail(res, err); }
});

// Sign out everywhere, for one account.
router.post('/users/:id/revoke-sessions', async (req, res) => {
  try {
    res.json({ status: 'SUCCESS', revoked: await rbac.revokeAllSessions(req.params.id) });
  } catch (err) { fail(res, err); }
});

module.exports = router;
