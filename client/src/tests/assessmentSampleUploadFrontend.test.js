import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let ExamUploadSection;
let AssessmentSampleDocuments;
let LegacyAssessmentSamples;
let ToastContext;
let api;
let courseFiles;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
  });
  ({ default: ExamUploadSection } = await vite.ssrLoadModule('/src/components/forms/Exam/ExamUploadSection.jsx'));
  ({ default: AssessmentSampleDocuments, LegacyAssessmentSamples } = await vite.ssrLoadModule(
    '/src/components/forms/Exam/AssessmentSampleDocuments.jsx'
  ));
  ({ ToastContext } = await vite.ssrLoadModule('/src/context/toastContextDef.js'));
  ({ default: api } = await vite.ssrLoadModule('/src/api/axios.js'));
  courseFiles = await vite.ssrLoadModule('/src/services/courseFile.service.js');
});

after(async () => { await vite?.close(); });

const panel = (formType, props = {}) => {
  const { title, slots } = courseFiles.ASSESSMENT_SAMPLE_PANELS[formType];
  return renderToStaticMarkup(createElement(ToastContext.Provider, { value: {} },
    createElement(ExamUploadSection, {
      examType: formType,
      title,
      slots,
      offeringId: 'offering-1',
      isCard: false,
      onDeleteDocument: () => {},
      ...props,
    })
  ));
};

const synced = (documentType, props = {}) => ({
  _id: 'sample-id', documentType, status: 'synced', fileFormat: 'docx',
  filename: 'Best Student Copy.docx', version: 2, sizeBytes: 1024,
  googleDriveWebViewLink: 'https://example.invalid/authorized-link', ...props,
});

