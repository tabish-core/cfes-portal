const mongoose = require('mongoose');
const CourseFile = require('../models/CourseFile.model');
const CourseOffering = require('../models/CourseOffering.model');
const CourseChecklist = require('../models/CourseChecklist.model');
const Quiz = require('../models/Quiz.model');
const Assignment = require('../models/Assignment.model');
const controller = require('../controllers/courseFile.controller');
const service = require('../services/courseFile.service');
const offeringService = require('../services/courseOffering.service');
const drive = require('../services/drive.service');
const resolveHierarchy = service.resolveOfferingHierarchyFolder;

const id = () => new mongoose.Types.ObjectId();
const department = id();
const faculty = { _id: id(), designation: 'faculty' };
const hod = { _id: id(), designation: 'hod', department };
const crossDepartmentHod = { _id: id(), designation: 'hod', department: id() };
const makeOffering = () => ({
  _id: id(), faculty, department, course: { _id: id() }, semester: { _id: id() }, section: 'B',
});
const offering = makeOffering();
const otherOffering = { ...offering, _id: id(), section: 'C' };
const quizzes = Array.from({ length: 5 }, () => ({ _id: id(), courseOffering: offering._id }));
const assignments = Array.from({ length: 2 }, () => ({ _id: id(), courseOffering: offering._id }));
const otherSectionQuiz = { _id: id(), courseOffering: otherOffering._id };
const types = [
  ['QUIZ_BEST_COPY', 'Quizzes', 'Best', 'pdf'],
  ['QUIZ_AVERAGE_COPY', 'Quizzes', 'Average', 'doc'],
  ['QUIZ_WORST_COPY', 'Quizzes', 'Worst', 'docx'],
  ['ASSIGNMENT_BEST_COPY', 'Assignments', 'Best', 'pdf'],
  ['ASSIGNMENT_AVERAGE_COPY', 'Assignments', 'Average', 'doc'],
  ['ASSIGNMENT_WORST_COPY', 'Assignments', 'Worst', 'docx'],
  ['CCP_BEST_COPY', 'Class Project', 'Best', 'pdf'],
  ['CCP_AVERAGE_COPY', 'Class Project', 'Average', 'doc'],
  ['CCP_WORST_COPY', 'Class Project', 'Worst', 'docx'],
];
const best = types[0][0];
const file = (ext = 'pdf') => ({
  fieldname: 'file', originalname: `student.${ext}`, buffer: Buffer.from('example'), mimetype: service.MIME_TYPES[ext],
});
const upload = (params = {}) => service.uploadAssessmentSample({
  offeringId: offering._id, documentType: best, file: file(), user: faculty,
  assessmentId: params.documentType?.startsWith('CCP_') ? undefined
    : params.documentType?.startsWith('ASSIGNMENT_') ? assignments[0]._id : quizzes[0]._id,
  ...params,
});
const response = () => {
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  return res;
};

let records;
let driveFiles;
let nextDriveId;
const slotMatches = (row, query) => row && Object.entries(query).every(
  ([key, value]) => value === null ? row[key] == null
    : value.$in ? value.$in.includes(row[key]) : String(row[key]) === String(value)
);

