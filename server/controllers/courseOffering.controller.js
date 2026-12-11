/**
 * courseOffering.controller.js — HTTP handlers for course offering endpoints.
 */
const offeringService            = require('../services/courseOffering.service');
const { sendSuccess, sendError } = require('../utils/response');

/* ── POST /api/offerings ───────────────────────────────────────────────── */
/**
 * Admin creates a course offering (faculty → course → semester → section).
 *
 * Body: { facultyId, courseId, semesterId, section? }
 */
const createOffering = async (req, res, next) => {
  try {
    const { facultyId, courseId, semesterId, section, departmentId } = req.body;

    if (!courseId || !semesterId) {
      return sendError(res, 'courseId and semesterId are required', 400);
    }

    const offering = await offeringService.createOffering(
      facultyId || null,
      courseId,
      semesterId,
      section,
      req.user,
      departmentId
    );

    return sendSuccess(res, { offering }, 'Course offering created successfully', 201);
  } catch (err) {
    next(err);
  }
};

/* ── POST /api/offerings/my-courses ────────────────────────────────────── */
/**
 * Faculty creates an offering for themselves only, using any course from
 * the full catalogue. facultyId/departmentId from the request body are
 * intentionally ignored — the faculty is derived from the authenticated
 * user and the offering department from the course record, server-side.
 *
 * Body: { courseId, semesterId, section? }
 */
const createMyOffering = async (req, res, next) => {
  try {
    const { courseId, semesterId, section } = req.body;

    if (!courseId || !semesterId) {
      return sendError(res, 'courseId and semesterId are required', 400);
    }

    const offering = await offeringService.createMyOffering(
      req.user,
      courseId,
      semesterId,
      section
    );

    return sendSuccess(res, { offering }, 'Course added to your courses successfully', 201);
  } catch (err) {
    next(err);
  }
};

/* ── POST /api/offerings/:id/claim ─────────────────────────────────────── */
/**
 * Faculty claims an existing UNASSIGNED offering for themselves only.
 */
const claimOffering = async (req, res, next) => {
  try {
    const offering = await offeringService.claimOffering(req.params.id, req.user);
    return sendSuccess(res, { offering }, 'Course offering claimed successfully');
  } catch (err) {
    next(err);
  }
};

/* ── GET /api/offerings/my-unassigned?semester=<id> ────────────────────── */
/**
 * Faculty lists UNASSIGNED offerings from all departments for a semester.
 */
const getMyUnassignedOfferings = async (req, res, next) => {
  try {
    const { semester } = req.query;

    if (!semester) {
      return sendError(res, 'semester query parameter is required', 400);
    }

    const offerings = await offeringService.listUnassignedOfferingsForFaculty(req.user, semester);
    return sendSuccess(res, { offerings }, 'Unassigned course offerings fetched');
  } catch (err) {
    next(err);
  }
};

/* ── DELETE /api/offerings/:id ─────────────────────────────────────────── */
/**
 * Admin removes a course offering.
 */
const removeOffering = async (req, res, next) => {
  try {
    const offering = await offeringService.removeOffering(req.params.id, req.user);
    return sendSuccess(res, { offering }, 'Course offering removed');
  } catch (err) {
    next(err);
  }
};

/* ── GET /api/offerings?semester=<id> ──────────────────────────────────── */
/**
 * Admin lists all offerings for a given semester.
 */
const listBySemester = async (req, res, next) => {
  try {
    const { semester, includeProgress } = req.query;

    if (!semester) {
      return sendError(res, 'semester query parameter is required', 400);
    }

    // Visibility: HoD may view their own department plus cross-department peers
    // per the approved matrix (read-only). Dean retains universal access.
    const visibleDepartmentIds = await offeringService.getVisibleDepartmentIds(req.user);
    const isUniversal = visibleDepartmentIds === null;
    const visibleIds = isUniversal ? null : visibleDepartmentIds;

    const offerings = await offeringService.listOfferingsBySemester(
      semester,
      req.departmentFilter || {},
      includeProgress === 'true',
      {
        visibleDepartmentIds: visibleIds,
        stripDriveLinks: !isUniversal,
        ownDepartmentId: req.user?.department?._id
          ? (req.user.department._id || req.user.department).toString()
          : null,
      }
    );
    return sendSuccess(res, { offerings }, 'Offerings fetched');
  } catch (err) {
    next(err);
  }
};

/* ── GET /api/offerings/my-courses?semester=<id> ───────────────────────── */
/**
 * Faculty views their course offerings for a selected semester.
 * Semester is chosen by the faculty (not auto-filtered to active-only).
 */
const getMyOfferings = async (req, res, next) => {
  try {
    const { semester, includeProgress } = req.query;

    if (!semester) {
      return sendError(res, 'semester query parameter is required', 400);
    }

    const offerings = await offeringService.getMyOfferings(
      req.user._id,
      semester,
      includeProgress !== 'false'
    );
    return sendSuccess(res, { offerings }, 'Your course offerings fetched');
  } catch (err) {
    next(err);
  }
};

/* ── GET /api/offerings/my-stats?semester=<id> ──────────────────────────── */
/**
 * Faculty dashboard statistics for a given semester.
 */
const getMyDashboardStats = async (req, res, next) => {
  try {
    const { semester } = req.query;

    if (!semester) {
      return sendError(res, 'semester query parameter is required', 400);
    }

    const stats = await offeringService.getMyDashboardStats(req.user._id, semester);
    return sendSuccess(res, { stats }, 'Dashboard stats fetched');
  } catch (err) {
    next(err);
  }
};

/* ── GET /api/offerings/:id ────────────────────────────────────────────── */
/**
 * Retrieve details for a specific course offering.
 * Accessible to assigned faculty, department HOD, or Dean.
 */
const getOffering = async (req, res, next) => {
  try {
    const offering = await offeringService.getOfferingByIdForView(req.params.id, req.user);
    return sendSuccess(res, { offering }, 'Course offering details fetched');
  } catch (err) {
    if (err.statusCode) {
      return sendError(res, err.message, err.statusCode);
    }
    next(err);
  }
};

module.exports = {
  createOffering,
  createMyOffering,
  claimOffering,
  getMyUnassignedOfferings,
  removeOffering,
  listBySemester,
  getMyOfferings,
  getMyDashboardStats,
  getOffering,
};
