import { _electron as electron } from '@playwright/test';
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { prepareWorkflow, verifyWorkflow } from './workflows.mjs';
import { diagnosticLines, failureSnapshot, terminateProcessTree } from './smoke-diagnostics.mjs';
import { isTransientDesktopFailure, resolveAppTimeoutMs } from './smoke-timeouts.mjs';
import { failedResponse, observePageDiagnostics } from './page-diagnostics.mjs';
import { verifyBundle } from '../../packages/desktop/src/bundle.js';
import { clickStandalone } from '../../test-utils/standalone-dialog.mjs';

const root = resolve(import.meta.dirname, '../..');
const resources = process.env.NEURODESK_BUNDLE || join(root, 'packages/desktop/resources');
const report = resolve(process.env.NEURODESK_TEST_REPORT || await mkdtemp(join(tmpdir(), 'neurodesk-desktop-report-')));
await mkdir(report, { recursive: true });
await verifyBundle(resources);
const require = createRequire(join(root, 'packages/desktop/package.json'));
const executablePath = process.env.NEURODESK_EXECUTABLE || require('electron');
const bundle = JSON.parse(await readFile(join(resources, 'manifest.json')));
const environment = { ...process.env };
delete environment.ELECTRON_RUN_AS_NODE;
const remoteModels = new Set(Object.values(bundle.assets).filter(asset => asset.remote && asset.kind === 'model').map(asset => asset.sha256));
const results = [];
let modelDownloadTested = false;
const maxAppAttempts = process.env.CI ? 2 : 1;

