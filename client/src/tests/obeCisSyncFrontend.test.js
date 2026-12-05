import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readCisSyncResponse } from '../services/obeWorkspace.service.js';

test('Sync from CIS posts a JSON object and keeps the selected offering in the query', async () => {
  const workspace = await readFile(new URL('../pages/faculty/OBEWorkspace.jsx', import.meta.url), 'utf8');
  assert.match(workspace, /api\.post\(`\/obe\/\$\{courseId\}\/sync-from-cis`, \{\}, \{ params: offeringParams \}\)/);
  assert.match(workspace, /readCisSyncResponse\(data\)[\s\S]*if \(error\) \{[\s\S]*setStepError\(error\);\s+return;\s+\}[\s\S]*toast\.success/);
});

test('missing CIS disables sync before any request and keeps the offering CIS link available', async () => {
  const workspace = await readFile(new URL('../pages/faculty/OBEWorkspace.jsx', import.meta.url), 'utf8');
  assert.match(workspace, /syncDisabled = Boolean\(missingCIS \|\| syncing \|\| saving\)/);
  assert.match(workspace, /handleSyncFromCIS = async \(\) => \{\s+if \(syncDisabled\) return;/);
  assert.match(workspace, /onClick=\{handleSyncFromCIS\}\s+disabled=\{syncDisabled\}/);
  assert.match(workspace, /aria-describedby=\{missingCIS \? 'obe-cis-prerequisite' : undefined\}/);
  assert.match(workspace, /<Link to=\{cisUrl\}>Open Course Information Sheet<\/Link>/);
  assert.match(workspace, /if \(error\.code === 'missing-cis'\) setMissingCIS\(error\.message\)/);
});

test('a successful response accepts zero counters', () => {
  const summary = { closSynced: 0, assessmentsCreated: 0, componentsUpdated: 0 };
  assert.deepEqual(readCisSyncResponse({ success: true, data: summary }), { summary });
});

test('empty or incomplete responses show a clear unconfirmed-sync message', () => {
  for (const data of [undefined, null, '', 'null', {}, { success: true, data: null }, { success: true, data: {} }]) {
    const result = readCisSyncResponse(data);
    assert.equal(result.summary, undefined);
    assert.match(result.error.message, /no CIS sync summary/);
  }
});

test('a failure response retains its existing message and code', () => {
  const message = 'Complete and save the Course Information Sheet (CIS) first.';
  const result = readCisSyncResponse({ success: false, code: 'missing-cis', message, data: null });
  assert.deepEqual(result, { error: { code: 'missing-cis', message } });
});
