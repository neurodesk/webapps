import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(appRoot, '..', '..');
const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
const manifest = JSON.parse(await readFile(join(repoRoot, 'runtime-assets', 'manifest.json'), 'utf8'));
const groups = [...manifest.families, ...(manifest.downloads ?? [])];

// The commands a package script runs, with every `pnpm <script>` step replaced by that script's own.
function scriptCommands(name, seen = new Set()) {
  assert.ok(pkg.scripts[name], `package.json has no ${name} script`);
  assert.ok(!seen.has(name), `${name} calls itself`);
  return pkg.scripts[name].split('&&').map((part) => part.trim()).flatMap((part) => {
    const called = part.match(/^pnpm (?:run )?([\w:-]+)$/)?.[1];
    return called && pkg.scripts[called] ? scriptCommands(called, new Set([...seen, name])) : [part];
  });
}

function requestedRuntimeFiles(script = 'prebuild') {
  const command = scriptCommands(script).find((part) => part.includes('fetch-app-runtime.mjs'));
  assert.ok(command, `${script} must fetch runtime assets through the shared fetch-app-runtime.mjs`);
  return command
    .split(/\s+/)
    .filter((token) => !token.startsWith('--') && token.includes(':'))
    .flatMap((spec) => {
      const separator = spec.indexOf(':');
      const group = spec.slice(0, separator);
      return spec.slice(separator + 1).split(',').filter(Boolean).map((name) => ({ group, name }));
    });
}

test('SeedSeg pins the current ONNX Runtime Web loader contract', async () => {
  const ortGroup = groups.find((group) => group.id === 'ort-web-seedseg');
  assert.equal(ortGroup.version, '1.30.0');

  const requested = requestedRuntimeFiles();
  const ortFiles = requested.filter((file) => file.group === 'ort-web-seedseg').map((file) => file.name).sort();
  assert.deepEqual(ortFiles, ['ort-wasm-simd-threaded.asyncify.mjs', 'ort.webgpu.bundle.min.mjs']);

  const worker = await readFile(join(appRoot, 'web', 'js', 'inference-worker.js'), 'utf8');
  assert.match(worker, /import\s+\*\s+as\s+ort\s+from\s+['"]\.\.\/wasm\/ort\.webgpu\.bundle\.min\.mjs['"]/,
    'the module worker must load the ESM ONNX Runtime bundle the prebuild fetches');
});

test('SeedSeg requests the QSM WASM helpers alongside ONNX Runtime', () => {
  const requested = requestedRuntimeFiles();
  const qsmFiles = requested.filter((file) => file.group === 'qsm-wasm').map((file) => file.name).sort();
  assert.deepEqual(qsmFiles, ['qsm_wasm.js', 'qsm_wasm_bg.wasm']);
});

test('every requested runtime file is checksum-pinned in the shared manifest', () => {
  for (const { group, name } of requestedRuntimeFiles()) {
    const groupEntry = groups.find((candidate) => candidate.id === group);
    assert.ok(groupEntry, `runtime group ${group} missing from runtime-assets/manifest.json`);
    assert.ok(groupEntry.download_base, `runtime group ${group} has no download_base`);
    const file = groupEntry.files.find((candidate) => candidate.name === name);
    assert.ok(file, `${group}/${name} is not pinned in runtime-assets/manifest.json`);
    assert.match(file.sha256, /^[0-9a-f]{64}$/, `${group}/${name} has no sha256 pin`);
  }
});

test('dev serving goes through the shared COOP/COEP dev server', () => {
  assert.match(pkg.scripts.dev, /dev-server\.mjs/,
    'dev must use scripts/dev-server.mjs so local serving sends cross-origin isolation headers');
});

test('optional DICOM reporting ships the unchanged local controller, worker and schema', async () => {
  const assets = [
    ['embed/DicompareController.js', 'DicompareController.js'],
    ['embed/dicompare-worker.js', 'dicompare-worker.js'],
    ['schemas/SeedSeg_Prostate_T1w_v1.0.json', 'SeedSeg_Prostate_T1w_v1.0.json'],
  ];
  for (const [source, output] of assets) {
    assert.deepEqual(
      await readFile(join(appRoot, 'web/vendor/dicompare', output)),
      await readFile(join(repoRoot, 'apps/dicompare/public', source)),
      `${output} must match the canonical Dicompare embedding kit`,
    );
  }
});

test('fetched runtime assets match their manifest checksums', async (t) => {
  const wasmRoot = join(appRoot, 'web', 'wasm');
  const requested = requestedRuntimeFiles();
  const present = await Promise.all(
    requested.map(({ name }) => stat(join(wasmRoot, name)).then(() => true, () => false)),
  );
  if (!present.some(Boolean)) {
    t.skip('generated assets are validated by the build job');
    return;
  }

  for (const { group, name } of requested) {
    const pinned = groups.find((candidate) => candidate.id === group).files
      .find((candidate) => candidate.name === name).sha256;
    const bytes = await readFile(join(wasmRoot, name));
    assert.ok(bytes.length > 10_000, `${name} is unexpectedly small`);
    if (name.endsWith('.wasm')) {
      assert.deepEqual([...bytes.subarray(0, 4)], [0, 97, 115, 109], `${name} is not a WASM binary`);
    }
    const actual = createHash('sha256').update(bytes).digest('hex');
    assert.equal(actual, pinned, `${name} does not match its manifest sha256 pin`);
  }
});


test('large ORT binary stays pinned outside the site bundle and in the offline inventory', async () => {
  const runtime = JSON.parse(await readFile(join(repoRoot, 'packages/seedseg/browser-runtime.manifest.json')));
  const group = groups.find(candidate => candidate.id === runtime.id);
  const file = group.files.find(candidate => candidate.name === runtime.filename);
  assert.equal(runtime.version, group.version);
  assert.equal(runtime.url, `${group.download_base}/${file.name}`);
  assert.equal(runtime.sha256, file.sha256);
  const sources = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.sources.json')));
  const lock = JSON.parse(await readFile(join(repoRoot, 'registry/offline-assets.lock.json')));
  assert.ok(sources.apps.seedseg.some(source => source.url === runtime.url && source.sha256 === runtime.sha256));
  assert.equal(lock.assets[runtime.url].sha256, runtime.sha256);
  assert.equal(lock.assets[runtime.url].bytes, runtime.bytes);
  assert.ok(!requestedRuntimeFiles().some(file => file.name === runtime.filename));
});

test('every script the page runs at startup comes from the app origin', async () => {
  const html = await readFile(join(appRoot, 'web', 'index.html'), 'utf8');
  const blocking = [...html.matchAll(/<script\b([^>]*)>/g)]
    .map(([, attributes]) => attributes)
    .filter((attributes) => !/\b(?:defer|async)\b/.test(attributes))
    .map((attributes) => attributes.match(/\bsrc=["']([^"']+)["']/)?.[1])
    .filter(Boolean);
  assert.ok(blocking.includes('wasm/niivue.umd.js'), 'the page must load the NiiVue build that prebuild fetches');
  assert.deepEqual(blocking.filter((src) => /^(?:[a-z]+:)?\/\//i.test(src)), [],
    'a failed CDN request leaves the app without the global it starts with');
  // The dev server and the build both serve this page, so both must stage NiiVue.
  for (const script of ['predev', 'prebuild']) {
    const niivue = requestedRuntimeFiles(script).filter((file) => file.group === 'niivue-umd').map((file) => file.name);
    assert.deepEqual(niivue, ['niivue.umd.js'], `${script} must request niivue-umd:niivue.umd.js`);
  }
});
