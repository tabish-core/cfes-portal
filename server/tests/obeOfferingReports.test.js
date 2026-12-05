const CIS = require('../models/CIS.model');
const CourseOffering = require('../models/CourseOffering.model');
const OBEConfiguration = require('../models/OBEConfiguration.model');
const OBEStudent = require('../models/OBEStudent.model');
const OBEAssessment = require('../models/OBEAssessment.model');
const OBEMark = require('../models/OBEMark.model');
const { evaluateReadiness, loadOfferingReports, findOfferingCIS } = require('../services/obe/obeOfferingReports');
const { generateCourseResults } = require('../services/obe/obeCalculationService');
const controller = require('../controllers/obe.controller');

const offering = {
  _id: '64d13168ec8b1d8d180ed9c1', course: { _id: 'course' }, faculty: { _id: 'instructor' },
  semester: { _id: 'semester-1' }, section: 'A',
};
const roster = [{ _id: 's1', registrationNo: '001' }];
const config = {
  clos: [{ cloNumber: 'CLO 1', active: true }],
  gas: [{ gaNumber: 'GA 1', active: true }],
  cloGaMapping: [{ cloNumber: 'CLO 1', mappedGAs: ['GA 1'] }],
  assessments: { quizzes: 100, assignments: 0, midTerm: 0, finalExam: 0 },
  grades: { A: 88, BPlus: 81, B: 74, CPlus: 67, C: 60, F: 59 },
};
const component = { _id: 'component-1', cloNumber: 'CLO 1', maxMarks: 10, active: true };
const quiz = { category: 'quizzes', active: true, components: [component] };
const savedMark = { student: 's1', componentId: component._id, marks: 0 };
const readiness = (cfg, assessments, marks, students = roster) =>
  evaluateReadiness(cfg, students, assessments, marks, generateCourseResults(cfg, students, assessments, marks));
const states = ({ CLO, GA, FMGR }) => [CLO.ready, GA.ready, FMGR.ready];
const query = (result) => ({ lean: jest.fn().mockResolvedValue(result) });

afterEach(() => jest.restoreAllMocks());

test('a saved zero completes the roster while a blank can still produce a misleading F', () => {
  expect(generateCourseResults(config, roster, [quiz], []).students[0].grade).toBe('F');
  expect(states(readiness(config, [quiz], []))).toEqual([false, false, false]);
  expect(states(readiness(config, [quiz], [savedMark]))).toEqual([true, true, true]);
});

test('CLO and GA readiness depends on active outcomes, configured components and mappings', () => {
  expect(states(readiness(config, [{ ...quiz, components: [{ ...component, active: false }] }], [savedMark])))
    .toEqual([false, false, false]);
  expect(states(readiness({ ...config, cloGaMapping: [] }, [quiz], [savedMark]))).toEqual([true, false, false]);
  expect(states(readiness(config, [quiz], [savedMark], []))).toEqual([false, false, false]);
});

test('FMGR also requires a valid grading scheme and marks for every printed component', () => {
  const withExtra = { ...quiz, components: [component, { ...component, _id: 'extra', cloNumber: 'inactive-clo' }] };
  expect(states(readiness(config, [withExtra], [savedMark]))).toEqual([true, true, false]);
  const invalid = { ...config, assessments: { ...config.assessments, midTerm: 15 } };
  expect(states(readiness(invalid, [quiz], [savedMark]))).toEqual([true, true, false]);
  const missingCategory = { ...config, assessments: { ...config.assessments, quizzes: 85, midTerm: 15 } };
  expect(states(readiness(missingCategory, [quiz], [savedMark]))).toEqual([true, true, false]);
  expect(readiness(config, [quiz], [{ ...savedMark, marks: 11 }]).FMGR.ready).toBe(false);
});

test('ambiguous workspace ownership blocks all reports before looking up CIS or OBE records', async () => {
  jest.spyOn(CourseOffering, 'countDocuments').mockResolvedValue(2);
  const cis = jest.spyOn(CIS, 'findOne');
  const setup = jest.spyOn(OBEConfiguration, 'findOne');
  const data = await loadOfferingReports(offering);
  expect(data.code).toBe('ambiguous');
  expect(states(data.reports)).toEqual([false, false, false]);
  expect(data.reports.FMGR.message).toMatch(/multiple offerings/);
  expect(cis).not.toHaveBeenCalled();
  expect(setup).not.toHaveBeenCalled();
});