test('renders precisely the three named slots for each category', () => {
  const prefixes = { ASSESS_QUIZ: 'QUIZ', ASSESS_ASSIGN: 'ASSIGNMENT', ASSESS_PROJECT: 'CCP' };
  for (const [formType, prefix] of Object.entries(prefixes)) {
    const { slots } = courseFiles.ASSESSMENT_SAMPLE_PANELS[formType];
    assert.deepEqual(slots.map((slot) => slot.documentType),
      ['BEST', 'AVERAGE', 'WORST'].map((label) => `${prefix}_${label}_COPY`));
    const html = panel(formType);
    assert.equal((html.match(/data-testid="exam-slot-/g) || []).length, 3);
    for (const label of ['Best', 'Average', 'Worst']) assert.match(html, new RegExp(`>${label}</h4>`));
    assert.match(html, /Not Started \(0\/3\)/);
    assert.match(html, /Upload Document/);
  }
});

test('each assessment row counts only its own slots and ignores legacy or other-offering samples', () => {
  for (const assessmentType of ['ASSESS_QUIZ', 'ASSESS_ASSIGN']) {
    const { slots } = courseFiles.ASSESSMENT_SAMPLE_PANELS[assessmentType];
    const label = assessmentType === 'ASSESS_QUIZ' ? 'Quiz' : 'Assignment';
    const records = slots.flatMap(({ documentType }, index) => [
      synced(documentType, { _id: `a-${index}`, courseOffering: 'offering-1', instanceName: 'a' }),
      synced(documentType, { _id: `legacy-${index}`, courseOffering: 'offering-1', instanceName: '', filename: 'Legacy copy' }),
      synced(documentType, { _id: `other-${index}`, courseOffering: 'offering-2', instanceName: 'b' }),
    ]);
    const htmlFor = (assessment, files = records) => renderToStaticMarkup(createElement(AssessmentSampleDocuments, {
      assessmentType, assessment, offeringId: 'offering-1', label, courseFiles: files, readOnly: true,
    }));
    assert.match(htmlFor({ _id: 'a', courseOffering: 'offering-1' }), /Student Copies \(3\/3\)/);
    assert.match(htmlFor({ _id: 'b', courseOffering: 'offering-1' }), /Student Copies \(0\/3\)/);
    assert.match(htmlFor({ _id: 'a', courseOffering: 'offering-1' }, records.filter(({ _id }) => _id !== 'a-0')),
      /Student Copies \(2\/3\)/);
    assert.equal(htmlFor({ _id: 'unlinked', courseOffering: null }), '');
    const legacy = renderToStaticMarkup(createElement(ToastContext.Provider, { value: {} },
      createElement(LegacyAssessmentSamples, {
        assessmentType, offeringId: 'offering-1', courseFiles: records, readOnly: true,
      })
    ));
    assert.equal((legacy.match(/Legacy copy/g) || []).length, 3);
    assert.doesNotMatch(legacy, /authorized-link/);
  }
});

test('reports independent progress from 0/3 to 3/3, excluding drafts and generated files', () => {
  const { ASSESSMENT_SAMPLE_PANELS, getUploadedSampleCount } = courseFiles;
  for (const [formType, { slots }] of Object.entries(ASSESSMENT_SAMPLE_PANELS)) {
    for (let count = 0; count <= 3; count++) {
      const files = [
        ...slots.slice(0, count).map(({ documentType }) => synced(documentType)),
        ...Object.keys(ASSESSMENT_SAMPLE_PANELS).map((type) => synced(type)),
        synced('CCP'),
        synced('MIDTERM_BEST_COPY'),
        ...slots.map(({ documentType }) => synced(documentType, { status: 'draft' })),
      ].reverse();
      assert.equal(getUploadedSampleCount(slots, files), count);
      assert.match(panel(formType, { courseFiles: files }), new RegExp(`\\(${count}/3\\)`));
    }
  }
});

test('displays uploaded metadata, replacement, delete and authorized Drive links', () => {
  const html = panel('ASSESS_QUIZ', { courseFiles: [synced('QUIZ_BEST_COPY')] });
  assert.match(html, /Best Student Copy\.docx/);
  assert.match(html, /Version 2/);
  assert.match(html, /Replace Document/);
  assert.match(html, /Delete/);
  assert.match(html, /href="https:\/\/example\.invalid\/authorized-link"/);
});

test('read-only sample panels show metadata and omit all write controls and Drive links', () => {
  const html = panel('ASSESS_QUIZ', { courseFiles: [synced('QUIZ_BEST_COPY')], readOnly: true });
  assert.match(html, /Best Student Copy\.docx/);
  assert.match(html, /In Progress \(1\/3\)/);
  assert.doesNotMatch(html, /Upload Document|Replace Document|Delete|authorized-link|type="file"/);
  assert.doesNotMatch(panel('ASSESS_QUIZ', {
    courseFiles: [synced('QUIZ_BEST_COPY', { googleDriveWebViewLink: null })],
  }), /View in Drive/);
});

test('uses existing multipart and generated-document endpoints without combining their payloads', async (t) => {
  const post = t.mock.method(api, 'post', async () => ({ data: { success: true } }));
  const pdf = new File(['example'], 'sample.pdf', { type: 'application/pdf' });
  await courseFiles.uploadAssessmentSample('offering-1', 'QUIZ_BEST_COPY', pdf, 'quiz-1');
  await courseFiles.uploadAssessmentSample('offering-1', 'ASSIGNMENT_WORST_COPY', pdf, 'assignment-2');
  await courseFiles.uploadAssessmentSample('offering-1', 'CCP_BEST_COPY', pdf);
  await courseFiles.syncQuizDocument('offering-1', 'quiz-1');
  await courseFiles.syncAssignmentDocument('offering-1', 'assignment-1');
  await courseFiles.syncProjectDocument('offering-1');
  const [url, form, options] = post.mock.calls[0].arguments;
  assert.equal(url, '/course-files/upload/offering-1');
  assert.deepEqual([...form.keys()], ['file', 'documentType', 'assessmentId']);
  assert.equal(form.get('documentType'), 'QUIZ_BEST_COPY');
  assert.equal(form.get('assessmentId'), 'quiz-1');
  assert.equal(post.mock.calls[1].arguments[1].get('assessmentId'), 'assignment-2');
  assert.equal(post.mock.calls[2].arguments[1].has('assessmentId'), false);
  assert.equal(form.get('file').name, 'sample.pdf');
  assert.equal(options.headers['Content-Type'], 'multipart/form-data');
  assert.deepEqual(post.mock.calls.slice(3).map(({ arguments: [path] }) => path), [
    '/course-files/sync/quiz/offering-1/quiz-1',
    '/course-files/sync/assignment/offering-1/assignment-1',
    '/course-files/sync/project/offering-1',
  ]);
});

test('fetches sample metadata separately from the generated Quiz and Assignment files', async (t) => {
  const get = t.mock.method(api, 'get', async () => ({ data: { data: [] } }));
  await courseFiles.getAssessmentSampleFiles('offering-1', 'ASSESS_QUIZ');
  await courseFiles.getOfferingFiles('offering-1', 'ASSESS_QUIZ');
  assert.deepEqual(get.mock.calls.map(({ arguments: args }) => args), [
    ['/course-files/offering/offering-1', { params: { assessmentType: 'ASSESS_QUIZ' } }],
    ['/course-files/offering/offering-1?documentType=ASSESS_QUIZ'],
  ]);
});

test('Midterm and Final still render four slots, use the exam endpoint and show no Delete control', async (t) => {
  for (const examType of ['MIDTERM', 'FINAL']) {
    const html = renderToStaticMarkup(createElement(ToastContext.Provider, { value: {} },
      createElement(ExamUploadSection, { examType, offeringId: 'offering-1', isCard: false })
    ));
    assert.equal((html.match(/data-testid="exam-slot-/g) || []).length, 4);
    assert.match(html, /Not Started \(0\/4\)/);
    assert.match(html, /Exam Paper/);
    assert.doesNotMatch(html, /Delete/);
  }
  const post = t.mock.method(api, 'post', async () => ({ data: { success: true } }));
  await courseFiles.uploadExamDocument('offering-1', 'MIDTERM_BEST_COPY', new File(['example'], 'sample.pdf'));
  assert.equal(post.mock.calls[0].arguments[0], '/course-files/upload/exam/offering-1');
});
