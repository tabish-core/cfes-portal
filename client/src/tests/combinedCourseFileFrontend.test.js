import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

let vite;
let api;
let downloadCombinedCourseFile;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
  });
  ({ default: api } = await vite.ssrLoadModule('/src/api/axios.js'));
  ({ downloadCombinedCourseFile } = await vite.ssrLoadModule('/src/services/courseFile.service.js'));
});

after(async () => { await vite?.close(); });

test('shows a course-offering download with loading and accessible error feedback', async () => {
  const source = await readFile(new URL('../pages/faculty/CourseFileChecklist.jsx', import.meta.url), 'utf8');
  assert.match(source, /String\(offering\?\._id\) === offeringId && !crossDepartmentView && \(/);
  assert.match(source, /isLoading=\{downloadingCombinedPdf\}/);
  assert.match(source, /Generating combined PDF…' : 'Download Combined PDF'/);
  assert.match(source, /await downloadCombinedCourseFile\(offeringId, courseInfo.courseCode\)/);
  assert.match(source, /role="alert">\{combinedPdfError\}/);
});

test('downloads a PDF attachment from the selected offering and releases its URL', async (context) => {
  const blob = new Blob(['%PDF-1.7'], { type: 'application/pdf' });
  const link = { click: context.mock.fn(), remove: context.mock.fn() };
  const revokeObjectURL = context.mock.fn();
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = {
    URL: { createObjectURL: context.mock.fn(() => 'blob:course-file'), revokeObjectURL },
    setTimeout: (callback) => callback(),
  };
  globalThis.document = { createElement: () => link, body: { appendChild: context.mock.fn() } };
  context.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
  const get = context.mock.method(api, 'get', async () => ({ data: blob }));
  await downloadCombinedCourseFile('offering-id', 'CMC 251');
  assert.deepEqual(get.mock.calls[0].arguments, ['/course-files/offering/offering-id/combined-pdf', { responseType: 'blob' }]);
  assert.equal(link.download, 'CMC-251-Combined-Course-File.pdf');
  assert.equal(link.click.mock.callCount(), 1);
  assert.deepEqual(revokeObjectURL.mock.calls[0].arguments, ['blob:course-file']);
});

test('reports the filename and reason from a JSON error returned as a Blob', async (context) => {
  const message = 'Could not include “graded quiz.docx”. The Office file is encrypted or password-protected.';
  const error = Object.assign(new Error('Unprocessable Content'), {
    response: { data: new Blob([JSON.stringify({ message })], { type: 'application/json' }) },
  });
  context.mock.method(api, 'get', async () => { throw error; });
  await assert.rejects(downloadCombinedCourseFile('offering-id', 'CMC251'), { message });
});
