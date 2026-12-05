const { addAbortSignal } = require('node:stream');
const { PDFDocument } = require('pdf-lib');
const CourseFile = require('../models/CourseFile.model');
const CourseChecklist = require('../models/CourseChecklist.model');
const Quiz = require('../models/Quiz.model');
const Assignment = require('../models/Assignment.model');
const courseOfferingService = require('./courseOffering.service');
const driveService = require('./drive.service');
const { buildManifest } = require('./combinedCourseFileManifest');
const { generateCourseChecklistPDF } = require('./documentService/generateCourseChecklistPDF');
const { convertCourseFileToPDF } = require('./documentService/convertCourseFileToPDF');
const obeReports = require('./obe/obeOfferingReports');
const obePdf = require('./documentService/generateOBEReportPDF');

const MAX_BUNDLE_BYTES = 150 * 1024 * 1024;
const MAX_PAGES = 3_000;
const NATIVE_PDF_EXPORT = new Set([
  'application/vnd.google-apps.document',
  'application/vnd.google-apps.spreadsheet',
  'application/vnd.google-apps.presentation',
  'application/vnd.google-apps.drawing',
]);
const exportError = (message, statusCode) => Object.assign(new Error(message), { statusCode });
let exportInProgress = false;

const download = async (file, options, maxBytes) => {
  if (!file.googleDriveFileId) throw exportError('The synced file is missing its Google Drive reference.', 422);
  const id = file.googleDriveFileId;
  const metadata = await driveService.getFileMetadata(id, options);
  if (metadata.trashed) throw exportError('The file is in the Google Drive trash.', 422);
  if (!metadata.capabilities?.canDownload) throw exportError('Google Drive does not allow this file to be downloaded.', 422);
  const native = metadata.mimeType?.startsWith('application/vnd.google-apps.');
  if (native && !NATIVE_PDF_EXPORT.has(metadata.mimeType)) {
    throw exportError('This Google Workspace file type cannot be exported to PDF.', 422);
  }
  if (!native && Number(metadata.size) > maxBytes) throw exportError('The combined export would exceed its size limit.', 413);

  const stream = native
    ? await driveService.exportFileAsPdf(id, options)
    : await driveService.getFileStream(id, options);
  const chunks = [];
  let size = 0;
  for await (const chunk of addAbortSignal(options.signal, stream)) {
    size += chunk.length;
    if (size > maxBytes) throw exportError('The combined export would exceed its size limit.', 413);
    chunks.push(chunk);
  }
  if (!size) throw exportError('The file is empty.', 422);
  return { bytes: Buffer.concat(chunks, size), native };
};

const loadPdf = async (bytes) => {
  try {
    const pdf = await PDFDocument.load(bytes, { throwOnInvalidObject: true, updateMetadata: false });
    if (!pdf.getPageCount()) throw new Error('There are no pages');
    return pdf;
  } catch (error) {
    // pdf-lib's transpiled error subclass does not preserve its prototype.
    if (/PDFDocument\.load.*is encrypted/i.test(error.message)) {
      throw exportError('The PDF is encrypted or password-protected.', 422);
    }
    throw exportError('The PDF is corrupt or contains no readable pages.', 422);
  }
};

const fileFailure = (file, error, signal) => {
  const label = file.filename || file.documentType || 'Unnamed file';
  const status = Number(error.response?.status || error.statusCode || error.status || error.code);
  let reason = error.statusCode ? error.message : 'The file could not be downloaded, converted, or merged.';
  let httpStatus = error.statusCode || 422;
  if (status === 404) reason = 'The file is missing from Google Drive or the connected account cannot see it.';
  if (status === 403 || status === 401) reason = 'The connected Google Drive account cannot access or download the file.';
  if (status === 429) {
    reason = 'Google Drive is temporarily rate limiting downloads. Try again shortly.';
    httpStatus = 503;
  }
  if (signal.aborted) {
    reason = 'The combined export timed out or the request was canceled.';
    httpStatus = 504;
  }
  return exportError(`Could not include “${label}”. ${reason}`, httpStatus === 401 ? 422 : httpStatus);
};

