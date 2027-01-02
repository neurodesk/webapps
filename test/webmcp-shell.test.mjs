import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleClosure } from '../scripts/lib/module-closure.mjs';
import { repoRoot } from '../scripts/lib/apps-registry.mjs';
import { COMPUTE_SHELL_COMPONENTS, SHELL_COMPONENTS } from '../scripts/lib/standalone.mjs';

const src = 'packages/components/src/';
const isStagedHeadlessNifti = (file) => file.startsWith('packages/nifti-io/');

test('the automation barrel reaches no browser UI or WebMCP module, so command lines stay off them', () => {
  const closure = moduleClosure(repoRoot, [`${src}automation/index.js`]);
  const reached = closure.filter(file => !file.startsWith(`${src}automation/`) && !file.startsWith(`${src}file-io/`) && !isStagedHeadlessNifti(file));
  assert.deepEqual(reached, []);
});

test('every module the shell copies finds the modules it imports beside it', () => {
  const modules = SHELL_COMPONENTS.filter(name => name.endsWith('.js'));
  const closure = moduleClosure(repoRoot, modules.map(name => `${src}${name}`));
  const outside = closure.filter(file => !file.startsWith(src) && !isStagedHeadlessNifti(file));
  assert.deepEqual(outside, []);
  const local = closure.filter(file => file.startsWith(src)).map(file => file.slice(src.length));
  assert.deepEqual(local.filter(name => !SHELL_COMPONENTS.includes(name)), []);
  const allShell = [...SHELL_COMPONENTS, ...COMPUTE_SHELL_COMPONENTS];
  const computeClosure = moduleClosure(repoRoot, COMPUTE_SHELL_COMPONENTS.filter(name => name.endsWith('.js')).map(name => `${src}${name}`));
  assert.deepEqual(computeClosure.filter(file => !file.startsWith(src) && !isStagedHeadlessNifti(file)), []);
  const computeLocal = computeClosure.filter(file => file.startsWith(src)).map(file => file.slice(src.length));
  assert.deepEqual(computeLocal.filter(name => !allShell.includes(name)), []);
});
