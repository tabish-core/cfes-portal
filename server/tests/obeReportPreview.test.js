jest.mock('../services/documentService/generateOBEReportPDF', () => ({ generateOBEReportPDF: jest.fn() }));
jest.mock('../services/obe/obeOfferingReports', () => ({
  ...jest.requireActual('../services/obe/obeOfferingReports'),
  loadOfferingReports: jest.fn(),
}));

const CourseOffering = require('../models/CourseOffering.model');
const { loadOfferingReports } = require('../services/obe/obeOfferingReports');
const { generateOBEReportPDF } = require('../services/documentService/generateOBEReportPDF');
const { previewOfferingReport } = require('../controllers/obe.controller');

const offering = {
  _id: '64d13168ec8b1d8d180ed9c1',
  faculty: { _id: 'instructor' },
  course: { _id: 'course', department: { _id: 'department' } },
};
const teacher = { _id: 'instructor', designation: 'faculty' };
const readyReport = { ready: true };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(CourseOffering, 'findById').mockReturnValue({
    populate() { return this; },
    then(resolve) { return Promise.resolve(offering).then(resolve); },
  });
});
afterEach(() => jest.restoreAllMocks());

async function preview(reportType, user = teacher) {
  const req = { user, params: { offeringId: offering._id, reportType } };
  const res = {
    set: jest.fn().mockReturnThis(),
    type: jest.fn().mockReturnThis(),
    send: jest.fn(),
    once: jest.fn(),
    off: jest.fn(),
  };
  const next = jest.fn();
  await previewOfferingReport(req, res, next);
  return { res, next };
}

test.each(['FMGR', 'CLO', 'GA'])('previews the ready %s for the selected offering', async (type) => {
  const data = { reports: { [type]: readyReport } };
  const pdf = Buffer.from('%PDF-example');
  loadOfferingReports.mockResolvedValue(data);
  generateOBEReportPDF.mockResolvedValue(pdf);

  const { res, next } = await preview(type);
  expect(next).not.toHaveBeenCalled();
  expect(CourseOffering.findById).toHaveBeenCalledWith(offering._id);
  expect(loadOfferingReports).toHaveBeenCalledWith(offering);
  expect(generateOBEReportPDF).toHaveBeenCalledWith(type, offering, data, expect.any(AbortSignal));
  expect(res.type).toHaveBeenCalledWith('application/pdf');
  expect(res.set).toHaveBeenCalledWith('Content-Disposition', `inline; filename="${type}.pdf"`);
  expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  expect(res.send).toHaveBeenCalledWith(pdf);
});

test.each([
  ['FMGR', undefined, 'Save all marks for the OBE Award List.'],
  ['CLO', 'missing-cis', 'Complete and save the Course Information Sheet.'],
  ['GA', 'missing-config', 'Complete Course Setup.'],
  ['CLO', 'ambiguous', 'This instructor has multiple offerings for the course.'],
])('keeps an unavailable %s in the preview flow with its readiness reason', async (type, code, message) => {
  loadOfferingReports.mockResolvedValue({ code, reports: { [type]: { ready: false, message } } });
  const { next, res } = await preview(type);
  expect(next).toHaveBeenCalledWith(expect.objectContaining({
    statusCode: 409, publicCode: code || 'obe-report-unavailable', message,
  }));
  expect(generateOBEReportPDF).not.toHaveBeenCalled();
  expect(res.send).not.toHaveBeenCalled();
});

test.each([
  { _id: 'other-instructor', designation: 'faculty' },
  { _id: 'instructor', department: 'other-department', designation: 'hod' },
])('rejects viewers outside the existing report permissions', async (user) => {
  const { next, res } = await preview('FMGR', user);
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  expect(loadOfferingReports).not.toHaveBeenCalled();
  expect(generateOBEReportPDF).not.toHaveBeenCalled();
  expect(res.send).not.toHaveBeenCalled();
});

test('rejects unsupported document types', async () => {
  const { next } = await preview('CIS');
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
  expect(loadOfferingReports).not.toHaveBeenCalled();
});
