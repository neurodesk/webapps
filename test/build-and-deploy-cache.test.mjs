import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { parse as parseYaml, parseDocument } from 'yaml';
import {
  combinedWasmCacheKey,
  computeWasmDigest,
  isWasmFresh,
  writeWasmStamp,
} from '../scripts/lib/wasm-build-stamp.mjs';
import { pruneTurboCacheDirectory } from '../scripts/prune-turbo-cache.mjs';
import { selectWasmBuilds, WASM_BUILDS } from '../scripts/wasm-cache-key.mjs';
import {
  chromiumRevision,
  mindgrabParityFingerprint,
  shouldSkipMindgrabSegmentations,
} from '../test-utils/shared-binary-startup.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function readWorkflow(name) {
  return parseYaml(readFileSync(join(repoRoot, '.github/workflows', name), 'utf8'));
}

function readWorkflowStepsWithComments(name, stepsPath) {
  const doc = parseDocument(readFileSync(join(repoRoot, '.github/workflows', name), 'utf8'));
  const data = doc.toJS();
  const steps = stepsPath.reduce((node, key) => node?.[key], data) ?? [];
  return steps.map((step, index) => ({
    ...step,
    usesComment: doc.getIn([...stepsPath, index, 'uses'], true)?.comment ?? '',
  }));
}

// Major-version enforcement relies on the inline version comment, which Renovate updates together with the SHA.
function isPinnedCacheV6(step, sub) {
  if (!new RegExp(`^actions/cache/${sub}@[0-9a-f]{40}$`, 'i').test(step?.uses ?? '')) return false;
  const commentMajor = (step?.usesComment ?? '').trim().match(/^(v\d+)(?:\.\d+)*\b/)?.[1];
  return commentMajor === 'v6';
}

function isCoveredBy(targetPath, roots) {
  const rel = relative(repoRoot, targetPath).split('\\').join('/');
  return roots.some(root => rel === root || rel.startsWith(`${root}/`));
}

// Never skip 'wasm' here: Rust binding crates live at exes/*/wasm.
function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['target', 'node_modules', 'pkg', 'pkg-dl', 'dist', '.git'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('root build filter keeps apps and vessel-surfer, excludes CLIs, and hashes exes/ Rust crates in Turbo', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    pkg.scripts.build,
    'WEBAPPS_COMPOSITE_BUILD=1 turbo run build --filter=./apps/* --filter=./site/easter-eggs/* && node scripts/build-site.mjs',
  );
  assert.equal(
    pkg.scripts['build:apps'],
    'turbo run build --filter=./apps/* --filter=./site/easter-eggs/*',
  );
  const dryRun = JSON.parse(execFileSync(
    process.execPath,
    [fileURLToPath(import.meta.resolve('turbo')), 'run', 'build', '--filter=./apps/*', '--filter=./site/easter-eggs/*', '--dry=json'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ));
  const byPackage = new Map(dryRun.tasks.map(task => [task.package, task]));
  assert.ok(byPackage.has('@neurodesk/vessel-surfer-easter-egg'), 'site/easter-eggs/vessel-surfer must stay in the root web build');
  assert.ok(byPackage.has('qsmbly'), 'qsmbly web app must stay in the root web build');
  assert.ok(!byPackage.has('@neurodesk/qsmbly'), 'standalone native CLI @neurodesk/qsmbly must be excluded from web build');
  assert.ok(!byPackage.has('@neurodesk/dicompare'), 'standalone CLI @neurodesk/dicompare must be excluded from web build');

  // Verify Turbo hashes external Rust WASM crates for every app that builds from exes/.
  const expectedRustInputs = [
    ['greedy', '../../exes/greedy/wasm/src/lib.rs'],
    ['syncro', '../../exes/syncro/wasm/src/lib.rs'],
    ['fastprep', '../../exes/fastprep/wasm/src/lib.rs'],
    ['fastprep', '../../exes/glm/wasm/src/lib.rs'],
    ['dwicorrect', '../../exes/dwi/shoreline-wasm/src/lib.rs'],
    ['limbstack', '../../exes/dwi/shoreline-wasm/src/lib.rs'],
    ['sdc', '../../exes/dwi/pepolar-wasm/src/lib.rs'],
  ];
  for (const [appId, expectedInput] of expectedRustInputs) {
    const task = byPackage.get(appId);
    assert.ok(task, `missing Turbo build task for ${appId}`);
    const inputKeys = Object.keys(task.inputs ?? {});
    assert.ok(
      inputKeys.includes(expectedInput),
      `${appId}#build must hash ${expectedInput} in turbo.json`,
    );
  }
  const turboConfig = JSON.parse(readFileSync(join(repoRoot, 'turbo.json'), 'utf8'));
  const stampTasks = Object.entries(turboConfig.tasks ?? {})
    .filter(([, task]) => Array.isArray(task.inputs) && task.inputs.includes('$TURBO_ROOT$/scripts/lib/wasm-build-stamp.mjs'));
  assert.ok(stampTasks.length >= 7, 'expected Turbo tasks for every WASM-building app');
  for (const [taskName, task] of stampTasks) {
    assert.ok(
      task.inputs.includes('$TURBO_ROOT$/scripts/lib/wasm-specs.json'),
      `${taskName} lists wasm-build-stamp.mjs and must also list scripts/lib/wasm-specs.json`,
    );
  }
});

