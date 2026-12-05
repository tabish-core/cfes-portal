const JSZip = require('jszip');
const { PDFDocument } = require('pdf-lib');
const { generateOBEReportPDF } = require('../services/documentService/generateOBEReportPDF');
const { generateCourseResults } = require('../services/obe/obeCalculationService');
const { generateOBEExcel } = require('../services/obe/obeExcelService');

const offering = {
  course: { courseCode: 'QA401', courseName: 'Assessment & Outcomes', creditHours: 3, type: 'Theory' },
  faculty: { name: 'Faculty QA' }, semester: { name: 'Fall 2026' }, section: 'B',
};
const codes = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);
const clos = codes('CLO', 6).map((cloNumber) => ({ cloNumber, description: `${cloNumber} description`, active: true }));
const gas = codes('GA', 4).map((gaNumber) => ({ gaNumber, description: `${gaNumber} description`, active: true }));
const config = {
  clos, gas,
  cloGaMapping: clos.map(({ cloNumber }, i) => ({ cloNumber, mappedGAs: [gas[i % gas.length].gaNumber] })),
  assessments: { quizzes: 20, assignments: 20, midTerm: 20, finalExam: 40 },
  grades: { A: 88, BPlus: 81, B: 74, CPlus: 67, C: 60, F: 59 },
};
const assessments = Object.keys(config.assessments).map((category) => ({
  category, active: true, components: Array.from({ length: 11 }, (_, i) => ({
    _id: `${category}-${i}`, componentNumber: `Q${i + 1}`, maxMarks: 137, cloNumber: clos[i % clos.length].cloNumber, active: true,
  })),
}));
const students = Array.from({ length: 76 }, (_, i) => ({
  _id: `student-${i + 1}`, registrationNo: `QA-${String(i + 1).padStart(3, '0')}`, studentName: `Student ${i + 1}`,
}));
const marks = students.flatMap((student) => assessments.flatMap(({ components }) => components.map((component) => ({
  student: student._id, componentId: component._id, marks: 101,
}))));
const results = generateCourseResults(config, students, assessments, marks);
const data = { config, assessments, marks, results };
const workbookData = { ...data, course: { ...offering.course, faculty: offering.faculty, semester: offering.semester } };
const openWorkbook = async (reportType) => JSZip.loadAsync(await generateOBEExcel(workbookData, { reportType }));
const chartPart = (file, number) => file.file(`xl/charts/chart${number}.xml`)?.async('string');
const sheetXml = (file) => file.file('xl/worksheets/sheet1.xml').async('string');
const workbookXml = (file) => file.file('xl/workbook.xml').async('string');

test('prints the complete original worksheet and both native charts as the FMGR', async () => {
  const [exported, print] = await Promise.all([openWorkbook(), openWorkbook('FMGR')]);
  const values = (xml) => xml.match(/<sheetData>[\s\S]*?<\/sheetData>/)[0];
  expect(values(await sheetXml(print))).toBe(values(await sheetXml(exported)));
  expect((values(await sheetXml(print)).match(/<c\b(?![^>]*\bt="s")[^>]*><v>101<\/v>/g) || []).length).toBe(marks.length);
  expect(await workbookXml(exported)).not.toContain('_xlnm.Print_Area');
  expect(await workbookXml(print)).toMatch(/_xlnm\.Print_Area[^>]*>[^<]*\$A\$1:\$[A-Z]+\$95/);
  expect(await sheetXml(print)).toContain('paperSize="3"');
  for (const number of [1, 2]) {
    expect(await chartPart(print, number)).toBe(await chartPart(exported, number));
  }
});

test.each([['CLO', 1], ['GA', 2]])('prints the original %s chart and its table from the worksheet', async (name, chartNumber) => {
  const [exported, print] = await Promise.all([openWorkbook(), openWorkbook(name)]);
  const chart = await chartPart(print, 1);
  expect(chart).toBe(await chartPart(exported, chartNumber));
  expect(chart).toContain(`Percentage of Students Passing ${name}`);
  expect(chart).toContain('<c:barDir val="col"/>');
  expect(await chartPart(print, 2)).toBeUndefined();
  expect(await workbookXml(print)).toMatch(/_xlnm\.Print_Area[^>]*>[^<]*\$[A-Z]+\$15:\$[A-Z]+\$40/);
  expect(await sheetXml(print)).toContain('orientation="portrait"');
});

// Set when the existing Office converter is available, including in the server container.
const renderTest = process.env.RUN_OBE_PDF_RENDER_TEST === '1' ? test : test.skip;
renderTest.each([['FMGR', 1224, 792], ['CLO', 595, 842], ['GA', 595, 842]])(
  'prints %s as one page in the reference orientation',
  async (name, width, height) => {
    const pdf = await PDFDocument.load(await generateOBEReportPDF(name, offering, data));
    expect(pdf.getPageCount()).toBe(1);
    expect(Math.round(pdf.getPage(0).getWidth())).toBe(width);
    expect(Math.round(pdf.getPage(0).getHeight())).toBe(height);
  }, 70_000);
