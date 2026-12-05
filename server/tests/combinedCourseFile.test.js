jest.mock('../services/documentService/generateCourseChecklistPDF', () => ({ generateCourseChecklistPDF: jest.fn() }));

const { Readable } = require('node:stream');
const { PDFDocument, PDFName, PDFHexString } = require('pdf-lib');
const CourseOffering = require('../models/CourseOffering.model');
const CourseChecklist = require('../models/CourseChecklist.model');
const CourseFile = require('../models/CourseFile.model');
const Quiz = require('../models/Quiz.model');
const Assignment = require('../models/Assignment.model');
const drive = require('../services/drive.service');
const cover = require('../services/documentService/generateCourseChecklistPDF');
const { buildManifest } = require('../services/combinedCourseFileManifest');
const { generateCombinedCourseFile } = require('../services/combinedCourseFile.service');
const obeReports = require('../services/obe/obeOfferingReports');
const obePdf = require('../services/documentService/generateOBEReportPDF');

const record = (documentType, id, fields) => ({
  documentType, googleDriveFileId: id, filename: `${id}.pdf`, status: 'synced', fileFormat: 'pdf', ...fields,
});
const ids = (manifest) => manifest.orderedFiles.map(({ googleDriveFileId }) => googleDriveFileId);
const samples = (type, prefix, instanceName) => ['BEST', 'AVERAGE', 'WORST'].map((rank) =>
  record(`${type}_${rank}_COPY`, `${prefix}-${rank.toLowerCase()}`, { instanceName }));

test('matches checklist order, includes distinct lectures and CEA, and includes the combined CIS only once', () => {
  const manifest = buildManifest([
    record('CEA', 'analysis'),
    record('LECTURES', 'newer-lecture'),
    record('CIS', 'cis'),
    record('WP', 'cis'),
    record('AR', 'draft', { status: 'draft' }),
    record('OTHER', 'other'),
    record('CCR', 'ccr'),
    record('LECTURES', 'older-lecture'),
  ], [], []);
  expect(ids(manifest)).toEqual(['cis', 'ccr', 'newer-lecture', 'older-lecture', 'analysis', 'other']);
  expect(manifest.courseRows.map(({ complete }) => complete)).toEqual([true, true, true, false, false, true]);
  expect(manifest.closingRows[2].complete).toBe(true);
  expect(CourseFile.DOCUMENT_TYPES).toContain('CEA');
});

test('prefers PDF only for alternate generated renditions, retaining distinct Word uploads', () => {
  const manifest = buildManifest([
    record('CIS', 'cis-word', { filename: 'Course Information Sheet.docx', fileFormat: 'docx' }),
    record('CIS', 'cis-pdf', { filename: 'Course Information Sheet.pdf' }),
    record('CIS', 'manual', { fileFormat: 'docx', source: 'upload', filename: 'Course Information Sheet.docx' }),
    record('CCR', 'ccr-word', { fileFormat: 'docx', source: 'generated' }),
    record('CCR', 'ccr-pdf', { source: 'upload' }),
  ], [], []);
  expect(ids(manifest)).toEqual(['cis-pdf', 'manual', 'ccr-word', 'ccr-pdf']);
});

test('preserves assessment display order and follows each quiz and assignment with its ranked samples', () => {
  const findings = [
    record('ASSESS_QUIZ', 'quiz1', { instanceName: 'quiz-1' }),
    record('ASSESS_QUIZ', 'quiz2', { instanceName: 'quiz-2' }),
    ...samples('QUIZ', 'q1', 'quiz-1'),
    ...samples('QUIZ', 'q2', 'quiz-2'),
    record('QUIZ_BEST_COPY', 'legacy-quiz-copy'),
    record('ASSESS_ASSIGN', 'assign2', { instanceName: 'assign-2' }),
    ...samples('ASSIGNMENT', 'a2', 'assign-2'),
    record('ASSIGNMENT_BEST_COPY', 'a1-best', { instanceName: 'assign-1' }),
  ].reverse();
  const manifest = buildManifest(findings, [{ _id: 'quiz-2' }, { _id: 'quiz-1' }], [{ _id: 'assign-2' }, { _id: 'assign-1' }]);
  expect(ids(manifest)).toEqual([
    'quiz2', 'q2-best', 'q2-average', 'q2-worst', 'quiz1', 'q1-best', 'q1-average', 'q1-worst', 'legacy-quiz-copy',
    'assign2', 'a2-best', 'a2-average', 'a2-worst', 'a1-best',
  ]);
  expect(manifest.assessmentRows.slice(0, 2).map(({ complete }) => complete)).toEqual([true, false]);
});

