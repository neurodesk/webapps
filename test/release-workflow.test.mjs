import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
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

test('apps=unreleased attaches pinned version commits and refuses missing or HEAD commits', async (t) => {
  const planStep = parsedWorkflow.jobs['app-plan'].steps.find((step) => step.id === 'plan');
  assert.match(planStep.run, /node scripts\/unreleased-apps\.mjs --attach-commits/);
  assert.doesNotMatch(planStep.run, /GITHUB_SHA/, 'apps=unreleased must never fall back to GITHUB_SHA');

  const dir = await mkdtemp(join(tmpdir(), 'neurodesk-attach-commits-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attach = (outputFile, commits) => execFileAsync(
    process.execPath,
    [join(repoRoot, 'scripts/unreleased-apps.mjs'), '--attach-commits'],
    {
      cwd: repoRoot,
      env: { ...process.env, GITHUB_OUTPUT: outputFile, UNTAGGED_COMMITS: JSON.stringify(commits) },
    },
  );

  const sha = 'a'.repeat(40);
  const validOut = join(dir, 'valid.out');
  await writeFile(validOut, `release_apps=${JSON.stringify({ include: [{ app: 'qsmbly' }] })}\nhas_release_apps=true\n`);
  await attach(validOut, { qsmbly: sha });
  const lines = (await readFile(validOut, 'utf8')).trim().split(/\r?\n/);
  assert.deepEqual(JSON.parse(lines.at(-1).slice('release_apps='.length)), { include: [{ app: 'qsmbly', commit: sha }] });

  const missingOut = join(dir, 'missing.out');
  await writeFile(missingOut, `release_apps=${JSON.stringify({ include: [{ app: 'qsmbly' }, { app: 'brain-extraction' }] })}\nhas_release_apps=true\n`);
  await assert.rejects(attach(missingOut, { qsmbly: sha }), /brain-extraction/);

  const headOut = join(dir, 'head.out');
  await writeFile(headOut, `release_apps=${JSON.stringify({ include: [{ app: 'qsmbly' }] })}\nhas_release_apps=true\n`);
  await assert.rejects(attach(headOut, { qsmbly: 'HEAD' }), /qsmbly \(HEAD\)/);

  const emptyOut = join(dir, 'empty.out');
  const emptyText = `release_apps=${JSON.stringify({ include: [{ app: '__none__' }] })}\nhas_release_apps=false\n`;
  await writeFile(emptyOut, emptyText);
  await attach(emptyOut, {});
  assert.equal(await readFile(emptyOut, 'utf8'), emptyText);
});

test('release and dispatch-native jobs extract retried release helpers from WORKFLOW_SHA for historical checkouts', async (t) => {
  const releaseSteps = parsedWorkflow.jobs.release.steps;
  const ensureTools = releaseSteps.findIndex((step) => step.name === 'Ensure the workflow commit is available for catch-up tools');
  const createRelease = releaseSteps.findIndex((step) => step.name === 'Create app release');
  const startNative = releaseSteps.findIndex((step) => step.name === 'Start the signed native build');
  assert.ok(ensureTools >= 0 && ensureTools < createRelease && createRelease < startNative);
  assert.equal(releaseSteps[createRelease].env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.match(releaseSteps[createRelease].run, /node scripts\/publish-app-release\.mjs/);
  assert.match(releaseSteps[createRelease].run, /git archive "\$WORKFLOW_SHA" scripts\/publish-app-release\.mjs scripts\/lib\/github-release\.mjs/);
  assert.equal(releaseSteps[startNative].env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.match(releaseSteps[startNative].run, /git archive "\$WORKFLOW_SHA" scripts\/dispatch-native-release\.mjs scripts\/lib\/native-releases\.mjs scripts\/lib\/portable-command\.mjs scripts\/lib\/github-release\.mjs/);
  assert.match(releaseSteps[startNative].run, /--root "\$PWD"/);

  const dispatchSteps = parsedWorkflow.jobs['dispatch-native'].steps;
  const dispatchEnsure = dispatchSteps.findIndex((step) => step.name === 'Ensure the workflow commit is available for catch-up tools');
  const redispatch = dispatchSteps.findIndex((step) => step.name === 'Re-dispatch missing signed native builds');
  assert.ok(dispatchEnsure >= 0 && dispatchEnsure < redispatch);
  assert.equal(dispatchSteps[redispatch].env.WORKFLOW_SHA, '${{ github.sha }}');
  assert.match(dispatchSteps[redispatch].run, /git archive "\$WORKFLOW_SHA" scripts\/dispatch-native-release\.mjs scripts\/lib\/native-releases\.mjs scripts\/lib\/portable-command\.mjs scripts\/lib\/github-release\.mjs/);
  assert.match(dispatchSteps[redispatch].run, /--root "\$PWD"/);

  // Run the extracted standalone scripts outside the repository (no node_modules) against a stubbed gh.
  const scratch = await mkdtemp(join(tmpdir(), 'neurodesk-release-tools-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const toolDir = join(scratch, 'tools');
  const binDir = join(scratch, 'bin');
  const historicalRepo = join(scratch, 'historical');
  await mkdir(join(toolDir, 'scripts', 'lib'), { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(join(historicalRepo, 'packages', 'demo'), { recursive: true });
  for (const rel of [
    'scripts/publish-app-release.mjs',
    'scripts/dispatch-native-release.mjs',
    'scripts/lib/github-release.mjs',
    'scripts/lib/native-releases.mjs',
    'scripts/lib/portable-command.mjs',
  ]) {
    await cp(join(repoRoot, rel), join(toolDir, rel));
  }
  await writeFile(join(historicalRepo, 'packages', 'demo', 'release.json'), JSON.stringify({
    app: 'demo',
    run: 'input.nii.gz out',
    targets: { 'linux-x64': { archive: 'tar.gz', executable: 'demo' } },
  }));

  const logFile = join(scratch, 'gh.log');
  const stubEnv = stubCommand(binDir, 'gh', `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');
    if (args[0] === 'release' && args[1] === 'view') {
      process.stderr.write('release not found\\n');
      process.exit(1);
    }
  `);

  const publishResult = await execFileAsync(process.execPath, [
    join(toolDir, 'scripts', 'publish-app-release.mjs'),
    '--tag', 'demo-v0.1.20261230',
    '--target', 'a'.repeat(40),
    '--title', 'demo v0.1.20261230',
    '--archive', 'release-bundle/demo-0.1.20261230-web.zip',
  ], { cwd: historicalRepo, env: { ...process.env, ...stubEnv } });
  assert.match(publishResult.stdout, /demo-v0\.1\.20261230: published/);

  const dispatchResult = await execFileAsync(process.execPath, [
    join(toolDir, 'scripts', 'dispatch-native-release.mjs'),
    '--root', historicalRepo,
    'demo',
    'demo-v0.1.20261230',
  ], { cwd: scratch, env: { ...process.env, ...stubEnv } });
  assert.match(dispatchResult.stdout, /demo: started demo-native\.yml at demo-v0\.1\.20261230/);

  const recorded = (await readFile(logFile, 'utf8')).trim().split(/\r?\n/);
  assert.deepEqual(recorded, [
    'release view demo-v0.1.20261230 --json isDraft,targetCommitish,assets',
    `release create demo-v0.1.20261230 --draft --target ${'a'.repeat(40)} --title demo v0.1.20261230 --generate-notes`,
    'release upload demo-v0.1.20261230 release-bundle/demo-0.1.20261230-web.zip --clobber',
    `release edit demo-v0.1.20261230 --target ${'a'.repeat(40)} --title demo v0.1.20261230 --draft=false`,
    'workflow run demo-native.yml --ref demo-v0.1.20261230 -f publish_release=true',
  ]);
});
