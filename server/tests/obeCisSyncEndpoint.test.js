const express = require('express');
const { once } = require('node:events');
const CourseOffering = require('../models/CourseOffering.model');
const CIS = require('../models/CIS.model');
const { syncCISData } = require('../services/obe/cisObeSyncService');
const { MISSING_CIS } = require('../services/obe/obeOfferingReports');
const obeRoutes = require('../routes/obe.routes');
const errorHandler = require('../middlewares/errorHandler.middleware');

jest.mock('../middlewares/auth.middleware', () => ({
  verifyToken(req, _res, next) {
    req.user = { _id: 'instructor', role: 'faculty' };
    next();
  },
}));
jest.mock('../services/obe/cisObeSyncService', () => ({ syncCISData: jest.fn() }));
jest.mock('../utils/logger', () => ({ error: jest.fn() }));

const offering = {
  _id: '64d13168ec8b1d8d180ed9c1',
  course: { _id: 'course' },
  faculty: { _id: 'instructor' },
  semester: { _id: 'semester' },
  section: 'A',
};
const cis = { courseOffering: offering._id, status: 'draft' };
const summary = {
  closSynced: 2,
  assessmentsCreated: 1,
  componentsCreated: 0,
  componentsUpdated: 0,
  ignoredCategories: 0,
};
let server;
let url;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/obe', obeRoutes);
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${server.address().port}/api/obe/course/sync-from-cis?offeringId=${offering._id}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  syncCISData.mockReset().mockResolvedValue(summary);
  jest.spyOn(CourseOffering, 'exists').mockResolvedValue(true);
  jest.spyOn(CourseOffering, 'findById').mockReturnValue({
    populate() { return this; },
    then(resolve) { return Promise.resolve(offering).then(resolve); },
  });
  jest.spyOn(CourseOffering, 'countDocuments').mockResolvedValue(1);
  jest.spyOn(CIS, 'findOne').mockReturnValue({ lean: jest.fn().mockResolvedValue(cis) });
});

afterEach(() => jest.restoreAllMocks());

function post(body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

test('Express rejects a literal JSON null before calling the sync service', async () => {
  const response = await post('null');
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ success: false, data: null, message: expect.stringMatching(/null/) });
  expect(CourseOffering.exists).not.toHaveBeenCalled();
  expect(syncCISData).not.toHaveBeenCalled();
});

test.each(['{}', undefined])('accepts a JSON object or absent request body and returns the sync summary (%s)', async (body) => {
  const response = await post(body);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, message: 'CIS data synchronized successfully', data: summary });
  expect(CIS.findOne).toHaveBeenCalledWith(expect.objectContaining({ courseOffering: offering._id }));
  expect(syncCISData).toHaveBeenCalledTimes(1);
  expect(syncCISData).toHaveBeenCalledWith('course', 'instructor', cis);
});

test.each([null, undefined])('uses the standard failure payload if no sync summary is returned (%s)', async (result) => {
  syncCISData.mockResolvedValue(result);
  const response = await post('{}');
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({
    success: false,
    message: 'The server returned no CIS sync summary. Reload the OBE Workspace to check the result.',
    data: null,
  });
});

test('keeps the missing CIS message and code for the selected offering', async () => {
  CIS.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
  const response = await post('{}');
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ success: false, message: MISSING_CIS, data: null, code: 'missing-cis' });
  expect(syncCISData).not.toHaveBeenCalled();
});

test('keeps the authorization error message', async () => {
  CourseOffering.exists.mockResolvedValue(false);
  const response = await post('{}');
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    success: false, message: 'Not authorized to modify this course', data: null,
  });
  expect(syncCISData).not.toHaveBeenCalled();
});
