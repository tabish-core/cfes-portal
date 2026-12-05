const asyncHandler = require('../middlewares/asyncHandler.middleware');
const ErrorResponse = require('../utils/errorResponse');
const { sendSuccess, sendError } = require('../utils/response');
const OBEConfiguration = require('../models/OBEConfiguration.model');
const Course = require('../models/Course.model');
const CourseOffering = require('../models/CourseOffering.model');
const OBEStudent = require('../models/OBEStudent.model');
const OBEAssessment = require('../models/OBEAssessment.model');
const OBEMark = require('../models/OBEMark.model');
const { generateCourseResults } = require('../services/obe/obeCalculationService');
const { generateOBEExcel } = require('../services/obe/obeExcelService');
const cisObeSyncService = require('../services/obe/cisObeSyncService');
const { getOfferingById } = require('../services/courseOffering.service');
const { generateOBEReportPDF } = require('../services/documentService/generateOBEReportPDF');
const {
  REPORT_TYPES, MISSING_CIS, MISSING_CONFIG, AMBIGUOUS, findOfferingCIS, loadOfferingReports,
} = require('../services/obe/obeOfferingReports');

const selectedWorkspace = async (req) => {
  if (req.query?.offeringId === undefined) return null;
  if (typeof req.query.offeringId !== 'string' || !req.query.offeringId) {
    throw new ErrorResponse('Invalid offering ID', 400);
  }
  const offering = await getOfferingById(req.query.offeringId, req.user);
  if (String(offering.course?._id || offering.course) !== req.params.courseId
    || String(offering.faculty?._id || offering.faculty) !== String(req.user._id)) {
    throw new ErrorResponse('This offering does not match your OBE workspace.', 403);
  }
  return offering;
};

const prerequisiteError = (message, publicCode) => Object.assign(new ErrorResponse(message, 404), { publicCode });

const requireOfferingCIS = async (offering) => {
  const cis = await findOfferingCIS(offering);
  if (!cis) throw prerequisiteError(MISSING_CIS, 'missing-cis');
  return cis;
};

const reportWorkspace = async (req, selected) => {
  const courseId = req.params.courseId;
  const facultyId = req.user._id;
  const pair = { course: courseId, faculty: facultyId };
  const count = await CourseOffering.countDocuments(pair);
  if (selected) {
    const cis = await requireOfferingCIS(selected);
    if (count > 1) throw new ErrorResponse(AMBIGUOUS, 409);
    return { offering: selected, cis };
  }
  if (count > 1) throw new ErrorResponse(AMBIGUOUS, 409);
  const offering = await CourseOffering.findOne({ course: courseId, faculty: facultyId })
    .populate('course')
    .populate('faculty', 'name')
    .populate('semester', 'name session');
  if (!offering) throw new ErrorResponse('Course offering not found', 404);
  return { offering, cis: await requireOfferingCIS(offering) };
};

const getOfferingForReports = async (offeringId, user) => {
  const offering = await getOfferingById(offeringId, user);
  const department = offering.department || offering.course?.department;
  const userDepartment = user.department?._id || user.department;
  if (user.designation === 'hod' && department && userDepartment &&
    String(department._id || department) !== String(userDepartment)) {
    throw new ErrorResponse('Your access to this department’s course files is view-only.', 403);
  }
  return offering;
};

exports.getOfferingReportStatus = asyncHandler(async (req, res) => {
  const offering = await getOfferingForReports(req.params.offeringId, req.user);
  const { reports, code } = await loadOfferingReports(offering);
  res.set('Cache-Control', 'private, no-store').json({ success: true, data: { reports, code } });
});