async function runSingleApp(app) {
  const workflows = Boolean(process.env.NEURODESK_WORKFLOWS);
  const appTimeoutMs = resolveAppTimeoutMs(app.id, {
    workflows,
    envTimeoutMs: process.env.NEURODESK_APP_TIMEOUT_MS,
    syncroTimeoutMs: process.env.SYNCRO_AUTOMATION_TIMEOUT_MS,
  });
  const userData = await mkdtemp(join(tmpdir(), `neurodesk-${app.id}-`));
  const errors = [];
  const missing = [];
  let desktop;
  let progress;
  let deadlineTimer;
  let prepared = null;
  let diagnostics = { requestFailures: [], consoleErrors: [] };
  let timedOut = false;
  try {
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        terminateProcessTree(desktop?.process());
        reject(new Error(`${app.id} timed out after ${Math.round(appTimeoutMs / 1000)}s`));
      }, appTimeoutMs);
    });
    const run = (async () => {
      const nextPrepared = process.env.NEURODESK_WORKFLOWS ? await prepareWorkflow(app.id) : null;
      if (timedOut) {
        await nextPrepared?.close?.().catch(() => {});
        return null;
      }
      prepared = nextPrepared;
      const launched = await electron.launch({
        executablePath,
        args: [...(process.env.NEURODESK_CONTAINER === '1' ? ['--no-sandbox'] : []), ...(process.env.NEURODESK_EXECUTABLE ? [] : [join(root, 'packages/desktop')])],
        env: { ...environment, ...(prepared?.env ?? {}), NEURODESK_BUNDLE: resources, NEURODESK_APP: app.id, NEURODESK_USER_DATA: userData, NEURODESK_DOWNLOADS: join(report, app.id, 'downloads'), NEURODESK_NO_ERROR_DIALOG: '1' },
        timeout: 60000,
      });
      if (timedOut) {
        terminateProcessTree(launched.process());
        let lateCloseTimer;
        await Promise.race([
          launched.close().catch(() => {}),
          new Promise(resolve => { lateCloseTimer = setTimeout(resolve, 2000); }),
        ]).finally(() => clearTimeout(lateCloseTimer));
        return null;
      }
      desktop = launched;
      if (environment.NEURODESK_SMOKE_DIAGNOSTICS === '1') {
        const child = desktop.process();
        for (const channel of ['stdout', 'stderr']) {
          const consume = diagnosticLines(record => console.error(JSON.stringify(record)));
          child[channel]?.on('data', chunk => {
            consume(chunk);
            console.error(JSON.stringify({ time: new Date().toISOString(), event: `electron-${channel}`, bytes: chunk.length }));
          });
        }
        child.on('exit', (code, signal) => console.error(JSON.stringify({ time: new Date().toISOString(), event: 'electron-exit', code, signal })));
      }
      const page = await desktop.firstWindow();
      if (timedOut) return null;
      let reporting = false;
      let previousStatus = '';
      progress = setInterval(async () => {
        if (reporting || !process.env.NEURODESK_WORKFLOWS) return;
        reporting = true;
        try {
          const status = await page.locator('#statusText, #status, #consoleOutput, #technicalConsoleOutput, #technicalLog, #log').allTextContents();
          const text = status.join(' ').slice(-1600);
          if (text !== previousStatus) { console.log(`${app.id} progress: ${text}`); previousStatus = text; }
        } catch { /* The window can close during diagnostic polling; workflow errors are recorded separately. */ } finally { reporting = false; }
      }, 10000);
      diagnostics = observePageDiagnostics(page, { label: app.id });
      page.on('pageerror', error => { console.error(`${app.id} pageerror: ${error.stack || error.message}`); errors.push(error.stack || error.message); });
      page.on('response', response => {
        const failure = failedResponse(response, page);
        if (failure) missing.push(failure);
      });
      await page.waitForLoadState('domcontentloaded');
      if (page.url().startsWith('chrome-error://')) {
        throw new Error(`net::ERR_FAILED: renderer loaded error page (${page.url()})`);
      }
      if (bundle.modelsIncluded === false && !modelDownloadTested && process.env.NEURODESK_CONTAINER !== '1') {
        const candidate = Object.entries(bundle.assets).filter(([url, asset]) => asset.remote && url.endsWith('.onnx')).sort((a, b) => a[1].bytes - b[1].bytes)[0];
        if (candidate) {
          const [url, model] = candidate;
          const bytes = await page.evaluate(async url => {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`Model download failed: ${response.status}`);
            return (await response.arrayBuffer()).byteLength;
          }, url);
          if (bytes !== model.bytes) throw new Error('Downloaded model has the wrong size');
          console.log(`Verified first-use model download: ${url}`);
        }
        modelDownloadTested = true;
      }
      const enter = page.locator('#enterAppButton:visible, #landingLaunch:visible');
      if (await enter.count()) await enter.first().click();
      if (await page.locator('#welcomeLater:visible').count()) await page.locator('#welcomeLater').click();
      await clickStandalone(page);
      await page.locator('#neurodeskStandaloneDialog').waitFor({ state: 'visible' });
      await page.screenshot({ path: join(report, `${app.id}.png`) });
      await page.locator('#neurodeskStandaloneDialog').getByRole('button', { name: 'Close', exact: true }).click();
      // Some verifiers assert their results without returning download metadata.
      const workflow = workflows
        ? await verifyWorkflow(app.id, page, { root, resources, desktop, ...(prepared?.context ?? {}) }) ?? { completed: true }
        : null;
      const blocked = await desktop.evaluate(() => globalThis.neurodeskOffline.blockedRequests);
      // An installed pack serves each model asset in place, so an asset hash in
      // this profile's cache was fetched over the network instead. Slices derived
      // from a packed asset are cached by their own hash and are not downloads.
      const cached = await readdir(join(userData, 'models')).catch(() => []);
      const downloaded = cached.filter(name => remoteModels.has(name)).length;
      if (process.env.NEURODESK_MODELS_DIR && downloaded) errors.push(`Downloaded ${downloaded} models although a model pack is installed`);
      return { app: app.id, passed: !errors.length && !missing.length && !blocked.length, errors, missing, blocked, downloaded, workflow, diagnostics };
    })();
    return await Promise.race([run, deadline]);
  } catch (error) {
    if (desktop && !timedOut && environment.NEURODESK_SMOKE_DIAGNOSTICS === '1') {
      const server = await failureSnapshot(() => desktop.evaluate(() => globalThis.neurodeskOffline?.serverSnapshot?.()));
      console.error(JSON.stringify({ time: new Date().toISOString(), event: server ? 'failure-snapshot' : 'failure-snapshot-unavailable', ...(server ? { server } : {}) }));
    }
    errors.push(error.message);
    return { app: app.id, passed: false, errors, missing, diagnostics, transient: isTransientDesktopFailure(error, { timedOut, workflows, timeoutMs: appTimeoutMs }) };
  } finally {
    clearTimeout(deadlineTimer);
    clearInterval(progress);
    if (desktop && !timedOut && errors.length) {
      try { await (await desktop.firstWindow()).screenshot({ path: join(report, `${app.id}-failure.png`) }); } catch { /* A closed or crashed window cannot provide a screenshot; retain the recorded workflow error. */ }
    }
    if (desktop) {
      const child = desktop.process();
      if (timedOut) terminateProcessTree(child);
      let closeTimer;
      await Promise.race([
        desktop.close().catch(() => {}),
        new Promise(resolve => { closeTimer = setTimeout(resolve, timedOut ? 2000 : 15000); }),
      ]).finally(() => clearTimeout(closeTimer));
      if (timedOut || child?.exitCode === null) terminateProcessTree(child);
    }
    await prepared?.close?.();
  }
}

const requested = process.env.NEURODESK_TEST_APP ? process.env.NEURODESK_TEST_APP.split(',') : null;
const selected = requested ? bundle.apps.filter(app => requested.includes(app.id)) : bundle.apps;
if (requested && selected.length !== requested.length) {
  throw new Error(`Unknown or repeated desktop app in ${requested.join(',')}`);
}
for (const app of selected) {
  let result;
  for (let attempt = 1; attempt <= maxAppAttempts; attempt++) {
    result = await runSingleApp(app);
    if (result.passed || !result.transient || attempt === maxAppAttempts) break;
    console.warn(`::warning title=Desktop smoke retry::${app.id} hit transient error on attempt ${attempt}/${maxAppAttempts}; retrying: ${result.errors.join('; ')}`);
  }
  const { transient: _transient, ...recorded } = result;
  results.push(recorded);
  console.log(JSON.stringify(recorded));
}
await writeFile(join(report, 'startup.json'), `${JSON.stringify(results, null, 2)}\n`);
const exitCode = results.some(result => !result.passed) ? 1 : 0;
await new Promise(resolve => process.stdout.write(`Desktop test report: ${report}\n`, () => resolve()));
process.exit(exitCode);
