import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { appInformationPayload, loadAppInformation } from '../scripts/lib/app-information.mjs';
import { mountAppShell } from '../test-utils/mount-app-shell.mjs';

const source = (...parts) => readFile(join(repoRoot, ...parts), 'utf8');
const exists = async (...parts) => access(join(repoRoot, ...parts)).then(() => true, () => false);
const execFileAsync = promisify(execFile);
const inferenceApps = ['calmar', 'musclemap', 'seedseg', 'spinalcordtoolbox', 'vesselboost'];

test('the workspace and static pages expose one typed shell-control contract', async () => {
  const declarations = await source('packages', 'components', 'src', 'core', 'mountImagingWorkspace.d.ts');
  assert.match(declarations, /controlsContract\?:\s*ShellControlsContract/);
  assert.match(declarations, /ShellTargetSet/);
  assert.match(declarations, /'standalone'/);

  const information = await loadAppInformation(await loadAppsRegistry());
  const pages = [...inferenceApps.map(app => [app, ['apps', app, 'web', 'index.html']]), ['qsmbly', ['apps', 'qsmbly', 'index.html']]];
  for (const [app, path] of pages) {
    const html = await source(...path);
    for (const action of ['about', 'privacy']) {
      assert.match(html, new RegExp(`data-neurodesk-control=["']${action}["']`), `${app}/${action}`);
    }
    assert.doesNotMatch(html, /data-neurodesk-control=["']cite["']|id=["']citationsModal["']/, `${app} leaves Cite to the shell`);
    const window = await mountAppShell({ appId: app, bodyHtml: html, information: appInformationPayload(information, app) });
    window.document.querySelector('[data-neurodesk-shell-control="cite"]').click();
    const cite = window.document.querySelector('.nd-app-dialog[data-dialog="cite"]');
    assert.ok(cite?.hasAttribute('open'), `${app}/cite opens the shared registry dialog`);
    for (const citation of information.apps[app].citations) {
      assert.ok(cite.textContent.includes(citation.title), `${app}/cite includes ${citation.title}`);
    }
    assert.ok(cite.querySelector('a[href="https://doi.org/10.1038/s41592-023-02145-x"]'), `${app}/cite ends with Neurodesk`);
  }
  const qsm = await source('apps', 'qsmbly', 'index.html');
  assert.match(qsm, /data-neurodesk-shell-link=["']more-apps["']/);
  assert.match(qsm, /data-neurodesk-shell-link=["']github["']/);

  const theme = await source('site', 'app-theme.css');
  assert.doesNotMatch(theme, /href\*?=["'][^"']*qsmbly|QSMbly|QSMxT/i);
});

// Pairwise duplicate rules are reported by scripts/audit-shared-imaging.mjs, run below.
test('shared styles have scoped entrypoints', async () => {
  const base = await source('packages', 'components', 'src', 'styles', 'base.css');
  assert.doesNotMatch(base, /--color-|--space-|--radius-|--shadow-|--transition-/);
  await source('packages', 'components', 'src', 'styles', 'inference-workspace.css');
  const imaging = await source('packages', 'components', 'src', 'styles', 'imaging-workspace.css');
  assert.match(imaging, /\.nd-imaging-controls\s*>\s*\.row[\s\S]*?flex:\s*0 0 auto/);
});

test('all ORT workers use shared input and thread policy', async () => {
  for (const app of inferenceApps) {
    const worker = await source('apps', app, 'web', 'js', 'inference-worker.js');
    // resolveWasmThreads is getOptimalWasmThreads plus a check that worker threads can start.
    assert.match(worker, /getOptimalWasmThreads|resolveWasmThreads/);
    assert.doesNotMatch(worker, /function\s+getOptimalWasmThreads\s*\(/);
    assert.doesNotMatch(worker, /navigator\.hardwareConcurrency/);
  }
  const calmarWorker = await source('apps', 'calmar', 'web', 'js', 'inference-worker.js');
  assert.match(calmarWorker, /prepareRasWorkerInput/);
  assert.doesNotMatch(calmarWorker, /function\s+loadStateFromInput\s*\(/);
  const sctWorker = await source('apps', 'spinalcordtoolbox', 'web', 'js', 'inference-worker.js');
  assert.match(sctWorker, /import\s+\{\s*prepareInput,\s*segmentPrepared\s*\}\s+from\s+['"]\.\.\/vendor\/spinalcordtoolbox\/src\/segment\.js['"]/);
  assert.doesNotMatch(sctWorker, /function\s+loadStateFromInput\s*\(/);
  const sctSegment = await source('packages', 'spinalcordtoolbox', 'src', 'segment.js');
  assert.match(sctSegment, /import\s+\{\s*prepareRasWorkerInput\s*\}\s+from\s+['"]@neurodesk\/webapp-components\/worker['"]/);
  assert.match(sctSegment, /prepareRasWorkerInput\(parseNiftiVolume\(inputData, \{ decompress \}\)\)/);
  const vesselWorker = await source('apps', 'vesselboost', 'web', 'js', 'inference-worker.js');
  assert.match(vesselWorker, /import\s+\{\s*createVesselBoostPipeline\s*\}\s+from\s+['"]\.\.\/vendor\/vesselboost\/src\/pipeline\.js['"]/);
  assert.match(vesselWorker, /pipeline\s*=\s*createVesselBoostPipeline\s*\(/);
  assert.doesNotMatch(vesselWorker, /function\s+loadStateFromInput\s*\(/);
  const vesselPipeline = await source('packages', 'vesselboost', 'src', 'pipeline.js');
  assert.match(vesselPipeline, /import\s+\{\s*prepareRasWorkerInput\s*\}\s+from\s+['"]@neurodesk\/webapp-components\/worker['"]/);
  assert.match(vesselPipeline, /prepareRasWorkerInput\s*\(parseNiftiInput\(inputData\)\)/);
  assert.doesNotMatch(vesselPipeline, /function\s+loadStateFromInput\s*\(/);
});

test('QSM uses the shared worker plumbing without exposing a raw worker', async () => {
  const worker = await source('apps', 'qsmbly', 'js', 'qsm-worker-pure.js');
  assert.match(worker, /createWorkerEmitter/);
  assert.match(worker, /installWorkerRouter/);
  assert.doesNotMatch(worker, /self\.onmessage\s*=/);

  const app = await source('apps', 'qsmbly', 'js', 'qsm-app-romeo.js');
  assert.doesNotMatch(app, /getWorker\(\)\.postMessage|\.pipelineRunning\s*=/);
});

test('typed imaging runtimes use their declared shared or pinned owner', async () => {
  const runtimePackage = JSON.parse(await source('packages', 'runtime-support', 'package.json'));
  assert.equal(runtimePackage.exports['./dcm2niix-client'], './src/dcm2niix-client/index.ts');
  assert.equal(runtimePackage.exports['./niimath'].default, './src/niimath/index.js');

  for (const app of ['browserqc', 'deface']) {
    const packageJson = JSON.parse(await source('apps', app, 'package.json'));
    assert.equal(packageJson.dependencies['@neurodesk/runtime-support'], 'workspace:*');
    const main = await source('apps', app, 'src', 'main.ts');
    assert.match(main, /@neurodesk\/runtime-support\/dcm2niix-client/);
    assert.equal(await exists('apps', app, 'src', 'dcm2niix'), false);
    assert.equal(await exists('apps', app, 'src', 'niimath'), false);
  }

  const browserMain = await source('apps', 'browserqc', 'src', 'main.ts');
  assert.match(browserMain, /from ['"]@niivue\/niimath['"]/);

  // Deface runs @neurodesk/deface's pipeline on the vendored niimath build in runtime-support.
  const defaceMain = await source('apps', 'deface', 'src', 'main.ts');
  assert.match(defaceMain, /from ['"]@neurodesk\/deface\/browser['"]/);
  const defaceBrowser = await source('packages', 'deface', 'src', 'browser.js');
  assert.match(defaceBrowser, /from ['"]@neurodesk\/runtime-support\/niimath\/command['"]/);
  assert.equal(runtimePackage.exports['./niimath/command'].default, './src/niimath/command.js');
});

test('the reusable convergence audit is wired into the repository test suite', async () => {
  const packageJson = JSON.parse(await source('package.json'));
  assert.match(packageJson.scripts['audit:convergence'], /audit-shared-imaging/);
  await source('scripts', 'audit-shared-imaging.mjs');
  await execFileAsync(process.execPath, ['scripts/audit-shared-imaging.mjs'], { cwd: repoRoot });
});
