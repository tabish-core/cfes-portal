/**
 * courseFile.service.js — Business logic for course document synchronization,
 * Google Drive upload orchestration, and CourseFile persistence.
 *
 * Responsibilities:
 *  - Enforces CourseOffering authorization (faculty assigned, HoD department, Dean global)
 *  - Orchestrates in-memory document generation (CIS, etc.) and uploads buffer to Google Drive
 *  - Handles canonical document replacement (in-place Drive update + version increment)
 *  - Handles multi-instance document uploads (separate instances, e.g. Quiz 1, Quiz 2)
 *  - Automatically updates the CourseChecklist item status to completed
 *  - Manages secure file streaming and download
 */
const mongoose = require('mongoose');
const { createHash } = require('node:crypto');
const CourseFile = require('../models/CourseFile.model');
const CIS = require('../models/CIS.model');
const CourseChecklist = require('../models/CourseChecklist.model');
const courseOfferingService = require('./courseOffering.service');
const driveService = require('./drive.service');
const googleDriveConfig = require('../config/googleDrive');
const cisWordService = require('./documentService/generateCISWord');
const cisPdfService = require('./documentService/generateCISPDF');
const CCR = require('../models/CCR.model');
const ccrWordService = require('./documentService/generateCCRWord');
const ccrPdfService = require('./documentService/generateCCRPDF');
const { Timetable } = require('../models/Timetable.model');
const timetableWordService = require('./documentService/generateTimetableWord');
const timetablePdfService = require('./documentService/generateTimetablePDF');
const Quiz = require('../models/Quiz.model');
const Assignment = require('../models/Assignment.model');
const quizWordService = require('./documentService/generateQuizWord');
const assignmentWordService = require('./documentService/generateAssignmentWord');
const quizPdfService = require('./documentService/generateQuizPDF');
const assignmentPdfService = require('./documentService/generateAssignmentPDF');
const CCP = require('../models/CCP.model');
const CCC = require('../models/CCC.model');
const CourseReviewReport = require('../models/CRR.model');
const CourseOffering = require('../models/CourseOffering.model');
const ccpPdfService = require('./documentService/generateCCPPDF');
const cccPdfService = require('./documentService/generateCCCPDF');
const crrPdfService = require('./documentService/generateCRRPDF');


/**
 * Maps common file extensions to standard MIME types.
 */
const MIME_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  other: 'application/octet-stream',
};

const ALLOWED_LECTURE_FORMATS = ['ppt', 'pptx', 'pdf', 'doc', 'docx'];
const MAX_LECTURE_FILE_SIZE = 25 * 1024 * 1024; // 25 MB

const ALLOWED_EXAM_FORMATS = ['pdf', 'doc', 'docx'];
const MAX_EXAM_FILE_SIZE = 25 * 1024 * 1024; // 25 MB
const isAssessmentSample = (documentType) =>
  typeof documentType === 'string' && Object.hasOwn(CourseFile.ASSESSMENT_SAMPLE_TYPES, documentType);
const INDIVIDUAL_SAMPLE_GROUPS = {
  ASSESS_QUIZ: { model: Quiz, prefix: 'QUIZ_', folderLabel: 'Quiz' },
  ASSESS_ASSIGN: { model: Assignment, prefix: 'ASSIGNMENT_', folderLabel: 'Assignment' },
};
const individualSampleTypes = ({ prefix }) =>
  Object.keys(CourseFile.ASSESSMENT_SAMPLE_TYPES).filter((type) => type.startsWith(prefix));


/**
 * Sanitizes visible names for Google Drive folders and files.
 * Replaces '/' and '\' with ' - ', strips problematic characters, and normalizes spacing.
 *
 * @param {string} name
 * @returns {string}
 */
