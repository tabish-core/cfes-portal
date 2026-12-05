import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { OBE_REPORT_STEPS, obeError, offeringCisUrl, obeReportPreviewFailure } from '../services/obeWorkspace.service.js';
import { resolveFormTitle, resolveTemplateLink } from '../services/courseNavigation.service.js';

test('preserves selected offering CIS guidance in ordinary and binary responses', async () => {
  const detail = { code: 'missing-cis', message: 'Complete and save the selected offering CIS first.' };
  assert.deepEqual(await obeError({ response: { data: detail } }, 'generic error'), detail);
  assert.deepEqual(await obeError({ response: { data: new Blob([JSON.stringify(detail)]) } }, 'generic error'), detail);
  assert.equal(offeringCisUrl('selected-offering', 'legacy-course'), '/offering/selected-offering/form/CIS');
});

test('retains Course Setup guidance when a saved CIS exists', async () => {
  const detail = { code: 'missing-config', message: 'Complete and save Course Setup.' };
  assert.deepEqual(await obeError({ response: { data: detail } }, 'generic error'), detail);
  const workspace = await readFile(new URL('../pages/faculty/OBEWorkspace.jsx', import.meta.url), 'utf8');
  assert.match(workspace, /stepError\?\.code === 'missing-config'[\s\S]*openStep\('setup'\)/);
  assert.match(workspace, /params: offeringParams/);
});

test('uses offering readiness for the three existing checklist rows and shows the blocking reason', async () => {
  const checklist = await readFile(new URL('../pages/faculty/CourseFileChecklist.jsx', import.meta.url), 'utf8');
  assert.deepEqual(Object.keys(OBE_REPORT_STEPS), ['FMGR', 'CLO', 'GA']);
  assert.match(checklist, /\/obe\/offering\/\$\{offeringId\}\/report-status/);
  const renderedRows = checklist.slice(checklist.indexOf('if (OBE_REPORT_STEPS[item.formType]) {'),
    checklist.indexOf('// Matching synchronized files for this documentType'));
  assert.match(renderedRows, /report\?\.ready/);
  assert.match(renderedRows, /report\?\.message/);
  assert.match(renderedRows, /resolveTemplateLink\(item, offeringId, activeCourseId\)/);
  assert.doesNotMatch(renderedRows, /Open OBE Workspace|\/obe\?/);
  assert.doesNotMatch(renderedRows, /type="checkbox"|Upload File|matchingFiles/);
});

for (const [type, title] of Object.entries({
  FMGR: 'Final Marks and Grade Report', CLO: 'Record of CLO Assessment', GA: 'Record of GA Assessment',
})) {
  test(`${type} opens a titled offering-scoped document form`, async () => {
    assert.equal(resolveFormTitle(type), title);
    assert.equal(resolveTemplateLink({ formType: type }, 'selected', 'other-course'), `/offering/selected/form/${type}`);
    const form = await readFile(new URL('../pages/faculty/CourseForm.jsx', import.meta.url), 'utf8');
    const preview = await readFile(new URL('../components/obe/OBEReportPreview.jsx', import.meta.url), 'utf8');
    assert.match(form, /Object\.hasOwn\(OBE_REPORT_STEPS, formType\)[\s\S]*<OBEReportPreview/);
    assert.match(preview, /offering\/\$\{offeringId\}\/reports\/\$\{reportType\}\/preview/);
    assert.match(preview, /<iframe src=\{preview\.objectUrl\}/);
    assert.match(preview, /This OBE report is not available yet/);
    assert.match(preview, /Complete the OBE Workspace for this offering/);
    assert.match(preview, /<Link to=\{preview\.workspaceUrl\}>Open OBE Workspace<\/Link>/);
    assert.match(preview, /URL\.revokeObjectURL/);
  });
}

test('missing reports give a manual same-offering workspace link and retain the readiness reason', async () => {
  for (const [type, step] of Object.entries(OBE_REPORT_STEPS)) {
    const error = { response: { status: 409, data: new Blob([JSON.stringify({
      code: 'obe-report-unavailable', message: 'Save all marks required for this report.',
    })]) } };
    assert.deepEqual(await obeReportPreviewFailure(error, 'selected', type), {
      code: 'obe-report-unavailable',
      message: 'Save all marks required for this report.', unavailable: true,
      workspaceUrl: `/faculty/offering/selected/obe?step=${step}`,
    });
  }
});

test('unavailable previews retain setup, ambiguity, and authorization responses', async () => {
  for (const [status, code, step] of [
    [409, 'missing-cis', 'setup'],
    [409, 'missing-config', 'setup'],
    [409, 'ambiguous', 'results'],
    [403, undefined, null],
  ]) {
    const state = await obeReportPreviewFailure({ response: { status, data: { code, message: 'Specific reason' } } }, 'selected', 'CLO');
    assert.equal(state.code, code);
    assert.equal(state.message, 'Specific reason');
    assert.equal(state.workspaceUrl, step ? `/faculty/offering/selected/obe?step=${step}` : null);
  }
});
