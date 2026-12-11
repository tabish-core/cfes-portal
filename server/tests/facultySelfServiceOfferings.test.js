/**
 * facultySelfServiceOfferings.test.js — Faculty self-service course allocation:
 * 1. Faculty creates an offering for themselves only (any department).
 * 2. Controller ignores any facultyId/departmentId supplied in the body.
 * 3. Faculty claims an existing UNASSIGNED offering (update, not create).
 * 4. Claiming an offering assigned to another faculty member is rejected.
 * 5. Cross-department courses/offerings may be created and claimed.
 */

const mongoose = require('mongoose');

const CourseOffering = require('../models/CourseOffering.model');
const Course = require('../models/Course.model');
const User = require('../models/User.model');
const Semester = require('../models/Semester.model');

const courseOfferingService = require('../services/courseOffering.service');
const courseOfferingController = require('../controllers/courseOffering.controller');

describe('Faculty Self-Service Course Offerings Suite', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const mockResponse = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
  };

  const deptAId = new mongoose.Types.ObjectId();
  const deptBId = new mongoose.Types.ObjectId();
  const semesterId = new mongoose.Types.ObjectId();
  const otherFacultyId = new mongoose.Types.ObjectId();

  const facultyUser = {
    _id: new mongoose.Types.ObjectId(),
    name: 'Faculty CS',
    email: 'csfaculty@university.edu',
    designation: 'faculty',
    // Populated shape, as attached by verifyToken
    department: { _id: deptAId, name: 'Computer Science', code: 'CS' },
    isActive: true,
  };

  const facultyRecord = {
    _id: facultyUser._id,
    name: 'Faculty CS',
    email: 'csfaculty@university.edu',
    designation: 'faculty',
    department: deptAId,
    isActive: true,
  };

  const courseDeptA = {
    _id: new mongoose.Types.ObjectId(),
    courseCode: 'CSC101',
    courseName: 'Introduction to Computing',
    department: deptAId,
    isActive: true,
  };

  const courseDeptB = {
    _id: new mongoose.Types.ObjectId(),
    courseCode: 'SEN301',
    courseName: 'Software Architecture',
    department: deptBId,
    isActive: true,
  };

  // ── 1. Create own offering ──────────────────────────────────────────────
  describe('1. createMyOffering', () => {
    test('creates an offering for the logged-in faculty in their own department', async () => {
      jest.spyOn(User, 'findById').mockResolvedValue(facultyRecord);
      jest.spyOn(Course, 'findById').mockResolvedValue(courseDeptA);
      jest.spyOn(Semester, 'findById').mockResolvedValue({ _id: semesterId, name: 'Fall 2026' });
      jest.spyOn(CourseOffering, 'findOne').mockResolvedValue(null);

      const populated = {
        _id: new mongoose.Types.ObjectId(),
        faculty: facultyRecord,
        course: courseDeptA,
        semester: { _id: semesterId, name: 'Fall 2026' },
        section: 'A',
        department: { _id: deptAId, name: 'Computer Science', code: 'CS' },
      };
      jest.spyOn(CourseOffering, 'create').mockResolvedValue({
        populate: jest.fn().mockResolvedValue(populated),
      });

      const result = await courseOfferingService.createMyOffering(
        facultyUser,
        courseDeptA._id.toString(),
        semesterId.toString(),
        'A'
      );

      expect(CourseOffering.create).toHaveBeenCalledWith({
        faculty: facultyUser._id.toString(),
        course: courseDeptA._id.toString(),
        semester: semesterId.toString(),
        section: 'A',
        department: deptAId.toString(),
      });
      expect(result.faculty._id).toEqual(facultyUser._id);
    });

    test('creates an offering for a course belonging to another department', async () => {
      jest.spyOn(User, 'findById').mockResolvedValue(facultyRecord);
      jest.spyOn(Course, 'findById').mockResolvedValue(courseDeptB);
      jest.spyOn(Semester, 'findById').mockResolvedValue({ _id: semesterId, name: 'Fall 2026' });
      jest.spyOn(CourseOffering, 'findOne').mockResolvedValue(null);

      const populated = {
        _id: new mongoose.Types.ObjectId(),
        faculty: facultyRecord,
        course: courseDeptB,
        semester: { _id: semesterId, name: 'Fall 2026' },
        section: 'A',
        department: { _id: deptBId, name: 'Software Engineering', code: 'BSSE' },
      };
      jest.spyOn(CourseOffering, 'create').mockResolvedValue({
        populate: jest.fn().mockResolvedValue(populated),
      });

      const result = await courseOfferingService.createMyOffering(
        facultyUser,
        courseDeptB._id.toString(),
        semesterId.toString(),
        'A'
      );

      expect(CourseOffering.create).toHaveBeenCalledWith({
        faculty: facultyUser._id.toString(),
        course: courseDeptB._id.toString(),
        semester: semesterId.toString(),
        section: 'A',
        department: deptBId.toString(),
      });
      expect(result.faculty._id).toEqual(facultyUser._id);
    });

    test('faculty member with no assigned department can still add a catalogued course', async () => {
      const userNoDept = { ...facultyUser, department: null };
      const recordNoDept = { ...facultyRecord, department: null };
      jest.spyOn(User, 'findById').mockResolvedValue(recordNoDept);
      jest.spyOn(Course, 'findById').mockResolvedValue(courseDeptA);
      jest.spyOn(Semester, 'findById').mockResolvedValue({ _id: semesterId, name: 'Fall 2026' });
      jest.spyOn(CourseOffering, 'findOne').mockResolvedValue(null);
      jest.spyOn(CourseOffering, 'create').mockResolvedValue({
        populate: jest.fn().mockResolvedValue({ _id: new mongoose.Types.ObjectId() }),
      });

      await courseOfferingService.createMyOffering(
        userNoDept,
        courseDeptA._id.toString(),
        semesterId.toString(),
        'A'
      );

      expect(CourseOffering.create).toHaveBeenCalledWith({
        faculty: facultyUser._id.toString(),
        course: courseDeptA._id.toString(),
        semester: semesterId.toString(),
        section: 'A',
        department: deptAId.toString(),
      });
    });

    test('existing course/semester/section offering still conflicts (unique constraint path)', async () => {
      jest.spyOn(User, 'findById').mockResolvedValue(facultyRecord);
      jest.spyOn(Course, 'findById').mockResolvedValue(courseDeptA);
      jest.spyOn(Semester, 'findById').mockResolvedValue({ _id: semesterId, name: 'Fall 2026' });
      jest.spyOn(CourseOffering, 'findOne').mockResolvedValue({ _id: new mongoose.Types.ObjectId() });
      jest.spyOn(CourseOffering, 'create').mockResolvedValue({});

      await expect(
        courseOfferingService.createMyOffering(
          facultyUser,
          courseDeptA._id.toString(),
          semesterId.toString(),
          'A'
        )
      ).rejects.toThrow('is already assigned in this semester');

      expect(CourseOffering.create).not.toHaveBeenCalled();
    });
  });

  // ── 2. Controller ignores client-supplied identity ──────────────────────
  describe('2. Controller identity handling', () => {
    test('createMyOffering ignores body facultyId and departmentId', async () => {
      const fakeOffering = { _id: new mongoose.Types.ObjectId() };
      jest.spyOn(courseOfferingService, 'createMyOffering').mockResolvedValue(fakeOffering);

      const req = {
        user: facultyUser,
        body: {
          courseId: courseDeptA._id.toString(),
          semesterId: semesterId.toString(),
          section: 'B',
          facultyId: otherFacultyId.toString(),
          departmentId: deptBId.toString(),
        },
      };
      const res = mockResponse();

      await courseOfferingController.createMyOffering(req, res, jest.fn());

      expect(courseOfferingService.createMyOffering).toHaveBeenCalledWith(
        facultyUser,
        courseDeptA._id.toString(),
        semesterId.toString(),
        'B'
      );
      expect(res.status).toHaveBeenCalledWith(201);
    });

    test('getMyUnassignedOfferings requires the semester query parameter', async () => {
      jest.spyOn(courseOfferingService, 'listUnassignedOfferingsForFaculty').mockResolvedValue([]);

      const req = { user: facultyUser, query: {} };
      const res = mockResponse();

      await courseOfferingController.getMyUnassignedOfferings(req, res, jest.fn());

      expect(courseOfferingService.listUnassignedOfferingsForFaculty).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  // ── 3. Claim unassigned offering ────────────────────────────────────────
  describe('3. claimOffering', () => {
    const unassignedOffering = (overrides = {}) => ({
      _id: new mongoose.Types.ObjectId(),
      faculty: null,
      course: {
        _id: courseDeptA._id,
        courseCode: 'CSC101',
        courseName: 'Introduction to Computing',
        department: deptAId,
      },
      semester: semesterId,
      section: 'A',
      department: deptAId,
      ...overrides,
    });

    test('claims an unassigned offering by updating its faculty (no duplicate created)', async () => {
      const offering = unassignedOffering();
      const populated = { ...offering, faculty: facultyRecord };
      const updatedDoc = { populate: jest.fn().mockResolvedValue(populated) };

      jest.spyOn(CourseOffering, 'findById').mockResolvedValue(offering);
      jest.spyOn(CourseOffering, 'findOneAndUpdate').mockResolvedValue(updatedDoc);
      jest.spyOn(CourseOffering, 'create').mockResolvedValue({});

      const result = await courseOfferingService.claimOffering(
        offering._id.toString(),
        facultyUser
      );

      expect(CourseOffering.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: offering._id.toString(), faculty: null },
        { $set: { faculty: facultyUser._id } },
        { new: true }
      );
      expect(CourseOffering.create).not.toHaveBeenCalled();
      expect(result.faculty._id).toEqual(facultyUser._id);
    });

    test('rejects claiming an offering already assigned to another faculty member', async () => {
      const offering = unassignedOffering({ faculty: otherFacultyId });

      jest.spyOn(CourseOffering, 'findById').mockResolvedValue(offering);
      jest.spyOn(CourseOffering, 'findOneAndUpdate').mockResolvedValue({});
      jest.spyOn(CourseOffering, 'create').mockResolvedValue({});

      await expect(
        courseOfferingService.claimOffering(offering._id.toString(), facultyUser)
      ).rejects.toThrow('This course offering is already assigned to a faculty member.');

      expect(CourseOffering.findOneAndUpdate).not.toHaveBeenCalled();
      expect(CourseOffering.create).not.toHaveBeenCalled();
    });

    test('claims an unassigned offering belonging to another department', async () => {
      const offering = unassignedOffering({
        department: deptBId,
        course: { ...courseDeptA, department: deptBId },
      });
      const populated = { ...offering, faculty: facultyRecord };
      const updatedDoc = { populate: jest.fn().mockResolvedValue(populated) };

      jest.spyOn(CourseOffering, 'findById').mockResolvedValue(offering);
      jest.spyOn(CourseOffering, 'findOneAndUpdate').mockResolvedValue(updatedDoc);
      jest.spyOn(CourseOffering, 'create').mockResolvedValue({});

      const result = await courseOfferingService.claimOffering(
        offering._id.toString(),
        facultyUser
      );

      expect(CourseOffering.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: offering._id.toString(), faculty: null },
        { $set: { faculty: facultyUser._id } },
        { new: true }
      );
      expect(CourseOffering.create).not.toHaveBeenCalled();
      expect(result.faculty._id).toEqual(facultyUser._id);
    });
  });

  // ── 4. List claimable offerings ─────────────────────────────────────────
  describe('4. listUnassignedOfferingsForFaculty', () => {
    test('returns unassigned offerings from all departments', async () => {
      const ownDeptOffering = {
        _id: new mongoose.Types.ObjectId(),
        faculty: null,
        department: deptAId,
        course: { _id: courseDeptA._id, courseCode: 'CSC101', department: { _id: deptAId } },
      };
      const otherDeptCourseOffering = {
        _id: new mongoose.Types.ObjectId(),
        faculty: null,
        department: deptBId,
        course: { _id: courseDeptB._id, courseCode: 'SEN301', department: { _id: deptBId } },
      };

      const chain = {};
      chain.populate = jest.fn().mockReturnValue(chain);
      chain.sort = jest.fn().mockReturnValue(chain);
      chain.lean = jest.fn().mockResolvedValue([ownDeptOffering, otherDeptCourseOffering]);
      jest.spyOn(CourseOffering, 'find').mockReturnValue(chain);

      const result = await courseOfferingService.listUnassignedOfferingsForFaculty(
        facultyUser,
        semesterId.toString()
      );

      expect(CourseOffering.find).toHaveBeenCalledWith({
        semester: semesterId.toString(),
        faculty: null,
      });
      expect(result).toHaveLength(2);
      expect(result.map((o) => o._id)).toEqual([
        ownDeptOffering._id,
        otherDeptCourseOffering._id,
      ]);
    });
  });
});
