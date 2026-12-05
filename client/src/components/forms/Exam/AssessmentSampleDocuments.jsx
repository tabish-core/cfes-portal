import React, { useState } from 'react';
import Button from '../../common/Button';
import Icon from '../../common/Icon';
import useToast from '../../../hooks/useToast';
import ExamUploadSection from './ExamUploadSection';
import {
  ASSESSMENT_SAMPLE_PANELS,
  deleteCourseFile,
  getAssessmentSlotFiles,
  getUploadedSampleCount,
  uploadAssessmentSample,
} from '../../../services/courseFile.service';

export const LegacyAssessmentSamples = ({ assessmentType, offeringId, courseFiles, readOnly = true, onFilesChanged }) => {
  const toast = useToast();
  const [deletingId, setDeletingId] = useState(null);
  const { slots } = ASSESSMENT_SAMPLE_PANELS[assessmentType];
  const files = getAssessmentSlotFiles(courseFiles, slots, offeringId);
  if (!files.length) return null;

  const handleDelete = async (file) => {
    if (readOnly || !window.confirm(`Delete the unassigned student copy "${file.filename}"?`)) return;
    setDeletingId(file._id);
    try {
      await deleteCourseFile(file._id);
      toast.success('Student copy deleted.');
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not delete the student copy. Try again.');
    } finally {
      setDeletingId(null);
      await onFilesChanged?.();
    }
  };

  return (
    <div className="exam-section">
      <h4>Unassigned student copies</h4>
      <ul>
        {files.map((file) => (
          <li key={file._id}>
            {!readOnly && file.googleDriveWebViewLink ? (
              <a href={file.googleDriveWebViewLink} target="_blank" rel="noopener noreferrer">
                {file.filename}
              </a>
            ) : file.filename}
            {!readOnly && (
              <Button
                type="button"
                size="sm"
                variant="danger-subtle"
                icon="trash"
                disabled={Boolean(deletingId)}
                isLoading={file._id === deletingId}
                onClick={() => handleDelete(file)}
              >
                Delete
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
};

export default function AssessmentSampleDocuments({
  assessmentType, assessment, label, offeringId, courseFiles, readOnly = true, onFilesChanged,
}) {
  const [expanded, setExpanded] = useState(false);
  const { slots } = ASSESSMENT_SAMPLE_PANELS[assessmentType];
  const assessmentId = String(assessment._id || '');
  if (!assessmentId || !offeringId ||
      String(assessment.courseOffering?._id || assessment.courseOffering) !== String(offeringId)) return null;

  const files = getAssessmentSlotFiles(courseFiles, slots, offeringId, assessmentId);
  return (
    <div className="exam-section">
      <Button
        type="button"
        size="sm"
        variant={expanded ? 'primary' : 'secondary'}
        icon="file"
        aria-expanded={expanded}
        onClick={() => setExpanded((open) => !open)}
      >
        <span>{label} Student Copies ({getUploadedSampleCount(slots, files)}/{slots.length})</span>
        <Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
      </Button>
      {expanded && (
        <ExamUploadSection
          examType={assessmentType}
          title={label}
          slots={slots}
          offeringId={offeringId}
          courseFiles={files}
          readOnly={readOnly}
          uploadDocument={(id, type, file) => uploadAssessmentSample(id, type, file, assessmentId)}
          onDeleteDocument={deleteCourseFile}
          onUploadSuccess={onFilesChanged}
        />
      )}
    </div>
  );
}
