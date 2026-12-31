import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { stubCommand } from '../test-utils/stub-command.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const parsedWorkflow = YAML.parse(workflow);

test('standalone theme is applied after tests and before auditing and packaging, with pinned commits everywhere', () => {
  const steps = parsedWorkflow.jobs.verify.steps;
  const indexOfStep = (name) => steps.findIndex((step) => step.name === name);
  const scopeTest = indexOfStep('Test app-scoped runtime worker scope');
  const browserTest = indexOfStep('Test app in a browser');
  const applyTheme = indexOfStep('Apply Neurodesk app theme');
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with.ref, undefined, 'verify checks out the workflow commit before verifying matrix.commit');
  assert.equal(checkout.with['fetch-depth'], 0);
  const pinCheckout = indexOfStep('Check out pinned app version commit');
  assert.ok(pinCheckout > steps.indexOf(checkout) && pinCheckout < scopeTest);
  assert.equal(steps[pinCheckout].env.TARGET_SHA, '${{ matrix.commit }}');
  assert.equal(steps[pinCheckout].env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.match(steps[pinCheckout].run, /git merge-base --is-ancestor "\$TARGET_SHA" "\$WORKFLOW_SHA"/);
  assert.match(steps[pinCheckout].run, /git checkout --detach "\$TARGET_SHA"/);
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
  assert.equal(steps[ensureTools].if, 'matrix.commit != github.sha');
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

  // No matrix.commit || github.sha fallback anywhere in release.yml, and publishing uses release-upload.mjs without --clobber.
  assert.doesNotMatch(workflow, /matrix\.commit\s*\|\|\s*github\.sha/);
  assert.doesNotMatch(workflow, /--clobber/);
  const createRelease = parsedWorkflow.jobs.release.steps.find((step) => step.name === 'Create app release');
  assert.equal(createRelease.env.TARGET_SHA, '${{ matrix.commit }}');
  assert.match(createRelease.run, /node scripts\/release-upload\.mjs/);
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

test('app-plan writes pinned release_apps once through unreleased-apps --plan without GITHUB_OUTPUT parsing', async (t) => {
  const planStep = parsedWorkflow.jobs['app-plan'].steps.find((step) => step.id === 'plan');
  assert.match(planStep.run, /node scripts\/unreleased-apps\.mjs --plan --apps "\$APPS" --base "\$\{BASE_SHA:-HEAD~1\}" --github-output/);
  assert.doesNotMatch(planStep.run, /--attach-commits/);
  assert.doesNotMatch(planStep.run, /GITHUB_SHA/);
  assert.equal(parsedWorkflow.jobs['app-plan'].outputs.unbuilt_releases, '${{ steps.plan.outputs.unbuilt_releases }}');
  assert.equal(parsedWorkflow.jobs['app-plan'].outputs.has_unbuilt_releases, '${{ steps.plan.outputs.has_unbuilt_releases }}');

  const dir = await mkdtemp(join(tmpdir(), 'neurodesk-release-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const qsmblyVersion = JSON.parse(await readFile(join(repoRoot, 'apps/qsmbly/package.json'), 'utf8')).version;

  // Stub gh returning empty releases -> explicit qsmbly writes release_apps exactly once with a pinned 40-hex commit.
  const emptyBin = join(dir, 'empty-gh');
  await mkdir(emptyBin, { recursive: true });
  const emptyStub = stubCommand(emptyBin, 'gh', "process.stdout.write('[]');");
  const outFile = join(dir, 'github-output.txt');
  await execFileAsync(
    process.execPath,
    [join(repoRoot, 'scripts/unreleased-apps.mjs'), '--plan', '--apps', 'qsmbly', '--github-output'],
    { cwd: repoRoot, env: { ...process.env, ...emptyStub, GITHUB_OUTPUT: outFile } },
  );
  const lines = (await readFile(outFile, 'utf8')).trim().split(/\r?\n/);
  const releaseLines = lines.filter((line) => line.startsWith('release_apps='));
  assert.equal(releaseLines.length, 1, 'release_apps must be written exactly once');
  const matrix = JSON.parse(releaseLines[0].slice('release_apps='.length));
  assert.equal(matrix.include.length, 1);
  assert.equal(matrix.include[0].app, 'qsmbly');
  assert.match(matrix.include[0].commit, /^[0-9a-f]{40}$/i);

  // Stub gh returning qsmbly already published with its uploaded web archive -> explicit list fails naming qsmbly.
  const pubBin = join(dir, 'pub-gh');
  await mkdir(pubBin, { recursive: true });
  const published = [{
    tag_name: `qsmbly-v${qsmblyVersion}`,
    draft: false,
    prerelease: false,
    assets: [{ name: `qsmbly-${qsmblyVersion}-web.zip`, state: 'uploaded' }],
  }];
  const pubStub = stubCommand(pubBin, 'gh', `process.stdout.write(${JSON.stringify(JSON.stringify(published))});`);
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [join(repoRoot, 'scripts/unreleased-apps.mjs'), '--plan', '--apps', 'qsmbly', '--github-output'],
      { cwd: repoRoot, env: { ...process.env, ...pubStub, GITHUB_OUTPUT: join(dir, 'should-not-pass.txt') } },
    ),
    new RegExp(`qsmbly@${qsmblyVersion.replaceAll('.', '\\.')}`),
  );
});

test('app-plan --release refuses planner fallbacks (invalid base, zero base, equal base, broken workspace graph)', async (t) => {
  const env = { ...process.env, GITHUB_EVENT_PATH: '', GITHUB_OUTPUT: '' };
  const runPlan = (args, cwd = repoRoot) => spawnSync(
    process.execPath,
    [join(cwd, 'scripts/app-plan.mjs'), ...args],
    { cwd, encoding: 'utf8', env },
  );

  // Invalid base ref -> refuses instead of releasing the whole catalog.
  const badBase = runPlan(['--release', '--base', 'nonexistent-ref-000000', '--head', 'HEAD']);
  assert.notEqual(badBase.status, 0);
  assert.match(badBase.stderr, /Refusing to fall back to the whole catalog for --release/);

  // Zero base SHA -> refuses.
  const zeroBase = runPlan(['--release', '--base', '0'.repeat(40), '--head', 'HEAD']);
  assert.notEqual(zeroBase.status, 0);
  assert.match(zeroBase.stderr, /invalid --base/);

  // Equal base (HEAD..HEAD) -> refuses.
  const equalBase = runPlan(['--release', '--base', 'HEAD', '--head', 'HEAD']);
  assert.notEqual(equalBase.status, 0);
  assert.match(equalBase.stderr, /point to the same commit/);

  // Control: without --release (ci.yml), equal base still falls back to the full catalog.
  const ciEqual = runPlan(['--base', 'HEAD', '--head', 'HEAD']);
  assert.equal(ciEqual.status, 0, ciEqual.stderr);
  assert.equal(JSON.parse(ciEqual.stdout).all_apps, 'true');

  // Unreadable workspace graph -> --release refuses while CI keeps falling back.
  const broken = await mkdtemp(join(tmpdir(), 'neurodesk-broken-graph-'));
  t.after(() => rm(broken, { recursive: true, force: true }));
  await symlink(join(repoRoot, 'node_modules'), join(broken, 'node_modules'), 'junction');
  for (const rel of ['scripts', 'registry', '.github/workflows/ci.yml', '.github/actions/build-composite/action.yml', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    await cp(join(repoRoot, rel), join(broken, rel), { recursive: true });
  }
  const ciWorkflow = YAML.parse(await readFile(join(broken, '.github/workflows/ci.yml'), 'utf8'));
  delete ciWorkflow.jobs['app-tests'];
  await writeFile(join(broken, '.github/workflows/ci.yml'), YAML.stringify(ciWorkflow));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: broken, encoding: 'utf8' });
  git('init', '-q');
  git('add', 'pnpm-workspace.yaml');
  git('commit', '-qm', 'base');
  await mkdir(join(broken, 'apps/qsmbly'), { recursive: true });
  await writeFile(join(broken, 'apps/qsmbly/package.json'), '{"version":"0.1.20261231"}\n');
  git('add', 'apps/qsmbly/package.json');
  git('commit', '-qm', 'edit app');

  const releaseBroken = runPlan(['--release', '--base', 'HEAD~1', '--head', 'HEAD'], broken);
  assert.notEqual(releaseBroken.status, 0);
  assert.match(releaseBroken.stderr, /Refusing to fall back to the whole catalog for --release/);

  const ciBroken = runPlan(['--base', 'HEAD~1', '--head', 'HEAD'], broken);
  assert.equal(ciBroken.status, 0, ciBroken.stderr);
  assert.equal(JSON.parse(ciBroken.stdout).all_apps, 'true');
});
