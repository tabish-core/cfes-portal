const express = require('express');
const { once } = require('node:events');
const CourseOffering = require('../models/CourseOffering.model');
const CIS = require('../models/CIS.model');
const OBEConfiguration = require('../models/OBEConfiguration.model');
const OBEStudent = require('../models/OBEStudent.model');
const OBEAssessment = require('../models/OBEAssessment.model');
const OBEMark = require('../models/OBEMark.model');
const { syncCISData } = require('../services/obe/cisObeSyncService');
const { generateOBEExcel } = require('../services/obe/obeExcelService');
const { generateOBEReportPDF } = require('../services/documentService/generateOBEReportPDF');
const obeRoutes = require('../routes/obe.routes');
const errorHandler = require('../middlewares/errorHandler.middleware');

jest.mock('../middlewares/auth.middleware', () => ({
  verifyToken(req, _res, next) {
    req.user = { _id: req.get('X-Test-Instructor'), designation: 'faculty' };
    next();
  },
}));
jest.mock('../services/obe/cisObeSyncService', () => ({ syncCISData: jest.fn() }));
jest.mock('../services/obe/obeExcelService', () => ({ generateOBEExcel: jest.fn() }));
jest.mock('../services/documentService/generateOBEReportPDF', () => ({ generateOBEReportPDF: jest.fn() }));
jest.mock('../utils/logger', () => ({ error: jest.fn() }));

const offerings = [
  ['64d13168ec8b1d8d180ed9c1', 'course-a', 'faculty-a'],
  ['64d13168ec8b1d8d180ed9c2', 'course-a', 'faculty-b'],
  ['64d13168ec8b1d8d180ed9c3', 'course-b', 'faculty-a'],
].map(([_id, course, faculty], index) => ({
  _id, course, faculty, section: 'A', semester: 'semester', label: `Offering ${index + 1}`,
}));
const [first, sameCourse, sameFaculty] = offerings;
const pair = ({ course, faculty }) => ({ course, faculty });
const grades = { A: 88, BPlus: 81, B: 74, CPlus: 67, C: 60, F: 59 };
const fixtures = offerings.map((offering, index) => {
  const { _id, label } = offering;
  const scope = pair(offering);
  const student = { ...scope, _id: `s-${_id}`, registrationNo: '001', studentName: label, active: true };
  const component = { _id: `c-${_id}`, title: label, cloNumber: label, maxMarks: 100, active: true };
  const assessment = { ...scope, _id: `a-${_id}`, title: label, category: 'quizzes', components: [component], active: true };
  Object.defineProperty(assessment.components, 'id', { value: (id) => assessment.components.find((item) => item._id === id) });
  const mark = { ...scope, student: student._id, componentId: component._id, marks: 90 - index * 15 };
  const config = {
    ...scope, grades: { ...grades, A: grades.A - index }, kpiThreshold: 60,
    assessments: { quizzes: 100, assignments: 0, midTerm: 0, finalExam: 0 },
    clos: [{ cloNumber: label, description: label, active: true }],
    gas: [{ gaNumber: label, active: true }],
    cloGaMapping: [{ cloNumber: label, mappedGAs: [label] }],
  };
  return { student, assessment, component, mark, config, cis: { ...scope, courseOffering: _id, label } };
});

const matches = (row, filter) => Object.entries(filter).every(([key, value]) => row[key] === value);
const query = (result) => ({
  populate() { return this; },
  sort() { return this; },
  lean: async () => result,
  then: (resolve) => Promise.resolve(result).then(resolve),
});
let server;
let baseUrl;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/obe', obeRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/obe`;
});

afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

