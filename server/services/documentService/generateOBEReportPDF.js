const { generateOBEExcel } = require('../obe/obeExcelService');
const { convertCourseFileToPDF } = require('./convertCourseFileToPDF');

async function generateOBEReportPDF(reportType, offering, data, signal) {
  signal?.throwIfAborted();
  const { courseCode, courseName, creditHours, type } = offering.course;
  const course = { courseCode, courseName, creditHours, type, faculty: offering.faculty, semester: offering.semester };
  const workbook = await generateOBEExcel({ ...data, course }, { reportType });
  signal?.throwIfAborted();
  return convertCourseFileToPDF(workbook, { signal, maxBytes: 150 * 1024 * 1024 });
}

module.exports = { generateOBEReportPDF };