exports.previewOfferingReport = asyncHandler(async (req, res) => {
  const { offeringId, reportType } = req.params;
  if (!REPORT_TYPES.includes(reportType)) throw new ErrorResponse('OBE report type not found.', 404);

  res.set('Cache-Control', 'private, no-store');
  const offering = await getOfferingForReports(offeringId, req.user);
  const data = await loadOfferingReports(offering);
  const report = data.reports[reportType];
  if (!report.ready) {
    throw Object.assign(new ErrorResponse(report.message, 409), {
      publicCode: data.code || 'obe-report-unavailable',
    });
  }

  if (res.destroyed) return;
  const request = new AbortController();
  const cancel = () => request.abort();
  res.once('close', cancel);
  try {
    const bytes = await generateOBEReportPDF(reportType, offering, data, request.signal);
    if (!request.signal.aborted) {
      res.type('application/pdf').set('Content-Disposition', `inline; filename="${reportType}.pdf"`).send(Buffer.from(bytes));
    }
  } catch (error) {
    if (!request.signal.aborted) throw error;
  } finally {
    res.off('close', cancel);
  }
});

/**
 * Helper function to verify if the faculty is authorized for the given course.
 */
const authorizeWorkspace = async (req, action = 'access') => {
  const isAssigned = await CourseOffering.exists({ course: req.params.courseId, faculty: req.user._id });
  if (!isAssigned) {
    throw new ErrorResponse(`Not authorized to ${action} this course`, 403);
  }
  return selectedWorkspace(req);
};

/**
 * Helper function to ensure exactly one Mid Term and Final Exam exist
 * for the given faculty-course workspace.
 */
const ensureFixedAssessments = async (courseId, facultyId) => {
  const fixedCategories = [
    { category: 'midTerm', title: 'Mid Term' },
    { category: 'finalExam', title: 'Final Exam' }
  ];

  for (const fixed of fixedCategories) {
    const exists = await OBEAssessment.findOne({ course: courseId, faculty: facultyId, category: fixed.category });
    if (!exists) {
      await OBEAssessment.create({
        course: courseId,
        faculty: facultyId,
        category: fixed.category,
        title: fixed.title,
        order: fixed.category === 'midTerm' ? 100 : 200, // Keep them logically ordered at the end
        active: true,
        components: []
      });
    }
  }
};

/**
 * Helper to generate the next component number (e.g. Q4)
 */
const generateNextComponentNumber = (assessment, category) => {
  const prefixMap = { quizzes: 'Q', assignments: 'A', midTerm: 'M', finalExam: 'F' };
  const prefix = prefixMap[category];
  
  if (!assessment.components || assessment.components.length === 0) {
    return `${prefix}1`;
  }
  
  // Find highest number
  let maxNum = 0;
  for (const comp of assessment.components) {
    const numPart = comp.componentNumber.replace(prefix, '');
    const num = parseInt(numPart, 10);
    if (!isNaN(num) && num > maxNum) {
      maxNum = num;
    }
  }
  
  return `${prefix}${maxNum + 1}`;
};

/**
 * @desc    Get OBE Configuration for a specific course
 * @route   GET /api/obe/:courseId/config
 * @access  Private (Faculty/HoD/Dean)
 */
exports.getConfig = asyncHandler(async (req, res) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;

  const offering = await authorizeWorkspace(req);
  const missingCIS = offering && !(await findOfferingCIS(offering));

  // Ensure Fixed Assessments are created during OBE initialization
  await ensureFixedAssessments(courseId, facultyId);

  // Find configuration scoped to this faculty-course pair
  let config = await OBEConfiguration.findOne({ course: courseId, faculty: facultyId }).populate('course', 'courseCode courseName creditHours type');

  // If none exists, return a default template (not saved yet, will be saved on first POST/PUT)
  if (!config) {
    const courseDetails = await Course.findById(courseId).select('courseCode courseName creditHours type');
    config = {
      course: courseDetails || courseId, // Populate with actual details if found
      clos: [],
      gas: [],
      cloGaMapping: [],
      assessments: {
        quizzes: 10,
        assignments: 25,
        midTerm: 25,
        finalExam: 40,
      },
      grades: {
        A: 88,
        BPlus: 81,
        B: 74,
        CPlus: 67,
        C: 60,
        F: 59,
      }
    };
  }

  res.status(200).json({
    success: true,
    data: config,
    ...(missingCIS ? { missingCIS: MISSING_CIS } : {}),
  });
});

/**
 * @desc    Create or Update OBE Configuration for a specific course
 * @route   POST /api/obe/:courseId/config
 * @access  Private (Faculty/HoD/Dean)
 */