test('orders Midterm, Final and CCP papers and samples and marks partial rows N', () => {
  const manifest = buildManifest([
    record('CCP', 'project'),
    ...samples('CCP', 'project'),
    record('FINAL_WORST_COPY', 'final-worst'),
    record('FINAL_EXAM_PAPER', 'final-paper'),
    ...samples('MIDTERM', 'midterm'),
    record('MIDTERM_EXAM_PAPER', 'midterm-paper'),
  ].reverse(), [], []);
  expect(ids(manifest)).toEqual([
    'midterm-paper', 'midterm-best', 'midterm-average', 'midterm-worst',
    'final-paper', 'final-worst', 'project', 'project-best', 'project-average', 'project-worst',
  ]);
  expect(manifest.assessmentRows.slice(2).map(({ complete }) => complete)).toEqual([true, false, true]);
});

test('uses only OBE readiness and keeps its reports in rows 9–11', () => {
  const manifest = buildManifest([
    record('FMGR', 'legacy-fmgr'), record('CLO', 'legacy-clo'), record('GA', 'legacy-ga'),
    record('CCC', 'ccc'), record('CRR', 'crr'),
  ], [], [], { FMGR: { ready: true }, CLO: { ready: true }, GA: { ready: false } });
  expect(manifest.orderedFiles.map(({ documentType }) => documentType)).toEqual(['CCC', 'FMGR', 'CLO', 'CRR']);
  expect(ids(manifest)).toEqual(['ccc', undefined, undefined, 'crr']);
  expect(manifest.reportRows.map(({ complete }) => complete)).toEqual([true, true, true, false, true]);
});

const makePdf = async (count, size = [400, 300]) => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < count; i += 1) pdf.addPage(size).drawText(`Page ${i + 1}`);
  return Buffer.from(await pdf.save());
};

const query = (result) => ({
  populate() { return this; },
  sort() { return this; },
  select() { return this; },
  lean: jest.fn().mockResolvedValue(result),
  then(resolve, reject) { return this.lean().then(resolve, reject); },
});

