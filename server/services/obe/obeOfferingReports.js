const CIS = require('../../models/CIS.model');
const CourseOffering = require('../../models/CourseOffering.model');
const OBEConfiguration = require('../../models/OBEConfiguration.model');
const OBEStudent = require('../../models/OBEStudent.model');
const OBEAssessment = require('../../models/OBEAssessment.model');
const OBEMark = require('../../models/OBEMark.model');
const { generateCourseResults } = require('./obeCalculationService');

const REPORT_TYPES = ['FMGR', 'CLO', 'GA'];
const MISSING_CIS = 'Complete and save the Course Information Sheet (CIS) for this offering first, then return to OBE and select Sync from CIS.';
const MISSING_CONFIG = 'Complete and save Course Setup in the OBE Workspace before generating reports.';
const AMBIGUOUS = 'Reports cannot be generated because this instructor has multiple offerings for this course and the existing OBE records do not identify which offering they belong to.';
const pairFor = (offering) => ({
  course: offering.course?._id || offering.course,
  faculty: offering.faculty?._id || offering.faculty,
});

async function findOfferingCIS(offering) {
  const pair = pairFor(offering);
  const linked = await CIS.findOne({ ...pair, courseOffering: offering._id }).lean();
  if (linked) return linked;
  const semester = offering.semester?._id || offering.semester;
  if (!semester) return null;
  return CIS.findOne({
    ...pair,
    courseOffering: null,
    semester,
    section: offering.section || 'A',
  }).lean();
}

const status = (message = '') => ({ ready: !message, message });

function evaluateReadiness(config, students, assessments, marks, results) {
  if (!students.length) {
    return Object.fromEntries(REPORT_TYPES.map((type) => [type, status('Add the active student roster in the OBE Workspace.')]));
  }

  const clos = (config.clos || []).filter(({ active }) => active);
  const gas = (config.gas || []).filter(({ active }) => active);
  const outcomeStatus = (outcomes, key, name, setup) => {
    if (!outcomes.length || results.students.some((student) =>
      student[key].some(({ status }) => status === 'not-configured'))) return status(setup);
    return status(results.students.some((student) => student[key].some(({ status }) => status !== 'complete'))
      ? `Save all marks required for ${name} assessment.` : '');
  };
  const CLO = outcomeStatus(clos, 'clos', 'CLO', 'Define active CLOs and assign assessment components to each CLO.');
  const GA = outcomeStatus(gas, 'gas', 'GA', 'Define active GAs and map each GA to an active CLO.');

  const components = assessments.filter(({ active }) => active).flatMap(({ category, components = [] }) =>
    components.filter(({ active }) => active).map((component) => ({ ...component, category })));
  const weights = ['quizzes', 'assignments', 'midTerm', 'finalExam'].map((key) => [key, config.assessments?.[key]]);
  const grades = ['A', 'BPlus', 'B', 'CPlus', 'C', 'F'].map((grade) => config.grades?.[grade]);
  const validWeights = weights.every(([, weight]) => Number.isFinite(weight) && weight >= 0)
    && weights.reduce((sum, [, weight]) => sum + weight, 0) === 100;
  const validGrades = grades.every((grade, i) => Number.isFinite(grade) && grade >= 0 && grade <= 100
    && (i === 0 || grades[i - 1] > grade));
  const maxMarks = new Map(components.map((component) => [String(component._id), component.maxMarks]));
  const entered = new Set(marks.filter((mark) => {
    const max = maxMarks.get(String(mark.componentId || mark.component));
    return Number.isFinite(mark.marks) && mark.marks >= 0 && mark.marks <= max;
  }).map((mark) => `${mark.student}:${mark.componentId || mark.component}`));

  let fmgrMessage = '';
  if (!validWeights || !validGrades) {
    fmgrMessage = 'Complete the assessment weights and grade boundaries in Course Setup.';
  } else if (components.some(({ maxMarks }) => !Number.isFinite(maxMarks) || maxMarks <= 0)
    || weights.some(([category, weight]) => weight > 0 && !components.some((component) => component.category === category))) {
    fmgrMessage = 'Set up valid assessment components for every positively weighted category.';
  } else if (students.some((student) => components.some((component) => !entered.has(`${student._id}:${component._id}`)))) {
    fmgrMessage = 'Save valid marks for every active student and assessment component.';
  } else if ((clos.length && !CLO.ready) || (gas.length && !GA.ready)) {
    fmgrMessage = 'Complete the configured CLO and GA sections of the OBE Award List.';
  }
  return { FMGR: status(fmgrMessage), CLO, GA };
}

async function loadOfferingReports(offering) {
  const blocked = (code, message) => ({
    code,
    reports: Object.fromEntries(REPORT_TYPES.map((type) => [type, status(message)])),
  });
  const pair = pairFor(offering);
  if (!pair.course || !pair.faculty) return blocked('unassigned', 'This offering needs a course and an assigned instructor.');
  const count = await CourseOffering.countDocuments(pair);
  if (count !== 1) return blocked('ambiguous', AMBIGUOUS);
  if (!(await findOfferingCIS(offering))) return blocked('missing-cis', MISSING_CIS);
  const config = await OBEConfiguration.findOne(pair).lean();
  if (!config) return blocked('missing-config', MISSING_CONFIG);

  const [students, assessments, marks] = await Promise.all([
    OBEStudent.find({ ...pair, active: true }).sort({ registrationNo: 1 }).lean(),
    OBEAssessment.find({ ...pair, active: true }).lean(),
    OBEMark.find(pair).lean(),
  ]);
  const results = generateCourseResults({
    ...config,
    assessments: config.assessments || {},
    grades: config.grades || {},
  }, students, assessments, marks);
  return { reports: evaluateReadiness(config, students, assessments, marks, results), config, assessments, marks, results };
}

module.exports = { REPORT_TYPES, MISSING_CIS, MISSING_CONFIG, AMBIGUOUS, findOfferingCIS, evaluateReadiness, loadOfferingReports };