exports.updateConfig = asyncHandler(async (req, res, next) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;
  const { clos, gas, cloGaMapping, assessments, grades, kpiThreshold } = req.body;

  await authorizeWorkspace(req, 'modify');

  // Validation: Assessment weightages must sum to exactly 100
  if (assessments) {
    const { quizzes, assignments, midTerm, finalExam } = assessments;
    const total = Number(quizzes) + Number(assignments) + Number(midTerm) + Number(finalExam);
    if (total !== 100) {
      return next(new ErrorResponse(`Assessment weightages must total exactly 100%. Current total: ${total}%`, 400));
    }
  }

  // Validation: Grade boundaries logical ordering
  if (grades) {
    const { A, BPlus, B, CPlus, C, F } = grades;
    if (!(A > BPlus && BPlus > B && B > CPlus && CPlus > C && C > F)) {
      return next(new ErrorResponse('Grade boundaries must be logically ordered and not overlap.', 400));
    }
  }

  // Upsert configuration scoped to this faculty-course pair
  const config = await OBEConfiguration.findOneAndUpdate(
    { course: courseId, faculty: facultyId },
    { clos, gas, cloGaMapping, assessments, grades, kpiThreshold, faculty: facultyId },
    { new: true, upsert: true, runValidators: true }
  ).populate('course', 'courseCode courseName creditHours type');

  res.status(200).json({
    success: true,
    data: config,
  });
});

/* =========================================================
   STUDENT ROSTER ENDPOINTS
========================================================= */

/**
 * @desc    Get all active students for a course
 * @route   GET /api/obe/:courseId/students
 */
exports.getStudents = asyncHandler(async (req, res) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;

  await authorizeWorkspace(req);

  const students = await OBEStudent.find({ course: courseId, faculty: facultyId, active: true }).sort({ registrationNo: 1 });

  res.status(200).json({
    success: true,
    count: students.length,
    data: students
  });
});

/**
 * @desc    Add a new student
 * @route   POST /api/obe/:courseId/students
 */
exports.createStudent = asyncHandler(async (req, res, next) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;
  const { registrationNo, studentName } = req.body;

  await authorizeWorkspace(req, 'modify');

  // Check for existing active or inactive student in this faculty's workspace
  let existing = await OBEStudent.findOne({ course: courseId, faculty: facultyId, registrationNo });
  
  if (existing) {
    if (!existing.active) {
      existing.active = true;
      existing.studentName = studentName;
      await existing.save();
      return res.status(200).json({ success: true, data: existing });
    }
    return next(new ErrorResponse('Student with this registration number already exists in this course.', 400));
  }

  const student = await OBEStudent.create({
    course: courseId,
    faculty: facultyId,
    registrationNo,
    studentName,
    active: true
  });

  res.status(201).json({
    success: true,
    data: student
  });
});

/**
 * @desc    Update a student
 * @route   PUT /api/obe/:courseId/students/:studentId
 */
exports.updateStudent = asyncHandler(async (req, res, next) => {
  const { courseId, studentId } = req.params;
  const facultyId = req.user._id;
  const { registrationNo, studentName, active } = req.body;

  await authorizeWorkspace(req, 'modify');

  let student = await OBEStudent.findOne({ _id: studentId, course: courseId, faculty: facultyId });
  if (!student) {
    return next(new ErrorResponse('Student not found in this course', 404));
  }

  // Prevent duplicate registrationNo if they changed it
  if (registrationNo && registrationNo !== student.registrationNo) {
    const existing = await OBEStudent.findOne({ course: courseId, faculty: facultyId, registrationNo });
    if (existing) {
      return next(new ErrorResponse('Registration number already exists for another student.', 400));
    }
  }

  student.registrationNo = registrationNo || student.registrationNo;
  student.studentName = studentName || student.studentName;
  if (active !== undefined) student.active = active;

  await student.save();

  res.status(200).json({
    success: true,
    data: student
  });
});

/**
 * @desc    Soft delete a student
 * @route   DELETE /api/obe/:courseId/students/:studentId
 */
