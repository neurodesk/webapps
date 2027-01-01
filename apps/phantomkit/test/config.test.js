import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import automation from '../automation.json' with { type: 'json' };
import { getPhantomSpec, listPhantomIds } from '@neurodesk/phantomkit';

test('each automated QA protocol resolves the right phantom and vial count', () => {
  const { phantom } = automation.operations['run-qa'].parameters;
  assert.deepEqual(new Set(phantom.enum), new Set(listPhantomIds()));
  const expectedVials = { '120E': 25, SPIRIT: 21, PET: 5 };
  for (const id of phantom.enum) {
    const spec = getPhantomSpec(id);
    assert.equal(spec.id, id);
    assert.equal(spec.vials.length, expectedVials[id], id);
  }
});

test('examples.json entries align with automation.json contract', async () => {
  const examples = JSON.parse(await readFile(new URL('../examples.json', import.meta.url), 'utf8'));
  const op = automation.operations['run-qa'];
  assert.deepEqual(new Set(examples.map((ex) => ex.parameters.phantom)), new Set(op.parameters.phantom.enum));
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