describe('combined export service', () => {
  const offering = {
    _id: '64d13168ec8b1d8d180ed9c1',
    course: { _id: 'course', courseCode: 'CMC251', courseName: 'Data Structures', department: { _id: 'cs', name: 'Computer Science' } },
    faculty: { _id: 'faculty' },
    semester: { _id: 'semester', name: 'Fall 2024' },
    section: 'A',
  };
  const user = { _id: 'faculty', designation: 'faculty' };
  const generate = () => generateCombinedCourseFile(offering._id, user);

  beforeEach(async () => {
    jest.spyOn(CourseOffering, 'findById').mockReturnValue(query(offering));
    jest.spyOn(CourseChecklist, 'findOne').mockReturnValue(query({ checklistItems: [{ type: 'AR', completed: true }] }));
    jest.spyOn(CourseFile, 'find').mockReturnValue(query([]));
    jest.spyOn(Quiz, 'find').mockReturnValue(query([]));
    jest.spyOn(Assignment, 'find').mockReturnValue(query([]));
    jest.spyOn(obeReports, 'loadOfferingReports').mockResolvedValue({ reports: {} });
    jest.spyOn(drive, 'getDriveClient').mockResolvedValue({});
    jest.spyOn(drive, 'getFileMetadata').mockResolvedValue({ mimeType: 'application/pdf', capabilities: { canDownload: true } });
    jest.spyOn(drive, 'getFileStream').mockImplementation(async () => Readable.from([await makePdf(1)]));
    cover.generateCourseChecklistPDF.mockReset().mockResolvedValue(await makePdf(1, [612, 792]));
  });

  afterEach(() => jest.restoreAllMocks());

  test('merges all pages of live OBE reports in checklist order without contacting Drive', async () => {
    obeReports.loadOfferingReports.mockResolvedValue({
      reports: Object.fromEntries(['FMGR', 'CLO', 'GA'].map((type) => [type, { ready: true }])),
    });
    const render = jest.spyOn(obePdf, 'generateOBEReportPDF').mockImplementation(async (type) =>
      type === 'FMGR' ? makePdf(6, [840, 595]) : makePdf(2));
    const result = await generate();
    const pdf = await PDFDocument.load(result.bytes);
    expect(pdf.getPageCount()).toBe(11);
    expect(pdf.getPage(6).getWidth()).toBe(840);
    expect(render.mock.calls.map(([type]) => type)).toEqual(['FMGR', 'CLO', 'GA']);
    expect(drive.getDriveClient).not.toHaveBeenCalled();
    expect(cover.generateCourseChecklistPDF.mock.calls[0][1].reportRows.map(({ complete }) => complete))
      .toEqual([false, true, true, true, false]);
  });

  test('prepends one Letter cover to a 245-page source and preserves all original page dimensions', async () => {
    const source = await makePdf(245);
    CourseFile.find.mockReturnValue(query([record('LECTURES', 'large-lecture')]));
    drive.getFileStream.mockResolvedValue(Readable.from([source.subarray(0, 500), source.subarray(500)]));
    const result = await generate();
    const pdf = await PDFDocument.load(result.bytes);
    expect(result.filename).toBe('CMC251-Combined-Course-File.pdf');
    expect(pdf.getPageCount()).toBe(246);
    expect(pdf.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(pdf.getPages().slice(1).every((page) => page.getWidth() === 400 && page.getHeight() === 300)).toBe(true);
    expect(cover.generateCourseChecklistPDF).toHaveBeenCalledWith(
      expect.objectContaining({ courseCode: 'CMC251', department: 'Computer Science Department', semester: 'Fall 2024' }),
      expect.objectContaining({ courseRows: expect.arrayContaining([
        expect.objectContaining({ label: 'Attendance Record', complete: false }),
        expect.objectContaining({ label: 'Lectures', complete: true }),
      ]) })
    );
    expect(drive.getDriveClient).toHaveBeenCalledWith({ persistRefreshedToken: false });
  });

  test('supports native Google Docs through PDF export', async () => {
    CourseFile.find.mockReturnValue(query([record('CCR', 'native-doc')]));
    drive.getFileMetadata.mockResolvedValue({ mimeType: 'application/vnd.google-apps.document', capabilities: { canDownload: true } });
    const exportFile = jest.spyOn(drive, 'exportFileAsPdf').mockResolvedValue(Readable.from([await makePdf(1)]));
    const { bytes } = await generate();
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(2);
    expect(exportFile).toHaveBeenCalledWith('native-doc', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(drive.getFileStream).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', null, 'missing from Google Drive'],
    ['inaccessible', null, 'does not allow this file to be downloaded'],
    ['unsupported', Buffer.from('Some arbitrary file'), 'Unsupported or unrecognized file format'],
    ['corrupt', Buffer.from('%PDF-1.7\ninvalid trailer'), 'PDF is corrupt'],
  ])('identifies a %s attachment and aborts before generating a successful cover', async (name, content, reason) => {
    CourseFile.find.mockReturnValue(query([record('LECTURES', 'good'), record('OTHER', name)]));
    if (name === 'missing') drive.getFileMetadata.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 404 }));
    if (name === 'inaccessible') drive.getFileMetadata.mockResolvedValueOnce({ capabilities: { canDownload: false } });
    if (!content) CourseFile.find.mockReturnValue(query([record('OTHER', name)]));
    if (content) drive.getFileStream.mockImplementation(async (id) => Readable.from([id === name ? content : await makePdf(1)]));
    await expect(generate()).rejects.toThrow(new RegExp(`Could not include “${name}\\.pdf”\\..*${reason}`));
    expect(cover.generateCourseChecklistPDF).not.toHaveBeenCalled();
  });

  test('reports an encrypted PDF', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const encryption = pdf.context.obj({ Filter: PDFName.of('Standard'), O: PDFHexString.of('00') });
    pdf.context.trailerInfo.Encrypt = pdf.context.register(encryption);
    CourseFile.find.mockReturnValue(query([record('AR', 'protected')]));
    drive.getFileStream.mockResolvedValue(Readable.from([Buffer.from(await pdf.save({ useObjectStreams: false }))]));
    await expect(generate()).rejects.toThrow(/protected\.pdf.*encrypted or password-protected/);
  });

  test.each([
    { _id: 'unassigned', designation: 'faculty' },
    { _id: 'hod-other', designation: 'hod', department: 'other' },
    { _id: 'faculty', designation: 'hod', department: 'other' },
  ])('requires download access before reading file metadata for $designation $department', async (caller) => {
    await expect(generateCombinedCourseFile(offering._id, caller)).rejects.toMatchObject({ statusCode: 403 });
    expect(CourseFile.find).not.toHaveBeenCalled();
    expect(drive.getDriveClient).not.toHaveBeenCalled();
  });
});