exports.deleteStudent = asyncHandler(async (req, res, next) => {
  const { courseId, studentId } = req.params;
  const facultyId = req.user._id;

  await authorizeWorkspace(req, 'modify');

  const student = await OBEStudent.findOne({ _id: studentId, course: courseId, faculty: facultyId });
  if (!student) {
    return next(new ErrorResponse('Student not found in this course', 404));
  }

  student.active = false;
  await student.save();

  res.status(200).json({
    success: true,
    data: {}
  });
});

/**
 * @desc    Bulk import students from Excel data
 * @route   POST /api/obe/:courseId/students/import
 */
exports.importStudents = asyncHandler(async (req, res, next) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;
  const { students, mode = 'append' } = req.body;

  await authorizeWorkspace(req, 'modify');

  if (!Array.isArray(students)) {
    return next(new ErrorResponse('Invalid payload: students array is required.', 400));
  }

  if (!['append', 'replace'].includes(mode)) {
    return next(new ErrorResponse('Invalid import mode: must be "append" or "replace".', 400));
  }

  if (students.length === 0) {
    return res.status(200).json({
      success: true,
      data: {
        totalProcessed: 0,
        importedCount: 0,
        skippedCount: 0,
        invalidCount: 0,
        imported: [],
        skipped: [],
        invalid: []
      }
    });
  }

  // Pre-fetch all students for this course and faculty (active and inactive)
  const existingStudents = await OBEStudent.find({ course: courseId, faculty: facultyId });
  const existingMap = new Map();
  for (const s of existingStudents) {
    existingMap.set(s.registrationNo.trim().toUpperCase(), s);
  }

  const seenInBatch = new Set();
  const validBatchItems = [];
  const invalid = [];

  for (let i = 0; i < students.length; i++) {
    const item = students[i];
    const rawReg = item?.registrationNo;
    const rawName = item?.studentName;

    const registrationNo = typeof rawReg === 'string' ? rawReg.trim() : (rawReg !== null && rawReg !== undefined ? String(rawReg).trim() : '');
    const studentName = typeof rawName === 'string' ? rawName.trim() : (rawName !== null && rawName !== undefined ? String(rawName).trim() : '');

    if (!registrationNo || !studentName) {
      invalid.push({
        row: i + 1,
        registrationNo: registrationNo || (rawReg !== null && rawReg !== undefined ? String(rawReg) : ''),
        studentName: studentName || (rawName !== null && rawName !== undefined ? String(rawName) : ''),
        reason: !registrationNo && !studentName
          ? 'Missing registration number and student name'
          : !registrationNo
          ? 'Missing registration number'
          : 'Missing student name'
      });
      continue;
    }

    const normReg = registrationNo.toUpperCase();

    // Check duplicate in the batch
    if (seenInBatch.has(normReg)) {
      invalid.push({
        row: i + 1,
        registrationNo,
        studentName,
        reason: 'Duplicate registration number in upload file'
      });
      continue;
    }
    seenInBatch.add(normReg);

    validBatchItems.push({
      row: i + 1,
      registrationNo,
      studentName,
      normReg
    });
  }

  // Replace mode constraint: Cannot proceed if there are invalid rows or duplicates
  if (mode === 'replace' && invalid.length > 0) {
    return next(new ErrorResponse(
      `Cannot proceed with Replace mode: spreadsheet contains ${invalid.length} invalid record(s) or duplicate registration number(s). Please fix validation issues before replacing the roster, or switch to Append mode.`,
      400
    ));
  }

  // Mode: REPLACE
  if (mode === 'replace') {
    const added = [];
    const retained = [];
    const removed = [];
    const studentsToInsert = [];
    const uploadedNormRegs = new Set(validBatchItems.map(item => item.normReg));

    for (const item of validBatchItems) {
      const existing = existingMap.get(item.normReg);
      if (existing) {
        if (existing.active) {
          // Retained without silently overwriting existing name or marks
          retained.push({
            _id: existing._id,
            registrationNo: existing.registrationNo,
            studentName: existing.studentName
          });
        } else {
          // Reactivate soft-deleted student
          existing.active = true;
          existing.studentName = item.studentName;
          await existing.save();
          added.push({
            _id: existing._id,
            registrationNo: existing.registrationNo,
            studentName: existing.studentName,
            reactivated: true
          });
        }
        continue;
      }

      studentsToInsert.push({
        course: courseId,
        faculty: facultyId,
        registrationNo: item.registrationNo,
        studentName: item.studentName,
        active: true
      });
    }

    if (studentsToInsert.length > 0) {
      const created = await OBEStudent.insertMany(studentsToInsert);
      for (const s of created) {
        added.push({
          _id: s._id,
          registrationNo: s.registrationNo,
          studentName: s.studentName
        });
      }
    }

    // Soft-delete active students who are not in the uploaded file
    for (const s of existingStudents) {
      if (s.active && !uploadedNormRegs.has(s.registrationNo.trim().toUpperCase())) {
        s.active = false;
        await s.save();
        removed.push({
          _id: s._id,
          registrationNo: s.registrationNo,
          studentName: s.studentName,
          reason: 'Excluded from active roster (historical marks preserved)'
        });
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        mode: 'replace',
        totalProcessed: students.length,
        addedCount: added.length,
        retainedCount: retained.length,
        removedCount: removed.length,
        importedCount: added.length,
        skippedCount: retained.length,
        invalidCount: invalid.length,
        added,
        retained,
        removed,
        imported: added,
        skipped: retained,
        invalid
      }
    });
  }

  // Mode: APPEND (default)
  const imported = [];
  const skipped = [];
  const studentsToInsert = [];

  for (const item of validBatchItems) {
    const existing = existingMap.get(item.normReg);
    if (existing) {
      if (existing.active) {
        // Report existing record without overwriting student name or marks
        skipped.push({
          row: item.row,
          registrationNo: existing.registrationNo,
          studentName: existing.studentName,
          reason: 'Already exists in course'
        });
      } else {
        // Reactivate soft-deleted student without altering marks
        existing.active = true;
        existing.studentName = item.studentName;
        await existing.save();
        imported.push({
          _id: existing._id,
          registrationNo: existing.registrationNo,
          studentName: existing.studentName,
          reactivated: true
        });
      }
      continue;
    }

    studentsToInsert.push({
      course: courseId,
      faculty: facultyId,
      registrationNo: item.registrationNo,
      studentName: item.studentName,
      active: true
    });
  }

  if (studentsToInsert.length > 0) {
    const created = await OBEStudent.insertMany(studentsToInsert);
    for (const s of created) {
      imported.push({
        _id: s._id,
        registrationNo: s.registrationNo,
        studentName: s.studentName
      });
    }
  }

  res.status(200).json({
    success: true,
    data: {
      mode: 'append',
      totalProcessed: students.length,
      importedCount: imported.length,
      skippedCount: skipped.length,
      invalidCount: invalid.length,
      imported,
      skipped,
      invalid
    }
  });
});