test('WASM_BUILDS input lists cover every Cargo path dep, Rust #[path], and include_str!/include_bytes! including exes/*/wasm crates', () => {
  for (const [id, spec] of Object.entries(WASM_BUILDS)) {
    for (const input of spec.inputs) {
      assert.ok(existsSync(join(repoRoot, input)), `${id}: missing input ${input}`);
    }
    const files = [];
    for (const input of spec.inputs) {
      const abs = join(repoRoot, input);
      try {
        walkFiles(abs, files);
      } catch {
        files.push(abs);
      }
    }
    const relFiles = files.map(file => relative(repoRoot, file).split('\\').join('/'));
    if (id === 'greedy') assert.ok(relFiles.includes('exes/greedy/wasm/src/lib.rs'));
    if (id === 'syncro') assert.ok(relFiles.includes('exes/syncro/wasm/src/lib.rs'));
    if (id === 'fastprep') {
      assert.ok(relFiles.includes('exes/fastprep/wasm/src/lib.rs'));
      assert.ok(relFiles.includes('exes/glm/wasm/src/lib.rs'));
    }
    for (const file of files) {
      if (file.endsWith('/Cargo.toml')) {
        const toml = readFileSync(file, 'utf8');
        for (const match of toml.matchAll(/\bpath\s*=\s*"([^"]+)"/g)) {
          const refPath = resolve(dirname(file), match[1]);
          assert.ok(
            isCoveredBy(refPath, spec.inputs),
            `${id}: Cargo path dependency ${match[1]} from ${relative(repoRoot, file)} resolves to ${relative(repoRoot, refPath)} which is not in WASM_BUILDS.${id}.inputs`,
          );
        }
      }
      if (file.endsWith('.rs')) {
        const rs = readFileSync(file, 'utf8');
        for (const match of rs.matchAll(/#\[\s*path\s*=\s*"([^"]+)"\s*\]|include_(?:str|bytes)!\(\s*"([^"]+)"\s*\)/g)) {
          const relRef = match[1] ?? match[2];
          if (!relRef) continue;
          const refPath = resolve(dirname(file), relRef);
          if (!existsSync(refPath)) continue;
          assert.ok(
            isCoveredBy(refPath, spec.inputs),
            `${id}: Rust reference ${relRef} from ${relative(repoRoot, file)} resolves to ${relative(repoRoot, refPath)} which is not in WASM_BUILDS.${id}.inputs`,
          );
        }
      }
    }
  }
});