beforeEach(() => {
  jest.clearAllMocks();
  const records = (key, filter) => fixtures.map((fixture) => fixture[key]).filter((row) => matches(row, filter));
  jest.spyOn(CourseOffering, 'exists').mockImplementation(async (filter) => offerings.some((row) => matches(row, filter)));
  jest.spyOn(CourseOffering, 'countDocuments').mockImplementation(async (filter) => offerings.filter((row) => matches(row, filter)).length);
  jest.spyOn(CourseOffering, 'findById').mockImplementation((id) => {
    const offering = offerings.find(({ _id }) => _id === id);
    const populated = offering && {
      ...offering, course: { _id: offering.course, courseCode: offering.course },
      faculty: { _id: offering.faculty }, semester: { _id: offering.semester },
    };
    return query(populated && { ...populated, toObject: () => populated });
  });
  jest.spyOn(CIS, 'findOne').mockImplementation((filter) => query(records('cis', filter)[0]));
  jest.spyOn(OBEConfiguration, 'findOne').mockImplementation((filter) => query(records('config', filter)[0]));
  jest.spyOn(OBEConfiguration, 'findOneAndUpdate').mockImplementation((filter, update) =>
    query({ ...records('config', filter)[0], ...update }));
  jest.spyOn(OBEStudent, 'find').mockImplementation((filter) => query(records('student', filter)));
  jest.spyOn(OBEStudent, 'findOne').mockImplementation((filter) => query(records('student', filter)[0]));
  jest.spyOn(OBEAssessment, 'find').mockImplementation((filter) => query(records('assessment', filter)));
  jest.spyOn(OBEAssessment, 'findOne').mockImplementation((filter) => query(records('assessment', filter)[0] ||
    (['midTerm', 'finalExam'].includes(filter.category) ? { ...filter } : null)));
  jest.spyOn(OBEMark, 'find').mockImplementation((filter) => query(records('mark', filter)));
  jest.spyOn(OBEMark, 'bulkWrite').mockResolvedValue({});
  syncCISData.mockResolvedValue({ closSynced: 1, assessmentsCreated: 0, componentsUpdated: 0 });
  generateOBEExcel.mockResolvedValue(Buffer.from('test workbook'));
  generateOBEReportPDF.mockResolvedValue(Buffer.from('%PDF-test'));
});

afterEach(() => jest.restoreAllMocks());