/* =========================================================
   ASSESSMENT STRUCTURE ENDPOINTS
========================================================= */

/**
 * @desc    Get all active assessments for a course
 * @route   GET /api/obe/:courseId/assessments
 */
exports.getAssessments = asyncHandler(async (req, res) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;

  await authorizeWorkspace(req);

  const assessments = await OBEAssessment.find({ course: courseId, faculty: facultyId, active: true }).sort({ category: 1, order: 1, createdAt: 1 });

  res.status(200).json({
    success: true,
    count: assessments.length,
    data: assessments
  });
});

/**
 * @desc    Add a new assessment (Quizzes and Assignments only)
 * @route   POST /api/obe/:courseId/assessments
 */
exports.createAssessment = asyncHandler(async (req, res, next) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;
  const { category, title, order } = req.body;

  await authorizeWorkspace(req, 'modify');

  if (category === 'midTerm' || category === 'finalExam') {
    return next(new ErrorResponse(`Cannot manually create a ${category} assessment. It is fixed.`, 400));
  }

  const assessment = await OBEAssessment.create({
    course: courseId,
    faculty: facultyId,
    category,
    title,
    order: order || 0,
    components: [],
    active: true
  });

  res.status(201).json({
    success: true,
    data: assessment
  });
});

/**
 * @desc    Update an assessment
 * @route   PUT /api/obe/:courseId/assessments/:assessmentId
 */