test('CIS lookup uses the exact offering then the exact legacy semester and section', async () => {
  const draft = { status: 'draft' };
  const find = jest.spyOn(CIS, 'findOne').mockReturnValueOnce(query(null)).mockReturnValueOnce(query(draft));
  await expect(findOfferingCIS(offering)).resolves.toBe(draft);
  expect(find.mock.calls).toEqual([
    [{ course: 'course', faculty: 'instructor', courseOffering: offering._id }],
    [{ course: 'course', faculty: 'instructor', courseOffering: null, semester: 'semester-1', section: 'A' }],
  ]);
});

test('CIS lookup leaves an unscoped legacy CIS alone when an offering has no semester', async () => {
  const find = jest.spyOn(CIS, 'findOne').mockReturnValue(query(null));
  await expect(findOfferingCIS({ ...offering, semester: null })).resolves.toBeNull();
  expect(find).toHaveBeenCalledTimes(1);
  expect(find).toHaveBeenCalledWith(expect.objectContaining({ courseOffering: offering._id }));
});

test('selected offering with no CIS gets a specific message, even with another offering for the same pair', async () => {
  jest.spyOn(CourseOffering, 'findById').mockReturnValue({
    populate() { return this; },
    then(resolve) { return Promise.resolve(offering).then(resolve); },
  });
  jest.spyOn(CourseOffering, 'exists').mockResolvedValue(true);
  jest.spyOn(CourseOffering, 'countDocuments').mockResolvedValue(2);
  const find = jest.spyOn(CIS, 'findOne').mockReturnValue(query(null));
  const next = jest.fn();
  await controller.syncFromCIS({
    user: { _id: 'instructor', role: 'faculty' },
    params: { courseId: 'course' }, query: { offeringId: offering._id },
  }, {}, next);
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404, publicCode: 'missing-cis',
    message: expect.stringMatching(/Complete and save the Course Information Sheet/) }));
  expect(find.mock.calls.map(([filter]) => filter)).toEqual([
    expect.objectContaining({ courseOffering: offering._id }),
    expect.objectContaining({ courseOffering: null, semester: 'semester-1', section: 'A' }),
  ]);
});

test('prompts for Course Setup when the selected offering already has a saved CIS draft', async () => {
  jest.spyOn(CourseOffering, 'countDocuments').mockResolvedValue(1);
  jest.spyOn(CIS, 'findOne').mockReturnValue(query({ status: 'draft' }));
  jest.spyOn(OBEConfiguration, 'findOne').mockReturnValue(query(null));
  const data = await loadOfferingReports(offering);
  expect(data.code).toBe('missing-config');
  expect(data.reports.CLO.message).toMatch(/Course Setup/);
});

test('loads an unambiguous offering from its assigned faculty workspace with read-only queries', async () => {
  jest.spyOn(CourseOffering, 'countDocuments').mockResolvedValue(1);
  jest.spyOn(CIS, 'findOne').mockReturnValue(query({ status: 'draft' }));
  const setup = jest.spyOn(OBEConfiguration, 'findOne').mockReturnValue(query(config));
  const students = jest.spyOn(OBEStudent, 'find').mockReturnValue({ sort: () => query(roster) });
  const assessments = jest.spyOn(OBEAssessment, 'find').mockReturnValue(query([quiz]));
  const marks = jest.spyOn(OBEMark, 'find').mockReturnValue(query([savedMark]));
  expect(states((await loadOfferingReports(offering)).reports)).toEqual([true, true, true]);
  const pair = { course: 'course', faculty: 'instructor' };
  expect(setup).toHaveBeenCalledWith(pair);
  expect(students).toHaveBeenCalledWith({ ...pair, active: true });
  expect(assessments).toHaveBeenCalledWith({ ...pair, active: true });
  expect(marks).toHaveBeenCalledWith(pair);
});
