const { MIDTERM_DOCUMENT_TYPES, FINAL_DOCUMENT_TYPES } = require('../models/CourseFile.model');
const { REPORT_TYPES } = require('./obe/obeOfferingReports');

const SAMPLE_RANKS = ['BEST', 'AVERAGE', 'WORST'];
const sampleTypes = (prefix) => SAMPLE_RANKS.map((rank) => `${prefix}_${rank}_COPY`);

// Legacy generated files used these deterministic slots before provenance was stored.
const LEGACY_GENERATED_NAMES = {
  CIS: /^Course Information Sheet\.(pdf|docx)$/i,
  CCR: /^Course Control Report\.(pdf|docx)$/i,
  TIMETABLE: /^Timetable with Consulting Hours\.(pdf|docx)$/i,
  ASSESS_QUIZ: /^Quiz \d+(?: \([a-f\d]+\))?\.(pdf|docx)$/i,
  ASSESS_ASSIGN: /^Assignment \d+(?: \([a-f\d]+\))?\.(pdf|docx)$/i,
};

const generatedSlot = (file) => {
  if (file.source === 'upload') return null;
  const instance = file.instanceName || '';
  const individual = file.documentType === 'ASSESS_QUIZ' || file.documentType === 'ASSESS_ASSIGN';
  const legacySlot = (individual ? /^[a-f\d]{24}$/i.test(instance) : !instance)
    && LEGACY_GENERATED_NAMES[file.documentType]?.test(file.filename);
  return file.source === 'generated' || legacySlot ? `${file.documentType}:${instance}` : null;
};

const buildManifest = (records, quizzes, assignments, obeReports = {}) => {
  const synced = records.filter((file) => file.status === 'synced' && !REPORT_TYPES.includes(file.documentType));
  const pdfSlots = new Set(synced.filter((file) => file.fileFormat === 'pdf').map(generatedSlot).filter(Boolean));
  const files = synced.filter((file) => !(
    file.fileFormat === 'docx' && pdfSlots.has(generatedSlot(file))
  ));

  const byType = new Map();
  for (const file of files) {
    if (!byType.has(file.documentType)) byType.set(file.documentType, []);
    byType.get(file.documentType).push(file);
  }
  const get = (type) => byType.get(type) || [];
  const orderedFiles = [];
  const placed = new Set();
  const append = (items) => {
    for (const file of items) {
      const key = file.googleDriveFileId || file;
      if (placed.has(key)) continue;
      placed.add(key);
      orderedFiles.push(file);
    }
  };

  const single = (number, label, types) => {
    const items = types.flatMap(get);
    append(items);
    return { number, label, complete: items.length > 0 };
  };
  const obe = (number, label, documentType) => {
    const complete = obeReports[documentType]?.ready === true;
    if (complete) append([{ documentType, filename: label, source: 'obe' }]);
    return { number, label, complete };
  };

  const individual = (label, primaryType, prefix, assessments) => {
    const types = [primaryType, ...sampleTypes(prefix)];
    const groups = types.map(get);
    const knownIds = new Set(assessments.map(({ _id }) => String(_id)));
    const byAssessment = new Map();
    const extraGroups = groups.map(() => []);

    groups.forEach((items, index) => {
      for (const file of items) {
        const id = String(file.instanceName || '');
        if (knownIds.has(id)) {
          if (!byAssessment.has(id)) byAssessment.set(id, types.map(() => []));
          byAssessment.get(id)[index].push(file);
        } else {
          extraGroups[index].push(file);
        }
      }
    });

    const complete = assessments.length > 0
      ? assessments.map(({ _id }) => {
        const assessmentFiles = byAssessment.get(String(_id)) || [];
        append(assessmentFiles.flat());
        return assessmentFiles.length === types.length && assessmentFiles.every((items) => items.length > 0);
      }).every(Boolean)
      : extraGroups.every((items) => items.some((file) => !file.instanceName));
    append(extraGroups.flat());
    return { label, complete };
  };

  const exam = (label, types, legacyType) => {
    const slots = types.map(get);
    append(slots[0]);
    append(get(legacyType));
    append(slots.slice(1).flat());
    return { label, complete: slots.every((items) => items.length > 0) };
  };

  const cis = get('CIS');
  const weeklyPlan = get('WP');
  const courseRows = [
    single(1, 'Course Information Sheet', ['CIS']),
    single(2, 'Weekly Plan', ['WP']),
    single(3, 'Course Control Report', ['CCR']),
    single(4, 'Timetable with consulting hours', ['TIMETABLE']),
    single(5, 'Attendance Record', ['AR']),
    single(6, 'Lectures', ['LECTURES']),
  ];
  // The portal stores the generated Weekly Plan inside CIS. A standalone WP also satisfies row 2.
  courseRows[1].complete = weeklyPlan.length > 0 || cis.length > 0;

  const assessmentRows = [
    individual('Question Paper, Model Solution, and Copies of Graded Quizzes', 'ASSESS_QUIZ', 'QUIZ', quizzes),
    individual('Assignment questions, Model Solutions and Copies of Graded Assignments', 'ASSESS_ASSIGN', 'ASSIGNMENT', assignments),
    exam('Question Paper, Model Solution, and Copies of Graded Midterm', MIDTERM_DOCUMENT_TYPES, 'ASSESS_MID'),
    exam('Question Paper, Model Solution, and Copies of Graded Final Exam', FINAL_DOCUMENT_TYPES, 'ASSESS_FINAL'),
  ];
  const projectSlots = [['CCP', 'ASSESS_PROJECT'].flatMap(get), ...sampleTypes('CCP').map(get)];
  append(projectSlots.flat());
  assessmentRows.push({
    label: 'Question Paper, Copies of Graded CCP/Class Project/PBL',
    complete: projectSlots.every((items) => items.length > 0),
  });

  const reportRows = [
    single(8, 'Course Completion Certificate', ['CCC']),
    obe(9, 'Final Marks and Grade Report (Result Sheet)', 'FMGR'),
    obe(10, 'Record of CLO assessment and attainment', 'CLO'),
    obe(11, 'Record of GAs assessment and attainment', 'GA'),
    single(12, 'Course Review Report (previous and current)', ['CRR']),
  ];
  const closingRows = [
    single(13, 'Detail of technology involved', ['TECH']),
    single(14, 'Design skills/techniques practiced', ['DESIGN']),
    {
      ...single(15, 'Complete analysis of the effectiveness of course and level of skills ensured in:', ['CEA']),
      details: ['Technology', 'Emerging Development Paradigms', 'Pertaining to Industry', 'Modeling and Design'],
    },
  ];
  // Older miscellaneous uploads have no cover row. Keep them after the numbered sections.
  append(files);
  return { orderedFiles, courseRows, assessmentRows, reportRows, closingRows };
};

module.exports = { buildManifest };