test('WASM build digests invalidate when any exes/*/wasm binding crate source changes', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'wasm-crate-digest-test-'));
  try {
    const tools = { toolchain: 'stable', useRustup: false, rustc: 'rustc 1.88.0', wasmPack: 'wasm-pack 0.13.1', wasmOpt: 'wasm-opt 117', wasmBindgen: 'wasm-bindgen 0.2.100' };
    const cases = [
      ['greedy', 'exes/greedy/wasm/src/lib.rs'],
      ['syncro', 'exes/syncro/wasm/src/lib.rs'],
      ['fastprep', 'exes/fastprep/wasm/src/lib.rs'],
      ['fastprep', 'exes/glm/wasm/src/lib.rs'],
    ];
    for (const [id, targetRel] of cases) {
      const root = join(scratch, `${id}-${targetRel.replace(/\W+/g, '_')}`);
      const spec = WASM_BUILDS[id];
      for (const input of spec.inputs) {
        const src = join(repoRoot, input);
        const dst = join(root, input);
        mkdirSync(dirname(dst), { recursive: true });
        cpSync(src, dst, {
          recursive: true,
          filter: entry => !entry.endsWith('/target') && !entry.includes('/target/'),
        });
      }
      const before = computeWasmDigest(spec, { root, tools, env: {} });
      const targetAbs = join(root, targetRel);
      writeFileSync(targetAbs, `${readFileSync(targetAbs, 'utf8')}\n// binding edit\n`);
      const after = computeWasmDigest(spec, { root, tools, env: {} });
      assert.notEqual(after, before, `editing ${targetRel} must invalidate ${id} WASM digest`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('WASM build stamps detect fresh builds, input/env/tool edits, missing snippets, and FORCE_WASM_REBUILD', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'wasm-stamp-test-'));
  try {
    for (const rel of [
      'exes/syncro/Cargo.toml',
      'exes/syncro/wasm/src/lib.rs',
      'exes/nifti/Cargo.toml',
      'exes/native-publish/Cargo.toml',
      'exes/pipeline-host/Cargo.toml',
      'packages/syncro/scripts/build-wasm.mjs',
      'scripts/lib/build-wasm.mjs',
    ]) {
      const full = join(scratch, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `// fixture ${rel}\n`);
    }
    const toolsA = { toolchain: 'stable', useRustup: false, rustc: 'rustc 1.88.0', wasmPack: 'wasm-pack 0.13.1', wasmOpt: 'wasm-opt 117', wasmBindgen: 'wasm-bindgen 0.2.100' };
    const toolsB = { ...toolsA, rustc: 'rustc 1.89.0' };

    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} }).fresh, false);

    mkdirSync(join(scratch, 'packages/syncro/wasm'), { recursive: true });
    writeFileSync(join(scratch, 'packages/syncro/wasm/syncro_wasm.js'), 'export default function() {}\n');
    writeFileSync(join(scratch, 'packages/syncro/wasm/syncro_wasm_bg.wasm'), Buffer.from([0, 97, 115, 109]));
    writeWasmStamp(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} });

    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} }).fresh, true);
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsB, env: {} }).fresh, false);
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: { FORCE_WASM_REBUILD: '1' } }).fresh, false);
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: { RUSTFLAGS: '-C opt-level=s' } }).fresh, false);
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: { CARGO_ENCODED_RUSTFLAGS: '-C\x1fopt-level=s' } }).fresh, false);

    // Mutate a transitive input file (exes/nifti/Cargo.toml).
    writeFileSync(join(scratch, 'exes/nifti/Cargo.toml'), '// modified\n');
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} }).fresh, false);

    // Re-stamp, then corrupt an output file.
    writeWasmStamp(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} });
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} }).fresh, true);
    writeFileSync(join(scratch, 'packages/syncro/wasm/syncro_wasm_bg.wasm'), Buffer.from([0, 97, 115, 109, 1]));
    const corrupted = isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} });
    assert.equal(corrupted.fresh, false);
    assert.match(corrupted.reason, /checksum mismatch/);

    // Deleting an output invalidates freshness.
    rmSync(join(scratch, 'packages/syncro/wasm/syncro_wasm_bg.wasm'));
    const missing = isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} });
    assert.equal(missing.fresh, false);
    assert.match(missing.reason, /missing output/);

    // QSMbly requiredGlobs catches missing rayon workerHelpers.js inside rust-wasm/pkg/snippets.
    for (const rel of [
      'apps/qsmbly/rust-wasm/Cargo.toml',
      'apps/qsmbly/build.sh',
      'apps/qsmbly/scripts/generate-defaults.mjs',
      'apps/qsmbly/scripts/build-wasm.mjs',
      ...WASM_BUILDS.qsmbly.requiredOutputs,
      'apps/qsmbly/rust-wasm/pkg/snippets/wasm-bindgen-rayon-abc123/src/workerHelpers.js',
    ]) {
      const full = join(scratch, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `// fixture ${rel}\n`);
    }
    writeWasmStamp(WASM_BUILDS.qsmbly, { root: scratch, tools: toolsA, env: {} });
    assert.equal(isWasmFresh(WASM_BUILDS.qsmbly, { root: scratch, tools: toolsA, env: {} }).fresh, true);
    rmSync(join(scratch, 'apps/qsmbly/rust-wasm/pkg/snippets/wasm-bindgen-rayon-abc123/src/workerHelpers.js'));
    const missingSnippet = isWasmFresh(WASM_BUILDS.qsmbly, { root: scratch, tools: toolsA, env: {} });
    assert.equal(missingSnippet.fresh, false);
    assert.match(missingSnippet.reason, /no output matches/);

    // Combined cache key is deterministic on real repo inputs.
    const a = combinedWasmCacheKey(WASM_BUILDS, { toolsByTarget: Object.fromEntries(Object.keys(WASM_BUILDS).map(id => [id, toolsA])), env: {} });
    const b = combinedWasmCacheKey(WASM_BUILDS, { toolsByTarget: Object.fromEntries(Object.keys(WASM_BUILDS).map(id => [id, toolsA])), env: {} });
    assert.equal(a.key, b.key);
    assert.equal(a.key.length, 32);
    assert.ok(computeWasmDigest(WASM_BUILDS.greedy, { tools: toolsA, env: {} }).length === 64);
    // Changing a spec field directly invalidates that spec's digest.
    const editedSpec = { ...WASM_BUILDS.syncro, requiredOutputs: [...WASM_BUILDS.syncro.requiredOutputs, 'packages/syncro/wasm/extra.js'] };
    assert.notEqual(
      computeWasmDigest(editedSpec, { root: scratch, tools: toolsA, env: {} }),
      computeWasmDigest(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: {} }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('all six WASM build scripts use isWasmFresh/writeWasmStamp and setup-wasm-bindgen isolates env and cache path', () => {
  const sharedHelper = readFileSync(join(repoRoot, 'scripts/lib/build-wasm.mjs'), 'utf8');
  assert.match(sharedHelper, /\bisWasmFresh\b/, 'scripts/lib/build-wasm.mjs must check isWasmFresh');
  assert.match(sharedHelper, /\bwriteWasmStamp\b/, 'scripts/lib/build-wasm.mjs must call writeWasmStamp');
  for (const script of [
    'packages/greedy/scripts/build-wasm.mjs',
    'packages/syncro/scripts/build-wasm.mjs',
    'packages/fastprep/scripts/build-wasm.mjs',
    'packages/shoreline/scripts/build-wasm.mjs',
    'packages/pepolar/scripts/build-wasm.mjs',
  ]) {
    const src = readFileSync(join(repoRoot, script), 'utf8');
    assert.match(src, /\brunWasmBuild\b/, `${script} must delegate to shared runWasmBuild`);
  }
  const qsmblySrc = readFileSync(join(repoRoot, 'apps/qsmbly/scripts/build-wasm.mjs'), 'utf8');
  assert.match(qsmblySrc, /\bisWasmFresh\b/, 'apps/qsmbly/scripts/build-wasm.mjs must check isWasmFresh');
  assert.match(qsmblySrc, /\bwriteWasmStamp\b/, 'apps/qsmbly/scripts/build-wasm.mjs must call writeWasmStamp');
  const action = readFileSync(join(repoRoot, '.github/actions/setup-wasm-bindgen/action.yml'), 'utf8');
  assert.match(action, /~\/\.cargo\/bin\/wasm-bindgen/);
  assert.doesNotMatch(action, /~\/\.cargo\/bin\/?$/m, 'setup-wasm-bindgen must cache only the wasm-bindgen executable, not all of ~/.cargo/bin');
  assert.match(action, /LOCKFILE:\s*\$\{\{\s*inputs\.lockfile\s*\}\}/);
  assert.match(action, /VERSION:\s*\$\{\{\s*steps\.ver\.outputs\.version\s*\}\}/);
});

test('MindGrab CPU parity fingerprint covers runtime-cache manifests, headless shell revision, and gates skipping strictly', async () => {
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: 'abc', every: false }), true);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: 'abc', every: true }), false);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: 'def', every: false }), false);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: '', every: false }), false);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: undefined, every: false }), false);
  assert.match(chromiumRevision(), /chromium-headless-shell=\d+:/);

  const scratch = mkdtempSync(join(tmpdir(), 'mindgrab-fp-test-'));
  try {
    const wasmBytes = Buffer.from('fake-wasm-v1');
    const wasmSha = createHash('sha256').update(wasmBytes).digest('hex');
    const dist = join(scratch, 'dist');
    mkdirSync(join(dist, '_runtime/mindgrab'), { recursive: true });
    writeFileSync(join(dist, '_runtime/mindgrab/brainchop-mindgrab.wasm'), wasmBytes);

    for (const app of ['app-a', 'app-b']) {
      mkdirSync(join(dist, app, 'models'), { recursive: true });
      writeFileSync(
        join(dist, app, 'index.html'),
        '<!doctype html><head><meta name="neurodesk-runtime-manifest" content="./runtime-cache-manifest.v1.json"></head>\n',
      );
      writeFileSync(join(dist, app, 'runtime-cache-manifest.v1.json'), '{"schema_version":1,"assets":[]}\n');
      writeFileSync(
        join(dist, app, 'models/brainchop-mindgrab.js'),
        'export default async function() { return "/_runtime/mindgrab/brainchop-mindgrab.wasm"; }\n',
      );
      writeFileSync(join(dist, app, 'coi-serviceworker.js'), '// coi sw v1\n');
    }
    const apiPath = join(scratch, 'node_modules/.pnpm/@brainchop+core@1.0.0/node_modules/@brainchop/core/dist/index.js');
    mkdirSync(dirname(apiPath), { recursive: true });
    writeFileSync(apiPath, 'export async function segment() {}\n');

    const registry = { apps: [{ id: 'app-a', path: 'app-a' }, { id: 'app-b', path: 'app-b' }] };
    const manifest = {
      families: [{
        id: 'mindgrab-test',
        package: '@brainchop/core',
        version: '1.0.0',
        deduplicate: true,
        target: 'mindgrab',
        files: [{ name: 'brainchop-mindgrab.wasm', sha256: wasmSha, consumers: ['app-a', 'app-b'] }],
      }],
    };

    const base = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    const same = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    assert.equal(base, same);

    // Changing headless-shell revision invalidates fingerprint.
    const newBrowser = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1249' });
    assert.notEqual(newBrowser, base);

    // Changing runtime-cache manifest contents invalidates fingerprint.
    writeFileSync(join(dist, 'app-a/runtime-cache-manifest.v1.json'), '{"schema_version":1,"assets":[{"url":"./x.wasm"}]}\n');
    const newManifest = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    assert.notEqual(newManifest, base);

    // Changing the <meta name="neurodesk-runtime-manifest"> marker in index.html invalidates fingerprint.
    writeFileSync(
      join(dist, 'app-a/index.html'),
      '<!doctype html><head><meta name="neurodesk-runtime-manifest" content="./runtime-cache-manifest.v2.json"></head>\n',
    );
    const newMarker = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    assert.notEqual(newMarker, newManifest);

    // Changing staged loader JS invalidates fingerprint.
    writeFileSync(
      join(dist, 'app-a/models/brainchop-mindgrab.js'),
      'export default async function() { /* changed */ return "/_runtime/mindgrab/brainchop-mindgrab.wasm"; }\n',
    );
    const newLoader = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    assert.notEqual(newLoader, newMarker);

    // Changing coi-serviceworker.js invalidates fingerprint.
    writeFileSync(join(dist, 'app-a/coi-serviceworker.js'), '// coi sw v2\n');
    const newSw = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    assert.notEqual(newSw, newLoader);

    // Changing @brainchop/core API invalidates fingerprint.
    writeFileSync(apiPath, 'export async function segment() { return 2; }\n');
    const newApi = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    assert.notEqual(newApi, newSw);

    // Changing WASM bytes invalidates fingerprint.
    writeFileSync(join(dist, '_runtime/mindgrab/brainchop-mindgrab.wasm'), Buffer.from('fake-wasm-v2'));
    const newWasm = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: 'chromium=1248;chromium-headless-shell=1248' });
    assert.notEqual(newWasm, newApi);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('deploy-pages.yml and ci.yml enforce unified turbo-ci- cache, best-effort pruning, and a parity skip for pushes and catalogue refreshes only', () => {
  const pages = readWorkflow('deploy-pages.yml');
  const ci = readWorkflow('ci.yml');

  const pagesBuild = readWorkflowStepsWithComments('deploy-pages.yml', ['jobs', 'build', 'steps']);
  assert.ok(ci.jobs['composite-site'].steps.some(step => step.uses === './.github/actions/build-composite'));
  const ciComposite = readWorkflowStepsWithComments('../actions/build-composite/action.yml', ['runs', 'steps']);

  for (const [label, steps] of [['deploy-pages.yml', pagesBuild], ['ci.yml', ciComposite]]) {
    const restore = steps.find(step => step.id === 'turbo-cache');
    assert.ok(restore, `${label}: missing turbo-cache restore step`);
    assert.ok(isPinnedCacheV6(restore, 'restore'), `${label}: expected SHA-pinned actions/cache/restore v6, got ${restore.uses} (${restore.usesComment})`);
    assert.match(restore.with.key, /^turbo-ci-/);
    const pruneAt = steps.findIndex(step => (step.run ?? '').includes('scripts/prune-turbo-cache.mjs'));
    const saveAt = steps.findIndex(step => isPinnedCacheV6(step, 'save') && step.with?.path === '.turbo');
    if (label === 'deploy-pages.yml') {
      assert.equal(pruneAt, -1);
      assert.equal(saveAt, -1, 'CI alone saves the build cache per commit');
      continue;
    }
    assert.ok(pruneAt > 0, `${label}: missing prune-turbo-cache step`);
    assert.equal(steps[pruneAt].env?.PRUNE_BEST_EFFORT, '1', `${label}: prune step must be best-effort`);
    assert.ok(saveAt > pruneAt, `${label}: turbo cache must be pruned before saving`);
    assert.match(steps[saveAt].if, /github\.ref == 'refs\/heads\/main'/);
  }

  const parityLookup = pagesBuild.find(step => step.id === 'parity-cache');
  assert.ok(parityLookup, 'deploy-pages.yml must look up mindgrab-parity cache');
  assert.equal(parityLookup.with['lookup-only'], true);
  assert.equal(parityLookup.with['restore-keys'], undefined, 'parity cache must require an exact fingerprint match');

  const verifyStep = pagesBuild.find(step => (step.run ?? '').includes('pnpm test:runtime-startup'));
  const expr = verifyStep.env.SHARED_BINARY_PARITY_VERIFIED_FINGERPRINT.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace(/\.(\w+-[\w-]+)/g, '["$1"]');
  const evalExpr = (eventName, ref, hit, inputs = {}) => runInNewContext(expr, {
    inputs,
    github: { event_name: eventName, ref },
    steps: {
      'parity-cache': { outputs: { 'cache-hit': hit } },
      'parity-fp': { outputs: { fingerprint: 'deadbeef' } },
    },
  });
  assert.equal(evalExpr('push', 'refs/heads/main', 'true'), 'deadbeef');
  assert.equal(evalExpr('push', 'refs/heads/main', 'false'), '');
  assert.equal(evalExpr('schedule', 'refs/heads/main', 'true'), '', 'nightly schedule must always run full MindGrab parity');
  assert.equal(evalExpr('workflow_dispatch', 'refs/heads/main', 'true'), '', 'manual dispatch must always run full MindGrab parity');
  assert.equal(evalExpr('push', 'refs/heads/other', 'true'), '');
  const refresh = { catalog_refresh: true };
  assert.equal(evalExpr('workflow_dispatch', 'refs/heads/main', 'true', refresh), 'deadbeef', 'a download listing changes no runtime');
  assert.equal(evalExpr('workflow_dispatch', 'refs/heads/main', 'false', refresh), '');
  assert.equal(evalExpr('workflow_dispatch', 'refs/heads/other', 'true', refresh), '');

  const ciRuntimeYaml = JSON.stringify(ci.jobs['site-runtime']);
  assert.ok(!ciRuntimeYaml.includes('SHARED_BINARY_PARITY_VERIFIED_FINGERPRINT'), 'ci.yml site-runtime must never skip MindGrab parity');
});

