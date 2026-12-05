export const OBE_REPORT_STEPS = { FMGR: 'export', CLO: 'results', GA: 'results' };

export const offeringCisUrl = (offeringId, courseId) => {
  if (offeringId && offeringId !== 'undefined' && offeringId !== 'null') {
    return `/offering/${offeringId}/form/CIS`;
  }
  return courseId ? `/course/${courseId}/form/CIS` : null;
};

export const readCisSyncResponse = (data) => {
  const summary = data?.data;
  if (data?.success === true &&
    [summary?.closSynced, summary?.assessmentsCreated, summary?.componentsUpdated].every(Number.isFinite)) {
    return { summary };
  }
  return {
    error: {
      code: data?.code,
      message: (data?.success === false && data.message) ||
        'The server returned no CIS sync summary. Reload the OBE Workspace to check the result.',
    },
  };
};

export const obeReportPreviewFailure = async (error, offeringId, type) => {
  const { code, message } = await obeError(error, 'The document preview could not be loaded. Try opening it again.');
  const unavailable = error.response?.status === 409;
  const step = code === 'missing-config' || code === 'missing-cis' ? 'setup' : OBE_REPORT_STEPS[type];
  return {
    code,
    message,
    unavailable,
    workspaceUrl: unavailable ? `/faculty/offering/${offeringId}/obe?step=${step}` : null,
  };
};

export const obeError = async (error, fallback) => {
  let data = error.response?.data;
  if (data instanceof Blob) {
    try {
      data = JSON.parse(await data.text());
    } catch {
      data = null;
    }
  }
  return { code: data?.code, message: data?.message || data?.error || fallback };
};