const sanitizeDriveName = (name) => {
  if (!name || typeof name !== 'string') return '';
  return name
    .replace(/[/\\]+/g, ' - ')
    .replace(/['"*?<>|:]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Mapping of document types to their target category folder names.
 */
const DOCUMENT_CATEGORY_MAP = {
  CIS: 'Course Documents',
  CCR: 'Course Documents',
  ASSESS_PROJECT: 'Course Documents',
  CCP: 'Course Documents',
  CCC: 'Course Documents',
  CRR: 'Course Documents',
  TIMETABLE: 'Course Documents',
  LECTURES: 'Lectures',
  ASSESS_QUIZ: 'Quizzes',
  ASSESS_ASSIGN: 'Assignments',
  MIDTERM_EXAM_PAPER: 'Midterm Exam',
  MIDTERM_BEST_COPY: 'Midterm Exam',
  MIDTERM_AVERAGE_COPY: 'Midterm Exam',
  MIDTERM_WORST_COPY: 'Midterm Exam',
  FINAL_EXAM_PAPER: 'Final Exam',
  FINAL_BEST_COPY: 'Final Exam',
  FINAL_AVERAGE_COPY: 'Final Exam',
  FINAL_WORST_COPY: 'Final Exam',
};

/**
 * Mapping of canonical document types to their clean visible filenames.
 */
const CANONICAL_DOCUMENT_NAMES = {
  CIS: 'Course Information Sheet',
  CCR: 'Course Control Report',
  ASSESS_PROJECT: 'Class Project',
  CCP: 'Class Project',
  CCC: 'Course Completion Certificate',
  CRR: 'Course Review Report',
  TIMETABLE: 'Timetable with Consulting Hours',
};

/**
 * Mapping of exam document slots to their clean visible filenames.
 */
const EXAM_DOCUMENT_NAMES = {
  MIDTERM_EXAM_PAPER: 'Exam Paper',
  MIDTERM_BEST_COPY: 'Best Student Copy',
  MIDTERM_AVERAGE_COPY: 'Average Student Copy',
  MIDTERM_WORST_COPY: 'Worst Student Copy',
  FINAL_EXAM_PAPER: 'Exam Paper',
  FINAL_BEST_COPY: 'Best Student Copy',
  FINAL_AVERAGE_COPY: 'Average Student Copy',
  FINAL_WORST_COPY: 'Worst Student Copy',
};

/**
 * Resolves the destination folder category name for a given document type.
 *
 * @param {string} documentType
 * @returns {string} Category folder name
 */
const getCategoryForDocumentType = (documentType) => {
  if (DOCUMENT_CATEGORY_MAP[documentType]) {
    return DOCUMENT_CATEGORY_MAP[documentType];
  }
  if (CourseFile.MIDTERM_DOCUMENT_TYPES?.includes(documentType)) {
    return 'Midterm Exam';
  }
  if (CourseFile.FINAL_DOCUMENT_TYPES?.includes(documentType)) {
    return 'Final Exam';
  }
  return 'Course Documents';
};

/**
 * Generates a clean visible filename for a document without technical prefixes or underscores.
 *
 * @param {Object} params
 * @param {string} params.documentType
 * @param {string} [params.fileFormat='pdf']
 * @param {string} [params.instanceName='']
 * @param {string} [params.rawFilename='']
 * @param {string|number} [params.quizNumber]
 * @param {string|number} [params.assignmentNumber]
 * @returns {string} Clean visible filename
 */
const getCleanDocumentFilename = ({
  documentType,
  fileFormat = 'pdf',
  instanceName = '',
  rawFilename = '',
  quizNumber = null,
  assignmentNumber = null,
}) => {
  const ext = (fileFormat || '').toLowerCase().replace(/^\./, '') || 'pdf';

  if (CANONICAL_DOCUMENT_NAMES[documentType]) {
    return `${CANONICAL_DOCUMENT_NAMES[documentType]}.${ext}`;
  }

  if (EXAM_DOCUMENT_NAMES[documentType]) {
    return `${EXAM_DOCUMENT_NAMES[documentType]}.${ext}`;
  }

  if (documentType === 'ASSESS_QUIZ') {
    const rawNum = (quizNumber || instanceName || '1').toString().trim();
    const numMatch = rawNum.match(/\d+/);
    const padNum = numMatch ? String(numMatch[0]).padStart(2, '0') : '01';
    return `Quiz ${padNum}.${ext}`;
  }

  if (documentType === 'ASSESS_ASSIGN') {
    const rawNum = (assignmentNumber || instanceName || '1').toString().trim();
    const numMatch = rawNum.match(/\d+/);
    const padNum = numMatch ? String(numMatch[0]).padStart(2, '0') : '01';
    return `Assignment ${padNum}.${ext}`;
  }

  if (documentType === 'LECTURES') {
    const base = rawFilename ? sanitizeDriveName(rawFilename) : 'Lecture Material';
    return base.endsWith(`.${ext}`) ? base : `${base}.${ext}`;
  }

  if (rawFilename) {
    return sanitizeDriveName(rawFilename);
  }

  const cleanInst = (instanceName || '').trim();
  return cleanInst ? `${documentType} - ${cleanInst}.${ext}` : `${documentType}.${ext}`;
};

/**
 * Resolves or creates the 4-tier Google Drive folder hierarchy:
 * Semester → Faculty → Course Offering → Category
 *
 * Verifies parent folder at every level, sets database IDs in appProperties,
 * sanitizes visible folder names, and prevents duplicate folders.
 *
 * @param {Object} params
 * @param {string} [params.offeringId] - CourseOffering ObjectId
 * @param {Object} [params.offering] - Preloaded CourseOffering
 * @param {string} [params.category] - Category folder name ('Course Documents', etc.)
 * @param {string} [params.documentType] - Document type code to resolve category if category omitted
 * @param {Object} [params.user] - Authenticated user
 * @returns {Promise<string>} Destination category folder ID
 */
const resolveOfferingHierarchyFolder = async ({
  offeringId,
  offering: preloadedOffering = null,
  category = null,
  documentType = null,
  user = null,
  persistOfferingFolder = true,
}) => {
  let offering = preloadedOffering;
  if (!offering && offeringId) {
    offering = await courseOfferingService.getOfferingById(offeringId, user);
  }

  if (!offering) {
    const error = new Error('Course offering not found or could not be loaded.');
    error.statusCode = 404;
    throw error;
  }

  // Ensure relations are populated if only IDs were passed
  if (
    offering.semester &&
    (!offering.semester.name ||
      typeof offering.semester === 'string' ||
      offering.semester instanceof mongoose.Types.ObjectId)
  ) {
    const semId = offering.semester._id || offering.semester;
    const Semester = mongoose.model('Semester');
    const semDoc = await Semester.findById(semId).select('name status');
    if (semDoc) offering.semester = semDoc;
  }

  if (
    offering.faculty &&
    (!offering.faculty.name ||
      typeof offering.faculty === 'string' ||
      offering.faculty instanceof mongoose.Types.ObjectId)
  ) {
    const facId = offering.faculty._id || offering.faculty;
    const User = mongoose.model('User');
    const facDoc = await User.findById(facId).select('name email department');
    if (facDoc) offering.faculty = facDoc;
  }

  if (
    offering.course &&
    (!offering.course.courseCode ||
      typeof offering.course === 'string' ||
      offering.course instanceof mongoose.Types.ObjectId)
  ) {
    const crsId = offering.course._id || offering.course;
    const Course = mongoose.model('Course');
    const crsDoc = await Course.findById(crsId).select('courseCode courseName');
    if (crsDoc) offering.course = crsDoc;
  }

  // Validate presence with clear error messages
  if (!offering.semester || !offering.semester.name) {
    const error = new Error(
      `Cannot resolve Google Drive folder hierarchy: Semester information is missing for course offering ${offering._id || offeringId}.`
    );
    error.statusCode = 400;
    throw error;
  }

  if (!offering.faculty || !offering.faculty.name) {
    const error = new Error(
      `Cannot resolve Google Drive folder hierarchy: Faculty information is missing for course offering ${offering._id || offeringId}.`
    );
    error.statusCode = 400;
    throw error;
  }

  if (!offering.course || (!offering.course.courseName && !offering.course.courseCode)) {
    const error = new Error(
      `Cannot resolve Google Drive folder hierarchy: Course information is missing for course offering ${offering._id || offeringId}.`
    );
    error.statusCode = 400;
    throw error;
  }

  // Generate clean visible names
  const semesterName = sanitizeDriveName(offering.semester.name);
  const facultyName = sanitizeDriveName(offering.faculty.name);

  const courseName = (offering.course.courseName || offering.course.name || '').trim();
  const courseCode = (offering.course.courseCode || offering.course.code || '').trim();
  const rawSection = (offering.section || 'A').trim();
  const sectionLabel = rawSection.toLowerCase().startsWith('section')
    ? rawSection
    : `Section ${rawSection}`;

  const offeringFolderName = sanitizeDriveName(
    courseName && courseCode
      ? `${courseName} (${courseCode}) - ${sectionLabel}`
      : `${courseCode || courseName} - ${sectionLabel}`
  );

  const finalCategory =
    category || (documentType ? getCategoryForDocumentType(documentType) : 'Course Documents');
  const categoryFolderName = sanitizeDriveName(finalCategory);

  const rootFolderId = googleDriveConfig.DESTINATION_FOLDER_ID;

  // 1. Semester folder under root Course Files
  let semesterFolderId;
  try {
    semesterFolderId = await driveService.getOrCreateFolder(semesterName, rootFolderId, {
      appProperties: {
        semesterId: (offering.semester._id || offering.semester).toString(),
      },
      throwOnError: true,
    });
  } catch (err) {
    const error = new Error(
      `Failed to resolve Google Drive folder hierarchy at Semester tier: ${err.message}`
    );
    error.statusCode = err.statusCode || 500;
    error.code = err.code || 'FOLDER_RESOLUTION_FAILED';
    if (err.isInvalidGrant) error.isInvalidGrant = true;
    throw error;
  }

  // 2. Faculty folder under Semester
  let facultyFolderId;
  try {
    facultyFolderId = await driveService.getOrCreateFolder(facultyName, semesterFolderId, {
      appProperties: {
        facultyId: (offering.faculty._id || offering.faculty).toString(),
      },
      throwOnError: true,
    });
  } catch (err) {
    const error = new Error(
      `Failed to resolve Google Drive folder hierarchy at Faculty tier: ${err.message}`
    );
    error.statusCode = err.statusCode || 500;
    error.code = err.code || 'FOLDER_RESOLUTION_FAILED';
    if (err.isInvalidGrant) error.isInvalidGrant = true;
    throw error;
  }

  // 3. Course offering folder under Faculty
  let offeringFolderId;
  try {
    offeringFolderId = await driveService.getOrCreateFolder(offeringFolderName, facultyFolderId, {
      appProperties: {
        offeringId: (offering._id || offeringId).toString(),
        courseId: (offering.course._id || offering.course).toString(),
        section: rawSection,
      },
      throwOnError: true,
    });
  } catch (err) {
    const error = new Error(
      `Failed to resolve Google Drive folder hierarchy at Course Offering tier: ${err.message}`
    );
    error.statusCode = err.statusCode || 500;
    error.code = err.code || 'FOLDER_RESOLUTION_FAILED';
    if (err.isInvalidGrant) error.isInvalidGrant = true;
    throw error;
  }

  // Persist Tier 3 parent folder ID and URL to CourseOffering if not already matching
  const expectedFolderUrl = `https://drive.google.com/drive/folders/${offeringFolderId}`;
  if (
    persistOfferingFolder &&
    (offering.googleDriveFolderId !== offeringFolderId ||
      offering.googleDriveFolderUrl !== expectedFolderUrl)
  ) {
    try {
      const targetOfferingId = offering._id || offeringId;
      const isMocked = typeof CourseOffering.updateOne === 'function' && Boolean(CourseOffering.updateOne._isMockFunction || CourseOffering.updateOne.mock);
      const isConnected = mongoose.connection && mongoose.connection.readyState === 1;

      if ((isConnected || isMocked) && targetOfferingId) {
        await CourseOffering.updateOne(
          { _id: targetOfferingId },
          {
            $set: {
              googleDriveFolderId: offeringFolderId,
              googleDriveFolderUrl: expectedFolderUrl,
            },
          }
        );
      }
      offering.googleDriveFolderId = offeringFolderId;
      offering.googleDriveFolderUrl = expectedFolderUrl;
    } catch (persistErr) {
      console.warn(
        `Failed to persist Google Drive parent folder to CourseOffering ${offering._id || offeringId}:`,
        persistErr.message
      );
    }
  }

  // 4. Category folder under Offering
  let categoryFolderId;
  try {
    categoryFolderId = await driveService.getOrCreateFolder(categoryFolderName, offeringFolderId, {
      appProperties: {
        offeringId: (offering._id || offeringId).toString(),
        category: categoryFolderName,
      },
      throwOnError: true,
    });
  } catch (err) {
    const error = new Error(
      `Failed to resolve Google Drive folder hierarchy at Category tier: ${err.message}`
    );
    error.statusCode = err.statusCode || 500;
    error.code = err.code || 'FOLDER_RESOLUTION_FAILED';
    if (err.isInvalidGrant) error.isInvalidGrant = true;
    throw error;
  }

  return categoryFolderId;
};

const getOfferingCategoryFolder = resolveOfferingHierarchyFolder;

/**
 * Synchronizes an arbitrary document buffer to Google Drive and persists its CourseFile metadata.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} params.documentType - Document type code (e.g. 'CIS', 'CCR')
 * @param {string} params.fileFormat - 'pdf' | 'docx' | 'xlsx'
 * @param {string} [params.instanceName=''] - Multi-instance identifier (e.g. 'Quiz 1')
 * @param {Buffer} params.buffer - Generated or uploaded document buffer
 * @param {Object} params.user - Authenticated user making the request
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const syncOfferingDocument = async ({
  offeringId,
  documentType,
  fileFormat,
  instanceName = '',
  source = 'generated',
  buffer,
  user,
}) => {
  if (isAssessmentSample(documentType)) {
    const error = new Error('Student copies require a multipart file upload.');
    error.statusCode = 400;
    throw error;
  }
  if (!buffer || !Buffer.isBuffer(buffer)) {
    const error = new Error('A valid file Buffer is required for synchronization.');
    error.statusCode = 400;
    throw error;
  }

  // 1. Validate authorization against CourseOffering
  const offering = await courseOfferingService.getOfferingById(offeringId, user);
  const normalizedFormat = (fileFormat || 'pdf').toLowerCase();

  // Pre-flight validate format & type before touching Google Drive API
  if (!CourseFile.FILE_FORMATS.includes(normalizedFormat)) {
    const error = new Error(
      `Invalid file format: '${fileFormat}'. Supported formats: ${CourseFile.FILE_FORMATS.join(', ')}`
    );
    error.statusCode = 400;
    throw error;
  }

  if (!CourseFile.DOCUMENT_TYPES.includes(documentType)) {
    const error = new Error(
      `Invalid document type: '${documentType}'. Supported types: ${CourseFile.DOCUMENT_TYPES.join(', ')}`
    );
    error.statusCode = 400;
    throw error;
  }

  const mimeType = MIME_TYPES[normalizedFormat] || 'application/octet-stream';
  const cleanInstance = (instanceName || '').trim();

  // 2. Resolve destination category folder in 4-tier hierarchy
  const category = getCategoryForDocumentType(documentType);
  const folderId = await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category,
    documentType,
    user,
  });

  // 3. Generate clean visible filename
  const filename = getCleanDocumentFilename({
    documentType,
    fileFormat: normalizedFormat,
    instanceName: cleanInstance,
  });

  // 4. Check for existing canonical / multi-instance record
  const query = {
    courseOffering: offering._id,
    documentType,
    fileFormat: normalizedFormat,
    instanceName: cleanInstance,
  };

  const existingRecord = await CourseFile.findOne(query);

  // 5. Upload buffer to Google Drive (in-place update if existing, or fresh creation)
  const uploadResult = await driveService.uploadDocumentBuffer({
    buffer,
    filename,
    mimeType,
    folderId,
    existingFileId: existingRecord ? existingRecord.googleDriveFileId : null,
  });

  // 6. Persist CourseFile metadata in MongoDB with concurrency reconciliation
  let courseFile;
  if (existingRecord) {
    existingRecord.googleDriveFileId = uploadResult.fileId;
    existingRecord.googleDriveFolderId = folderId;
    existingRecord.googleDriveWebViewLink = uploadResult.webViewLink;
    existingRecord.googleDriveWebContentLink = uploadResult.webContentLink;
    existingRecord.filename = uploadResult.name;
    existingRecord.mimeType = uploadResult.mimeType;
    existingRecord.sizeBytes = uploadResult.sizeBytes;
    existingRecord.version += 1;
    existingRecord.uploadedBy = user._id;
    existingRecord.status = 'synced';
    existingRecord.source = source;
    try {
      courseFile = await existingRecord.save();
    } catch (saveErr) {
      saveErr.driveFileId = uploadResult.fileId;
      saveErr.driveFileName = uploadResult.name;
      console.error(
        `CRITICAL: File updated in Google Drive (${uploadResult.fileId}) but CourseFile database update failed: ${saveErr.message}`
      );
      throw saveErr;
    }
  } else {
    try {
      courseFile = await CourseFile.create({
        courseOffering: offering._id,
        course: offering.course._id,
        faculty: offering.faculty._id,
        semester: offering.semester._id,
        section: offering.section || 'A',
        documentType,
        fileFormat: normalizedFormat,
        filename: uploadResult.name,
        googleDriveFileId: uploadResult.fileId,
        googleDriveFolderId: folderId,
        googleDriveWebViewLink: uploadResult.webViewLink,
        googleDriveWebContentLink: uploadResult.webContentLink,
        mimeType: uploadResult.mimeType,
        sizeBytes: uploadResult.sizeBytes,
        version: 1,
        isCanonical: !cleanInstance,
        instanceName: cleanInstance,
        status: 'synced',
        source,
        uploadedBy: user._id,
      });
    } catch (createErr) {
      // Concurrency race: another request created the record between findOne and create
      if (createErr.code === 11000) {
        console.warn(
          `Concurrent insert detected for offering ${offering._id} (${documentType}). Reconciling with existing record.`
        );
        const concurrentRecord = await CourseFile.findOne(query);
        if (concurrentRecord) {
          concurrentRecord.googleDriveFileId = uploadResult.fileId;
          concurrentRecord.googleDriveFolderId = folderId;
          concurrentRecord.googleDriveWebViewLink = uploadResult.webViewLink;
          concurrentRecord.googleDriveWebContentLink = uploadResult.webContentLink;
          concurrentRecord.filename = uploadResult.name;
          concurrentRecord.mimeType = uploadResult.mimeType;
          concurrentRecord.sizeBytes = uploadResult.sizeBytes;
          concurrentRecord.version = (concurrentRecord.version || 1) + 1;
          concurrentRecord.uploadedBy = user._id;
          concurrentRecord.status = 'synced';
          concurrentRecord.source = source;
          courseFile = await concurrentRecord.save();
        } else {
          throw createErr;
        }
      } else {
        createErr.driveFileId = uploadResult.fileId;
        createErr.driveFileName = uploadResult.name;
        console.error(
          `CRITICAL: File uploaded to Google Drive (${uploadResult.fileId}) but CourseFile database creation failed: ${createErr.message}`
        );
        throw createErr;
      }
    }
  }

  // 6. Update CourseChecklist completion status only after successful persistence
  try {
    let checklist = await CourseChecklist.findOne({ courseOffering: offering._id });
    if (!checklist) {
      checklist = await CourseChecklist.findOne({
        course: offering.course._id,
        faculty: offering.faculty._id,
        semester: offering.semester._id,
        section: offering.section || 'A',
      });
    }

    if (checklist && Array.isArray(checklist.checklistItems)) {
      const item = checklist.checklistItems.find((i) => i.type === documentType);
      if (item && !item.completed) {
        item.completed = true;
        await checklist.save();
      }
    }
  } catch (err) {
    console.warn(`Could not update checklist status for ${documentType}:`, err.message);
  }

  return courseFile;
};

/**
 * Generates the Course Information Sheet (CIS) from saved form data and uploads it to Google Drive.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} [params.fileFormat='pdf'] - 'pdf' | 'docx'
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncCIS = async ({ offeringId, fileFormat = 'pdf', user }) => {
  // 1. Verify offering access
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Locate saved CIS document
  let form = await CIS.findOne({ courseOffering: offering._id });
  if (!form) {
    // Fallback: search by course, faculty, semester
    form = await CIS.findOne({
      course: offering.course._id,
      faculty: offering.faculty._id,
      semester: offering.semester._id,
      formType: 'CIS',
    });
  }

  if (!form) {
    const error = new Error(
      'Course Information Sheet (CIS) form has not been saved for this course offering. Please fill and save the CIS form first.'
    );
    error.statusCode = 404;
    throw error;
  }

  const plainForm = form.toObject ? form.toObject() : form;

  // 3. Build export data structure expected by CIS generators
  const exportData = {
    courseInfo: {
      ...(plainForm.courseSummary || {}),
      ...(plainForm.basicInfo || {}),
      courseObjectives: plainForm.courseObjectives,
      courseContents: plainForm.courseContents,
    },
    alternateData: {
      cloTable: plainForm.cloTable || [],
      textbooks: plainForm.textbooks || [],
      obaTable: plainForm.obaTable || [],
      gradingPolicy: plainForm.gradingPolicy || {},
    },
    weeklyData: plainForm.weeklyPlan || [],
  };

  // 4. Generate document buffer
  const normalizedFormat = fileFormat.toLowerCase() === 'docx' ? 'docx' : 'pdf';
  let buffer;

  if (normalizedFormat === 'docx') {
    buffer = await cisWordService.generateCISWord(exportData);
  } else {
    buffer = await cisPdfService.generateCISPDF(exportData);
  }

  // 5. Delegate to generic offering synchronizer
  return await module.exports.syncOfferingDocument({
    offeringId: offering._id,
    documentType: 'CIS',
    fileFormat: normalizedFormat,
    instanceName: '',
    buffer,
    user,
  });
};

/**
 * Generates the Course Control Report (CCR) from saved form data and uploads it to Google Drive.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} [params.fileFormat='pdf'] - 'pdf' | 'docx'
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncCCR = async ({ offeringId, fileFormat = 'pdf', user }) => {
  // 1. Verify offering access & authorization
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Validate requested file format (pdf or docx)
  const rawFormat = (fileFormat || 'pdf').toLowerCase().trim();
  if (rawFormat !== 'pdf' && rawFormat !== 'docx') {
    const error = new Error(`Invalid file format: '${fileFormat}'. Supported formats: pdf, docx`);
    error.statusCode = 400;
    throw error;
  }
  const normalizedFormat = rawFormat;

  // 3. Locate saved CCR document (prefer courseOffering, fallback to course/faculty/semester/section)
  let form = await CCR.findOne({ courseOffering: offering._id });
  if (!form) {
    form = await CCR.findOne({
      course: offering.course._id || offering.course,
      faculty: offering.faculty._id || offering.faculty,
      semester: offering.semester._id || offering.semester,
      section: offering.section || 'A',
      formType: 'CCR',
    });
  }

  if (!form) {
    const error = new Error(
      'Course Control Report (CCR) form has not been saved for this course offering. Please fill and save the CCR form first.'
    );
    error.statusCode = 404;
    throw error;
  }

  const plainForm = form.toObject ? form.toObject() : form;

  // 4. Build export data structure expected by CCR generators
  const exportData = {
    courseInfo: plainForm.courseInfo || {},
    weeklyData: plainForm.weeklyData || [],
    alternateData: plainForm.alternateData || [],
  };

  // 5. Generate document buffer
  let buffer;
  try {
    if (normalizedFormat === 'docx') {
      buffer = await ccrWordService.generateCCRWord(exportData);
    } else {
      buffer = await ccrPdfService.generateCCRPDF(exportData);
    }
  } catch (genErr) {
    console.error(`CCR ${normalizedFormat.toUpperCase()} generation failed:`, genErr);
    const error = new Error(
      `Failed to generate Course Control Report (${normalizedFormat.toUpperCase()}): ${genErr.message}`
    );
    error.statusCode = 500;
    throw error;
  }

  // 6. Delegate to generic offering synchronizer
  return await module.exports.syncOfferingDocument({
    offeringId: offering._id,
    documentType: 'CCR',
    fileFormat: normalizedFormat,
    instanceName: '',
    buffer,
    user,
  });
};

/**
 * Generates and synchronizes the Timetable with Consulting Hours to Google Drive.
 *
 * Scoping:
 * The timetable is shared by a faculty member across their offerings for a semester.
 * Timetable data is stored in the database scoped strictly to { faculty, semester }
 * and does NOT store courseOffering. However, each sync operation is authorized
 * against the requested offering, uses that offering's metadata/filename, and marks
 * the offering's checklist item as completed.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} [params.fileFormat='pdf'] - 'pdf' | 'docx'
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncTimetable = async ({ offeringId, fileFormat = 'pdf', user }) => {
  // 1. Validate requested file format (pdf or docx)
  const rawFormat = (fileFormat || 'pdf').toLowerCase().trim();
  if (rawFormat !== 'pdf' && rawFormat !== 'docx') {
    const error = new Error(`Invalid file format: '${fileFormat}'. Supported formats: pdf, docx`);
    error.statusCode = 400;
    throw error;
  }
  const normalizedFormat = rawFormat;

  // 2. Verify offering access & authorization
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 3. Resolve faculty and semester from authorized offering
  const facultyId = offering.faculty?._id || offering.faculty;
  const semesterId = offering.semester?._id || offering.semester;

  // 4. Retrieve saved timetable strictly using faculty and semester
  let query = Timetable.findOne({
    faculty: facultyId,
    semester: semesterId,
  });

  if (query && typeof query.populate === 'function') {
    query = query.populate('semester', 'name status');
  }
  if (query && typeof query.lean === 'function') {
    query = query.lean();
  }

  const rawTimetable = await query;
  const timetable = rawTimetable && typeof rawTimetable.toObject === 'function'
    ? rawTimetable.toObject()
    : rawTimetable;

  // 5. Reject if no saved timetable exists
  if (!timetable) {
    const error = new Error(
      'Class Schedule and Counseling Hours (Timetable) has not been saved for this faculty member in this semester. Please configure and save the timetable first.'
    );
    error.statusCode = 404;
    throw error;
  }

  // 6. Generate document buffer
  let buffer;
  try {
    if (normalizedFormat === 'docx') {
      buffer = await timetableWordService.generateTimetableWord(timetable);
    } else {
      buffer = await timetablePdfService.generateTimetablePDF(timetable);
    }
  } catch (genErr) {
    console.error(`Timetable ${normalizedFormat.toUpperCase()} generation failed:`, genErr);
    const error = new Error(
      `Failed to generate Timetable (${normalizedFormat.toUpperCase()}): ${genErr.message}`
    );
    error.statusCode = 500;
    throw error;
  }

  // 7. Delegate to generic offering synchronizer
  return await module.exports.syncOfferingDocument({
    offeringId: offering._id,
    documentType: 'TIMETABLE',
    fileFormat: normalizedFormat,
    instanceName: '',
    buffer,
    user,
  });
};

/**
 * Generates the CCP / Class Project document from saved form data and synchronizes it to Google Drive as PDF.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncProject = async ({ offeringId, user }) => {
  // 1. Authorize offering access
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Retrieve saved CCP document for this offering (or link legacy record)
  let form = await CCP.findOne({ courseOffering: offering._id, formType: 'ASSESS_PROJECT' });
  if (!form) {
    form = await CCP.findOne({
      courseOffering: null,
      course: offering.course._id || offering.course,
      faculty: offering.faculty._id || offering.faculty,
      semester: offering.semester._id || offering.semester,
      section: offering.section || 'A',
      formType: 'ASSESS_PROJECT',
    });
  }
  if (!form) {
    const offeringCount = await CourseOffering.countDocuments({
      course: offering.course._id || offering.course,
      faculty: offering.faculty._id || offering.faculty,
    });
    if (offeringCount === 1) {
      form = await CCP.findOne({
        courseOffering: null,
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: null,
        formType: 'ASSESS_PROJECT',
      });
    }
  }

  if (form && !form.courseOffering) {
    form.courseOffering = offering._id;
    if (!form.section) form.section = offering.section || 'A';
    if (!form.semester) form.semester = offering.semester._id || offering.semester;
    await form.save();
  }

  if (!form) {
    const error = new Error(
      'Complex Computing Problem (CCP) / Class Project form has not been saved for this course offering. Please fill and save the Class Project form first.'
    );
    error.statusCode = 404;
    throw error;
  }

  // 3. Prepare payload expected by generateCCPPDF
  const exportData = {
    headerInfo: form.headerInfo?.toObject ? form.headerInfo.toObject() : form.headerInfo || {},
    mappingTable: form.mappingTable?.toObject ? form.mappingTable.toObject() : form.mappingTable || {},
    problemStatement: form.problemStatement || '',
    constraintsAssumptions: form.constraintsAssumptions || '',
    computationalTools: form.computationalTools || '',
    expectedOutcomes: form.expectedOutcomes || '',
    deliverables: form.deliverables?.toObject ? form.deliverables.toObject() : form.deliverables || {},
    wpAttributes: form.wpAttributes?.toObject ? form.wpAttributes.toObject() : form.wpAttributes || [],
  };

  // 4. In-memory PDF generation
  let buffer;
  try {
    buffer = await ccpPdfService.generateCCPPDF(exportData);
  } catch (genErr) {
    console.error('CCP PDF generation failed:', genErr);
    const error = new Error(`Failed to generate Class Project PDF document: ${genErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 5. Delegate to generic offering synchronizer (uploads into offering root folder with canonical name)
  return await module.exports.syncOfferingDocument({
    offeringId: offering._id,
    documentType: 'ASSESS_PROJECT',
    fileFormat: 'pdf',
    instanceName: '',
    buffer,
    user,
  });
};

/**
 * Generates the Course Completion Certificate (CCC) from saved form data and synchronizes it to Google Drive as PDF.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncCCC = async ({ offeringId, user }) => {
  // 1. Authorize offering access
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Retrieve saved CCC document for this offering
  let form = await CCC.findOne({ courseOffering: offering._id, formType: 'CCC' });
  if (!form) {
    form = await CCC.findOne({
      courseOffering: null,
      course: offering.course._id || offering.course,
      faculty: offering.faculty._id || offering.faculty,
      semester: offering.semester._id || offering.semester,
      section: offering.section || 'A',
      formType: 'CCC',
    });
  }
  if (!form) {
    const offeringCount = await CourseOffering.countDocuments({
      course: offering.course._id || offering.course,
      faculty: offering.faculty._id || offering.faculty,
    });
    if (offeringCount === 1) {
      form = await CCC.findOne({
        courseOffering: null,
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: null,
        formType: 'CCC',
      });
    }
  }

  if (form && !form.courseOffering) {
    form.courseOffering = offering._id;
    if (!form.section) form.section = offering.section || 'A';
    if (!form.semester) form.semester = offering.semester._id || offering.semester;
    await form.save();
  }

  if (!form) {
    const error = new Error(
      'Course Completion Certificate (CCC) has not been saved for this course offering. Please fill and save the CCC form first.'
    );
    error.statusCode = 404;
    throw error;
  }

  // 3. Prepare payload expected by generateCCCPDF
  const exportData = {
    courseInfo: form.courseInfo?.toObject ? form.courseInfo.toObject() : form.courseInfo || {},
    certificateData: form.certificateData?.toObject ? form.certificateData.toObject() : form.certificateData || {},
  };

  // 4. In-memory PDF generation
  let buffer;
  try {
    buffer = await cccPdfService.generateCCCPDF(exportData);
  } catch (genErr) {
    console.error('CCC PDF generation failed:', genErr);
    const error = new Error(`Failed to generate Course Completion Certificate PDF: ${genErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 5. Delegate to generic offering synchronizer
  return await module.exports.syncOfferingDocument({
    offeringId: offering._id,
    documentType: 'CCC',
    fileFormat: 'pdf',
    instanceName: '',
    buffer,
    user,
  });
};

/**
 * Generates the Course Review Report (CRR) from saved form data and synchronizes it to Google Drive as PDF.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncCRR = async ({ offeringId, user }) => {
  // 1. Authorize offering access
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Retrieve saved CRR document for this offering
  let form = await CourseReviewReport.findOne({ courseOffering: offering._id, formType: 'CRR' });
  if (!form) {
    form = await CourseReviewReport.findOne({
      courseOffering: null,
      course: offering.course._id || offering.course,
      faculty: offering.faculty._id || offering.faculty,
      semester: offering.semester._id || offering.semester,
      section: offering.section || 'A',
      formType: 'CRR',
    });
  }
  if (!form) {
    const offeringCount = await CourseOffering.countDocuments({
      course: offering.course._id || offering.course,
      faculty: offering.faculty._id || offering.faculty,
    });
    if (offeringCount === 1) {
      form = await CourseReviewReport.findOne({
        courseOffering: null,
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: null,
        formType: 'CRR',
      });
    }
  }

  if (form && !form.courseOffering) {
    form.courseOffering = offering._id;
    if (!form.section) form.section = offering.section || 'A';
    if (!form.semester) form.semester = offering.semester._id || offering.semester;
    await form.save();
  }

  if (!form) {
    const error = new Error(
      'Course Review Report (CRR) has not been saved for this course offering. Please fill and save the CRR form first.'
    );
    error.statusCode = 404;
    throw error;
  }

  // 3. Prepare payload expected by generateCRRPDF
  const exportData = {
    courseInfo: form.courseInfo?.toObject ? form.courseInfo.toObject() : form.courseInfo || {},
    assessmentSummary: form.assessmentSummary?.toObject ? form.assessmentSummary.toObject() : form.assessmentSummary || [],
    gradeSummary: form.gradeSummary?.toObject ? form.gradeSummary.toObject() : form.gradeSummary || {},
    courseLearningOutcomes: form.courseLearningOutcomes?.toObject ? form.courseLearningOutcomes.toObject() : form.courseLearningOutcomes || {},
    courseEnhancement: form.courseEnhancement?.toObject ? form.courseEnhancement.toObject() : form.courseEnhancement || {},
    signatureInfo: form.signatureInfo?.toObject ? form.signatureInfo.toObject() : form.signatureInfo || {},
  };

  // 4. In-memory PDF generation
  let buffer;
  try {
    buffer = await crrPdfService.generateCRRPDF(exportData);
  } catch (genErr) {
    console.error('CRR PDF generation failed:', genErr);
    const error = new Error(`Failed to generate Course Review Report PDF: ${genErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 5. Delegate to generic offering synchronizer
  return await module.exports.syncOfferingDocument({
    offeringId: offering._id,
    documentType: 'CRR',
    fileFormat: 'pdf',
    instanceName: '',
    buffer,
    user,
  });
};


/**
 * Resolves or creates an offering-scoped Lectures folder in Google Drive.
 *
 * @param {Object} offering
 * @returns {Promise<string>} Folder ID
 */
const getLecturesFolderForOffering = async (offering) => {
  return await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category: 'Lectures',
    documentType: 'LECTURES',
  });
};

/**
 * Resolves or creates an offering-scoped Quizzes folder in Google Drive.
 *
 * @param {Object} offering
 * @returns {Promise<string>} Folder ID
 */
const getQuizzesFolderForOffering = async (offering) => {
  return await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category: 'Quizzes',
    documentType: 'ASSESS_QUIZ',
  });
};