exports.updateAssessment = asyncHandler(async (req, res, next) => {
  const { courseId, assessmentId } = req.params;
  const facultyId = req.user._id;
  const { title, order, active } = req.body;

  await authorizeWorkspace(req, 'modify');

  let assessment = await OBEAssessment.findOne({ _id: assessmentId, course: courseId, faculty: facultyId });
  if (!assessment) {
    return next(new ErrorResponse('Assessment not found in this course', 404));
  }

  if (title) assessment.title = title;
  if (order !== undefined) assessment.order = order;
  if (active !== undefined) assessment.active = active;

  await assessment.save();

  res.status(200).json({
    success: true,
    data: assessment
  });
});

/**
 * @desc    Soft delete an assessment (Dynamic only)
 * @route   DELETE /api/obe/:courseId/assessments/:assessmentId
 */
exports.deleteAssessment = asyncHandler(async (req, res, next) => {
  const { courseId, assessmentId } = req.params;
  const facultyId = req.user._id;

  await authorizeWorkspace(req, 'modify');

  const assessment = await OBEAssessment.findOne({ _id: assessmentId, course: courseId, faculty: facultyId });
  if (!assessment) {
    return next(new ErrorResponse('Assessment not found in this course', 404));
  }

  if (assessment.category === 'midTerm' || assessment.category === 'finalExam') {
    return next(new ErrorResponse(`Cannot delete a fixed ${assessment.category} assessment.`, 400));
  }

  assessment.active = false;
  await assessment.save();

  res.status(200).json({
    success: true,
    data: {}
  });
});

/* =========================================================
   ASSESSMENT COMPONENTS ENDPOINTS
========================================================= */

/**
 * @desc    Add a component to an assessment
 * @route   POST /api/obe/:courseId/assessments/:assessmentId/components
 */
exports.addComponent = asyncHandler(async (req, res, next) => {
  const { courseId, assessmentId } = req.params;
  const facultyId = req.user._id;
  const { maxMarks, cloNumber, title } = req.body;

  await authorizeWorkspace(req, 'modify');

  const assessment = await OBEAssessment.findOne({ _id: assessmentId, course: courseId, faculty: facultyId });
  if (!assessment) return next(new ErrorResponse('Assessment not found', 404));

  // Validate CLO exists in this faculty's configuration
  const config = await OBEConfiguration.findOne({ course: courseId, faculty: facultyId });
  if (!config) return next(new ErrorResponse('OBE Configuration not found for this course.', 404));
  
  const validClo = config.clos.find(c => c.cloNumber === cloNumber && c.active);
  if (!validClo) {
    return next(new ErrorResponse(`Invalid CLO reference: ${cloNumber} does not exist or is inactive in this course.`, 400));
  }

  const componentNumber = generateNextComponentNumber(assessment, assessment.category);

  const newComponent = {
    componentNumber,
    title,
    maxMarks: Number(maxMarks),
    cloNumber,
    active: true
  };

  assessment.components.push(newComponent);
  await assessment.save();

  res.status(201).json({ success: true, data: assessment });
});

/**
 * @desc    Update a component
 * @route   PUT /api/obe/:courseId/assessments/:assessmentId/components/:componentId
 */
exports.updateComponent = asyncHandler(async (req, res, next) => {
  const { courseId, assessmentId, componentId } = req.params;
  const facultyId = req.user._id;
  const { maxMarks, cloNumber, title, active } = req.body;

  await authorizeWorkspace(req, 'modify');

  const assessment = await OBEAssessment.findOne({ _id: assessmentId, course: courseId, faculty: facultyId });
  if (!assessment) return next(new ErrorResponse('Assessment not found', 404));

  const component = assessment.components.id(componentId);
  if (!component) return next(new ErrorResponse('Component not found', 404));

  // Validate CLO exists if changing
  if (cloNumber && cloNumber !== component.cloNumber) {
    const config = await OBEConfiguration.findOne({ course: courseId, faculty: facultyId });
    if (!config) return next(new ErrorResponse('OBE Configuration not found', 404));
    
    const validClo = config.clos.find(c => c.cloNumber === cloNumber && c.active);
    if (!validClo) {
      return next(new ErrorResponse(`Invalid CLO reference: ${cloNumber} does not exist or is inactive.`, 400));
    }
    component.cloNumber = cloNumber;
  }

  if (maxMarks !== undefined) component.maxMarks = Number(maxMarks);
  if (title !== undefined) component.title = title;
  if (active !== undefined) component.active = active;

  await assessment.save();

  res.status(200).json({ success: true, data: assessment });
});

