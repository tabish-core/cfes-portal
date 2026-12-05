import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api/axios';
import { obeReportPreviewFailure } from '../../services/obeWorkspace.service';

export default function OBEReportPreview({ offeringId, reportType, title }) {
  const [preview, setPreview] = useState(null);

  useEffect(() => {
    if (!offeringId) return;
    const request = new AbortController();
    let objectUrl;

    const loadPreview = async () => {
      try {
        const { data } = await api.get(`/obe/offering/${offeringId}/reports/${reportType}/preview`, {
          responseType: 'blob',
          signal: request.signal,
        });
        if (request.signal.aborted) return;
        if (data.type !== 'application/pdf') throw new Error('Expected a PDF preview.');
        objectUrl = URL.createObjectURL(data);
        setPreview({ objectUrl });
      } catch (error) {
        const failure = await obeReportPreviewFailure(error, offeringId, reportType);
        if (!request.signal.aborted) setPreview(failure);
      }
    };
    loadPreview();
    return () => {
      request.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [offeringId, reportType]);

  return (
    <section aria-labelledby="obe-report-title">
      <h1 id="obe-report-title" className="cfes-form-standalone-title">{title}</h1>
      {!offeringId ? (
        <p>Open this document from a specific course offering to preview its OBE report.</p>
      ) : !preview ? (
        <p role="status">Loading the OBE document preview…</p>
      ) : preview.objectUrl ? (
        <>
          <iframe src={preview.objectUrl} title={`${title} preview`}
            style={{ display: 'block', width: '100%', height: '75vh', border: 0 }} />
          <a href={preview.objectUrl} download={`${reportType}.pdf`}>Download PDF</a>
        </>
      ) : (
        <div role="alert">
          {preview.unavailable && <h2>This OBE report is not available yet.</h2>}
          <p style={preview.code === 'missing-cis' ? { color: 'var(--cfes-slate-600)' } : undefined}>{preview.message}</p>
          {preview.workspaceUrl && (
            <>
              <p>Complete the OBE Workspace for this offering before generating reports.</p>
              <Link to={preview.workspaceUrl}>Open OBE Workspace</Link>
            </>
          )}
        </div>
      )}
    </section>
  );
}
