import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveSite } from './serve-site.mjs';
import { syntheticHeadNifti } from './synthetic-head.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

const PROBE = '__sharedBinaryProbe';
// Each shared WASM family is covered here through its `consumers`, or by the check named beside it.
const COVERED_ELSEWHERE = new Map([
  ['ort-web-asyncify-wasm', 'verifyAsyncifyRuntime runs two-thread inference on it in every consumer'],
  ['dcm2niix-jpeg', 'name-matched, so assembly fails on other bytes; test:image-uploads converts DICOM in the composite site'],
  ['hmc-registration-wasm', 'name-matched, so assembly fails on other bytes; shared before this check'],
  ['ants-denoise-wasm', 'name-matched, so assembly fails on other bytes; shared before this check'],
  ['n4-wasm', 'name-matched, so assembly fails on other bytes; shared before this check'],
]);

// Runs inside the worker. It starts the Emscripten factory of the app's own built file, so the binary
// is requested through the URL that file holds, and reports every fetch and pthread the start makes.
async function startFactory(tag, loadFactory) {
  const fetches = [];
  const threadUrls = [];
  const nativeFetch = self.fetch;
  self.fetch = async (...args) => {
    const url = new URL(args[0] instanceof Request ? args[0].url : String(args[0]), self.location.href).href;
    try {
      const response = await nativeFetch(...args);
      fetches.push({ url, status: response.status });
      return response;
    } catch (error) {
      fetches.push({ url, error: String(error) });
      throw error;
    }
  };
  const NativeWorker = self.Worker;
  self.Worker = class extends NativeWorker {
    constructor(url, options) {
      super(url, options);
      threadUrls.push(String(url));
    }
  };
  const report = { fetches, threadUrls, isolated: self.crossOriginIsolated };
  try {
    const factory = await loadFactory();
    const module = await factory({ noInitialRun: true });
    report.instantiated = typeof module === 'object' && module !== null;
  } catch (error) {
    report.error = String(error?.stack ?? error);
  }
  self.postMessage({ [tag]: report });
}

// Runs inside the worker. It segments a volume with MindGrab's published API on the threaded CPU
// backend, loading the model module from the app's own staged copy, and reports every fetch and pthread.
async function segmentOnCpu(tag, { apiUrl, assetPath, model, input }) {
  const fetches = [];
  const threadUrls = [];
  const nativeFetch = self.fetch;
  self.fetch = async (...args) => {
    const url = new URL(args[0] instanceof Request ? args[0].url : String(args[0]), self.location.href).href;
    const response = await nativeFetch(...args);
    fetches.push({ url, status: response.status });
    return response;
  };
  const NativeWorker = self.Worker;
  self.Worker = class extends NativeWorker {
    constructor(url, options) {
      super(url, options);
      threadUrls.push(String(url));
    }
  };
  const report = { fetches, threadUrls, isolated: self.crossOriginIsolated };
  try {
    const { segment } = await import(apiUrl);
    const bytes = Uint8Array.from(atob(input), char => char.charCodeAt(0));
    const result = await segment(bytes, { model, backend: 'cpu', worker: false, gzipOutput: false, assetPath });
    const image = new Uint8Array(result.image);
    const view = new DataView(result.image);
    const offset = view.getFloat32(108, true);
    report.backend = result.backend;
    report.dimensions = [view.getInt16(42, true), view.getInt16(44, true), view.getInt16(46, true)];
    report.labelled = image.subarray(offset).reduce((count, value) => count + (value !== 0), 0);
    report.sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', image))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error) {
    report.error = `${error?.stack ?? error}${error?.log ? `\n${error.log.join('\n')}` : ''}`;
  }
  self.postMessage({ [tag]: report });
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function exists(path) {
  return access(path).then(() => true, () => false);
}

function hasDefaultExport(source) {
  return /export\s+default\s+[\w$]+\s*;/.test(source) || /export\s*\{[^}]*\bas\s+default\b[^}]*\}/.test(source);
}