const getCoverDetails = async (offering) => {
  const { course, faculty, semester } = offering;
  let checklist = await CourseChecklist.findOne({ courseOffering: offering._id }).lean();
  if (!checklist && course?._id && faculty?._id && semester?._id) {
    checklist = await CourseChecklist.findOne({
      courseOffering: null,
      course: course._id,
      faculty: faculty._id,
      semester: semester._id,
      section: offering.section || 'A',
    }).lean();
  }
  const department = course?.department?.name;
  return {
    courseTitle: checklist?.courseTitle || course?.courseName || '',
    courseCode: checklist?.courseCode || course?.courseCode || '',
    department: department && !/\bdepartment\b/i.test(department)
      ? `${department} Department` : department || 'Iqra University',
    semester: semester?.name || checklist?.batch || `Section ${offering.section || 'A'}`,
  };
};

const generateCombinedCourseFile = async (offeringId, user, requestSignal) => {
  const offering = await courseOfferingService.getOfferingById(offeringId, user);
  const department = offering.department || offering.course?.department;
  const userDepartment = user.department?._id || user.department;
  if (user.designation === 'hod' && department && userDepartment &&
      String(department._id || department) !== String(userDepartment)) {
    throw exportError('Your access to this department’s course files is view-only.', 403);
  }
  if (exportInProgress) throw exportError('Another combined PDF is being generated. Try again shortly.', 503);
  exportInProgress = true;
  try {
    const deadline = AbortSignal.timeout(180_000);
    const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
    const query = { courseOffering: offering._id };
    const sort = { createdAt: -1, _id: 1 };
    const [files, quizzes, assignments, cover, obeData] = await Promise.all([
      CourseFile.find({ ...query, status: 'synced' }).sort({ documentType: 1, ...sort }).lean(),
      Quiz.find(query).sort(sort).select('_id').lean(),
      Assignment.find(query).sort(sort).select('_id').lean(),
      getCoverDetails(offering),
      obeReports.loadOfferingReports(offering),
    ]);
    const manifest = buildManifest(files, quizzes, assignments, obeData.reports);
    const output = await PDFDocument.create();
    // Reserve page 1 and fill it only after all selected documents have been included.
    output.addPage();
    let sourceBytes = 0;
    let convertedBytes = 0;
    let client;
    for (const file of manifest.orderedFiles) {
      try {
        signal.throwIfAborted();
        let pdfBytes;
        if (file.source === 'obe') {
          pdfBytes = await obePdf.generateOBEReportPDF(file.documentType, offering, obeData, signal);
        } else {
          client ||= await driveService.getDriveClient({ persistRefreshedToken: false });
          const remaining = MAX_BUNDLE_BYTES - sourceBytes;
          const { bytes, native } = await download(file, { client, signal }, remaining);
          sourceBytes += bytes.length;
          pdfBytes = native ? bytes : await convertCourseFileToPDF(bytes, {
            signal, maxBytes: MAX_BUNDLE_BYTES - convertedBytes,
          });
        }
        convertedBytes += pdfBytes.length;
        if (convertedBytes > MAX_BUNDLE_BYTES) throw exportError('The combined export would exceed its size limit.', 413);
        const pdf = await loadPdf(pdfBytes);
        if (output.getPageCount() + pdf.getPageCount() > MAX_PAGES) {
          throw exportError(`The combined export would exceed its ${MAX_PAGES}-page limit.`, 413);
        }
        for (const page of await output.copyPages(pdf, pdf.getPageIndices())) output.addPage(page);
      } catch (error) {
        throw fileFailure(file, error, signal);
      }
    }

    if (signal.aborted) throw exportError('The combined export timed out or the request was canceled.', 504);
    const coverPdf = await loadPdf(await generateCourseChecklistPDF(cover, manifest));
    if (coverPdf.getPageCount() !== 1) throw exportError('The checklist could not fit on one page.', 422);
    const [coverPage] = await output.copyPages(coverPdf, [0]);
    output.removePage(0);
    output.insertPage(0, coverPage);
    output.setTitle(`${cover.courseCode} Course File Checklist`.trim());
    const bytes = await output.save();
    if (bytes.length > MAX_BUNDLE_BYTES) throw exportError('The final PDF exceeds the export size limit.', 413);
    if (signal.aborted) throw exportError('The combined export timed out or the request was canceled.', 504);
    const courseCode = cover.courseCode.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 80);
    return { bytes: Buffer.from(bytes), filename: `${courseCode || 'Course'}-Combined-Course-File.pdf` };
  } finally {
    exportInProgress = false;
  }
};

module.exports = { generateCombinedCourseFile };