beforeEach(() => {
  records = new Map();
  driveFiles = new Set();
  nextDriveId = 0;
  for (const [model, assessments] of [[Quiz, [...quizzes, otherSectionQuiz]], [Assignment, assignments]]) {
    assessments.forEach((assessment) => { delete assessment.sampleDeletionPending; });
    jest.spyOn(model, 'findById').mockImplementation((target) => ({
      select: async () => assessments.find((assessment) => String(assessment._id) === String(target)),
    }));
    jest.spyOn(model, 'updateOne').mockImplementation(async (filter, update) => {
      const assessment = assessments.find((row) => slotMatches(row, filter));
      if (assessment) Object.assign(assessment, update.$set);
      return { matchedCount: Number(Boolean(assessment)) };
    });
  }
  const offeringQuery = (value) => ({
    populate: () => offeringQuery(value),
    then: (resolve) => Promise.resolve(value).then(resolve),
  });
  jest.spyOn(CourseOffering, 'findById').mockImplementation((value) =>
    offeringQuery([offering, otherOffering].find((item) => String(item._id) === String(value)))
  );
  jest.spyOn(CourseOffering, 'updateOne').mockRejectedValue(new Error('Offering writes forbidden'));
  jest.spyOn(CourseChecklist, 'findOne').mockRejectedValue(new Error('Checklist access forbidden'));
  jest.spyOn(service, 'resolveOfferingHierarchyFolder').mockImplementation(async ({ category, offering: target }) =>
    `${target._id}/${category}`
  );
  jest.spyOn(drive, 'getOrCreateFolder').mockImplementation(async (name, parent) => `${parent}/${name}`);
  jest.spyOn(drive, 'uploadDocumentBuffer').mockImplementation(async ({ filename, mimeType }) => {
    const fileId = `mock-drive-${++nextDriveId}`;
    driveFiles.add(fileId);
    return { fileId, name: filename, mimeType, webViewLink: `https://example.invalid/${fileId}` };
  });
  jest.spyOn(drive, 'deleteFile').mockImplementation(async (fileId) => {
    driveFiles.delete(fileId);
    return true;
  });
  jest.spyOn(CourseFile, 'findOne').mockImplementation((query) => {
    const find = async () => {
      const row = [...records.values()].find((record) => slotMatches(record, query));
      return row ? { ...row, toObject: () => ({ ...row }) } : null;
    };
    return { select: find, then: (resolve, reject) => find().then(resolve, reject) };
  });
  jest.spyOn(CourseFile, 'find').mockImplementation((query) => ({
    select: async () => [...records.values()].filter((row) => slotMatches(row, query)),
  }));
  jest.spyOn(CourseFile, 'findByIdAndDelete').mockImplementation(async (value) => records.delete(String(value)));
  jest.spyOn(CourseFile, 'create').mockImplementation(async (row) => {
    expect(new CourseFile(row).validateSync()).toBeUndefined();
    if (records.has(String(row._id))) throw Object.assign(new Error('Duplicate _id'), { code: 11000 });
    records.set(String(row._id), { ...row });
    return row;
  });
  jest.spyOn(CourseFile, 'findOneAndUpdate').mockImplementation(async (query, update) => {
    const row = records.get(String(query._id));
    if (!slotMatches(row, query)) return null;
    Object.assign(row, update.$set, { version: row.version + update.$inc.version });
    const { samplePreviousDriveFileId, ...publicFile } = row;
    return publicFile;
  });
  jest.spyOn(CourseFile, 'updateOne').mockImplementation(async (query) => {
    const row = records.get(String(query._id));
    if (slotMatches(row, query)) delete row.samplePreviousDriveFileId;
  });
  jest.spyOn(CourseFile, 'findById').mockImplementation((value) => ({
    populate: async () => records.get(String(value)) || null,
  }));
  jest.spyOn(CourseFile, 'deleteOne').mockImplementation(async (query) => {
    const row = records.get(String(query._id));
    const deleted = slotMatches(row, query) && records.delete(String(query._id));
    return { deletedCount: Number(Boolean(deleted)) };
  });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

test.each(types)('%s uploads to %s with the expected label and format', async (documentType, category, label, ext) => {
  const saved = await upload({ documentType, file: file(ext) });
  const instanceName = category === 'Quizzes' ? String(quizzes[0]._id)
    : category === 'Assignments' ? String(assignments[0]._id) : '';
  expect(saved).toMatchObject({
    courseOffering: offering._id, documentType, fileFormat: ext, version: 1,
    filename: `${label} Student Copy.${ext}`, isCanonical: true, instanceName, status: 'synced',
  });
  expect(service.resolveOfferingHierarchyFolder).toHaveBeenCalledWith(expect.objectContaining({
    category, offering, persistOfferingFolder: false,
  }));
  expect(CourseOffering.updateOne).not.toHaveBeenCalled();
  expect(CourseChecklist.findOne).not.toHaveBeenCalled();
  if (instanceName) {
    expect(drive.getOrCreateFolder).toHaveBeenCalledWith(
      expect.stringContaining(instanceName), `${offering._id}/${category}`,
      expect.objectContaining({ appProperties: { offeringId: String(offering._id), assessmentId: instanceName, category } })
    );
  } else {
    expect(drive.getOrCreateFolder).not.toHaveBeenCalled();
  }
});

test('replacing across formats keeps one slot and removes the old Drive file', async () => {
  const first = await upload();
  const saved = await upload({ file: file('docx'), user: hod });
  expect(saved).toMatchObject({ _id: first._id, fileFormat: 'docx', version: 2, uploadedBy: hod._id });
  expect(driveFiles).toEqual(new Set([saved.googleDriveFileId]));
  expect(records.get(first._id)).not.toHaveProperty('samplePreviousDriveFileId');
});

test.each([
  ['QUIZ_', quizzes, 15],
  ['ASSIGNMENT_', assignments, 6],
])('%s provides three independent slots for each assessment', async (prefix, assessments, total) => {
  const sampleTypes = types.filter(([type]) => type.startsWith(prefix)).map(([type]) => type);
  for (const assessment of assessments) {
    for (const documentType of sampleTypes) {
      await upload({ documentType, assessmentId: assessment._id });
    }
  }
  expect(records.size).toBe(total);
  expect(driveFiles.size).toBe(total);
  const snapshot = [...records.values()].map((row) => ({ ...row }));
  const first = await upload({ documentType: sampleTypes[0], assessmentId: assessments[0]._id, file: file('doc') });
  expect(first.version).toBe(2);
  await service.deleteCourseFile(first._id, faculty);
  expect(records.size).toBe(total - 1);
  expect(driveFiles.size).toBe(total - 1);
  for (const untouched of snapshot.filter(({ _id }) => _id !== first._id)) {
    expect(records.get(untouched._id)).toEqual(untouched);
  }
});

test('Quiz and Assignment require the identity of a record linked to the offering', async () => {
  await expect(upload({ assessmentId: undefined })).rejects.toMatchObject({ statusCode: 400 });
  await expect(upload({ assessmentId: 'invalid' })).rejects.toMatchObject({ statusCode: 400 });
  await expect(upload({ assessmentId: assignments[0]._id })).rejects.toMatchObject({ statusCode: 404 });
  await expect(upload({ assessmentId: otherSectionQuiz._id })).rejects.toMatchObject({ statusCode: 403 });
  await expect(upload({ documentType: 'ASSIGNMENT_BEST_COPY', assessmentId: quizzes[0]._id }))
    .rejects.toMatchObject({ statusCode: 404 });
  expect(drive.uploadDocumentBuffer).not.toHaveBeenCalled();
});

test('CCP keeps the same offering slot, ignores individual assessment IDs and stays in Class Project', async () => {
  const first = await upload({ documentType: 'CCP_BEST_COPY' });
  const second = await upload({ documentType: 'CCP_BEST_COPY', assessmentId: quizzes[0]._id });
  expect(second).toMatchObject({ _id: first._id, instanceName: '', version: 2, googleDriveFolderId: `${offering._id}/Class Project` });
  expect(Quiz.findById).not.toHaveBeenCalled();
  expect(Assignment.findById).not.toHaveBeenCalled();
  expect(drive.getOrCreateFolder).not.toHaveBeenCalled();
  expect(records.size).toBe(1);
});

test('resolves the Class Project folder below the offering without backfilling offering metadata', async () => {
  service.resolveOfferingHierarchyFolder.mockImplementationOnce(resolveHierarchy);
  const folder = jest.spyOn(drive, 'getOrCreateFolder')
    .mockRejectedValue(new Error('Unexpected folder lookup'))
    .mockResolvedValueOnce('semester')
    .mockResolvedValueOnce('faculty')
    .mockResolvedValueOnce('offering')
    .mockResolvedValueOnce('project');
  CourseOffering.findById.mockReturnValueOnce({
    populate() { return this; },
    then(resolve) {
      return Promise.resolve({
        ...offering,
        faculty: { ...faculty, name: 'Instructor' },
        course: { ...offering.course, courseName: 'Course', courseCode: 'CS101' },
        semester: { ...offering.semester, name: 'Semester' },
      }).then(resolve);
    },
  });
  await expect(upload({ documentType: 'CCP_WORST_COPY' })).resolves.toMatchObject({ googleDriveFolderId: 'project' });
  expect(folder.mock.calls.map(([name]) => name)).toEqual(['Semester', 'Instructor', 'Course (CS101) - Section B', 'Class Project']);
  expect(folder).toHaveBeenLastCalledWith('Class Project', 'offering', expect.objectContaining({
    appProperties: { offeringId: String(offering._id), category: 'Class Project' },
  }));
  expect(CourseOffering.updateOne).not.toHaveBeenCalled();
});

test('rejects unknown/generated types, invalid IDs, extensions and MIME, empty and oversized files', async () => {
  for (const params of [
    { documentType: 'CCP_PAPER' }, { documentType: 'ASSESS_QUIZ' }, { offeringId: 'invalid' },
    { file: file('png') }, { file: { ...file(), mimetype: 'image/png' } },
    { file: { ...file(), buffer: Buffer.alloc(0) } },
    { file: { ...file(), size: 25 * 1024 * 1024 + 1 } },
  ]) {
    await expect(upload(params)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(service.syncOfferingDocument({ documentType: best, buffer: Buffer.from('example') }))
    .rejects.toMatchObject({ statusCode: 400 });
  await expect(upload({ offeringId: id() })).rejects.toMatchObject({ statusCode: 404 });
  expect(drive.uploadDocumentBuffer).not.toHaveBeenCalled();
});

test('allows assigned Faculty, same-department HoD, and assigned HoD under the strict offering checks', async () => {
  await upload();
  await upload({ user: hod });
  await upload({ user: { ...crossDepartmentHod, _id: faculty._id } });
  expect(records.size).toBe(1);
});

test('denies unrelated Faculty and out-of-department HoD mutations', async () => {
  const saved = await upload();
  const stream = jest.spyOn(drive, 'getFileStream').mockRejectedValue(new Error('Unexpected Drive download'));
  for (const user of [{ _id: id(), designation: 'faculty', department }, crossDepartmentHod]) {
    await expect(upload({ user })).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.deleteCourseFile(saved._id, user)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.downloadCourseFile(saved._id, user)).rejects.toMatchObject({ statusCode: 403 });
  }
  expect(drive.uploadDocumentBuffer).toHaveBeenCalledTimes(1);
  expect(drive.deleteFile).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
});

test('concurrent first uploads in different formats retain one record and clean up the losing file', async () => {
  const results = await Promise.allSettled([upload(), upload({ file: file('doc') })]);
  const success = results.find(({ status }) => status === 'fulfilled');
  const conflict = results.find(({ status }) => status === 'rejected');
  expect(conflict.reason.statusCode).toBe(409);
  expect(records.size).toBe(1);
  expect(driveFiles).toEqual(new Set([success.value.googleDriveFileId]));
});

test('competing replacements have one winner and leave one active Drive copy', async () => {
  const original = await upload();
  const results = await Promise.allSettled([upload({ file: file('docx') }), upload({ file: file('doc') })]);
  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  expect(results.find(({ status }) => status === 'rejected').reason.statusCode).toBe(409);
  expect(records.get(original._id).version).toBe(2);
  expect(driveFiles).toEqual(new Set([records.get(original._id).googleDriveFileId]));
});

test('isolates slots across categories and offerings and leaves generated-file deletion scoped', async () => {
  const first = await upload();
  const assignment = await upload({ documentType: 'ASSIGNMENT_BEST_COPY' });
  const project = await upload({ documentType: 'CCP_BEST_COPY' });
  const otherSection = await upload({ offeringId: otherOffering._id, assessmentId: otherSectionQuiz._id });
  for (const documentType of ['ASSESS_QUIZ', 'ASSESS_ASSIGN']) {
    const generated = { _id: id(), courseOffering: offering._id, documentType, instanceName: String(id()),
      googleDriveFileId: `generated-${documentType}` };
    records.set(String(generated._id), generated);
    driveFiles.add(generated.googleDriveFileId);
    await expect(service.deleteAssessmentFile({
      offeringId: offering._id, assessmentId: generated.instanceName, documentType, user: faculty,
    })).resolves.toMatchObject({ deleted: true, driveFileId: generated.googleDriveFileId });
  }
  await service.deleteCourseFile(first._id, faculty);
  expect(records.size).toBe(3);
  expect(driveFiles).toEqual(new Set([assignment, project, otherSection].map((row) => row.googleDriveFileId)));
});

test.each([
  ['ASSESS_QUIZ', 'QUIZ', quizzes],
  ['ASSESS_ASSIGN', 'ASSIGNMENT', assignments],
])('deleting %s cleans up only the selected assessment and allows retry', async (documentType, prefix, assessments) => {
  const [selected, sibling] = assessments;
  const bestType = `${prefix}_BEST_COPY`;
  const active = await upload({ documentType: bestType, assessmentId: selected._id });
  const siblingSample = await upload({ documentType: bestType, assessmentId: sibling._id });
  const legacy = { _id: id(), courseOffering: offering._id, documentType: bestType, instanceName: '',
    googleDriveFileId: 'legacy' };
  const generated = { ...legacy, _id: id(), documentType, instanceName: String(selected._id),
    googleDriveFileId: 'generated' };
  for (const row of [legacy, generated]) {
    records.set(String(row._id), row);
    driveFiles.add(row.googleDriveFileId);
  }
  const deleteParentFiles = () => service.deleteAssessmentFile({
    offeringId: offering._id, documentType, assessmentId: selected._id, user: faculty, deletingAssessment: true,
  });
  drive.deleteFile.mockRejectedValueOnce(new Error('Drive unavailable'));
  await expect(deleteParentFiles()).rejects.toMatchObject({ statusCode: 502 });
  expect(records.has(active._id)).toBe(true);
  expect(records.has(String(generated._id))).toBe(true);
  await expect(upload({ documentType: bestType, assessmentId: selected._id }))
    .rejects.toMatchObject({ statusCode: 409 });
  await expect(deleteParentFiles()).resolves.toMatchObject({ deleted: true });
  expect(records.size).toBe(2);
  expect(driveFiles).toEqual(new Set(['legacy', siblingSample.googleDriveFileId]));
});

test('an upload overlapping parent deletion discards its new Drive file', async () => {
  const insert = CourseFile.create.getMockImplementation();
  CourseFile.create.mockImplementationOnce(async (record) => {
    await service.deleteAssessmentFile({
      offeringId: offering._id, documentType: 'ASSESS_QUIZ', assessmentId: quizzes[0]._id,
      user: faculty, deletingAssessment: true,
    });
    return insert(record);
  });
  await expect(upload()).rejects.toMatchObject({ statusCode: 409 });
  expect(records.size).toBe(0);
  expect(driveFiles.size).toBe(0);
});

test('Drive failures during upload and replacement preserve the retry path', async () => {
  drive.uploadDocumentBuffer.mockRejectedValueOnce(new Error('Drive unavailable'));
  await expect(upload()).rejects.toMatchObject({ statusCode: 502 });
  expect(records.size).toBe(0);
  const first = await upload();
  drive.uploadDocumentBuffer.mockRejectedValueOnce(new Error('Drive unavailable'));
  await expect(upload({ file: file('doc') })).rejects.toMatchObject({ statusCode: 502 });
  expect(records.get(first._id).version).toBe(1);
  expect(driveFiles).toEqual(new Set([first.googleDriveFileId]));
  await expect(upload({ file: file('doc') })).resolves.toMatchObject({ version: 2 });
});

test('persistence failures clean up the staged file and leave prior content available', async () => {
  CourseFile.create.mockRejectedValueOnce(new Error('Insert failed'));
  await expect(upload()).rejects.toThrow('Insert failed');
  expect(driveFiles.size).toBe(0);
  const first = await upload();
  CourseFile.findOneAndUpdate.mockRejectedValueOnce(new Error('Update failed'));
  await expect(upload()).rejects.toThrow('Update failed');
  expect(records.get(first._id).version).toBe(1);
  expect(driveFiles).toEqual(new Set([first.googleDriveFileId]));
  await expect(upload()).resolves.toMatchObject({ version: 2 });
});

test('keeps the uploaded file when the database commits but loses the acknowledgment', async () => {
  const insert = CourseFile.create.getMockImplementation();
  CourseFile.create.mockImplementationOnce(async (record) => {
    await insert(record);
    throw new Error('Acknowledgment lost');
  });
  const saved = await upload();
  expect(saved.version).toBe(1);
  expect(driveFiles).toEqual(new Set([saved.googleDriveFileId]));
  expect(drive.deleteFile).not.toHaveBeenCalled();
});

test('keeps deletion retryable after Drive and MongoDB fail', async () => {
  const first = await upload();
  drive.deleteFile.mockRejectedValueOnce(new Error('Drive unavailable'));
  await expect(service.deleteCourseFile(first._id, faculty)).rejects.toMatchObject({ statusCode: 502 });
  expect(records.has(first._id)).toBe(true);
  expect(CourseFile.deleteOne).not.toHaveBeenCalled();
  CourseFile.deleteOne.mockRejectedValueOnce(new Error('Delete failed'));
  await expect(service.deleteCourseFile(first._id, faculty)).rejects.toThrow('Delete failed');
  expect(records.has(first._id)).toBe(true);
  await expect(service.deleteCourseFile(first._id, faculty)).resolves.toMatchObject({ deleted: true });
  expect(records.size).toBe(0);
});

test('retries removal of the previous file when replacement cleanup fails', async () => {
  const first = await upload();
  drive.deleteFile.mockRejectedValueOnce(new Error('Drive unavailable'));
  await expect(upload()).rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining('replacement was saved') });
  expect(records.get(first._id)).toMatchObject({ version: 2, samplePreviousDriveFileId: first.googleDriveFileId });
  const third = await upload({ file: file('doc') });
  expect(third.version).toBe(3);
  expect(driveFiles).toEqual(new Set([third.googleDriveFileId]));
});

test('a deletion overlapping a replacement cannot remove the newly committed slot', async () => {
  const first = await upload();
  let announceDelete;
  const deletionStarted = new Promise((resolve) => { announceDelete = resolve; });
  let finishDelete;
  drive.deleteFile.mockImplementationOnce((fileId) => new Promise((resolve) => {
    finishDelete = () => { driveFiles.delete(fileId); resolve(true); };
    announceDelete();
  }));
  const deletion = service.deleteCourseFile(first._id, faculty);
  await deletionStarted;
  const replacement = await upload({ file: file('doc') });
  finishDelete();
  await expect(deletion).rejects.toMatchObject({ statusCode: 409 });
  expect(records.get(first._id).googleDriveFileId).toBe(replacement.googleDriveFileId);
  expect(driveFiles).toEqual(new Set([replacement.googleDriveFileId]));
});

test('generic upload requires exactly one multipart file and rejects base64 for samples', async () => {
  const sampleFile = file();
  const base = { params: { offeringId: offering._id }, user: faculty, body: { documentType: best, assessmentId: String(quizzes[0]._id) } };
  const next = jest.fn();
  for (const request of [
    { ...base, body: { ...base.body, bufferBase64: 'YWJj' } },
    { ...base, file: sampleFile, files: [sampleFile, sampleFile] },
    { ...base, file: sampleFile, files: [sampleFile], body: { ...base.body, bufferBase64: '' } },
  ]) {
    const res = response();
    await controller.uploadOfferingDocument(request, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
  }
  const res = response();
  await controller.uploadOfferingDocument({ ...base, file: sampleFile, files: [sampleFile] }, res, next);
  expect(res.status).toHaveBeenCalledWith(200);
  expect(drive.uploadDocumentBuffer).toHaveBeenCalledTimes(1);
  expect(next).not.toHaveBeenCalled();
});

test('redacts both links in serialized cross-department list and view responses', async () => {
  const saved = await upload();
  const secret = 'https://example.invalid/private-content';
  const doc = new CourseFile({ ...saved, googleDriveWebViewLink: secret, googleDriveWebContentLink: secret });
  jest.spyOn(offeringService, 'getOfferingByIdForView').mockResolvedValue(offering);
  jest.spyOn(CourseFile, 'find').mockReturnValue({
    populate: () => ({ sort: async () => [doc] }),
  });
  const listResponse = response();
  await controller.listOfferingFiles({
    params: { offeringId: offering._id },
    query: { assessmentType: 'ASSESS_QUIZ', assessmentId: String(quizzes[0]._id) },
    user: crossDepartmentHod,
  }, listResponse, jest.fn());
  expect(CourseFile.find).toHaveBeenCalledWith({
    courseOffering: offering._id,
    documentType: { $in: types.slice(0, 3).map(([type]) => type) },
    instanceName: String(quizzes[0]._id),
  });
  expect(listResponse.json.mock.calls[0][0].data[0]).toMatchObject({
    documentType: best, googleDriveWebViewLink: null, googleDriveWebContentLink: null,
  });
  expect(JSON.stringify(listResponse.json.mock.calls[0][0])).not.toContain(secret);
  await expect(service.listOfferingFiles(offering._id, hod)).resolves.toEqual([doc]);
  CourseFile.findById.mockReturnValue({ populate: async () => doc });
  const viewResponse = response();
  await controller.viewCourseFile({ params: { id: saved._id }, user: crossDepartmentHod, query: {} }, viewResponse, jest.fn());
  expect(JSON.stringify(viewResponse.json.mock.calls[0][0])).not.toContain(secret);
});