// Every built module of the app holding a string that resolves to the shared binary, with the string's offset.
async function findLoaders({ dist, app, binaryPath }) {
  const loaders = [];
  const appDist = join(dist, app.path);
  for (const file of await readdir(appDist, { recursive: true })) {
    if (!/\.m?js$/.test(file)) continue;
    const source = await readFile(join(appDist, file), 'utf8');
    const path = `${app.path}/${file.split('\\').join('/')}`;
    for (const match of source.matchAll(/(['"])([^'"\n]*\.wasm)\1/g)) {
      if (new URL(match[2], `https://site.invalid/${path}`).pathname !== `/${binaryPath}`) continue;
      loaders.push({ path, source, offset: match.index });
      break;
    }
  }
  return loaders;
}

// A module exporting the factory is imported as the app imports it. A worker bundle starts the factory
// only inside a scientific job, so a copy served at the bundle's own URL also starts the factory itself.
function probeFor({ loader, index, app }) {
  const start = `(${startFactory.toString()})`;
  if (hasDefaultExport(loader.source)) {
    return {
      path: `${app.path}/__shared_binary_probe_${index}.mjs`,
      source: `${start}(${JSON.stringify(PROBE)}, async () => (await import(${JSON.stringify(`/${loader.path}`)})).default);\n`,
    };
  }
  const factories = [...loader.source.slice(0, loader.offset).matchAll(/async function ([\w$]+)\([\w$]+=\{\}\)\{/g)];
  const factory = factories.at(-1)?.[1];
  assert.ok(factory, `${loader.path}: no probe knows how to start the module that loads the shared binary; add one to test-utils/shared-binary-startup.mjs`);
  return {
    path: loader.path,
    source: `${loader.source}\n${start}(${JSON.stringify(PROBE)}, async () => ${factory});\n`,
  };
}

async function runProbe({ page, workerUrl, timeoutMs = 60_000, message }) {
  return page.evaluate(async ({ workerUrl, tag, timeoutMs, message }) => {
    const worker = new Worker(workerUrl, { type: 'module' });
    if (message) worker.postMessage(message);
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`The module did not finish within ${timeoutMs / 1000}s`)), timeoutMs);
        worker.addEventListener('message', ({ data }) => {
          if (!data?.[tag]) return;
          clearTimeout(timer);
          resolve(data[tag]);
        });
        worker.addEventListener('error', event => {
          clearTimeout(timer);
          reject(new Error(event.message || 'The worker failed to load'));
        });
      });
    } finally {
      worker.terminate();
    }
  }, { workerUrl, tag: PROBE, timeoutMs, message });
}

// A MindGrab threaded CPU binary (`brainchop-<model>.wasm`); the WebGPU and WebGL2 builds end in -gpu and -gl.
const MINDGRAB_CPU_BINARY = /^brainchop-(?!.*-(?:gpu|gl)\.wasm$)([a-z0-9-]+)\.wasm$/;
// Hosted runners finish one CPU segmentation in a few minutes; MindGrab's own CPU limit is 15 minutes.
const SEGMENTATION_TIMEOUT_MS = 16 * 60_000;

// The CPU build is deterministic, so every app that runs the same shared bytes must give the same file.
// A segmentation takes minutes, so by default each app runs one and each binary two or more apps
// share runs in two of them, whose outputs assertParity compares: every app proves its staged modules
// run a shared binary to the end, and the start of every other pair is checked above. `every` runs
// every pair (SHARED_BINARY_EVERY_SEGMENTATION=1). A comparator, an app smokeApps added only as a
// peer, runs just the binaries it shares with another app of the run.
export function segmentationsToRun(segmentations, { comparators = [], every = false } = {}) {
  const listed = segmentations.filter(job => !comparators.includes(job.app.id));
  const needed = segmentations.filter(job => !comparators.includes(job.app.id) || listed.some(other => other.file.sha256 === job.file.sha256));
  return every ? needed : coveringSegmentations(needed);
}

