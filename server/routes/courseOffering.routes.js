/**
 * courseOffering.routes.js — Route definitions for /api/offerings
 *
 * Endpoints:
 *   POST   /api/offerings              — Admin only (create offering)
 *   GET    /api/offerings/my-courses   — Faculty only (own offerings by semester)
 *   POST   /api/offerings/my-courses   — Faculty only (create own offering)
 *   GET    /api/offerings/my-unassigned — Faculty only (claimable offerings)
 *   POST   /api/offerings/:id/claim    — Faculty only (claim unassigned offering)
 *   GET    /api/offerings              — Admin only (list by semester)
 *   DELETE /api/offerings/:id          — Admin only (remove offering)
 */
const express               = require('express');
const offeringController    = require('../controllers/courseOffering.controller');
const { verifyToken }       = require('../middlewares/auth.middleware');
const { requireDesignation, requireDepartmentScope }       = require('../middlewares/designation.middleware');

const router = express.Router();

/* ── Create offering (Admin only) ──────────────────────────────────────── */
router.post(
  '/',
  verifyToken,
  requireDesignation('dean', 'hod'),
  offeringController.createOffering
);

/* ── Faculty: own courses by semester ──────────────────────────────────── */
// IMPORTANT: /my-courses must be registered BEFORE /:id
router.get(
  '/my-courses',
  verifyToken,
  requireDesignation('faculty', 'hod'),
  offeringController.getMyOfferings
);

/* ── Faculty: dashboard statistics by semester ─────────────────────────── */
router.get(
  '/my-stats',
  verifyToken,
  requireDesignation('faculty', 'hod'),
  offeringController.getMyDashboardStats
);

/* ── Faculty self-service: create own offering ─────────────────────────── */
// Faculty/department are derived from the authenticated user server-side.
router.post(
  '/my-courses',
  verifyToken,
  requireDesignation('faculty', 'hod'),
  offeringController.createMyOffering
);

/* ── Faculty self-service: claimable unassigned offerings ──────────────── */
router.get(
  '/my-unassigned',
  verifyToken,
  requireDesignation('faculty', 'hod'),
  offeringController.getMyUnassignedOfferings
);

/* ── Faculty self-service: claim an unassigned offering ────────────────── */
router.post(
  '/:id/claim',
  verifyToken,
  requireDesignation('faculty', 'hod'),
  offeringController.claimOffering
);

/* ── List by semester (Admin) ──────────────────────────────────────────── */
router.get(
  '/',
  verifyToken,
  requireDesignation('dean', 'hod'),
  requireDepartmentScope,
  offeringController.listBySemester
);

/* ── Get single offering details (Auth: Faculty/HOD/Dean) ──────────────── */
router.get(
  '/:id',
  verifyToken,
  requireDesignation('faculty', 'hod', 'dean'),
  offeringController.getOffering
);

/* ── Remove offering (Admin only) ──────────────────────────────────────── */
router.delete(
  '/:id',
  verifyToken,
  requireDesignation('dean', 'hod'),
  offeringController.removeOffering
);

module.exports = router;
