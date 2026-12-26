import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import YAML from 'yaml';

const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const parsedWorkflow = YAML.parse(workflow);

test('standalone theme is applied after tests and before auditing and packaging', () => {
  const steps = parsedWorkflow.jobs.verify.steps;
  const indexOfStep = (name) => steps.findIndex((step) => step.name === name);
  const scopeTest = indexOfStep('Test app-scoped runtime worker scope');
  const browserTest = indexOfStep('Test app in a browser');
  const applyTheme = indexOfStep('Apply Neurodesk app theme');
  const stageLicenses = indexOfStep('Stage app license and notice files');
  const disableAnalytics = indexOfStep('Disable analytics in standalone bundle');
  const auditArtifact = indexOfStep('Enforce standalone artifact budgets');
  const packageBundle = indexOfStep('Package standalone app bundle');

  assert.ok(scopeTest >= 0, 'app-scoped runtime worker-scope test step is missing');
  assert.ok(browserTest >= 0, 'browser test step is missing');
  assert.ok(stageLicenses >= 0, 'license staging step is missing');
  assert.ok(disableAnalytics >= 0, 'standalone analytics removal step is missing');
  assert.equal(steps[scopeTest].if, 'matrix.app_scoped_runtime', 'worker-scope step must be gated by the registry-derived app_scoped_runtime flag, not an app id');
  assert.equal(steps[disableAnalytics].run.trim(), 'node scripts/disable-analytics.mjs --app ${{ matrix.app }}');
  assert.ok(scopeTest < browserTest, 'worker-scope unit tests must run before browser tests');
  assert.ok(browserTest < applyTheme, 'browser tests can overwrite the themed distribution');
  assert.ok(applyTheme < stageLicenses, 'license staging must run after the themed distribution is assembled');
  assert.ok(stageLicenses < disableAnalytics, 'standalone analytics removal must run after theming and staging');
  assert.ok(disableAnalytics < auditArtifact, 'analytics removal must run before the artifact audit');
  assert.ok(auditArtifact < packageBundle, 'the audited artifact must be the packaged artifact');
});