function coveringSegmentations(segmentations) {
  const binariesOf = app => segmentations.filter(job => job.app === app).length;
  const selected = [];
  const covered = new Set();
  for (const sha256 of new Set(segmentations.map(job => job.file.sha256))) {
    const jobs = segmentations.filter(job => job.file.sha256 === sha256).sort((a, b) => binariesOf(a.app) - binariesOf(b.app));
    const ordered = [...jobs.filter(job => !covered.has(job.app)), ...jobs.filter(job => covered.has(job.app))];
    for (const job of ordered.slice(0, 2)) {
      selected.push(job);
      covered.add(job.app);
    }
  }
  for (const job of segmentations) {
    if (covered.has(job.app)) continue;
    selected.push(job);
    covered.add(job.app);
  }
  return selected;
}

// `runs` are finished segmentations: the job, its output's sha256 and a label. A binary that the manifest
// gives two or more consumers must have run in two apps with one output; fewer apps is a failure, never a
// comparison of an output with itself. Returns how many binaries it compared.
export function assertParity(runs) {
  const byBinary = new Map();
  for (const run of runs) byBinary.set(run.job.file.sha256, [...(byBinary.get(run.job.file.sha256) ?? []), run]);
  let compared = 0;
  for (const group of byBinary.values()) {
    const { binaryPath, consumers } = group[0].job;
    if (consumers.length < 2) continue;
    const apps = [...new Set(group.map(run => run.job.app.id))];
    assert.ok(apps.length >= 2, `${binaryPath}: MindGrab parity ran in ${apps.join(', ')} only; it needs a second app of ${consumers.join(', ')} (parityPeers adds one to SMOKE_APPS)`);
    for (const run of group.slice(1)) assert.equal(run.sha256, group[0].sha256, `${run.label}: the output differs from ${group[0].label}`);
    compared += 1;
  }
  return compared;
}

// The `needs` of this check for smokeApps: an app that shares a MindGrab CPU binary with others needs one of
// them, so that its output is compared with another app's. A peer already listed is enough.
export function parityPeers(manifest) {
  const groups = manifest.families
    .filter(family => family.deduplicate)
    .flatMap(family => family.files.filter(file => MINDGRAB_CPU_BINARY.test(file.name)).map(file => file.consumers ?? family.consumers ?? []))
    .filter(consumers => consumers.length >= 2);
  return (id, listed) => [...new Set(groups
    .filter(consumers => consumers.includes(id) && !consumers.some(other => other !== id && listed.has(other)))
    .map(consumers => consumers.find(other => other !== id)))];
}

export function chromiumRevision() {
  const require = createRequire(import.meta.url);
  const playwrightPkg = require.resolve('playwright/package.json');
  const playwrightRequire = createRequire(playwrightPkg);
  const coreDir = dirname(playwrightRequire.resolve('playwright-core'));
  const browsers = JSON.parse(readFileSync(join(coreDir, 'browsers.json'), 'utf8'));
  const entries = ['chromium', 'chromium-headless-shell']
    .map(name => browsers.browsers.find(entry => entry.name === name))
    .filter(Boolean)
    .map(entry => `${entry.name}=${entry.revision}:${entry.browserVersion ?? ''}`);
  assert.ok(entries.length > 0, 'Playwright browsers.json has no chromium or chromium-headless-shell entry');
  return entries.join(';');
}

export function shouldSkipMindgrabSegmentations({ fingerprint, verifiedFingerprint, every = false }) {
  if (every) return false;
  if (!verifiedFingerprint || typeof verifiedFingerprint !== 'string') return false;
  return verifiedFingerprint.trim() === fingerprint;
}

async function readRuntimeManifestMarker({ dist, appPath }) {
  const htmlPath = join(dist, appPath, 'index.html');
  if (!(await exists(htmlPath))) return { marker: null, manifestBytes: null };
  const html = await readFile(htmlPath, 'utf8');
  const marker = html.match(/<meta\s+name="neurodesk-runtime-manifest"\s+content="([^"]+)"\s*>/i)?.[1] ?? null;
  if (!marker) return { marker: null, manifestBytes: null };
  const resolvedUrl = new URL(marker, `https://site.invalid/${appPath}/`);
  if (resolvedUrl.origin !== 'https://site.invalid') return { marker, manifestBytes: null };
  const relPath = decodeURIComponent(resolvedUrl.pathname).replace(/^\/+/, '');
  const manifestPath = join(dist, relPath);
  const manifestBytes = await exists(manifestPath) ? await readFile(manifestPath) : null;
  return { marker, manifestBytes };
}

