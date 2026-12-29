import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const parsedWorkflow = YAML.parse(workflow);

test('standalone theme is applied after tests and before auditing and packaging', () => {
  const steps = parsedWorkflow.jobs.verify.steps;
  const indexOfStep = (name) => steps.findIndex((step) => step.name === name);
  const scopeTest = indexOfStep('Test app-scoped runtime worker scope');
  const browserTest = indexOfStep('Test app in a browser');
  const applyTheme = indexOfStep('Apply Neurodesk app theme');
  assert.equal(steps.find((step) => step.uses?.startsWith('actions/checkout@')).with.ref, '${{ matrix.commit || github.sha }}');
  const ensureTools = indexOfStep('Ensure the workflow commit is available for catch-up tools');
  const stageLicenses = indexOfStep('Stage app license and notice files');
  const disableAnalytics = indexOfStep('Disable analytics in standalone bundle');
  const auditArtifact = indexOfStep('Enforce standalone artifact budgets');
  const packageBundle = indexOfStep('Package standalone app bundle');

  assert.ok(scopeTest >= 0, 'app-scoped runtime worker-scope test step is missing');
  assert.ok(browserTest >= 0, 'browser test step is missing');
  assert.ok(stageLicenses >= 0, 'license staging step is missing');
  assert.ok(disableAnalytics >= 0, 'standalone analytics removal step is missing');
  assert.equal(steps[scopeTest].if, 'matrix.app_scoped_runtime', 'worker-scope step must be gated by the registry-derived app_scoped_runtime flag, not an app id');

  assert.ok(applyTheme < ensureTools && ensureTools < stageLicenses);
  assert.equal(steps[ensureTools].env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.equal(steps[ensureTools].env.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}');
  const disableStep = steps[disableAnalytics];
  assert.equal(disableStep.env.APP, '${{ matrix.app }}');
  assert.equal(disableStep.env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.match(disableStep.run, /node scripts\/disable-analytics\.mjs --app "\$APP"/);
  assert.match(disableStep.run, /git show "\$\{WORKFLOW_SHA\}:scripts\/disable-analytics\.mjs"/);
  assert.match(disableStep.run, /git show "\$\{WORKFLOW_SHA\}:scripts\/lib\/disable-analytics\.mjs"/);
  assert.match(disableStep.run, /--dir "apps\/\$\{APP\}\/dist"/);

  assert.ok(scopeTest < browserTest, 'worker-scope unit tests must run before browser tests');
  assert.ok(browserTest < applyTheme, 'browser tests can overwrite the themed distribution');
  assert.ok(applyTheme < stageLicenses, 'license staging must run after the themed distribution is assembled');
  assert.ok(stageLicenses < disableAnalytics, 'standalone analytics removal must run after theming and staging');
  assert.ok(disableAnalytics < auditArtifact, 'analytics removal must run before the artifact audit');
  assert.ok(auditArtifact < packageBundle, 'the audited artifact must be the packaged artifact');
});

test('catch-up stages the historical license and source commit even when the checkout predates staging', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'neurodesk-catchup-licenses-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = async (...args) => (await execFileAsync('git', args, { cwd })).stdout.trim();
  const commit = async (message) => {
    await git('add', 'apps', 'scripts', 'registry');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  await git('init', '-q');
  await git('config', 'core.autocrlf', 'false');
  const app = join(cwd, 'apps', 'me-ica');
  const dist = join(app, 'dist');
  await mkdir(app, { recursive: true });
  await symlink(join(repoRoot, 'node_modules'), join(cwd, 'node_modules'), 'junction');
  for (const path of ['registry/apps.yml', 'scripts/lib/apps-registry.mjs']) {
    await cp(join(repoRoot, path), join(cwd, path));
  }
  await writeFile(join(app, 'package.json'), '{"version":"1.0.20261124"}');
  await writeFile(join(app, 'LICENSE'), 'Historical license');
  const historical = await commit('app release');

  for (const path of ['stage-app-licenses.mjs', 'stage-catchup-licenses.mjs', 'lib/license-staging.mjs']) {
    await cp(join(repoRoot, 'scripts', path), join(cwd, 'scripts', path));
  }
  await writeFile(join(app, 'LICENSE'), 'New license');
  const current = await commit('add release tooling');
  const step = parsedWorkflow.jobs.verify.steps.find(({ name }) => name === 'Stage app license and notice files');
  assert.equal(step.env.APP, '${{ matrix.app }}');
  assert.equal(step.env.WORKFLOW_SHA, '${{ github.sha }}');
  const stage = () => execFileAsync('bash', ['-eo', 'pipefail', '-c', step.run], {
    cwd, env: { ...process.env, APP: 'me-ica', WORKFLOW_SHA: current, GITHUB_SHA: current },
  });
  await git('checkout', '-q', historical);
  await stage();
  assert.equal(await readFile(join(dist, 'LICENSE'), 'utf8'), 'Historical license');
  assert.ok((await readFile(join(dist, 'CORRESPONDING-SOURCE.txt'), 'utf8')).includes(`/tree/${historical}/apps/me-ica`));
  assert.equal(await git('rev-parse', 'HEAD'), historical);
  assert.equal(await git('status', '--porcelain', '--', 'scripts', 'registry'), '');

  // No other commit may borrow a missing license from the workflow checkout.
  await rm(join(app, 'LICENSE'));
  await assert.rejects(stage(), /no LICENSE file resolved for non-MIT app/);
  await git('restore', 'apps/me-ica/LICENSE');
  await git('checkout', '-q', current);
  await stage();
  assert.equal(await readFile(join(dist, 'LICENSE'), 'utf8'), 'New license');
  assert.ok((await readFile(join(dist, 'CORRESPONDING-SOURCE.txt'), 'utf8')).includes(`/tree/${current}/apps/me-ica`));
});

test('extracted disable-analytics tooling runs standalone against a historical app checkout without repo dependencies', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'neurodesk-catchup-release-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  // Mirrors the apps=unreleased catch-up path in release.yml: the two scripts are
  // extracted from WORKFLOW_SHA into a temp directory outside the repo (no node_modules
  // and no scripts/lib/apps-registry.mjs) and run with --dir against the historical dist.
  const toolDir = join(scratch, 'tool');
  await mkdir(join(toolDir, 'lib'), { recursive: true });
  await cp(join(repoRoot, 'scripts', 'disable-analytics.mjs'), join(toolDir, 'disable-analytics.mjs'));
  await cp(join(repoRoot, 'scripts', 'lib', 'disable-analytics.mjs'), join(toolDir, 'lib', 'disable-analytics.mjs'));

  const historicalDist = join(scratch, 'historical-repo', 'apps', 'musclemap', 'dist');
  await mkdir(historicalDist, { recursive: true });
  await writeFile(
    join(historicalDist, 'index.html'),
    '<!doctype html><html><head><script type="module" src="./app-shell.js" data-neurodesk-app-shell data-ga4-measurement-id="G-4Z9774J59Y" data-analytics-href="./analytics.js"></script></head><body></body></html>',
  );
  await cp(join(repoRoot, 'packages', 'analytics', 'src', 'index.js'), join(historicalDist, 'analytics.js'));

  await execFileAsync(process.execPath, [
    join(toolDir, 'disable-analytics.mjs'),
    '--dir', historicalDist,
  ], { cwd: scratch });

  const html = await readFile(join(historicalDist, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /data-ga4-measurement-id|G-4Z9774J59Y/i);
  assert.match(html, /data-analytics-href="\.\/analytics\.js"/);

  const stub = await import(`${pathToFileURL(join(historicalDist, 'analytics.js')).href}?t=${Date.now()}`);
  assert.equal(stub.isTrackingAllowed(), false);
  assert.deepEqual(stub.initAnalytics('G-4Z9774J59Y'), { enabled: false, reason: 'standalone' });
});
