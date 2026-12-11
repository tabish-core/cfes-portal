import { useEffect, useState, useCallback, useMemo } from 'react';
import { Link } from 'react-router-dom';
import useToast from '../../hooks/useToast';
import { getSemesters } from '../../services/semester.service';
import { getCourses } from '../../services/course.service';
import {
  getMyOfferings,
  createMyOffering,
  getMyUnassignedOfferings,
  claimOffering,
} from '../../services/courseOffering.service';
import Button from '../../components/common/Button';
import Icon from '../../components/common/Icon';
import StatusBadge from '../../components/common/StatusBadge';
import './FacultyDashboard.css';
import './MyCourses.css';

const MyCourses = () => {
  const toast = useToast();

  const [semesters, setSemesters] = useState([]);
  const [selectedSemesterId, setSelectedSemesterId] = useState('');
  const [courses, setCourses] = useState([]);
  const [offerings, setOfferings] = useState([]);
  const [unassigned, setUnassigned] = useState([]);

  const [loadingSemesters, setLoadingSemesters] = useState(true);
  const [loadingData, setLoadingData] = useState(false);
  const [error, setError] = useState(null);

  const [selectedCourseId, setSelectedCourseId] = useState('');
  const [courseSearchTerm, setCourseSearchTerm] = useState('');
  const [section, setSection] = useState('A');
  const [formErrors, setFormErrors] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [claimingId, setClaimingId] = useState(null);

  /* ── Load semesters on mount ── */
  const loadSemesters = useCallback(async () => {
    setLoadingSemesters(true);
    try {
      const { semesters: fetchedSemesters } = await getSemesters();
      const loaded = fetchedSemesters || [];
      setSemesters(loaded);

      const active = loaded.find((s) => s.status === 'active');
      if (active) {
        setSelectedSemesterId(active._id);
      } else if (loaded.length > 0) {
        setSelectedSemesterId(loaded[0]._id);
      }
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load semesters.');
    } finally {
      setLoadingSemesters(false);
    }
  }, [toast]);

  useEffect(() => {
    loadSemesters();
  }, [loadSemesters]);

  /* ── Load the full course catalogue (all departments) for the Add Course form ── */
  const loadCourses = useCallback(async () => {
    try {
      const { courses: fetchedCourses } = await getCourses();
      setCourses(fetchedCourses || []);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to load courses.');
    }
  }, [toast]);

  useEffect(() => {
    loadCourses();
  }, [loadCourses]);

  /* ── Load own offerings + claimable unassigned offerings ── */
  const loadOfferings = useCallback(
    async (semId) => {
      if (!semId) {
        setOfferings([]);
        setUnassigned([]);
        return;
      }
      setLoadingData(true);
      setError(null);
      try {
        const [mineRes, unassignedRes] = await Promise.all([
          getMyOfferings(semId, true),
          getMyUnassignedOfferings(semId),
        ]);
        setOfferings(mineRes.offerings || []);
        setUnassigned(unassignedRes.offerings || []);
      } catch (err) {
        const msg = err.response?.data?.message || 'Failed to load your courses.';
        setError(msg);
        toast.error(msg);
      } finally {
        setLoadingData(false);
      }
    },
    [toast]
  );

  useEffect(() => {
    if (selectedSemesterId) {
      loadOfferings(selectedSemesterId);
    }
  }, [selectedSemesterId, loadOfferings]);

  const filteredCourseOptions = useMemo(() => {
    if (!courseSearchTerm.trim()) return courses;
    const q = courseSearchTerm.toLowerCase().trim();
    return courses.filter(
      (c) =>
        (c.courseCode || '').toLowerCase().includes(q) ||
        (c.courseName || '').toLowerCase().includes(q)
    );
  }, [courses, courseSearchTerm]);

  const selectedSemester = semesters.find((s) => s._id === selectedSemesterId);
  const selectedSemesterName = selectedSemester?.name || '';

  /* ── Add a brand-new offering for myself ── */
  const handleAddSubmit = async (e) => {
    e.preventDefault();
    const errors = {};
    if (!selectedSemesterId) errors.semester = 'Please select a semester.';
    if (!selectedCourseId) errors.course = 'Please select a course.';
    if (!section || !section.trim()) errors.section = 'Section is required.';
    if (Object.keys(errors).length > 0) {
      setFormErrors(errors);
      toast.warning('Please resolve highlighted form validation errors.');
      return;
    }

    setFormErrors({});
    setSubmitting(true);
    try {
      const { offering } = await createMyOffering(
        selectedCourseId,
        selectedSemesterId,
        (section || 'A').toUpperCase().trim()
      );
      toast.success(
        `Course ${offering.course?.courseCode || ''} (Section ${offering.section || 'A'}) added to your courses.`
      );
      setSelectedCourseId('');
      setCourseSearchTerm('');
      setSection('A');
      await loadOfferings(selectedSemesterId);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to add course.');
    } finally {
      setSubmitting(false);
    }
  };

  /* ── Claim an existing unassigned offering ── */
  const handleClaim = async (offering) => {
    setClaimingId(offering._id);
    try {
      await claimOffering(offering._id);
      toast.success(
        `Course ${offering.course?.courseCode || ''} (Section ${offering.section || 'A'}) claimed and added to your courses.`
      );
      await loadOfferings(selectedSemesterId);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Failed to claim course offering.');
    } finally {
      setClaimingId(null);
    }
  };

  return (
    <div className="faculty-dashboard">
      <div className="faculty-header">
        <div>
          <h1 className="faculty-heading">My Courses</h1>
        </div>
        {selectedSemesterName && (
          <div className="faculty-header-badges">
            <span className="faculty-header-badge faculty-header-badge--semester">
              <span className="faculty-active-dot" />
              <span>Semester: <strong>{selectedSemesterName}</strong></span>
            </span>
          </div>
        )}
      </div>

      {/* ── Academic Semester Selector Bar ── */}
      <div className="faculty-toolbar-panel">
        <div className="faculty-toolbar-left">
          <label htmlFor="my-courses-semester-select" className="faculty-toolbar-label">
            <Icon name="calendar" size={14} />
            <span>Academic Semester:</span>
          </label>
          {loadingSemesters ? (
            <span className="faculty-toolbar-loading">Loading semesters...</span>
          ) : semesters.length === 0 ? (
            <span className="faculty-toolbar-empty">No semesters configured</span>
          ) : (
            <div className="faculty-select-wrapper">
              <select
                id="my-courses-semester-select"
                className="faculty-select"
                value={selectedSemesterId}
                onChange={(e) => setSelectedSemesterId(e.target.value)}
                aria-label="Select academic semester"
              >
                <option value="">-- Select semester --</option>
                {semesters.map((sem) => (
                  <option key={sem._id} value={sem._id}>
                    {sem.name} {sem.status === 'active' ? '(Active)' : ''}
                  </option>
                ))}
              </select>
              <span className="faculty-select-icon">
                <Icon name="chevron-down" size={15} />
              </span>
            </div>
          )}
        </div>
      </div>

      {/* ── Add Course Panel ── */}
      <div className="faculty-panel">
        <h2 className="faculty-section-title">
          <span>Add Course</span>
        </h2>
        <>
            <p className="my-courses-panel-sub">
              Add a new course offering for yourself from the full course catalogue.
            </p>
            <form onSubmit={handleAddSubmit} className="my-courses-form" noValidate>
              <div className="my-courses-field-group">
                <label className="my-courses-field-label" htmlFor="my-course-select">
                  Course <span className="my-courses-required">*</span>
                </label>
                <input
                  type="text"
                  className="my-courses-field-input"
                  placeholder="Filter courses by code/title..."
                  value={courseSearchTerm}
                  onChange={(e) => setCourseSearchTerm(e.target.value)}
                  disabled={submitting}
                />
                <select
                  id="my-course-select"
                  className={`my-courses-field-select ${formErrors.course ? 'my-courses-field-select--error' : ''}`}
                  value={selectedCourseId}
                  onChange={(e) => {
                    setSelectedCourseId(e.target.value);
                    setFormErrors((prev) => ({ ...prev, course: undefined }));
                  }}
                  disabled={submitting}
                >
                  <option value="">-- Choose Course ({filteredCourseOptions.length} available) --</option>
                  {filteredCourseOptions.map((course) => (
                    <option key={course._id} value={course._id}>
                      {course.courseCode} — {course.courseName}{course.type ? ` (${course.type})` : ''}
                    </option>
                  ))}
                </select>
                {formErrors.course && <span className="my-courses-error-hint">{formErrors.course}</span>}
              </div>

              <div className="my-courses-field-group">
                <label className="my-courses-field-label" htmlFor="my-course-semester">
                  Semester <span className="my-courses-required">*</span>
                </label>
                <select
                  id="my-course-semester"
                  className={`my-courses-field-select ${formErrors.semester ? 'my-courses-field-select--error' : ''}`}
                  value={selectedSemesterId}
                  onChange={(e) => {
                    setSelectedSemesterId(e.target.value);
                    setFormErrors((prev) => ({ ...prev, semester: undefined }));
                  }}
                  disabled={submitting}
                >
                  <option value="">-- Choose Semester --</option>
                  {semesters.map((sem) => (
                    <option key={sem._id} value={sem._id}>
                      {sem.name} {sem.status === 'active' ? '(Active)' : ''}
                    </option>
                  ))}
                </select>
                {formErrors.semester && <span className="my-courses-error-hint">{formErrors.semester}</span>}
              </div>

              <div className="my-courses-field-group my-courses-field-group--section">
                <label className="my-courses-field-label" htmlFor="my-course-section">
                  Section <span className="my-courses-required">*</span>
                </label>
                <input
                  id="my-course-section"
                  type="text"
                  className={`my-courses-field-input ${formErrors.section ? 'my-courses-field-input--error' : ''}`}
                  value={section}
                  onChange={(e) => {
                    setSection(e.target.value.toUpperCase());
                    setFormErrors((prev) => ({ ...prev, section: undefined }));
                  }}
                  placeholder="A"
                  maxLength={5}
                  disabled={submitting}
                />
                {formErrors.section && <span className="my-courses-error-hint">{formErrors.section}</span>}
              </div>

              <div className="my-courses-form-actions">
                <Button variant="primary" type="submit" isLoading={submitting} disabled={submitting} id="btn-add-my-course">
                  Add Course
                </Button>
              </div>
            </form>
          </>
      </div>

      {/* ── My Courses Panel ── */}
      <div className="faculty-panel">
        <h2 className="faculty-section-title">
          <span>My Courses{selectedSemesterName ? ` — ${selectedSemesterName}` : ''}</span>
        </h2>

        {!selectedSemesterId ? (
          <div className="faculty-empty-state">
            <p>Select an academic semester above to view your courses.</p>
          </div>
        ) : loadingData ? (
          <div className="faculty-empty-state">
            <p>Loading your courses...</p>
          </div>
        ) : error ? (
          <div className="faculty-error-state">
            <p className="faculty-error-text">{error}</p>
            <Button variant="secondary" size="sm" onClick={() => loadOfferings(selectedSemesterId)}>
              Retry
            </Button>
          </div>
        ) : offerings.length === 0 ? (
          <div className="faculty-empty-state">
            <p>No courses yet for this semester. Add a course above or claim an available one below.</p>
          </div>
        ) : (
          <div className="faculty-course-list">
            {offerings.map((offering) => {
              const checklistStatus = offering.progress?.status || 'Not Started';
              const driveStatus = offering.drive?.status || 'Not Synced';
              const completedCount = offering.progress?.completedCount ?? 0;
              const totalCount = offering.progress?.totalCount ?? 19;
              const completionPct = offering.progress?.completionPercentage ?? 0;

              return (
                <div key={offering._id} className="faculty-course-item">
                  <Link
                    to={`/faculty/offering/${offering._id}`}
                    className="faculty-course-main"
                    title={`View checklist for ${offering.course?.courseCode || 'Course'}`}
                  >
                    <div className="faculty-course-content">
                      <div className="faculty-course-header-row">
                        <span className="faculty-course-code">
                          {offering.course?.courseCode || 'COURSE'}
                        </span>
                        <span className="faculty-course-section-badge">
                          Section {offering.section || 'A'}
                        </span>
                        <StatusBadge
                          status={
                            checklistStatus === 'Complete'
                              ? 'active'
                              : checklistStatus === 'In Progress'
                              ? 'in-progress'
                              : 'neutral'
                          }
                          label={checklistStatus}
                          size="sm"
                        />
                        <StatusBadge
                          status={
                            driveStatus === 'Synced'
                              ? 'active'
                              : driveStatus === 'Partially Synced'
                              ? 'in-progress'
                              : 'neutral'
                          }
                          label={driveStatus}
                          size="sm"
                        />
                      </div>

                      <span className="faculty-course-name">
                        {offering.course?.courseName || 'Untitled Course'}
                      </span>

                      <div className="faculty-course-progress-row">
                        <span className="faculty-progress-text">
                          Checklist: <strong>{completedCount} / {totalCount}</strong> ({completionPct}%)
                        </span>
                        <div className="faculty-progress-track">
                          <div
                            className={`faculty-progress-fill ${
                              checklistStatus === 'Complete' ? 'faculty-progress-fill--complete' : ''
                            }`}
                            style={{ width: `${Math.min(100, completionPct)}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  </Link>
                  <div className="faculty-course-actions">
                    <Link
                      to={`/faculty/offering/${offering._id}`}
                      className="faculty-course-arrow"
                      title="Open Course Checklist"
                      aria-label={`Open checklist for ${offering.course?.courseCode}`}
                    >
                      <Icon name="chevron-right" size={20} />
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Available to Claim Panel ── */}
      <div className="faculty-panel">
        <h2 className="faculty-section-title">
          <span>Available to Claim{selectedSemesterName ? ` — ${selectedSemesterName}` : ''}</span>
        </h2>
        <p className="my-courses-panel-sub">
          Unassigned course offerings from all departments for this semester.
        </p>

        {!selectedSemesterId ? (
          <div className="faculty-empty-state">
            <p>Select an academic semester above to view available courses.</p>
          </div>
        ) : loadingData ? (
          <div className="faculty-empty-state">
            <p>Loading available courses...</p>
          </div>
        ) : error ? (
          <div className="faculty-error-state">
            <p className="faculty-error-text">{error}</p>
            <Button variant="secondary" size="sm" onClick={() => loadOfferings(selectedSemesterId)}>
              Retry
            </Button>
          </div>
        ) : unassigned.length === 0 ? (
          <div className="faculty-empty-state">
            <p>No unassigned courses available to claim for this semester.</p>
          </div>
        ) : (
          <div className="faculty-course-list">
            {unassigned.map((offering) => (
              <div key={offering._id} className="faculty-course-item">
                <div className="faculty-course-main">
                  <div className="faculty-course-content">
                    <div className="faculty-course-header-row">
                      <span className="faculty-course-code">
                        {offering.course?.courseCode || 'COURSE'}
                      </span>
                      <span className="faculty-course-section-badge">
                        Section {offering.section || 'A'}
                      </span>
                      <StatusBadge status="neutral" label="Unassigned" size="sm" />
                      {(offering.course?.department?.name || offering.department?.name) && (
                        <span className="faculty-course-section-badge">
                          {offering.course?.department?.name || offering.department?.name}
                          {(offering.course?.department?.code || offering.department?.code)
                            ? ` (${offering.course?.department?.code || offering.department?.code})`
                            : ''}
                        </span>
                      )}
                    </div>
                    <span className="faculty-course-name">
                      {offering.course?.courseName || 'Untitled Course'}
                    </span>
                  </div>
                </div>
                <div className="faculty-course-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => handleClaim(offering)}
                    isLoading={claimingId === offering._id}
                    disabled={claimingId !== null}
                    id={`btn-claim-offering-${offering._id}`}
                  >
                    Claim
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default MyCourses;