async function hashMindgrabSegmentations({ dist, selected, browserRevision }) {
  const digest = createHash('sha256');
  digest.update('mindgrab-parity-v2\0');
  digest.update(`platform=${process.platform}\0arch=${process.arch}\0chromium=${browserRevision}\0`);
  digest.update('synthetic-head\0');
  digest.update(syntheticHeadNifti());
  digest.update('\0');
  for (const harnessFile of ['shared-binary-startup.mjs', 'serve-site.mjs']) {
    digest.update(`harness=${harnessFile}\0`);
    digest.update(await readFile(join(THIS_DIR, harnessFile)));
    digest.update('\0');
  }
  const ordered = [...selected].sort((a, b) =>
    `${a.family.id}\0${a.binaryPath}\0${a.app.id}\0${a.loaderPath}`.localeCompare(`${b.family.id}\0${b.binaryPath}\0${b.app.id}\0${b.loaderPath}`));
  for (const job of ordered) {
    const pkgName = job.family.package ?? '@brainchop/mindgrab';
    digest.update(JSON.stringify({
      family: job.family.id,
      version: job.family.version,
      package: pkgName,
      binaryPath: job.binaryPath,
      sha256: job.file.sha256,
      model: job.model,
      appId: job.app.id,
      appPath: job.app.path,
      assetPath: job.assetPath,
      loaderPath: job.loaderPath,
      consumers: [...job.consumers].sort(),
    }));
    digest.update('\0');
    digest.update(await readFile(join(dist, job.binaryPath)));
    digest.update('\0');
    digest.update(await readFile(join(dist, job.loaderPath)));
    digest.update('\0');
    digest.update(await readFile(job.api));
    digest.update('\0');
    const swPath = join(dist, job.app.path, 'coi-serviceworker.js');
    if (await exists(swPath)) {
      digest.update('coi-sw=present\0');
      digest.update(await readFile(swPath));
      digest.update('\0');
    } else {
      digest.update('coi-sw=absent\0');
    }
    const { marker, manifestBytes } = await readRuntimeManifestMarker({ dist, appPath: job.app.path });
    digest.update(`runtime-manifest-marker=${marker ?? ''}\0`);
    if (manifestBytes) {
      digest.update('runtime-manifest=present\0');
      digest.update(manifestBytes);
      digest.update('\0');
    } else {
      digest.update('runtime-manifest=absent\0');
    }
  }
  return digest.digest('hex');
}

async function buildMindgrabJob({ repoRoot, family, file, app, binaryPath, loaders }) {
  const model = file.name.match(MINDGRAB_CPU_BINARY)?.[1];
  if (!model) return null;
  // MindGrab imports `<assetPath>/brainchop-<model>.js`, so the module beside which the app staged the binary is the one it runs.
  const module = loaders.filter(loader => loader.path.endsWith(`/${file.name.replace(/\.wasm$/, '.js')}`));
  assert.equal(module.length, 1, `${app.id}: expected one staged ${file.name.replace(/\.wasm$/, '.js')} that loads ${binaryPath}`);
  const pkgName = family.package ?? '@brainchop/mindgrab';
  const api = join(repoRoot, 'node_modules/.pnpm', `${pkgName.replace('/', '+')}@${family.version}`, 'node_modules', pkgName, 'dist/index.js');
  assert.ok(await exists(api), `${family.id}: its version must be the ${pkgName} release of its binaries; ${api} is missing`);
  return {
    family,
    file,
    app,
    binaryPath,
    model,
    api,
    loaderPath: module[0].path,
    consumers: file.consumers ?? family.consumers,
    assetPath: module[0].path.replace(/[^/]+$/, ''),
  };
}