function request(path, { faculty = first.faculty, offeringId, method = 'GET', body } = {}) {
  const queryString = offeringId === undefined ? '' : `?offeringId=${offeringId}`;
  return fetch(`${baseUrl}/${path}${queryString}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Test-Instructor': faculty },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test.each(offerings)('loads only $label in setup, roster, assessments, marks, results, and reports', async (offering) => {
  const { config, student, assessment, mark, cis } = fixtures[offerings.indexOf(offering)];
  const options = { faculty: offering.faculty, offeringId: offering._id };
  for (const [endpoint, expected] of [
    ['config', config], ['students', [student]], ['assessments', [assessment]], ['marks', [mark]],
  ]) {
    const response = await request(`${offering.course}/${endpoint}`, options);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual(expected);
  }

  const results = await request(`${offering.course}/results`, options);
  expect(results.status).toBe(200);
  expect((await results.json()).data.students).toEqual([
    expect.objectContaining({ studentName: student.studentName, overallPercentage: mark.marks }),
  ]);
  const excel = await request(`${offering.course}/export/excel`, options);
  expect(excel.status).toBe(200);
  expect(generateOBEExcel).toHaveBeenCalledWith(expect.objectContaining({ config, assessments: [assessment], marks: [mark] }));

  const status = await request(`offering/${offering._id}/report-status`, options);
  expect(status.status).toBe(200);
  const { reports } = (await status.json()).data;
  for (const type of ['FMGR', 'CLO', 'GA']) {
    expect(reports[type].ready).toBe(true);
    const pdf = await request(`offering/${offering._id}/reports/${type}/preview`, options);
    expect(pdf.status).toBe(200);
    expect(generateOBEReportPDF).toHaveBeenCalledWith(type, expect.objectContaining({ _id: offering._id }),
      expect.objectContaining({ config, marks: [mark], assessments: [assessment] }), expect.any(AbortSignal));
  }

  const sync = await request(`${offering.course}/sync-from-cis`, { ...options, method: 'POST', body: {} });
  expect(sync.status).toBe(200);
  expect(syncCISData).toHaveBeenCalledWith(offering.course, offering.faculty, cis);
});

const workspaceRoutes = [
  ['GET', 'config'], ['POST', 'config'], ['PUT', 'config'],
  ['GET', 'students'], ['POST', 'students'], ['POST', 'students/import'],
  ['PUT', 'students/student'], ['DELETE', 'students/student'],
  ['GET', 'assessments'], ['POST', 'assessments'], ['PUT', 'assessments/assessment'], ['DELETE', 'assessments/assessment'],
  ['POST', 'assessments/assessment/components'],
  ['PUT', 'assessments/assessment/components/component'], ['DELETE', 'assessments/assessment/components/component'],
  ['GET', 'marks'], ['PUT', 'marks/bulk'], ['GET', 'results'], ['GET', 'export/excel'], ['POST', 'sync-from-cis'],
];

test.each(workspaceRoutes)('%s %s rejects missing ownership and mismatched selected offerings before querying OBE', async (method, endpoint) => {
  const body = ['GET', 'DELETE'].includes(method) ? undefined : {};
  for (const [course, faculty, offeringId, expected] of [
    [sameFaculty.course, sameCourse.faculty, undefined, 403],
    [first.course, first.faculty, sameCourse._id, 403],
    [first.course, first.faculty, sameFaculty._id, 403],
    [first.course, first.faculty, '', 400],
  ]) {
    const response = await request(`${course}/${endpoint}`, { method, body, faculty, offeringId });
    expect(response.status).toBe(expected);
  }
  for (const call of [OBEConfiguration.findOne, OBEConfiguration.findOneAndUpdate, OBEStudent.find,
    OBEStudent.findOne, OBEAssessment.find, OBEAssessment.findOne, OBEMark.find, OBEMark.bulkWrite, syncCISData]) {
    expect(call).not.toHaveBeenCalled();
  }
});

test('legacy course access derives faculty from authentication and ignores faculty in a config save', async () => {
  const response = await request(`${first.course}/config?facultyId=${sameCourse.faculty}`, {
    method: 'PUT', body: { grades, faculty: sameCourse.faculty, facultyId: sameCourse.faculty },
  });
  expect(response.status).toBe(200);
  expect(OBEConfiguration.findOneAndUpdate).toHaveBeenCalledWith(pair(first),
    expect.objectContaining({ faculty: first.faculty, grades }), expect.any(Object));
});

test.each([sameCourse, sameFaculty])('rejects foreign student, assessment, and component IDs from $label', async (foreign) => {
  const { student, assessment, component } = fixtures[offerings.indexOf(foreign)];
  const { mark } = fixtures[0];
  const options = { offeringId: first._id };
  const paths = [
    `students/${student._id}`,
    `assessments/${assessment._id}`,
    `assessments/${assessment._id}/components/${component._id}`,
    `assessments/${fixtures[0].assessment._id}/components/${component._id}`,
  ];
  for (const path of paths) {
    expect((await request(`${first.course}/${path}`, { ...options, method: 'DELETE' })).status).toBe(404);
  }
  const markOptions = { ...options, method: 'PUT' };
  const local = { student: mark.student, componentId: mark.componentId, marks: 74 };
  for (const foreignMark of [{ ...local, student: student._id }, { ...local, componentId: component._id, marks: '' }]) {
    expect((await request(`${first.course}/marks/bulk`, { ...markOptions, body: { marks: [local, foreignMark] } })).status).toBe(400);
  }
  expect(OBEMark.bulkWrite).not.toHaveBeenCalled();
  expect((await request(`${first.course}/marks/bulk`, { ...markOptions, body: { marks: [local] } })).status).toBe(200);
  expect(OBEMark.bulkWrite).toHaveBeenCalledWith([
    { updateOne: expect.objectContaining({ filter: { ...pair(first), student: local.student, componentId: local.componentId } }) },
  ]);
});

test('preserves the same-course/same-faculty ambiguity guard for offering-dependent operations', async () => {
  CourseOffering.countDocuments.mockResolvedValue(2);
  const status = await request(`offering/${first._id}/report-status`);
  expect((await status.json()).data.code).toBe('ambiguous');
  for (const [method, path] of [
    ['GET', `offering/${first._id}/reports/CLO/preview`], ['GET', `${first.course}/results`],
    ['GET', `${first.course}/export/excel`], ['POST', `${first.course}/sync-from-cis`],
  ]) {
    const response = await request(path, { method, offeringId: first._id, body: method === 'POST' ? {} : undefined });
    expect(response.status).toBe(409);
  }
  expect(OBEConfiguration.findOne).not.toHaveBeenCalled();
  expect(generateOBEReportPDF).not.toHaveBeenCalled();
  expect(generateOBEExcel).not.toHaveBeenCalled();
  expect(syncCISData).not.toHaveBeenCalled();
});