/**
 * Resolves or creates an offering-scoped Assignments folder in Google Drive.
 *
 * @param {Object} offering
 * @returns {Promise<string>} Folder ID
 */
const getAssignmentsFolderForOffering = async (offering) => {
  return await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category: 'Assignments',
    documentType: 'ASSESS_ASSIGN',
  });
};

/**
 * Resolves or creates an offering-scoped Midterm folder in Google Drive.
 *
 * @param {Object} offering
 * @returns {Promise<string>} Folder ID
 */
const getMidtermFolderForOffering = async (offering) => {
  return await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category: 'Midterm Exam',
    documentType: 'MIDTERM_EXAM_PAPER',
  });
};

/**
 * Resolves or creates an offering-scoped Final folder in Google Drive.
 *
 * @param {Object} offering
 * @returns {Promise<string>} Folder ID
 */
const getFinalFolderForOffering = async (offering) => {
  return await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category: 'Final Exam',
    documentType: 'FINAL_EXAM_PAPER',
  });
};

/**
 * Uploads a single lecture material file to Google Drive and creates CourseFile metadata.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {Object} params.file - Multer file object ({ originalname, buffer, size, mimetype })
 * @param {Object} params.user - Authenticated user
 * @param {Object} [params.offering] - Pre-authorized offering object (optional)
 * @returns {Promise<Object>} Created CourseFile document
 */
