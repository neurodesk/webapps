import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

test('standalone theme is applied after tests and before auditing and packaging', () => {
  const scopeTest = workflow.indexOf('- name: Test app-scoped runtime worker scope');
  const browserTest = workflow.indexOf('- name: Test app in a browser');
  const applyTheme = workflow.indexOf('- name: Apply Neurodesk app theme');
  const stageLicenses = workflow.indexOf('- name: Stage app license and notice files');
  const auditArtifact = workflow.indexOf('- name: Enforce standalone artifact budgets');
  const packageBundle = workflow.indexOf('- name: Package standalone app bundle');

  assert.ok(scopeTest >= 0, 'app-scoped runtime worker-scope test step is missing');
  assert.ok(browserTest >= 0, 'browser test step is missing');
  assert.ok(stageLicenses >= 0, 'license staging step is missing');
  assert.ok(scopeTest < browserTest, 'worker-scope unit tests must run before browser tests');
  assert.ok(
    workflow.includes('if: matrix.app_scoped_runtime'),
    'worker-scope step must be gated by the registry-derived app_scoped_runtime flag, not an app id',
  );
  assert.ok(browserTest < applyTheme, 'browser tests can overwrite the themed distribution');
  assert.ok(applyTheme < stageLicenses, 'license staging must run after the themed distribution is assembled');
  assert.ok(stageLicenses < auditArtifact, 'staged licenses must be included in the artifact audit');
  assert.ok(auditArtifact < packageBundle, 'the audited artifact must be the packaged artifact');
});
