// Advanced HR API: alert board and performance reviews. Spec sections 20.2,
// 22 and Phase 8. Confirmed 2026-08-27: HR and Super Admin only.

const express = require('express');
const router = express.Router();

const { db } = require('../db');
const { requireUserOrAdminKey, requireEmployeeAccess } = require('../middleware/auth');
const AL = require('../domain/alerts');
const T = require('../util/time');

// GET /api/hr/alerts - the Advanced HR board. Spec 20.2.
router.get('/alerts', requireUserOrAdminKey('hr.alerts.read'), async (req, res) => {
  const alerts = await AL.currentAlerts();
  res.json({
    status: 'SUCCESS',
    summary: AL.summarise(alerts),
    alerts: alerts.map(a => ({
      type: a.type,
      key: a.key,
      targetId: a.targetId || null,
      value: a.value,
      employeeId: a.employeeId,
      employeeName: a.employeeName,
      employeeNumber: a.employeeNumber || null,
      employeeRole: a.employeeRole || null,
      employmentType: a.employmentType || null,
      employmentStatus: a.employmentStatus || null,
      startDate: a.startDate || null,
      probationStartDate: a.probationStartDate || null,
      probationReviewDate: a.probationReviewDate || null,
      contractStartDate: a.contractStartDate || null,
      contractEndDate: a.contractEndDate || null,
      noticePeriodDays: a.noticePeriodDays ?? null,
      documentTitle: a.documentTitle || null,
      documentType: a.documentType || null,
      confidentiality: a.confidentiality || null,
      reviewType: a.reviewType || null,
      reviewNotes: a.reviewNotes || null,
      date: a.date,
      daysUntil: a.daysUntil,
      // Both are given: colour supplements the words, per spec 21, and is never
      // the only signal.
      severity: a.severity,
      title: a.title,
      detail: a.detail,
      overdue: a.daysUntil < 0,
    })),
  });
});

// POST /api/hr/alerts/dismiss - stops an alert showing, until its date changes.
router.post('/alerts/dismiss', requireUserOrAdminKey('hr.alerts.read'), async (req, res) => {
  try {
    const r = await AL.dismissAlert({
      alertKey: req.body?.key,
      value: req.body?.value,
      note: req.body?.note || null,
      actor: req.auth.actor,
    });
    res.json({ status: 'SUCCESS', ...r });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

// ---------------------------------------------------------------------------
// Performance reviews (ad-hoc)
// ---------------------------------------------------------------------------

router.get('/reviews/:employeeId',
  requireUserOrAdminKey('hr.reviews.manage'), requireEmployeeAccess(),
  async (req, res) => {
    res.json({ status: 'SUCCESS', reviews: await AL.reviewsFor(req.params.employeeId) });
  });

router.post('/reviews',
  requireUserOrAdminKey('hr.reviews.manage'), requireEmployeeAccess(),
  async (req, res) => {
    try {
      const r = await AL.scheduleReview({
        employeeId: req.body?.employeeId,
        reviewType: req.body?.reviewType,
        dueDate: req.body?.dueDate,
        reviewerUserId: req.body?.reviewerUserId || null,
        notes: req.body?.notes || null,
        actor: req.auth.actor,
      });
      res.status(201).json({ status: 'SUCCESS', review: r });
    } catch (err) {
      res.status(400).json({ status: 'ERROR', message: err.message });
    }
  });

router.post('/reviews/:id/complete', requireUserOrAdminKey('hr.reviews.manage'), async (req, res) => {
  const review = await db.prepare('SELECT * FROM performance_reviews WHERE id = ?').get(req.params.id);
  if (!review) return res.status(404).json({ status: 'ERROR', message: 'No such review.' });

  const rbac = require('../domain/rbac');
  if (!await rbac.canAccessEmployee(req.auth, review.employee_id)) {
    return res.status(404).json({ status: 'ERROR', message: 'No such review.' });
  }

  try {
    const r = await AL.recordReviewOutcome({
      reviewId: req.params.id,
      outcome: req.body?.outcome,
      notes: req.body?.notes,
      documentId: req.body?.documentId || null,
      actor: req.auth.actor,
    });
    res.json({ status: 'SUCCESS', ...r });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

router.post('/reviews/:id/reschedule', requireUserOrAdminKey('hr.reviews.manage'), async (req, res) => {
  const review = await db.prepare('SELECT * FROM performance_reviews WHERE id = ?').get(req.params.id);
  if (!review) return res.status(404).json({ status: 'ERROR', message: 'No such review.' });

  const rbac = require('../domain/rbac');
  if (!await rbac.canAccessEmployee(req.auth, review.employee_id)) {
    return res.status(404).json({ status: 'ERROR', message: 'No such review.' });
  }

  try {
    const r = await AL.rescheduleReview({
      reviewId: req.params.id,
      dueDate: req.body?.dueDate,
      notes: req.body?.notes || req.body?.reason || null,
      actor: req.auth.actor,
    });
    res.json({ status: 'SUCCESS', ...r });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

router.post('/documents/:id/expiry', requireUserOrAdminKey('hr.alerts.read'), async (req, res) => {
  const doc = await db.prepare('SELECT * FROM employee_documents WHERE id = ?').get(req.params.id);
  if (!doc) return res.status(404).json({ status: 'ERROR', message: 'No such document.' });

  const rbac = require('../domain/rbac');
  if (!await rbac.canAccessEmployee(req.auth, doc.employee_id)) {
    return res.status(404).json({ status: 'ERROR', message: 'No such document.' });
  }

  try {
    const r = await AL.manageDocumentExpiry({
      documentId: req.params.id,
      action: req.body?.action || 'EXTEND',
      expiryDate: req.body?.expiryDate || null,
      note: req.body?.note || req.body?.reason || null,
      actor: req.auth.actor,
    });
    res.json({ status: 'SUCCESS', ...r });
  } catch (err) {
    res.status(400).json({ status: 'ERROR', message: err.message });
  }
});

module.exports = router;
