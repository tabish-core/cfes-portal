/**
 * CourseFile.model.js — Mongoose schema for course files stored in Google Drive.
 *
 * Persists metadata and Google Drive references for generated and uploaded
 * course documents (CIS, CCR, CCP, Exam papers, etc.) scoped to a CourseOffering.
 *
 * Concurrency & Uniqueness:
 *  - Compound unique index on { courseOffering, documentType, fileFormat, instanceName }
 *    prevents duplicate files for canonical documents (where instanceName = '') while
 *    allowing separate multi-instance records (e.g. "Quiz 1", "Quiz 2").
 */
const mongoose = require('mongoose');

const MIDTERM_DOCUMENT_TYPES = [
  'MIDTERM_EXAM_PAPER',
  'MIDTERM_BEST_COPY',
  'MIDTERM_AVERAGE_COPY',
  'MIDTERM_WORST_COPY',
];

const FINAL_DOCUMENT_TYPES = [
  'FINAL_EXAM_PAPER',
  'FINAL_BEST_COPY',
  'FINAL_AVERAGE_COPY',
  'FINAL_WORST_COPY',
];

const EXAM_DOCUMENT_TYPES = [
  ...MIDTERM_DOCUMENT_TYPES,
  ...FINAL_DOCUMENT_TYPES,
];

const ASSESSMENT_SAMPLE_TYPES = Object.freeze({
  QUIZ_BEST_COPY: ['Quizzes', 'Best'],
  QUIZ_AVERAGE_COPY: ['Quizzes', 'Average'],
  QUIZ_WORST_COPY: ['Quizzes', 'Worst'],
  ASSIGNMENT_BEST_COPY: ['Assignments', 'Best'],
  ASSIGNMENT_AVERAGE_COPY: ['Assignments', 'Average'],
  ASSIGNMENT_WORST_COPY: ['Assignments', 'Worst'],
  CCP_BEST_COPY: ['Class Project', 'Best'],
  CCP_AVERAGE_COPY: ['Class Project', 'Average'],
  CCP_WORST_COPY: ['Class Project', 'Worst'],
});

const DOCUMENT_TYPES = [
  'CIS',
  'CCR',
  'CCC',
  'CCP',
  'ASSESS_PROJECT',
  'TIMETABLE',
  'WP',
  'AR',
  'LECTURES',
  'ASSESS_QUIZ',
  'ASSESS_ASSIGN',
  'ASSESS_MID',
  'ASSESS_FINAL',
  ...EXAM_DOCUMENT_TYPES,
  ...Object.keys(ASSESSMENT_SAMPLE_TYPES),
  'FMGR',
  'CLO',
  'GA',
  'CRR',
  'TECH',
  'DESIGN',
  'CEA',
  'OTHER',
];

const FILE_FORMATS = ['docx', 'pdf', 'xlsx', 'ppt', 'pptx', 'doc', 'other'];


const courseFileSchema = new mongoose.Schema(
  {
    courseOffering: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CourseOffering',
      required: [true, 'Course offering reference is required'],
      index: true,
    },

    course: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: [true, 'Course reference is required'],
      index: true,
    },

    faculty: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Faculty reference is required'],
      index: true,
    },

    semester: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Semester',
      required: [true, 'Semester reference is required'],
      index: true,
    },

    section: {
      type: String,
      trim: true,
      uppercase: true,
      default: 'A',
      maxlength: [10, 'Section code cannot exceed 10 characters'],
    },

    documentType: {
      type: String,
      required: [true, 'Document type is required'],
      enum: {
        values: DOCUMENT_TYPES,
        message: 'Invalid document type: {VALUE}',
      },
      index: true,
    },

    fileFormat: {
      type: String,
      required: [true, 'File format is required'],
      enum: {
        values: FILE_FORMATS,
        message: 'Invalid file format: {VALUE}',
      },
      lowercase: true,
    },

    filename: {
      type: String,
      required: [true, 'Filename is required'],
      trim: true,
    },

    googleDriveFileId: {
      type: String,
      required: [true, 'Google Drive file ID is required'],
      trim: true,
      index: true,
    },

    googleDriveFolderId: {
      type: String,
      required: [true, 'Google Drive destination folder ID is required'],
      trim: true,
    },

    googleDriveWebViewLink: {
      type: String,
      default: null,
      trim: true,
    },

    googleDriveWebContentLink: {
      type: String,
      default: null,
      trim: true,
    },

    // A sample replacement keeps this ID until the superseded Drive file is removed.
    samplePreviousDriveFileId: { type: String, select: false },

    mimeType: {
      type: String,
      required: [true, 'MIME type is required'],
      trim: true,
    },

    sizeBytes: {
      type: Number,
      default: 0,
      min: [0, 'File size cannot be negative'],
    },

    version: {
      type: Number,
      default: 1,
      min: [1, 'Version must be at least 1'],
    },

    isCanonical: {
      type: Boolean,
      default: true,
    },

    // Generated quiz/assignment files and their samples use the assessment ID.
    // Offering-level documents can leave this empty.
    instanceName: {
      type: String,
      default: '',
      trim: true,
    },

    // Legacy files can lack provenance. New syncs distinguish generated renditions from uploads.
    source: { type: String, enum: ['generated', 'upload'] },

    status: {
      type: String,
      enum: ['synced', 'draft', 'archived'],
      default: 'synced',
    },

    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Uploaded by user reference is required'],
    },
  },
  { timestamps: true }
);

/* ── Indexes ─────────────────────────────────────────────────────────────── */

// Canonical document uniqueness per offering:
// Exactly one record per offering + documentType + fileFormat + instanceName for canonical documents
// Non-canonical documents (such as LECTURES with isCanonical: false) are exempted to allow multiple files
courseFileSchema.index(
  { courseOffering: 1, documentType: 1, fileFormat: 1, instanceName: 1 },
  {
    unique: true,
    partialFilterExpression: { isCanonical: true },
  }
);

courseFileSchema.index({ course: 1, semester: 1 });
courseFileSchema.index({ faculty: 1, semester: 1 });

// Ensure virtuals appear in JSON / Object serialization
courseFileSchema.set('toJSON', { virtuals: true });
courseFileSchema.set('toObject', { virtuals: true });

const CourseFile = mongoose.model('CourseFile', courseFileSchema);

module.exports = CourseFile;
module.exports.DOCUMENT_TYPES = DOCUMENT_TYPES;
module.exports.FILE_FORMATS = FILE_FORMATS;
module.exports.MIDTERM_DOCUMENT_TYPES = MIDTERM_DOCUMENT_TYPES;
module.exports.FINAL_DOCUMENT_TYPES = FINAL_DOCUMENT_TYPES;
module.exports.EXAM_DOCUMENT_TYPES = EXAM_DOCUMENT_TYPES;
module.exports.ASSESSMENT_SAMPLE_TYPES = ASSESSMENT_SAMPLE_TYPES;