const uploadLectureFile = async ({ offeringId, file, user, offering = null }) => {
  if (!file || !file.buffer || !Buffer.isBuffer(file.buffer)) {
    const error = new Error('A valid file Buffer is required for lecture upload.');
    error.statusCode = 400;
    throw error;
  }

  // 1. Authorize offering access
  const authorizedOffering =
    offering || (await courseOfferingService.getOfferingById(offeringId, user));

  // 2. Validate file size (25 MB limit)
  const fileSize = file.size || file.buffer.length;
  if (fileSize > MAX_LECTURE_FILE_SIZE) {
    const error = new Error(
      `File '${file.originalname}' exceeds the maximum allowed size of 25 MB.`
    );
    error.statusCode = 400;
    throw error;
  }

  // 3. Validate file extension
  const rawFilename = file.originalname || 'lecture_document';
  const ext = rawFilename.split('.').pop()?.toLowerCase() || '';
  if (!ALLOWED_LECTURE_FORMATS.includes(ext)) {
    const error = new Error(
      `Unsupported file format: '.${ext}'. Supported formats for lectures: .ppt, .pptx, .pdf, .doc, .docx`
    );
    error.statusCode = 400;
    throw error;
  }

  // 4. Duplicate prevention for this offering
  const safeFilename = sanitizeDriveName(rawFilename);
  const existingFile = await CourseFile.findOne({
    courseOffering: authorizedOffering._id,
    documentType: 'LECTURES',
    filename: safeFilename,
  });

  if (existingFile) {
    const error = new Error(
      `A lecture file named "${safeFilename}" already exists for this course offering. Please delete the existing file or rename the file.`
    );
    error.statusCode = 400;
    throw error;
  }

  const mimeType = MIME_TYPES[ext] || file.mimetype || 'application/octet-stream';

  // 5. Resolve Drive destination folder (offering-specific Lectures category folder)
  const folderId = await module.exports.resolveOfferingHierarchyFolder({
    offering: authorizedOffering,
    category: 'Lectures',
    documentType: 'LECTURES',
    user,
  });

  // 6. Upload file buffer to Google Drive
  let uploadResult;
  try {
    uploadResult = await driveService.uploadDocumentBuffer({
      buffer: file.buffer,
      filename: safeFilename,
      mimeType,
      folderId,
    });
  } catch (driveErr) {
    const error = new Error(`Google Drive upload failed: ${driveErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 7. Persist CourseFile record in MongoDB
  let courseFile;
  try {
    courseFile = await CourseFile.create({
      courseOffering: authorizedOffering._id,
      course: authorizedOffering.course._id || authorizedOffering.course,
      faculty: authorizedOffering.faculty._id || authorizedOffering.faculty,
      semester: authorizedOffering.semester._id || authorizedOffering.semester,
      section: authorizedOffering.section || 'A',
      documentType: 'LECTURES',
      fileFormat: ext,
      filename: safeFilename,
      googleDriveFileId: uploadResult.fileId,
      googleDriveFolderId: folderId,
      googleDriveWebViewLink: uploadResult.webViewLink,
      googleDriveWebContentLink: uploadResult.webContentLink,
      mimeType: uploadResult.mimeType || mimeType,
      sizeBytes: uploadResult.sizeBytes || fileSize,
      version: 1,
      isCanonical: false,
      instanceName: safeFilename,
      status: 'synced',
      uploadedBy: user._id,
    });
  } catch (createErr) {
    createErr.driveFileId = uploadResult.fileId;
    createErr.driveFileName = uploadResult.name;
    console.error(
      `CRITICAL: File uploaded to Google Drive (${uploadResult.fileId}) but CourseFile database creation failed: ${createErr.message}`
    );
    try {
      await driveService.deleteFile(uploadResult.fileId);
    } catch (cleanupErr) {
      console.warn(`Could not clean up orphaned Drive file ${uploadResult.fileId}: ${cleanupErr.message}`);
    }
    const error = new Error(`Failed to save lecture file metadata: ${createErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 8. Update CourseChecklist completion status for LECTURES
  try {
    let checklist = await CourseChecklist.findOne({ courseOffering: authorizedOffering._id });
    if (!checklist) {
      checklist = await CourseChecklist.findOne({
        course: authorizedOffering.course._id || authorizedOffering.course,
        faculty: authorizedOffering.faculty._id || authorizedOffering.faculty,
        semester: authorizedOffering.semester._id || authorizedOffering.semester,
        section: authorizedOffering.section || 'A',
      });
    }

    if (checklist && Array.isArray(checklist.checklistItems)) {
      const item = checklist.checklistItems.find((i) => i.type === 'LECTURES');
      if (item && !item.completed) {
        item.completed = true;
        await checklist.save();
      }
    }
  } catch (err) {
    console.warn('Could not update checklist status for LECTURES:', err.message);
  }

  return courseFile;
};

/**
 * Uploads multiple lecture material files for a CourseOffering.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {Array<Object>} params.files - Array of Multer file objects
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Array<Object>>} Array of created CourseFile records
 */
const uploadLectureFiles = async ({ offeringId, files, user }) => {
  if (!files || !Array.isArray(files) || files.length === 0) {
    const error = new Error('At least one file is required for lecture upload.');
    error.statusCode = 400;
    throw error;
  }

  // Pre-authorize offering once
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  const results = [];
  for (const file of files) {
    const record = await module.exports.uploadLectureFile({
      offeringId,
      file,
      user,
      offering,
    });
    results.push(record);
  }

  return results;
};

/**
 * Updates CourseChecklist completion status for Midterm (ASSESS_MID) or Final Exam (ASSESS_FINAL).
 * Requires all 4 distinct document categories uploaded with status 'synced' to mark complete.
 * Independent 0/4, 1-3/4 (incomplete), and 4/4 (completed) calculations.
 *
 * @param {string} offeringId
 * @param {string} documentType - Any of the 8 exam document types
 */
const updateExamChecklistStatus = async (offeringId, documentType) => {
  const isMidterm = CourseFile.MIDTERM_DOCUMENT_TYPES.includes(documentType) || documentType === 'ASSESS_MID';
  const isFinal = CourseFile.FINAL_DOCUMENT_TYPES.includes(documentType) || documentType === 'ASSESS_FINAL';
  if (!isMidterm && !isFinal) return;

  const targetTypes = isMidterm ? CourseFile.MIDTERM_DOCUMENT_TYPES : CourseFile.FINAL_DOCUMENT_TYPES;
  const checklistType = isMidterm ? 'ASSESS_MID' : 'ASSESS_FINAL';

  try {
    // Count distinct synced categories present for this offering
    const distinctTypes = await CourseFile.distinct('documentType', {
      courseOffering: offeringId,
      documentType: { $in: targetTypes },
      status: 'synced',
    });

    const isAllUploaded = distinctTypes.length === 4;

    let checklist = await CourseChecklist.findOne({ courseOffering: offeringId });
    if (!checklist) {
      const offering = await courseOfferingService.getOfferingById(offeringId).catch(() => null);
      if (offering) {
        checklist = await CourseChecklist.findOne({
          course: offering.course?._id || offering.course,
          faculty: offering.faculty?._id || offering.faculty,
          semester: offering.semester?._id || offering.semester,
          section: offering.section || 'A',
        });
      }
    }

    if (checklist && Array.isArray(checklist.checklistItems)) {
      const item = checklist.checklistItems.find((i) => i.type === checklistType);
      if (item && item.completed !== isAllUploaded) {
        item.completed = isAllUploaded;
        await checklist.save();
      }
    }
  } catch (err) {
    console.warn(`Could not update checklist status for ${checklistType}:`, err.message);
  }
};

/**
 * Uploads or replaces an exam document (Midterm or Final) in Google Drive and manages CourseFile record.
 *
 * Enforces:
 *  - Offering authorization (Faculty assigned / HoD dept / Dean global)
 *  - 25 MB max file size
 *  - PDF, DOC, and DOCX formats only
 *  - Offering-specific destination subfolder:
 *      `${courseCode}_Sec${section}_Midterm` or `${courseCode}_Sec${section}_Final`
 *  - In-place Drive file update when replacing (no duplicate files created in Drive)
 *  - Re-creation in Drive if the existing file was deleted (404 recovery)
 *  - Preserves original filename where practical
 *  - Independent completion tracking for Midterm and Final
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} params.documentType - One of CourseFile.EXAM_DOCUMENT_TYPES
 * @param {Object} params.file - Multer file object ({ originalname, buffer, size, mimetype })
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const uploadExamDocument = async ({ offeringId, documentType, file, user }) => {
  if (!offeringId) {
    const error = new Error('Course offering ID is required.');
    error.statusCode = 400;
    throw error;
  }

  if (!documentType || !CourseFile.EXAM_DOCUMENT_TYPES.includes(documentType)) {
    const error = new Error(
      `Invalid exam document type: '${documentType}'. Must be one of: ${CourseFile.EXAM_DOCUMENT_TYPES.join(', ')}`
    );
    error.statusCode = 400;
    throw error;
  }

  if (!file || !file.buffer || !Buffer.isBuffer(file.buffer)) {
    const error = new Error('A valid file Buffer is required for document upload.');
    error.statusCode = 400;
    throw error;
  }

  // 1. Authorize offering access
  const authorizedOffering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Validate file size (25 MB limit)
  const fileSize = file.size || file.buffer.length;
  if (fileSize > MAX_EXAM_FILE_SIZE) {
    const error = new Error(
      `File '${file.originalname}' exceeds the maximum allowed size of 25 MB.`
    );
    error.statusCode = 400;
    throw error;
  }

  // 3. Validate file extension (.pdf, .doc, .docx)
  const rawFilename = (file.originalname || 'exam_document').trim();
  const ext = rawFilename.split('.').pop()?.toLowerCase() || '';
  if (!ALLOWED_EXAM_FORMATS.includes(ext)) {
    const error = new Error(
      `Unsupported file format: '.${ext}'. Only PDF (.pdf), Microsoft Word (.doc), and Microsoft Word (.docx) files are supported.`
    );
    error.statusCode = 400;
    throw error;
  }

  // 4. Validate MIME type
  const clientMime = (file.mimetype || '').toLowerCase();
  const validMimes = [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/x-msword',
    'application/octet-stream',
  ];
  if (clientMime && !validMimes.includes(clientMime)) {
    const error = new Error(
      `Invalid MIME type: '${file.mimetype}'. Only PDF and Microsoft Word documents are supported.`
    );
    error.statusCode = 400;
    throw error;
  }

  const isMidterm = CourseFile.MIDTERM_DOCUMENT_TYPES.includes(documentType);
  const category = isMidterm ? 'Midterm Exam' : 'Final Exam';
  const folderId = await module.exports.resolveOfferingHierarchyFolder({
    offering: authorizedOffering,
    category,
    documentType,
    user,
  });

  const cleanFilename = getCleanDocumentFilename({
    documentType,
    fileFormat: ext,
  });
  const safeFilename = cleanFilename;

  const mimeType = MIME_TYPES[ext] || file.mimetype || 'application/octet-stream';

  // 5. Check for existing canonical record for this offering and category slot
  const query = {
    courseOffering: authorizedOffering._id,
    documentType,
  };
  const existingRecord = await CourseFile.findOne(query);

  // 6. Upload or in-place update in Google Drive
  let uploadResult;
  try {
    uploadResult = await driveService.uploadDocumentBuffer({
      buffer: file.buffer,
      filename: safeFilename,
      mimeType,
      folderId,
      existingFileId: existingRecord ? existingRecord.googleDriveFileId : null,
    });
  } catch (driveErr) {
    const error = new Error(`Google Drive upload failed: ${driveErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 7. Persist or update CourseFile record in MongoDB
  let courseFile;
  if (existingRecord) {
    existingRecord.googleDriveFileId = uploadResult.fileId;
    existingRecord.googleDriveFolderId = folderId;
    existingRecord.googleDriveWebViewLink = uploadResult.webViewLink || existingRecord.googleDriveWebViewLink;
    existingRecord.googleDriveWebContentLink = uploadResult.webContentLink || existingRecord.googleDriveWebContentLink;
    existingRecord.filename = uploadResult.name || safeFilename;
    existingRecord.fileFormat = ext;
    existingRecord.mimeType = uploadResult.mimeType || mimeType;
    existingRecord.sizeBytes = uploadResult.sizeBytes || fileSize;
    existingRecord.version = (existingRecord.version || 1) + 1;
    existingRecord.uploadedBy = user._id;
    existingRecord.status = 'synced';
    try {
      courseFile = await existingRecord.save();
    } catch (saveErr) {
      saveErr.driveFileId = uploadResult.fileId;
      saveErr.driveFileName = uploadResult.name;
      console.error(
        `CRITICAL: Exam file updated in Google Drive (${uploadResult.fileId}) but CourseFile database update failed: ${saveErr.message}`
      );
      throw saveErr;
    }
  } else {
    try {
      courseFile = await CourseFile.create({
        courseOffering: authorizedOffering._id,
        course: authorizedOffering.course._id || authorizedOffering.course,
        faculty: authorizedOffering.faculty._id || authorizedOffering.faculty,
        semester: authorizedOffering.semester._id || authorizedOffering.semester,
        section: authorizedOffering.section || 'A',
        documentType,
        fileFormat: ext,
        filename: uploadResult.name || safeFilename,
        googleDriveFileId: uploadResult.fileId,
        googleDriveFolderId: folderId,
        googleDriveWebViewLink: uploadResult.webViewLink,
        googleDriveWebContentLink: uploadResult.webContentLink,
        mimeType: uploadResult.mimeType || mimeType,
        sizeBytes: uploadResult.sizeBytes || fileSize,
        version: 1,
        isCanonical: true,
        instanceName: '',
        status: 'synced',
        uploadedBy: user._id,
      });
    } catch (createErr) {
      if (createErr.code === 11000) {
        console.warn(
          `Concurrent insert detected for offering ${authorizedOffering._id} (${documentType}). Reconciling with existing record.`
        );
        const concurrentRecord = await CourseFile.findOne(query);
        if (concurrentRecord) {
          concurrentRecord.googleDriveFileId = uploadResult.fileId;
          concurrentRecord.googleDriveFolderId = folderId;
          concurrentRecord.googleDriveWebViewLink = uploadResult.webViewLink;
          concurrentRecord.googleDriveWebContentLink = uploadResult.webContentLink;
          concurrentRecord.filename = uploadResult.name || safeFilename;
          concurrentRecord.fileFormat = ext;
          concurrentRecord.mimeType = uploadResult.mimeType || mimeType;
          concurrentRecord.sizeBytes = uploadResult.sizeBytes || fileSize;
          concurrentRecord.version = (concurrentRecord.version || 1) + 1;
          concurrentRecord.uploadedBy = user._id;
          concurrentRecord.status = 'synced';
          courseFile = await concurrentRecord.save();
        } else {
          throw createErr;
        }
      } else {
        createErr.driveFileId = uploadResult.fileId;
        createErr.driveFileName = uploadResult.name;
        console.error(
          `CRITICAL: File uploaded to Google Drive (${uploadResult.fileId}) but CourseFile database creation failed: ${createErr.message}`
        );
        try {
          await driveService.deleteFile(uploadResult.fileId);
        } catch (cleanupErr) {
          console.warn(`Could not clean up orphaned Drive file ${uploadResult.fileId}: ${cleanupErr.message}`);
        }
        const error = new Error(`Failed to save exam file metadata: ${createErr.message}`);
        error.statusCode = 500;
        throw error;
      }
    }
  }

  // 8. Update CourseChecklist completion status independently
  await module.exports.updateExamChecklistStatus(authorizedOffering._id, documentType);

  return courseFile;
};

const assessmentSampleConflict = () => Object.assign(
  new Error('This student copy changed during the operation. Refresh and try again.'),
  { statusCode: 409 }
);

const deleteAssessmentSampleDriveFile = async (driveFileId) => {
  try {
    await driveService.deleteFile(driveFileId);
  } catch (cause) {
    console.error(`Could not delete assessment sample Drive file ${driveFileId}:`, cause.message);
    throw Object.assign(new Error('Google Drive could not remove the student copy. Try again.', { cause }), {
      statusCode: 502,
    });
  }
};

const cleanPreviousSampleFile = async (sample) => {
  if (!sample.samplePreviousDriveFileId) return;
  await deleteAssessmentSampleDriveFile(sample.samplePreviousDriveFileId);
  await CourseFile.updateOne(
    { _id: sample._id, samplePreviousDriveFileId: sample.samplePreviousDriveFileId },
    { $unset: { samplePreviousDriveFileId: 1 } }
  );
};

const verifySampleAssessment = async (group, assessmentId, offeringId, { forUpload = false } = {}) => {
  if (!mongoose.isObjectIdOrHexString(assessmentId)) {
    throw Object.assign(new Error('A valid assessment ID is required for this student copy.'), { statusCode: 400 });
  }
  const assessment = await group.model.findById(assessmentId).select('courseOffering +sampleDeletionPending');
  if (!assessment) {
    throw Object.assign(new Error('Assessment not found.'), { statusCode: 404 });
  }
  if (String(assessment.courseOffering) !== String(offeringId)) {
    throw Object.assign(new Error('Assessment is not linked to this course offering.'), { statusCode: 403 });
  }
  if (forUpload && assessment.sampleDeletionPending) throw assessmentSampleConflict();
  return assessment;
};

const removeAssessmentSample = async (sample) => {
  await cleanPreviousSampleFile(sample);
  await deleteAssessmentSampleDriveFile(sample.googleDriveFileId);
  const result = await CourseFile.deleteOne({ _id: sample._id, googleDriveFileId: sample.googleDriveFileId });
  if (result.deletedCount !== 1) throw assessmentSampleConflict();
};

const uploadAssessmentSample = async ({ offeringId, documentType, assessmentId, file, user }) => {
  if (!mongoose.isObjectIdOrHexString(offeringId) || !isAssessmentSample(documentType)) {
    throw Object.assign(new Error('A valid offering ID and student copy type are required.'), { statusCode: 400 });
  }
  if (!user?._id) {
    throw Object.assign(new Error('Sign in to upload a student copy.'), { statusCode: 401 });
  }

  const ext = (file?.originalname || '').trim().match(/\.([^.]+)$/)?.[1].toLowerCase();
  const fileSize = file?.buffer?.length;
  if (!Buffer.isBuffer(file?.buffer) || !fileSize) {
    throw Object.assign(new Error('A non-empty document file is required.'), { statusCode: 400 });
  }
  if (Math.max(fileSize, file.size || 0) > MAX_EXAM_FILE_SIZE) {
    throw Object.assign(new Error('File size exceeds the 25 MB limit.'), { statusCode: 400 });
  }
  const mime = file.mimetype?.toLowerCase();
  const matchesFormat = mime === MIME_TYPES[ext] || mime === 'application/octet-stream' ||
    (ext === 'doc' && mime === 'application/x-msword');
  if (!ALLOWED_EXAM_FORMATS.includes(ext) || (mime && !matchesFormat)) {
    throw Object.assign(new Error('Only PDF (.pdf) and Word (.doc, .docx) documents are supported.'), {
      statusCode: 400,
    });
  }

  const offering = await courseOfferingService.getOfferingById(offeringId, user);
  const [category, label] = CourseFile.ASSESSMENT_SAMPLE_TYPES[documentType];
  const group = Object.values(INDIVIDUAL_SAMPLE_GROUPS).find(({ prefix }) => documentType.startsWith(prefix));
  const assessment = group && await verifySampleAssessment(group, assessmentId, offering._id, { forUpload: true });
  const instanceName = assessment ? String(assessment._id) : '';
  // The built-in _id index enforces a single slot even when the formats differ.
  // Keep the existing CCP key and namespace individual samples separately.
  const identity = assessment
    ? `individual-assessment-sample:${offering._id}:${documentType}:${instanceName}`
    : `assessment-sample:${offering._id}:${documentType}`;
  const slotId = createHash('sha256')
    .update(identity)
    .digest('hex').slice(0, 24);
  const slot = { _id: slotId, courseOffering: offering._id, documentType, ...(assessment && { instanceName }) };
  const existing = await CourseFile.findOne(slot).select('+samplePreviousDriveFileId');
  if (existing) await cleanPreviousSampleFile(existing);

  const categoryFolderId = await module.exports.resolveOfferingHierarchyFolder({
    offering, category, user, persistOfferingFolder: false,
  });
  const folderId = assessment
    ? await driveService.getOrCreateFolder(`${group.folderLabel} ${instanceName}`, categoryFolderId, {
      appProperties: { offeringId: String(offering._id), assessmentId: instanceName, category },
      throwOnError: true,
    })
    : categoryFolderId;
  const filename = `${label} Student Copy.${ext}`;
  let upload;
  try {
    // Stage the replacement in a fresh file so the current version survives failures
    // and competing uploads cannot overwrite each other's content.
    upload = await driveService.uploadDocumentBuffer({
      buffer: file.buffer, filename, mimeType: MIME_TYPES[ext], folderId,
    });
  } catch (cause) {
    throw Object.assign(new Error(`Google Drive upload failed: ${cause.message}`, { cause }), {
      statusCode: 502,
      code: cause.code,
    });
  }

  const metadata = {
    fileFormat: ext,
    filename: upload.name || filename,
    googleDriveFileId: upload.fileId,
    googleDriveFolderId: folderId,
    googleDriveWebViewLink: upload.webViewLink || null,
    googleDriveWebContentLink: upload.webContentLink || null,
    mimeType: upload.mimeType || MIME_TYPES[ext],
    sizeBytes: upload.sizeBytes || fileSize,
    status: 'synced',
    uploadedBy: user._id,
  };

  let saved;
  try {
    if (assessment) await verifySampleAssessment(group, instanceName, offering._id, { forUpload: true });
    if (existing) {
      saved = await CourseFile.findOneAndUpdate(
        { ...slot, googleDriveFileId: existing.googleDriveFileId, version: existing.version, samplePreviousDriveFileId: null },
        { $set: { ...metadata, samplePreviousDriveFileId: existing.googleDriveFileId }, $inc: { version: 1 } },
        { new: true, runValidators: true }
      );
      if (!saved) throw assessmentSampleConflict();
    } else {
      saved = await CourseFile.create({
        ...slot,
        ...metadata,
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: offering.semester._id || offering.semester,
        section: offering.section || 'A',
        isCanonical: true,
        instanceName,
        version: 1,
      });
    }
  } catch (error) {
    // A failed acknowledgment can follow a committed write. Verify the pointer
    // before removing the staged file, including when another replacement has retired it.
    let current;
    try {
      current = await CourseFile.findOne(slot).select('+samplePreviousDriveFileId');
    } catch (cause) {
      console.error(`Could not verify assessment sample ${slotId} for Drive file ${upload.fileId}:`, cause.message);
      throw Object.assign(new Error('Could not verify whether the student copy was saved. Refresh and try again.', { cause }), {
        statusCode: 503,
      });
    }
    if (current?.googleDriveFileId === upload.fileId) {
      const { samplePreviousDriveFileId, ...publicFile } = current.toObject();
      saved = publicFile;
    } else {
      if (current?.samplePreviousDriveFileId !== upload.fileId) {
        await deleteAssessmentSampleDriveFile(upload.fileId);
      }
      if (error.code === 11000) throw assessmentSampleConflict();
      throw error;
    }
  }
  if (assessment) {
    try {
      await verifySampleAssessment(group, instanceName, offering._id, { forUpload: true });
    } catch (error) {
      if ([403, 404, 409].includes(error.statusCode)) {
        // Deletion can begin while Drive is uploading. Remove this version
        // if it is still current, leaving any competing version to its writer.
        const current = await CourseFile.findOne(slot).select('+samplePreviousDriveFileId');
        if (current?.googleDriveFileId === upload.fileId) {
          try {
            await removeAssessmentSample(current);
          } catch (cleanupError) {
            if (cleanupError.statusCode !== 409) throw cleanupError;
          }
        }
        throw assessmentSampleConflict();
      }
      throw error;
    }
  }
  if (existing) {
    try {
      await cleanPreviousSampleFile({ _id: slotId, samplePreviousDriveFileId: existing.googleDriveFileId });
    } catch (cause) {
      throw Object.assign(
        new Error('The replacement was saved. Removing the previous Drive file is pending and will retry on the next replacement or deletion.', { cause }),
        { statusCode: cause.statusCode || 503 }
      );
    }
  }
  return saved;
};

/**
 * Deletes a course file from Google Drive and removes its database record.
 * If deleting a lecture file and no lecture files remain, sets checklist LECTURES completed to false.
 * If deleting an exam file, re-evaluates independent Midterm or Final completion status.
 *
 * @param {string} fileId - CourseFile ObjectId
 * @param {Object} user - Authenticated user
 * @returns {Promise<Object>} Deletion summary
 */
const deleteCourseFile = async (fileId, user) => {
  if (!fileId || !mongoose.Types.ObjectId.isValid(fileId)) {
    const error = new Error('Invalid CourseFile ID.');
    error.statusCode = 400;
    throw error;
  }

  const courseFile = await CourseFile.findById(fileId).populate('courseOffering');
  if (!courseFile) {
    const error = new Error('Course file record not found.');
    error.statusCode = 404;
    throw error;
  }

  // Authorize against offering
  const offeringId = courseFile.courseOffering?._id || courseFile.courseOffering;
  if (!offeringId) {
    const error = new Error('Course offering associated with this file no longer exists.');
    error.statusCode = 404;
    throw error;
  }
  await courseOfferingService.getOfferingById(offeringId, user);

  if (isAssessmentSample(courseFile.documentType)) {
    const sample = await CourseFile.findOne({ _id: fileId }).select('+samplePreviousDriveFileId');
    if (!sample || sample.googleDriveFileId !== courseFile.googleDriveFileId) throw assessmentSampleConflict();
    await removeAssessmentSample(sample);
    return { deleted: true, deletedFileId: fileId, filename: sample.filename, documentType: sample.documentType };
  }

  // 1. Delete from Google Drive
  if (courseFile.googleDriveFileId) {
    try {
      await driveService.deleteFile(courseFile.googleDriveFileId);
    } catch (driveErr) {
      console.warn(
        `Warning: Could not delete file ${courseFile.googleDriveFileId} from Google Drive: ${driveErr.message}`
      );
    }
  }

  // 2. Remove CourseFile record from MongoDB
  await CourseFile.findByIdAndDelete(fileId);

  let remainingLecturesCount = null;
  // 3. Update CourseChecklist if this was a lecture file and 0 lectures remain
  if (courseFile.documentType === 'LECTURES') {
    remainingLecturesCount = await CourseFile.countDocuments({
      courseOffering: offeringId,
      documentType: 'LECTURES',
      status: 'synced',
    });

    if (remainingLecturesCount === 0) {
      try {
        let checklist = await CourseChecklist.findOne({ courseOffering: offeringId });
        if (!checklist) {
          checklist = await CourseChecklist.findOne({
            course: courseFile.course?._id || courseFile.course,
            faculty: courseFile.faculty?._id || courseFile.faculty,
            semester: courseFile.semester?._id || courseFile.semester,
            section: courseFile.section || 'A',
          });
        }
        if (checklist && Array.isArray(checklist.checklistItems)) {
          const item = checklist.checklistItems.find((i) => i.type === 'LECTURES');
          if (item && item.completed) {
            item.completed = false;
            await checklist.save();
          }
        }
      } catch (err) {
        console.warn('Could not reset checklist status for LECTURES:', err.message);
      }
    }
  }

  // 4. Update CourseChecklist if this was an exam document
  if (CourseFile.EXAM_DOCUMENT_TYPES.includes(courseFile.documentType)) {
    await module.exports.updateExamChecklistStatus(offeringId, courseFile.documentType);
  }

  return {
    deleted: true,
    deletedFileId: fileId,
    filename: courseFile.filename,
    documentType: courseFile.documentType,
    ...(remainingLecturesCount !== null && { remainingLecturesCount }),
  };
};

/**
 * Lists course files associated with a CourseOffering, with optional documentType filtering.
 *
 * @param {string} offeringId - CourseOffering ID
 * @param {Object} user - Authenticated user
 * @param {string} [documentType] - Optional documentType filter (e.g. 'LECTURES')
 * @returns {Promise<Array<Object>>}
 */
const listOfferingFiles = async (offeringId, user, documentType = null, { assessmentType, assessmentId } = {}) => {
  const offering = await courseOfferingService.getOfferingByIdForView(offeringId, user);

  const query = { courseOffering: offeringId };
  if (documentType) {
    query.documentType = documentType;
  }
  if (assessmentType !== undefined || assessmentId !== undefined) {
    if (typeof assessmentType !== 'string' || !Object.hasOwn(INDIVIDUAL_SAMPLE_GROUPS, assessmentType)) {
      throw Object.assign(new Error('A valid quiz or assignment sample category is required.'), { statusCode: 400 });
    }
    const group = INDIVIDUAL_SAMPLE_GROUPS[assessmentType];
    const types = individualSampleTypes(group);
    if (documentType && !types.includes(documentType)) {
      throw Object.assign(new Error('Document type does not match the assessment category.'), { statusCode: 400 });
    }
    if (assessmentId !== undefined) {
      const assessment = await verifySampleAssessment(group, assessmentId, offering._id);
      query.instanceName = String(assessment._id);
    }
    if (!documentType) query.documentType = { $in: types };
  }

  const files = await CourseFile.find(query)
    .populate('uploadedBy', 'name email designation')
    .sort({ documentType: 1, createdAt: -1 });

  // Cross-department Drive-link stripping:
  // An HoD may view another department's course files (read-only) but must NOT
  // receive individual Google Drive document links (googleDriveWebViewLink /
  // googleDriveWebContentLink) for documents belonging to that other department.
  const userDeptId = (user && (user.department?._id || user.department))?.toString?.() || null;
  const offeringDeptId =
    (offering.department?._id || offering.department || offering.course?.department?._id || offering.course?.department)?.toString?.() || null;
  const isCrossDepartmentView = Boolean(
    user && user.designation === 'hod' && userDeptId && offeringDeptId && offeringDeptId !== userDeptId
  );

  if (isCrossDepartmentView) {
    return files.map((f) => ({
      ...(isAssessmentSample(f.documentType) && typeof f.toObject === 'function' ? f.toObject() : f),
      googleDriveWebViewLink: null,
      googleDriveWebContentLink: null,
    }));
  }

  return files;
};

/**
 * Retrieves a CourseFile record by ID with authorization checks.
 *
 * @param {string} fileId - CourseFile ObjectId string
 * @param {Object} user - Authenticated user
 * @param {object} [opts]
 * @param {boolean} [opts.forView=false] - When true, uses the read-only offering
 *   visibility variant (getOfferingByIdForView) so cross-department HoDs can view
 *   file metadata, and strips individual Google Drive document links for
 *   cross-department offerings. When false (default), uses the strict
 *   getOfferingById() used by download/streaming paths.
 * @returns {Promise<Object>}
 */
const getCourseFileById = async (fileId, user, { forView = false } = {}) => {
  if (!fileId || !mongoose.Types.ObjectId.isValid(fileId)) {
    const error = new Error('Invalid CourseFile ID.');
    error.statusCode = 400;
    throw error;
  }

  const courseFile = await CourseFile.findById(fileId).populate('courseOffering');
  if (!courseFile) {
    const error = new Error('Course file record not found.');
    error.statusCode = 404;
    throw error;
  }

  // Authorize against offering
  const offeringId = courseFile.courseOffering?._id || courseFile.courseOffering;
  if (!offeringId) {
    const error = new Error('Course offering associated with this file no longer exists.');
    error.statusCode = 404;
    throw error;
  }

  if (forView) {
    const offering = await courseOfferingService.getOfferingByIdForView(offeringId, user);

    // Cross-department Drive-link stripping for read-only views
    const userDeptId = (user && (user.department?._id || user.department))?.toString?.() || null;
    const offeringDeptId =
      (offering.department?._id || offering.department || offering.course?.department?._id || offering.course?.department)?.toString?.() || null;
    const isCrossDepartmentView = Boolean(
      user && user.designation === 'hod' && userDeptId && offeringDeptId && offeringDeptId !== userDeptId
    );

    if (isCrossDepartmentView) {
      courseFile.googleDriveWebViewLink = null;
      courseFile.googleDriveWebContentLink = null;
    }

    return courseFile;
  }

  // Strict authorization for download/streaming paths
  await courseOfferingService.getOfferingById(offeringId, user);

  return courseFile;
};

/**
 * Generates and synchronizes a Quiz Word document (.docx) to Google Drive.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} params.quizId - Quiz ID
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncQuiz = async ({ offeringId, quizId, user }) => {
  if (!offeringId || !mongoose.Types.ObjectId.isValid(offeringId)) {
    const error = new Error('Invalid or missing CourseOffering ID.');
    error.statusCode = 400;
    throw error;
  }
  if (!quizId || !mongoose.Types.ObjectId.isValid(quizId)) {
    const error = new Error('Invalid or missing Quiz ID.');
    error.statusCode = 400;
    throw error;
  }

  // 1. Authorize offering access
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Retrieve quiz
  const quiz = await Quiz.findById(quizId);
  if (!quiz) {
    const error = new Error('Quiz not found.');
    error.statusCode = 404;
    throw error;
  }

  // 3. Verify quiz belongs to offering and reject unassociated legacy assessments
  if (!quiz.courseOffering) {
    const error = new Error(
      'This quiz is not associated with a course offering. Please associate it with an offering before synchronizing to Google Drive.'
    );
    error.statusCode = 400;
    throw error;
  }

  if (quiz.courseOffering.toString() !== offering._id.toString()) {
    const error = new Error('This quiz belongs to a different course offering.');
    error.statusCode = 403;
    throw error;
  }

  // 4. Generate PDF buffer
  let buffer;
  try {
    buffer = await quizPdfService.generateQuizPDF(quiz);
  } catch (genErr) {
    console.error('Quiz PDF document generation failed:', genErr);
    const error = new Error(`Failed to generate Quiz PDF document: ${genErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 5. Resolve Drive destination folder
  const folderId = await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category: 'Quizzes',
    documentType: 'ASSESS_QUIZ',
    user,
  });

  // 6. Generate clean filename
  const rawQuizNum = (quiz.quizInfo?.quizNumber || '1').toString().trim();
  let filename = getCleanDocumentFilename({
    documentType: 'ASSESS_QUIZ',
    fileFormat: 'pdf',
    quizNumber: rawQuizNum,
    instanceName: quizId.toString(),
  });

  // Handle collision if a different quiz in this offering already used this filename
  const quizCollision = await CourseFile.findOne({
    courseOffering: offering._id,
    documentType: 'ASSESS_QUIZ',
    filename,
    instanceName: { $ne: quizId.toString() },
  });
  if (quizCollision) {
    const numMatch = rawQuizNum.match(/\d+/);
    const padNum = numMatch ? String(numMatch[0]).padStart(2, '0') : '01';
    filename = `Quiz ${padNum} (${quizId.toString().slice(-4)}).pdf`;
  }

  // 7. Check for existing CourseFile record for this quiz (specifically PDF format)
  const query = {
    courseOffering: offering._id,
    documentType: 'ASSESS_QUIZ',
    fileFormat: 'pdf',
    instanceName: quizId.toString(),
  };
  const existingRecord = await CourseFile.findOne(query);

  // 8. Upload to Google Drive (in-place update if existing, or fresh creation)
  const mimeType = MIME_TYPES.pdf;
  let uploadResult;
  try {
    uploadResult = await driveService.uploadDocumentBuffer({
      buffer,
      filename,
      mimeType,
      folderId,
      existingFileId: existingRecord ? existingRecord.googleDriveFileId : null,
    });
  } catch (driveErr) {
    const error = new Error(`Google Drive upload failed: ${driveErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 9. Persist CourseFile metadata
  let courseFile;
  if (existingRecord) {
    existingRecord.googleDriveFileId = uploadResult.fileId;
    existingRecord.googleDriveFolderId = folderId;
    existingRecord.googleDriveWebViewLink = uploadResult.webViewLink;
    existingRecord.googleDriveWebContentLink = uploadResult.webContentLink;
    existingRecord.filename = uploadResult.name;
    existingRecord.fileFormat = 'pdf';
    existingRecord.mimeType = uploadResult.mimeType || mimeType;
    existingRecord.sizeBytes = uploadResult.sizeBytes || buffer.length;
    existingRecord.version = (existingRecord.version || 1) + 1;
    existingRecord.uploadedBy = user._id;
    existingRecord.status = 'synced';
    existingRecord.source = 'generated';
    try {
      courseFile = await existingRecord.save();
    } catch (saveErr) {
      saveErr.driveFileId = uploadResult.fileId;
      saveErr.driveFileName = uploadResult.name;
      console.error(
        `CRITICAL: Quiz file updated in Google Drive (${uploadResult.fileId}) but CourseFile database update failed: ${saveErr.message}`
      );
      throw saveErr;
    }
  } else {
    try {
      courseFile = await CourseFile.create({
        courseOffering: offering._id,
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: offering.semester?._id || offering.semester,
        section: offering.section || 'A',
        documentType: 'ASSESS_QUIZ',
        fileFormat: 'pdf',
        filename: uploadResult.name,
        googleDriveFileId: uploadResult.fileId,
        googleDriveFolderId: folderId,
        googleDriveWebViewLink: uploadResult.webViewLink,
        googleDriveWebContentLink: uploadResult.webContentLink,
        mimeType: uploadResult.mimeType || mimeType,
        sizeBytes: uploadResult.sizeBytes || buffer.length,
        version: 1,
        isCanonical: false,
        instanceName: quizId.toString(),
        status: 'synced',
        source: 'generated',
        uploadedBy: user._id,
      });
    } catch (createErr) {
      createErr.driveFileId = uploadResult.fileId;
      createErr.driveFileName = uploadResult.name;
      console.error(
        `CRITICAL: Quiz file uploaded to Google Drive (${uploadResult.fileId}) but CourseFile database creation failed: ${createErr.message}`
      );
      try {
        await driveService.deleteFile(uploadResult.fileId);
      } catch (cleanupErr) {
        console.warn(`Could not clean up orphaned Drive file ${uploadResult.fileId}: ${cleanupErr.message}`);
      }
      const error = new Error(`Failed to save quiz file metadata: ${createErr.message}`);
      error.statusCode = 500;
      throw error;
    }
  }

  // 10. Update CourseChecklist completion status
  try {
    let checklist = await CourseChecklist.findOne({ courseOffering: offering._id });
    if (!checklist) {
      checklist = await CourseChecklist.findOne({
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: offering.semester?._id || offering.semester,
        section: offering.section || 'A',
      });
    }
    if (checklist && Array.isArray(checklist.checklistItems)) {
      const item = checklist.checklistItems.find((i) => i.type === 'ASSESS_QUIZ');
      if (item && !item.completed) {
        item.completed = true;
        await checklist.save();
      }
    }
  } catch (err) {
    console.warn('Could not update checklist status for ASSESS_QUIZ:', err.message);
  }

  return courseFile;
};

/**
 * Generates and synchronizes an Assignment Word document (.docx) to Google Drive.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} params.assignmentId - Assignment ID
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<Object>} Persisted CourseFile document
 */
const generateAndSyncAssignment = async ({ offeringId, assignmentId, user }) => {
  if (!offeringId || !mongoose.Types.ObjectId.isValid(offeringId)) {
    const error = new Error('Invalid or missing CourseOffering ID.');
    error.statusCode = 400;
    throw error;
  }
  if (!assignmentId || !mongoose.Types.ObjectId.isValid(assignmentId)) {
    const error = new Error('Invalid or missing Assignment ID.');
    error.statusCode = 400;
    throw error;
  }

  // 1. Authorize offering access
  const offering = await courseOfferingService.getOfferingById(offeringId, user);

  // 2. Retrieve assignment
  const assignment = await Assignment.findById(assignmentId);
  if (!assignment) {
    const error = new Error('Assignment not found.');
    error.statusCode = 404;
    throw error;
  }

  // 3. Verify assignment belongs to offering and reject unassociated legacy assessments
  if (!assignment.courseOffering) {
    const error = new Error(
      'This assignment is not associated with a course offering. Please associate it with an offering before synchronizing to Google Drive.'
    );
    error.statusCode = 400;
    throw error;
  }

  if (assignment.courseOffering.toString() !== offering._id.toString()) {
    const error = new Error('This assignment belongs to a different course offering.');
    error.statusCode = 403;
    throw error;
  }

  // 4. Generate PDF buffer
  let buffer;
  try {
    buffer = await assignmentPdfService.generateAssignmentPDF(assignment);
  } catch (genErr) {
    console.error('Assignment PDF document generation failed:', genErr);
    const error = new Error(`Failed to generate Assignment PDF document: ${genErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 5. Resolve Drive destination folder
  const folderId = await module.exports.resolveOfferingHierarchyFolder({
    offering,
    category: 'Assignments',
    documentType: 'ASSESS_ASSIGN',
    user,
  });

  // 6. Generate clean filename
  const rawAssignNum = (assignment.assignmentInfo?.assignmentNumber || '1').toString().trim();
  let filename = getCleanDocumentFilename({
    documentType: 'ASSESS_ASSIGN',
    fileFormat: 'pdf',
    assignmentNumber: rawAssignNum,
    instanceName: assignmentId.toString(),
  });

  // Handle collision if a different assignment in this offering already used this filename
  const assignCollision = await CourseFile.findOne({
    courseOffering: offering._id,
    documentType: 'ASSESS_ASSIGN',
    filename,
    instanceName: { $ne: assignmentId.toString() },
  });
  if (assignCollision) {
    const numMatch = rawAssignNum.match(/\d+/);
    const padNum = numMatch ? String(numMatch[0]).padStart(2, '0') : '01';
    filename = `Assignment ${padNum} (${assignmentId.toString().slice(-4)}).pdf`;
  }

  // 7. Check for existing CourseFile record for this assignment (specifically PDF format)
  const query = {
    courseOffering: offering._id,
    documentType: 'ASSESS_ASSIGN',
    fileFormat: 'pdf',
    instanceName: assignmentId.toString(),
  };
  const existingRecord = await CourseFile.findOne(query);

  // 8. Upload to Google Drive (in-place update if existing, or fresh creation)
  const mimeType = MIME_TYPES.pdf;
  let uploadResult;
  try {
    uploadResult = await driveService.uploadDocumentBuffer({
      buffer,
      filename,
      mimeType,
      folderId,
      existingFileId: existingRecord ? existingRecord.googleDriveFileId : null,
    });
  } catch (driveErr) {
    const error = new Error(`Google Drive upload failed: ${driveErr.message}`);
    error.statusCode = 500;
    throw error;
  }

  // 9. Persist CourseFile metadata
  let courseFile;
  if (existingRecord) {
    existingRecord.googleDriveFileId = uploadResult.fileId;
    existingRecord.googleDriveFolderId = folderId;
    existingRecord.googleDriveWebViewLink = uploadResult.webViewLink;
    existingRecord.googleDriveWebContentLink = uploadResult.webContentLink;
    existingRecord.filename = uploadResult.name;
    existingRecord.fileFormat = 'pdf';
    existingRecord.mimeType = uploadResult.mimeType || mimeType;
    existingRecord.sizeBytes = uploadResult.sizeBytes || buffer.length;
    existingRecord.version = (existingRecord.version || 1) + 1;
    existingRecord.uploadedBy = user._id;
    existingRecord.status = 'synced';
    existingRecord.source = 'generated';
    try {
      courseFile = await existingRecord.save();
    } catch (saveErr) {
      saveErr.driveFileId = uploadResult.fileId;
      saveErr.driveFileName = uploadResult.name;
      console.error(
        `CRITICAL: Assignment file updated in Google Drive (${uploadResult.fileId}) but CourseFile database update failed: ${saveErr.message}`
      );
      throw saveErr;
    }
  } else {
    try {
      courseFile = await CourseFile.create({
        courseOffering: offering._id,
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: offering.semester?._id || offering.semester,
        section: offering.section || 'A',
        documentType: 'ASSESS_ASSIGN',
        fileFormat: 'pdf',
        filename: uploadResult.name,
        googleDriveFileId: uploadResult.fileId,
        googleDriveFolderId: folderId,
        googleDriveWebViewLink: uploadResult.webViewLink,
        googleDriveWebContentLink: uploadResult.webContentLink,
        mimeType: uploadResult.mimeType || mimeType,
        sizeBytes: uploadResult.sizeBytes || buffer.length,
        version: 1,
        isCanonical: false,
        instanceName: assignmentId.toString(),
        status: 'synced',
        source: 'generated',
        uploadedBy: user._id,
      });
    } catch (createErr) {
      createErr.driveFileId = uploadResult.fileId;
      createErr.driveFileName = uploadResult.name;
      console.error(
        `CRITICAL: Assignment file uploaded to Google Drive (${uploadResult.fileId}) but CourseFile database creation failed: ${createErr.message}`
      );
      try {
        await driveService.deleteFile(uploadResult.fileId);
      } catch (cleanupErr) {
        console.warn(`Could not clean up orphaned Drive file ${uploadResult.fileId}: ${cleanupErr.message}`);
      }
      const error = new Error(`Failed to save assignment file metadata: ${createErr.message}`);
      error.statusCode = 500;
      throw error;
    }
  }

  // 10. Update CourseChecklist completion status
  try {
    let checklist = await CourseChecklist.findOne({ courseOffering: offering._id });
    if (!checklist) {
      checklist = await CourseChecklist.findOne({
        course: offering.course._id || offering.course,
        faculty: offering.faculty._id || offering.faculty,
        semester: offering.semester?._id || offering.semester,
        section: offering.section || 'A',
      });
    }
    if (checklist && Array.isArray(checklist.checklistItems)) {
      const item = checklist.checklistItems.find((i) => i.type === 'ASSESS_ASSIGN');
      if (item && !item.completed) {
        item.completed = true;
        await checklist.save();
      }
    }
  } catch (err) {
    console.warn('Could not update checklist status for ASSESS_ASSIGN:', err.message);
  }

  return courseFile;
};

/**
 * Deletes the CourseFile record and associated Google Drive file for an assessment.
 *
 * @param {Object} params
 * @param {string} params.offeringId - CourseOffering ID
 * @param {string} params.documentType - 'ASSESS_QUIZ' | 'ASSESS_ASSIGN'
 * @param {string} params.assessmentId - MongoDB ObjectId string of the quiz or assignment
 * @param {Object} params.user - Authenticated user
 * @returns {Promise<{ deleted: boolean, driveFileId?: string }>}
 */
const deleteAssessmentFile = async ({ offeringId, documentType, assessmentId, user, deletingAssessment = false }) => {
  if (!offeringId || !assessmentId) return { deleted: false };

  // Verify offering authorization
  await courseOfferingService.getOfferingById(offeringId, user);

  if (deletingAssessment) {
    const group = INDIVIDUAL_SAMPLE_GROUPS[documentType];
    const parent = await group.model.updateOne(
      { _id: assessmentId, courseOffering: offeringId },
      { $set: { sampleDeletionPending: true } },
      { timestamps: false }
    );
    if (parent.matchedCount !== 1) throw assessmentSampleConflict();
    const samples = await CourseFile.find({
      courseOffering: offeringId,
      documentType: { $in: individualSampleTypes(group) },
      instanceName: String(assessmentId),
    }).select('+samplePreviousDriveFileId');
    for (const sample of samples) {
      await removeAssessmentSample(sample);
    }
  }

  const courseFile = await CourseFile.findOne({
    courseOffering: offeringId,
    documentType,
    instanceName: assessmentId.toString(),
  });

  if (!courseFile) {
    return { deleted: false };
  }

  // 1. Delete from Google Drive if driveFileId exists
  if (courseFile.googleDriveFileId) {
    try {
      await driveService.deleteFile(courseFile.googleDriveFileId);
    } catch (driveErr) {
      console.error(
        `Failed to delete ${documentType} file ${courseFile.googleDriveFileId} from Google Drive: ${driveErr.message}`
      );
      const error = new Error(`Google Drive deletion failed: ${driveErr.message}`);
      error.statusCode = 502;
      error.courseFileId = courseFile._id;
      error.driveFileId = courseFile.googleDriveFileId;
      throw error;
    }
  }

  // 2. Delete CourseFile record only after Drive file deletion succeeds
  await CourseFile.findByIdAndDelete(courseFile._id);

  return {
    deleted: true,
    deletedFileId: courseFile._id,
    driveFileId: courseFile.googleDriveFileId,
  };
};

/**
 * Retrieves readable file stream from Google Drive for an authorized user.
 *
 * @param {string} fileId - CourseFile ObjectId
 * @param {Object} user - Authenticated user
 * @returns {Promise<{ stream: import('stream').Readable, courseFile: Object }>}
 */
const downloadCourseFile = async (fileId, user) => {
  const courseFile = await module.exports.getCourseFileById(fileId, user);
  const stream = await driveService.getFileStream(courseFile.googleDriveFileId);

  return { stream, courseFile };
};

module.exports = {
  syncOfferingDocument,
  generateAndSyncCIS,
  generateAndSyncCCR,
  generateAndSyncTimetable,
  generateAndSyncProject,
  generateAndSyncCCC,
  generateAndSyncCRR,
  uploadLectureFile,
  uploadLectureFiles,
  deleteCourseFile,
  getLecturesFolderForOffering,
  getQuizzesFolderForOffering,
  getAssignmentsFolderForOffering,
  getMidtermFolderForOffering,
  getFinalFolderForOffering,
  updateExamChecklistStatus,
  uploadExamDocument,
  uploadAssessmentSample,
  generateAndSyncQuiz,
  generateAndSyncAssignment,
  deleteAssessmentFile,
  listOfferingFiles,
  getCourseFileById,
  downloadCourseFile,
  resolveOfferingHierarchyFolder,
  getOfferingCategoryFolder,
  DOCUMENT_CATEGORY_MAP,
  CANONICAL_DOCUMENT_NAMES,
  EXAM_DOCUMENT_NAMES,
  getCategoryForDocumentType,
  getCleanDocumentFilename,
  sanitizeDriveName,
  MIME_TYPES,
  ALLOWED_LECTURE_FORMATS,
  MAX_LECTURE_FILE_SIZE,
  ALLOWED_EXAM_FORMATS,
  MAX_EXAM_FILE_SIZE,
};