export async function mindgrabParityFingerprint({
  dist,
  repoRoot,
  registry,
  manifest,
  apps = registry.apps,
  comparators = [],
  every = process.env.SHARED_BINARY_EVERY_SEGMENTATION === '1',
  browserRevision = chromiumRevision(),
}) {
  const resolvedManifest = manifest ?? JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const shared = resolvedManifest.families.filter(family => family.deduplicate && family.files.some(file => file.name.endsWith('.wasm')));
  const consumersOf = (family, file) => file.consumers ?? family.consumers;
  const segmentations = [];
  for (const family of shared) {
    for (const file of family.files.filter(candidate => candidate.name.endsWith('.wasm') && consumersOf(family, candidate))) {
      if (!MINDGRAB_CPU_BINARY.test(file.name)) continue;
      const binaryPath = `_runtime/${family.target}/${file.name}`;
      for (const id of consumersOf(family, file)) {
        const app = registry.apps.find(candidate => candidate.id === id);
        assert.ok(app, `${family.id}: unknown consumer ${id}`);
        if (!apps.includes(app)) continue;
        const loaders = await findLoaders({ dist, app, binaryPath });
        const job = await buildMindgrabJob({ repoRoot, family, file, app, binaryPath, loaders });
        if (job) segmentations.push(job);
      }
    }
  }
  const selected = segmentationsToRun(segmentations, { comparators, every });
  return hashMindgrabSegmentations({ dist, selected, browserRevision });
}

// The page of `app` in a new context, cross-origin isolated as `site` serves it, with every
// page error, failed request, HTTP error and `.wasm` response recorded.
async function withAppPage({ browser, site, dist, app, isolationHeaders }, run) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const problems = [];
    const wasmResponses = [];
    page.on('pageerror', error => problems.push(`page error: ${error.message}`));
    let reloading = !isolationHeaders;
    context.on('requestfailed', request => {
      const reason = request.failure()?.errorText;
      // The isolation service worker reloads the page once it controls it, which aborts requests in flight.
      if (reloading && reason === 'net::ERR_ABORTED') return;
      problems.push(`request failed: ${request.url()} ${reason}`);
    });
    context.on('response', response => {
      if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
      if (!reloading && new URL(response.url()).pathname.endsWith('.wasm')) wasmResponses.push({ url: response.url(), status: response.status() });
    });
    const serviceWorker = await exists(join(dist, app.path, 'coi-serviceworker.js'));
    await page.goto(`${site.origin}/${app.path}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    if (isolationHeaders) await page.waitForFunction(() => crossOriginIsolated);
    else if (serviceWorker) await page.waitForFunction(() => crossOriginIsolated && navigator.serviceWorker.controller !== null);
    reloading = false;
    return await run({ page, problems, wasmResponses, isolated: isolationHeaders || serviceWorker });
  } finally {
    await context.close();
  }
}

// The worker's fetch log must hold the shared binary, HTTP 200, and no other WebAssembly. The browser's network
// log must agree: it saw the shared URL, and no copy of the file (its name, with or without a Vite hash) anywhere else.
function assertOnlySharedBinary({ label, site, binaryPath, report, wasmResponses }) {
  const expected = { url: `${site.origin}/${binaryPath}`, status: 200 };
  const binaries = report.fetches.filter(({ url }) => new URL(url).pathname.endsWith('.wasm'));
  assert.equal(report.error, undefined, `${label}: fetched ${JSON.stringify(binaries)}, then ${report.error}`);
  assert.deepEqual(binaries, [expected], `${label}: the module must fetch only the shared binary`);
  const stem = binaryPath.split('/').at(-1).replace(/\.wasm$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const copies = wasmResponses.filter(({ url }) => new RegExp(`/${stem}(?:-[\\w-]{8})?\\.wasm$`).test(new URL(url).pathname));
  assert.ok(copies.length > 0, `${label}: the browser's network log has no request for the shared binary`);
  for (const copy of copies) assert.deepEqual(copy, expected, `${label}: the browser loaded a copy of the binary from another URL`);
}