/**
 * @desc    Soft delete a component
 * @route   DELETE /api/obe/:courseId/assessments/:assessmentId/components/:componentId
 */
exports.deleteComponent = asyncHandler(async (req, res, next) => {
  const { courseId, assessmentId, componentId } = req.params;
  const facultyId = req.user._id;

  await authorizeWorkspace(req, 'modify');

  const assessment = await OBEAssessment.findOne({ _id: assessmentId, course: courseId, faculty: facultyId });
  if (!assessment) return next(new ErrorResponse('Assessment not found', 404));

  const component = assessment.components.id(componentId);
  if (!component) return next(new ErrorResponse('Component not found', 404));

  component.active = false;
  await assessment.save();

  res.status(200).json({ success: true, data: assessment });
});

/* =========================================================
   STUDENT MARKS ENDPOINTS
========================================================= */

/**
 * @desc    Get all marks for a course
 * @route   GET /api/obe/:courseId/marks
 */
exports.getMarks = asyncHandler(async (req, res) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;

  await authorizeWorkspace(req);

  const marks = await OBEMark.find({ course: courseId, faculty: facultyId });

  res.status(200).json({
    success: true,
    count: marks.length,
    data: marks
  });
});

/**
 * @desc    Bulk save marks for a course
 * @route   PUT /api/obe/:courseId/marks/bulk
 */
exports.saveMarksBulk = asyncHandler(async (req, res, next) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;
  const { marks } = req.body;

  await authorizeWorkspace(req, 'modify');

  if (!Array.isArray(marks)) {
    return next(new ErrorResponse('Marks payload must be an array', 400));
  }

  // Pre-fetch active students and assessments to validate in memory (O(N) db queries instead of O(N*M))
  const students = await OBEStudent.find({ course: courseId, faculty: facultyId, active: true }).lean();
  const assessments = await OBEAssessment.find({ course: courseId, faculty: facultyId, active: true }).lean();

  const studentIds = new Set(students.map(s => s._id.toString()));
  
  // Build a map of valid component IDs to their parent assessment and maxMarks
  const componentMap = new Map();
  for (const assessment of assessments) {
    if (assessment.components && assessment.components.length > 0) {
      for (const comp of assessment.components) {
        if (comp.active) {
          componentMap.set(comp._id.toString(), {
            assessmentId: assessment._id.toString(),
            maxMarks: comp.maxMarks
          });
        }
      }
    }
  }

  const bulkOps = [];

  for (const markObj of marks) {
    const { student, componentId, marks: markValue } = markObj;

    // Validate student exists and is active in this faculty's workspace
    if (!studentIds.has(student)) {
      return next(new ErrorResponse(`Invalid or inactive student: ${student}`, 400));
    }

    // Validate component exists and is active in this faculty's workspace
    if (!componentMap.has(componentId)) {
      return next(new ErrorResponse(`Invalid or inactive component: ${componentId}`, 400));
    }

    const { assessmentId, maxMarks } = componentMap.get(componentId);

    // If markValue is empty/null, it means faculty cleared it -> Delete the document
    if (markValue === null || markValue === '' || markValue === undefined) {
      bulkOps.push({
        deleteOne: {
          filter: { course: courseId, faculty: facultyId, student, componentId }
        }
      });
      continue;
    }

    // Validate marks value
    const numericMark = Number(markValue);
    if (isNaN(numericMark) || numericMark < 0 || numericMark > maxMarks) {
      return next(new ErrorResponse(`Invalid mark ${markValue} for component ${componentId}. Must be between 0 and ${maxMarks}.`, 400));
    }

    // Valid mark -> Upsert the document
    bulkOps.push({
      updateOne: {
        filter: { course: courseId, faculty: facultyId, student, componentId },
        update: { $set: { assessment: assessmentId, marks: numericMark } },
        upsert: true
      }
    });
  }

  if (bulkOps.length > 0) {
    await OBEMark.bulkWrite(bulkOps);
  }

  res.status(200).json({
    success: true,
    message: 'Marks saved successfully'
  });
});