test('pruneTurboCacheDirectory keeps active task archives/meta/manifests and removes stale ones', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'turbo-prune-test-'));
  try {
    writeFileSync(join(scratch, 'aaaa1111.tar.zst'), 'active-archive');
    writeFileSync(join(scratch, 'aaaa1111-meta.json'), '{}');
    writeFileSync(join(scratch, 'aaaa1111-manifest.json'), '{}');
    writeFileSync(join(scratch, 'bbbb2222.tar.zst'), 'stale-archive');
    writeFileSync(join(scratch, 'bbbb2222-meta.json'), '{}');
    writeFileSync(join(scratch, 'bbbb2222-manifest.json'), '{}');
    writeFileSync(join(scratch, 'unrelated.txt'), 'keep');

    const result = pruneTurboCacheDirectory(scratch, new Set(['aaaa1111']));
    assert.equal(result.kept, 3);
    assert.equal(result.removed, 3);
    assert.ok(existsSync(join(scratch, 'aaaa1111.tar.zst')));
    assert.ok(existsSync(join(scratch, 'aaaa1111-meta.json')));
    assert.ok(existsSync(join(scratch, 'aaaa1111-manifest.json')));
    assert.ok(!existsSync(join(scratch, 'bbbb2222.tar.zst')));
    assert.ok(!existsSync(join(scratch, 'bbbb2222-meta.json')));
    assert.ok(!existsSync(join(scratch, 'bbbb2222-manifest.json')));
    assert.ok(existsSync(join(scratch, 'unrelated.txt')));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('selectWasmBuilds subsets WASM_BUILDS for targeted caches such as neuroflow Shoreline', () => {
  assert.deepEqual(Object.keys(selectWasmBuilds(null)).sort(), Object.keys(WASM_BUILDS).sort());
  assert.deepEqual(Object.keys(selectWasmBuilds('shoreline')), ['shoreline']);
  assert.deepEqual(Object.keys(selectWasmBuilds('greedy,shoreline')).sort(), ['greedy', 'shoreline']);
  assert.throws(() => selectWasmBuilds('nonexistent'), /Unknown WASM build id/);
});

test('app-tests and browser-e2e restore built WASM outputs after toolchain setup without poisoning Cargo caches', () => {
  const expectedRustSaveIf = "matrix.rust_wasm && steps.rust-cache.outputs.cache-hit != 'true' && hashFiles(format('apps/{0}/**/target/**/.rustc_info.json', matrix.app), 'exes/greedy/target/**/.rustc_info.json', 'exes/dwi/target/**/.rustc_info.json') != ''";
  for (const jobId of ['app-tests', 'browser-e2e']) {
    const steps = readWorkflowStepsWithComments('ci.yml', ['jobs', jobId, 'steps']);
    const bindgenAt = steps.findIndex(step => step.uses === './.github/actions/setup-wasm-bindgen');
    const keyAt = steps.findIndex(step => step.id === 'wasm-key');
    const restoreAt = steps.findIndex(step => step.id === 'wasm-cache');
    const rustRestoreAt = steps.findIndex(step => step.id === 'rust-cache');
    const rustSaveAt = steps.findIndex(step => isPinnedCacheV6(step, 'save') && step.with?.key === '${{ steps.rust-cache.outputs.cache-primary-key }}');
    const buildAt = steps.findIndex(step => step.run === 'pnpm --filter ${{ matrix.app }} build');
    assert.ok(bindgenAt >= 0 && steps[bindgenAt].if === 'matrix.rust_wasm', `${jobId}: setup-wasm-bindgen runs for every rust_wasm app`);
    assert.ok(keyAt > bindgenAt && steps[keyAt].if === 'matrix.rust_wasm' && steps[keyAt].run === 'node scripts/wasm-cache-key.mjs', `${jobId}: computes wasm-cache-key after toolchain setup`);
    assert.ok(restoreAt > keyAt && restoreAt < buildAt, `${jobId}: restores wasm-outputs before building`);
    assert.ok(isPinnedCacheV6(steps[restoreAt], 'restore'), `${jobId}: wasm-outputs restore is read-only and SHA-pinned to v6`);
    assert.equal(steps[restoreAt].with.path, '${{ steps.wasm-key.outputs.paths }}');
    assert.equal(steps[restoreAt].with.key, 'wasm-outputs-${{ runner.os }}-${{ steps.wasm-key.outputs.key }}');
    assert.equal(steps[restoreAt].with['restore-keys'], 'wasm-outputs-${{ runner.os }}-');
    assert.ok(rustRestoreAt >= 0 && isPinnedCacheV6(steps[rustRestoreAt], 'restore'), `${jobId}: restores Cargo cache via SHA-pinned cache/restore v6`);
    assert.ok(rustSaveAt > buildAt, `${jobId}: saves Cargo cache after build`);
    assert.equal(steps[rustSaveAt].with.path, steps[rustRestoreAt].with.path, `${jobId}: Cargo save and restore paths match`);
    assert.equal(steps[rustSaveAt].if, expectedRustSaveIf);
    if (jobId.startsWith('app-tests')) {
      const unitTestAt = steps.findIndex(step => step.name === 'Test ${{ matrix.app }}');
      const qsmblyRestoreAt = steps.findIndex(step => step.id === 'qsmbly-wasm-cache');
      const roundtripAt = steps.findIndex(step => step.name === 'Test qsmbly against its built WASM');
      assert.equal(steps[restoreAt].if, "matrix.rust_wasm && matrix.app != 'qsmbly'");
      assert.ok(restoreAt < unitTestAt, `${jobId}: restores non-QSMbly WASM outputs before unit tests`);
      assert.ok(qsmblyRestoreAt > unitTestAt && qsmblyRestoreAt < buildAt && roundtripAt > buildAt, `${jobId}: restores QSMbly WASM outputs after initial unit tests and before build + round trip`);
      assert.ok(isPinnedCacheV6(steps[qsmblyRestoreAt], 'restore'), `${jobId}: qsmbly restore is SHA-pinned to v6`);
      assert.equal(steps[qsmblyRestoreAt].if, "matrix.app == 'qsmbly'");
      assert.equal(steps[qsmblyRestoreAt].with.path, '${{ steps.wasm-key.outputs.paths }}');
      assert.equal(steps[qsmblyRestoreAt].with.key, 'wasm-outputs-${{ runner.os }}-${{ steps.wasm-key.outputs.key }}');
      assert.equal(steps[qsmblyRestoreAt].with['restore-keys'], 'wasm-outputs-${{ runner.os }}-');
    } else {
      assert.equal(steps[restoreAt].if, 'matrix.rust_wasm');
    }
  }
});