/**
 * For every app of `apps` that must share a WASM file of `runtime-assets/manifest.json` (the `consumers` of
 * the file or of its family), start the module the app's build uses and require that it fetched the
 * binary from the family's `_runtime/` path with HTTP 200, once with isolation response headers and
 * once with only the service worker, as GitHub Pages serves it. It then segments a head phantom on
 * MindGrab's threaded CPU backend in each app that shares a MindGrab CPU binary, through the app's
 * staged model module, with only the service worker, and requires every binary two or more apps share
 * to give one output in two of them (assertParity; a narrowed run adds the peer through parityPeers and
 * names it in `comparators`).
 * Every family's binary is checked against its pin whatever `apps` holds. Returns how many module
 * starts it checked.
 */
export async function verifySharedBinaries({ browser, registry, repoRoot, apps = registry.apps, comparators = [] }) {
  const dist = join(repoRoot, 'dist');
  const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets/manifest.json'), 'utf8'));
  const shared = manifest.families.filter(family => family.deduplicate && family.files.some(file => file.name.endsWith('.wasm')));
  const consumersOf = (family, file) => file.consumers ?? family.consumers;
  const uncovered = shared
    .filter(family => !COVERED_ELSEWHERE.has(family.id) && family.files.some(file => file.name.endsWith('.wasm') && !consumersOf(family, file)))
    .map(family => family.id);
  assert.deepEqual(uncovered, [], 'Shared WASM families without a startup check: list their consumers in runtime-assets/manifest.json');
  const scratch = await mkdtemp(join(tmpdir(), 'shared-binary-startup-'));
  const files = new Map();
  const probes = [];
  const segmentations = [];
  try {
    for (const family of shared) {
      for (const file of family.files.filter(file => file.name.endsWith('.wasm') && consumersOf(family, file))) {
        const binaryPath = `_runtime/${family.target}/${file.name}`;
        assert.equal(hash(await readFile(join(dist, binaryPath))), file.sha256, binaryPath);
        for (const id of consumersOf(family, file)) {
          const app = registry.apps.find(candidate => candidate.id === id);
          assert.ok(app, `${family.id}: unknown consumer ${id}`);
          if (!apps.includes(app)) continue;
          const loaders = await findLoaders({ dist, app, binaryPath });
          assert.ok(loaders.length > 0, `${id}: no built module loads ${binaryPath}`);
          for (const loader of loaders) {
            const probe = probeFor({ loader, index: probes.length, app });
            const path = join(scratch, `${probes.length}.mjs`);
            await writeFile(path, probe.source);
            files.set(`/${probe.path}`, path);
            probes.push({ family, app, binaryPath, loader, probePath: probe.path });
          }
          const job = await buildMindgrabJob({ repoRoot, family, file, app, binaryPath, loaders });
          if (!job) continue;
          const apiPath = `${app.path}/__mindgrab_api_${family.version}.js`;
          const probePath = `${app.path}/__mindgrab_segmentation_${segmentations.length}.mjs`;
          const path = join(scratch, `segmentation-${segmentations.length}.mjs`);
          await writeFile(path, `self.onmessage = ({ data }) => (${segmentOnCpu.toString()})(${JSON.stringify(PROBE)}, data);\n`);
          files.set(`/${apiPath}`, job.api);
          files.set(`/${probePath}`, path);
          segmentations.push({ ...job, probePath, apiPath });
        }
      }
    }
    if (!probes.length) return 0;
    for (const isolationHeaders of [false, true]) {
      const site = await serveSite(dist, { isolationHeaders, files });
      const mode = isolationHeaders ? 'response-header isolation' : 'service-worker isolation';
      try {
        for (const { family, app, binaryPath, loader, probePath } of probes) {
          const label = `${app.id} ${loader.path} (${family.id}, ${mode})`;
          await withAppPage({ browser, site, dist, app, isolationHeaders }, async ({ page, problems, wasmResponses, isolated }) => {
            const report = await runProbe({ page, workerUrl: `${site.origin}/${probePath}` });
            assertOnlySharedBinary({ label, site, binaryPath, report, wasmResponses });
            assert.equal(report.instantiated, true, `${label}: the module did not instantiate`);
            if (isolated) assert.equal(report.isolated, true, `${label}: the worker is not cross-origin isolated`);
            const escaped = report.threadUrls.filter(url => !url.startsWith(`${site.origin}/${app.path}/`));
            assert.deepEqual(escaped, [], `${label}: pthread workers must start inside the app`);
            assert.deepEqual(problems, [], `${label}: the page reported problems`);
            console.log(`PASS ${label}: instantiated from /${binaryPath}${report.threadUrls.length ? ` with ${report.threadUrls.length} app-local pthread workers` : ''}`);
          });
        }
        if (isolationHeaders) continue;
        const every = process.env.SHARED_BINARY_EVERY_SEGMENTATION === '1';
        const selected = segmentationsToRun(segmentations, { comparators, every });
        const verifiedFingerprint = process.env.SHARED_BINARY_PARITY_VERIFIED_FINGERPRINT;
        if (verifiedFingerprint && !every) {
          const fingerprint = await hashMindgrabSegmentations({ dist, selected, browserRevision: chromiumRevision() });
          if (shouldSkipMindgrabSegmentations({ fingerprint, verifiedFingerprint, every })) {
            console.log(`SKIP MindGrab CPU parity segmentations (${selected.length} jobs): fingerprint ${fingerprint.slice(0, 12)} already verified on ${process.platform}/${process.arch}`);
            continue;
          }
        }
        const input = Buffer.from(syntheticHeadNifti()).toString('base64');
        const runs = [];
        for (const job of selected) {
          const { family, app, binaryPath, model, probePath, apiPath, assetPath } = job;
          const label = `${app.id} MindGrab ${model} on the threaded CPU backend (${family.id}, ${mode})`;
          await withAppPage({ browser, site, dist, app, isolationHeaders }, async ({ page, problems, wasmResponses }) => {
            const started = Date.now();
            const report = await runProbe({
              page,
              workerUrl: `${site.origin}/${probePath}`,
              timeoutMs: SEGMENTATION_TIMEOUT_MS,
              message: { apiUrl: `${site.origin}/${apiPath}`, assetPath: `${site.origin}/${assetPath}`, model, input },
            });
            assertOnlySharedBinary({ label, site, binaryPath, report, wasmResponses });
            assert.equal(report.isolated, true, `${label}: the worker is not cross-origin isolated`);
            assert.equal(report.backend, 'cpu', `${label}: ran on another backend`);
            assert.deepEqual(report.dimensions, [64, 64, 64], `${label}: the output is not on the input grid`);
            assert.ok(report.labelled > 0, `${label}: the segmentation is empty`);
            assert.ok(report.threadUrls.length > 0, `${label}: the threaded module started no pthread worker`);
            const escaped = report.threadUrls.filter(url => !url.startsWith(`${site.origin}/${app.path}/`));
            assert.deepEqual(escaped, [], `${label}: pthread workers must start inside the app`);
            const modules = report.fetches.filter(({ url }) => !new URL(url).pathname.endsWith('.wasm'));
            assert.deepEqual(modules, [], `${label}: the run fetched more than the shared binary`);
            assert.deepEqual(problems, [], `${label}: the page reported problems`);
            runs.push({ job, sha256: report.sha256, label });
            console.log(`PASS ${label}: segmented a 64x64x64 head phantom from /${binaryPath} in ${Math.round((Date.now() - started) / 1000)}s `
              + `(${report.threadUrls.length} app-local pthread workers, ${report.labelled} nonzero output bytes, sha256 ${report.sha256.slice(0, 12)})`);
          });
        }
        const compared = assertParity(runs);
        if (compared) console.log(`PASS MindGrab parity: ${compared} shared CPU binaries gave one output in every app that ran them`);
      } finally {
        await site.close();
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return probes.length;
}