/**
 * @desc    Get computed OBE results for a course
 * @route   GET /api/obe/:courseId/results
 */
exports.getResults = asyncHandler(async (req, res, next) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;

  const selected = await authorizeWorkspace(req);
  await reportWorkspace(req, selected);

  // Load configuration, active students, active assessments, and marks — all scoped to this faculty
  const [config, students, assessments, marks] = await Promise.all([
    OBEConfiguration.findOne({ course: courseId, faculty: facultyId }).lean(),
    OBEStudent.find({ course: courseId, faculty: facultyId, active: true }).sort({ registrationNo: 1 }).lean(),
    OBEAssessment.find({ course: courseId, faculty: facultyId, active: true }).lean(),
    OBEMark.find({ course: courseId, faculty: facultyId }).lean()
  ]);

  if (!config) {
    return next(prerequisiteError(MISSING_CONFIG, 'missing-config'));
  }

  const results = generateCourseResults(config, students, assessments, marks);

  res.status(200).json({
    success: true,
    data: results
  });
});

/**
 * @desc    Export OBE Award List to Excel
 * @route   GET /api/obe/:courseId/export/excel
 */
exports.exportOBEExcel = asyncHandler(async (req, res, next) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;

  const selected = await authorizeWorkspace(req);
  const { offering } = await reportWorkspace(req, selected);
  const course = offering.toObject();
  
  // Flatten populated properties for ease of access in excel service
  const courseData = {
    ...course,
    courseCode: course.course?.courseCode,
    courseName: course.course?.courseName,
    creditHours: course.course?.creditHours,
    type: course.course?.type
  };

  // Load all OBE data scoped to this faculty
  const [config, students, assessments, marks] = await Promise.all([
    OBEConfiguration.findOne({ course: courseId, faculty: facultyId }).lean(),
    OBEStudent.find({ course: courseId, faculty: facultyId, active: true }).sort({ registrationNo: 1 }).lean(),
    OBEAssessment.find({ course: courseId, faculty: facultyId, active: true }).lean(),
    OBEMark.find({ course: courseId, faculty: facultyId }).lean()
  ]);

  if (!config) {
    return next(prerequisiteError(MISSING_CONFIG, 'missing-config'));
  }

  const results = generateCourseResults(config, students, assessments, marks);

  try {
    const buffer = await generateOBEExcel({ course: courseData, config, assessments, marks, results });
    
    // Set headers for file download
    const safeCourseCode = (courseData.courseCode || 'Course').replace(/[^a-zA-Z0-9]/g, '_');
    const safeSemester = (courseData.session || courseData.semester?.name || 'Semester').replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `OBE_Award_List_${safeCourseCode}_${safeSemester}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    res.send(buffer);
  } catch (error) {
    console.error('Excel Generation Error:', error);
    return next(new ErrorResponse('Failed to generate Excel file: ' + error.message, 500));
  }
});

/**
 * @desc    Sync data from CIS to OBE Workspace
 * @route   POST /api/obe/:courseId/sync-from-cis
 */
exports.syncFromCIS = asyncHandler(async (req, res) => {
  const { courseId } = req.params;
  const facultyId = req.user._id;

  const selected = await authorizeWorkspace(req, 'modify');
  const { cis } = await reportWorkspace(req, selected);
  const syncResult = await cisObeSyncService.syncCISData(courseId, facultyId, cis);
  if (syncResult == null) {
    return sendError(res, 'The server returned no CIS sync summary. Reload the OBE Workspace to check the result.', 500);
  }
  return sendSuccess(res, syncResult, 'CIS data synchronized successfully');
});
