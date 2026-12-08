import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { APP } from '../src/config.js';
import { getPhantomSpec, listPhantomIds } from '@neurodesk/phantomkit';

test('config exposes valid app metadata and pinned upstream commit', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(APP.id, 'phantomkit');
  assert.equal(APP.title, 'PhantomKit');
  assert.equal(APP.version, pkg.version);
  assert.match(APP.upstreamCommit, /^[0-9a-f]{40}$/);
  assert.deepEqual(listPhantomIds(), ['120E', 'SPIRIT', 'PET']);
  for (const id of listPhantomIds()) {
    assert.ok(getPhantomSpec(id).vials.length >= 5);
  }
});

test('examples.json entries align with automation.json contract', async () => {
  const examples = JSON.parse(await readFile(new URL('../examples.json', import.meta.url), 'utf8'));
  const automation = JSON.parse(await readFile(new URL('../automation.json', import.meta.url), 'utf8'));
  assert.ok(examples.length >= 3);
  const op = automation.operations['run-qa'];
  for (const ex of examples) {
    assert.ok(ex.files.length >= 1);
    for (const file of ex.files) {
      assert.ok(op.inputs[file.role], `${ex.id}: role ${file.role} must exist in automation.json`);
    }
    for (const param of Object.keys(ex.parameters || {})) {
      assert.ok(op.parameters[param], `${ex.id}: parameter ${param} must exist in automation.json`);
    }
  }
});
