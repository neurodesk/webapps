import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';
import { loadAppsRegistry, repoRoot } from '../scripts/lib/apps-registry.mjs';
import { launchChromium } from '../test-utils/browser-launch.mjs';
import { requireChecked, smokeApps } from '../scripts/lib/smoke-apps.mjs';
import { serveSite } from '../test-utils/serve-site.mjs';
import { asyncifyNeeds, verifyAsyncifyRuntime } from '../test-utils/asyncify-runtime-startup.mjs';
import { betNeeds, verifyQsmBetRuntime } from '../test-utils/qsm-bet-runtime-startup.mjs';
import { parityPeers, verifySharedBinaries } from '../test-utils/shared-binary-startup.mjs';

// A two-element Neg graph: exercise real ORT pthread startup without downloading a scientific model.
const modelBase64 = 'CAcSDGJhY2tlbmQtdGVzdDpBCgsKAXgSAXkiA05lZxIQdGVzdF9uZWdfZXhhbXBsZVoPCgF4EgoKCAgBEgQKAggCYg8KAXkSCgoICAESBAoCCAJCBAoAEA0=';
const registry = await loadAppsRegistry();
// SMOKE_APPS narrows every gate below to the apps it lists, and the apps each gate compares them
// with or reads files from; without it each covers the catalogue.
const selection = smokeApps(registry.apps);
const { apps } = selection;
const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
function gate(name, needs) {
  const gated = smokeApps(registry.apps, process.env.SMOKE_APPS, needs);
  if (gated.added.length) console.log(`${name} also runs ${gated.added.join(', ')}, which it compares the listed apps with or reads files from`);
  return gated;
}
const site = process.env.BASE_URL ? null : await serveSite(join(repoRoot, 'dist'), { isolationHeaders: false });
const base = `${(process.env.BASE_URL || site.origin).replace(/\/$/, '')}/`;
const browser = await launchChromium();
const failures = [];
let tested = 0;
const workersEnv = Number(process.env.RUNTIME_STARTUP_WORKERS || 2);
const workerCount = Number.isInteger(workersEnv) && workersEnv >= 1 ? workersEnv : 2;
const formatSeconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
try {
  const ortStart = Date.now();
  const workerApps = [];
  for (const app of apps) {
    try {
      await readFile(join(repoRoot, 'apps', app.id, 'web/js/inference-worker.js'), 'utf8');
      workerApps.push(app);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
  }
  let nextIndex = 0;
  const runWorker = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= workerApps.length) return;
      const app = workerApps[index];
      const workerUrl = new URL(`${app.path}/js/inference-worker.js`, base).href;
      let context;
      try {
        context = await browser.newContext();
        const response = await context.request.get(workerUrl);
        assert.ok(response.ok(), `${workerUrl}: HTTP ${response.status()}`);
        const source = await response.text();
        const modulePath = source.match(/import \* as ort from ['"]([^'"]+)['"]/)?.[1];
        assert.ok(modulePath, `${app.id}: missing ORT import`);
        const assignment = source.match(/ort\.env\.wasm\.wasmPaths\s*=\s*[^;]+;/)?.[0];
        assert.ok(assignment, `${app.id}: missing WASM path configuration`);
        const binaryManifestPath = source.match(/import\s+\w+\s+from\s+['"]([^'"]*browser-runtime\.manifest\.json)['"]/)?.[1];
        let runtimeBinary;
        let fetchModelUrl;
        if (binaryManifestPath) {
          const manifestResponse = await context.request.get(new URL(binaryManifestPath, workerUrl).href);
          assert.ok(manifestResponse.ok(), `${app.id}: runtime manifest HTTP ${manifestResponse.status()}`);
          runtimeBinary = await manifestResponse.json();
          assert.match(runtimeBinary.sha256, /^[a-f0-9]{64}$/);
          assert.ok(Number.isSafeInteger(runtimeBinary.bytes) && runtimeBinary.bytes > 0);
          const sharedWorkerPath = source.match(/from\s+['"]([^'"]+\/worker\/index\.js)['"]/)?.[1];
          assert.ok(sharedWorkerPath, `${app.id}: missing shared model downloader`);
          fetchModelUrl = new URL(sharedWorkerPath, workerUrl).href;
        }
        const config = { ort: { env: { wasm: {} } }, self: { location: { href: workerUrl } }, URL };
        vm.runInNewContext(assignment, config);
        const page = await context.newPage();
        await page.goto(new URL(`${app.path}/`, base).href, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await page.waitForFunction(() => crossOriginIsolated && navigator.serviceWorker.controller !== null);
        const result = await page.evaluate(async (settings) => {
          const source = `import * as ort from ${JSON.stringify(settings.moduleUrl)};
            onmessage = async ({data}) => {
              try {
                ort.env.wasm.numThreads = 2;
                ort.env.wasm.wasmPaths = data.wasmPaths;
                if (data.runtimeBinary) {
                  const {fetchModel} = await import(data.fetchModelUrl);
                  const binary = data.runtimeBinary;
                  const bytes = await fetchModel({url: binary.url, cacheKey: binary.url,
                    integrity: {bytes: binary.bytes, sha256: binary.sha256}});
                  ort.env.wasm.wasmBinary = new Uint8Array(bytes);
                  postMessage({type: 'runtime-ready'});
                }
                const model = Uint8Array.from(atob(data.modelBase64), c => c.charCodeAt(0));
                const session = await ort.InferenceSession.create(model, {executionProviders: ['wasm']});
                const output = await session.run({x: new ort.Tensor('float32', new Float32Array([1, -2]), [2])});
                postMessage({values: Array.from(output.y.data), threads: ort.env.wasm.numThreads});
                await session.release();
              } catch (error) { postMessage({error: String(error)}); }
            };`;
          const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
          const worker = new Worker(url, { type: 'module' });
          try {
            return await new Promise((resolve, reject) => {
              let timer = setTimeout(() => reject(new Error(settings.runtimeBinary
                ? 'Pinned runtime download timed out after 120s'
                : 'Threaded model loading timed out after 30s')), settings.runtimeBinary ? 120_000 : 30_000);
              worker.onmessage = ({data}) => {
                clearTimeout(timer);
                if (data.type === 'runtime-ready') {
                  timer = setTimeout(() => reject(new Error('Threaded model loading timed out after 30s')), 30_000);
                  return;
                }
                data.error ? reject(new Error(data.error)) : resolve(data);
              };
              worker.onerror = event => {
                clearTimeout(timer);
                reject(new Error(event.message));
              };
              worker.postMessage(settings);
            });
          } finally {
            worker.terminate();
            URL.revokeObjectURL(url);
          }
        }, { moduleUrl: new URL(modulePath, workerUrl).href, wasmPaths: config.ort.env.wasm.wasmPaths, modelBase64, runtimeBinary, fetchModelUrl });
        assert.deepEqual(result, { values: [-1, 2], threads: 2 });
        tested += 1;
        console.log(`PASS ${app.id}: built runtime loaded a model and ran inference with two threads`);
      } catch (error) {
        failures.push(`${app.id}: ${error.message}`);
      } finally {
        if (context) {
          try {
            await context.close();
          } catch (closeError) {
            failures.push(`${app.id}: context.close failed: ${closeError.message}`);
          }
        }
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(workerCount, workerApps.length) }, runWorker));
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      failures.push(`worker rejected: ${outcome.reason?.message || String(outcome.reason)}`);
    }
  }
  console.log(`TIMING ORT workers (${tested} apps, ${Math.min(workerCount, workerApps.length)} workers): ${formatSeconds(Date.now() - ortStart)}`);
  assert.equal(failures.length, 0, failures.join('\n'));
  const asyncifyStart = Date.now();
  const asyncify = await verifyAsyncifyRuntime({ browser, base, apps: gate('Asyncify startup', asyncifyNeeds(registry)).apps, repoRoot });
  console.log(`TIMING Asyncify startup (${asyncify} apps): ${formatSeconds(Date.now() - asyncifyStart)}`);
  const betStart = Date.now();
  const qsmBet = await verifyQsmBetRuntime({ browser, repoRoot, apps: gate('BET startup', betNeeds).apps });
  console.log(`TIMING BET startup (${qsmBet} apps): ${formatSeconds(Date.now() - betStart)}`);
  const sharedStart = Date.now();
  const peers = gate('Shared binaries', parityPeers(manifest));
  const shared = await verifySharedBinaries({ browser, registry, repoRoot, apps: peers.apps, comparators: peers.added });
  console.log(`TIMING Shared binaries (${shared} apps): ${formatSeconds(Date.now() - sharedStart)}`);
  if (!selection.filtered) {
    assert.ok(tested >= 5, `Expected at least five ONNX worker apps, tested ${tested}`);
    assert.ok(asyncify > 0, 'No asyncify consumers were tested');
    assert.ok(shared > 0, 'No shared WASM family lists consumers');
  }
  requireChecked(tested + asyncify + qsmBet + shared, selection, 'Runtime startup');
} finally {
  await browser.close();
  await site?.close();
}
