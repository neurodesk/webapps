import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { parse as parseYaml } from 'yaml';
import {
  combinedWasmCacheKey,
  computeWasmDigest,
  isWasmFresh,
  writeWasmStamp,
} from '../scripts/lib/wasm-build-stamp.mjs';
import { WASM_BUILDS } from '../scripts/wasm-cache-key.mjs';
import { pruneTurboCacheDirectory } from '../scripts/prune-turbo-cache.mjs';
import {
  chromiumRevision,
  mindgrabParityFingerprint,
  shouldSkipMindgrabSegmentations,
} from '../test-utils/shared-binary-startup.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function readWorkflow(name) {
  return parseYaml(readFileSync(join(repoRoot, '.github/workflows', name), 'utf8'));
}

function isCoveredBy(targetPath, roots) {
  const rel = relative(repoRoot, targetPath).split('\\').join('/');
  return roots.some(root => rel === root || rel.startsWith(`${root}/`));
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['target', 'node_modules', 'pkg', 'pkg-dl', 'wasm', 'dist', '.git'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('root build filter keeps apps and vessel-surfer while excluding standalone CLI packages', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    pkg.scripts.build,
    'turbo run build --filter=./apps/* --filter=./site/easter-eggs/* && node scripts/build-site.mjs',
  );
  assert.equal(
    pkg.scripts['build:apps'],
    'turbo run build --filter=./apps/* --filter=./site/easter-eggs/*',
  );
  const dryRun = JSON.parse(execFileSync(
    'pnpm',
    ['exec', 'turbo', 'run', 'build', '--filter=./apps/*', '--filter=./site/easter-eggs/*', '--dry=json'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ));
  const packages = new Set(dryRun.tasks.map(task => task.package));
  assert.ok(packages.has('@neurodesk/vessel-surfer-easter-egg'), 'site/easter-eggs/vessel-surfer must stay in the root web build');
  assert.ok(packages.has('qsmbly'), 'qsmbly web app must stay in the root web build');
  assert.ok(!packages.has('@neurodesk/qsmbly'), 'standalone native CLI @neurodesk/qsmbly must be excluded from web build');
  assert.ok(!packages.has('@neurodesk/dicompare'), 'standalone CLI @neurodesk/dicompare must be excluded from web build');
});

test('WASM_BUILDS input lists cover every Cargo path dep, Rust #[path], and include_str!/include_bytes!', () => {
  for (const [id, spec] of Object.entries(WASM_BUILDS)) {
    for (const input of spec.inputs) {
      assert.ok(existsSync(join(repoRoot, input)), `${id}: missing input ${input}`);
    }
    const files = [];
    for (const input of spec.inputs) {
      const abs = join(repoRoot, input);
      if (readdirSync(dirname(abs)).length && existsSync(abs)) {
        try {
          walkFiles(abs, files);
        } catch {
          files.push(abs);
        }
      }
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

test('WASM build stamps detect fresh builds, input edits, tool changes, missing outputs, and FORCE_WASM_REBUILD', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'wasm-stamp-test-'));
  try {
    // Recreate minimal syncro inputs and outputs inside the temporary root.
    for (const rel of [
      'exes/syncro/Cargo.toml',
      'exes/nifti/Cargo.toml',
      'exes/pipeline-host/Cargo.toml',
      'exes/synthsr/src/nifti.rs',
      'packages/syncro/scripts/build-wasm.mjs',
    ]) {
      const full = join(scratch, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `// fixture ${rel}\n`);
    }
    const toolsA = { toolchain: 'stable', rustc: 'rustc 1.88.0', wasmPack: 'wasm-pack 0.13.1', wasmOpt: 'wasm-opt 117', wasmBindgen: 'wasm-bindgen 0.2.100' };
    const toolsB = { ...toolsA, rustc: 'rustc 1.89.0' };

    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA }).fresh, false);

    mkdirSync(join(scratch, 'packages/syncro/wasm'), { recursive: true });
    writeFileSync(join(scratch, 'packages/syncro/wasm/syncro_wasm.js'), 'export default function() {}\n');
    writeFileSync(join(scratch, 'packages/syncro/wasm/syncro_wasm_bg.wasm'), Buffer.from([0, 97, 115, 109]));
    writeWasmStamp(WASM_BUILDS.syncro, { root: scratch, tools: toolsA });

    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA }).fresh, true);
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsB }).fresh, false);
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA, env: { FORCE_WASM_REBUILD: '1' } }).fresh, false);

    // Mutate a transitive input file (exes/synthsr/src/nifti.rs).
    writeFileSync(join(scratch, 'exes/synthsr/src/nifti.rs'), '// modified\n');
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA }).fresh, false);

    // Re-stamp, then corrupt an output file.
    writeWasmStamp(WASM_BUILDS.syncro, { root: scratch, tools: toolsA });
    assert.equal(isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA }).fresh, true);
    writeFileSync(join(scratch, 'packages/syncro/wasm/syncro_wasm_bg.wasm'), Buffer.from([0, 97, 115, 109, 1]));
    const corrupted = isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA });
    assert.equal(corrupted.fresh, false);
    assert.match(corrupted.reason, /checksum mismatch/);

    // Deleting an output invalidates freshness.
    rmSync(join(scratch, 'packages/syncro/wasm/syncro_wasm_bg.wasm'));
    const missing = isWasmFresh(WASM_BUILDS.syncro, { root: scratch, tools: toolsA });
    assert.equal(missing.fresh, false);
    assert.match(missing.reason, /missing output/);

    // Combined cache key is deterministic on real repo inputs.
    const a = combinedWasmCacheKey(WASM_BUILDS, { toolsByTarget: Object.fromEntries(Object.keys(WASM_BUILDS).map(id => [id, toolsA])) });
    const b = combinedWasmCacheKey(WASM_BUILDS, { toolsByTarget: Object.fromEntries(Object.keys(WASM_BUILDS).map(id => [id, toolsA])) });
    assert.equal(a.key, b.key);
    assert.equal(a.key.length, 32);
    assert.ok(computeWasmDigest(WASM_BUILDS.greedy, { tools: toolsA }).length === 64);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('all five WASM build scripts use isWasmFresh and writeWasmStamp', () => {
  for (const script of [
    'packages/greedy/scripts/build-wasm.mjs',
    'packages/syncro/scripts/build-wasm.mjs',
    'packages/fastprep/scripts/build-wasm.mjs',
    'packages/shoreline/scripts/build-wasm.mjs',
    'apps/qsmbly/scripts/build-wasm.mjs',
  ]) {
    const src = readFileSync(join(repoRoot, script), 'utf8');
    assert.match(src, /\bisWasmFresh\b/, `${script} must check isWasmFresh`);
    assert.match(src, /\bwriteWasmStamp\b/, `${script} must call writeWasmStamp`);
  }
  const action = readFileSync(join(repoRoot, '.github/actions/setup-wasm-bindgen/action.yml'), 'utf8');
  assert.match(action, /~\/\.cargo\/bin\/wasm-bindgen/);
  assert.doesNotMatch(action, /~\/\.cargo\/bin\/?$/m, 'setup-wasm-bindgen must cache only the wasm-bindgen executable, not all of ~/.cargo/bin');
});

test('MindGrab CPU parity fingerprint changes on any exercised runtime input and gates skipping strictly', async () => {
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: 'abc', every: false }), true);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: 'abc', every: true }), false);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: 'def', every: false }), false);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: '', every: false }), false);
  assert.equal(shouldSkipMindgrabSegmentations({ fingerprint: 'abc', verifiedFingerprint: undefined, every: false }), false);
  assert.match(chromiumRevision(), /^\d+:/);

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

    const base = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: '1248:156.0' });
    const same = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: '1248:156.0' });
    assert.equal(base, same);

    // Changing browser revision invalidates fingerprint.
    const newBrowser = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: '1249:157.0' });
    assert.notEqual(newBrowser, base);

    // Changing staged loader JS invalidates fingerprint.
    writeFileSync(
      join(dist, 'app-a/models/brainchop-mindgrab.js'),
      'export default async function() { /* changed */ return "/_runtime/mindgrab/brainchop-mindgrab.wasm"; }\n',
    );
    const newLoader = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: '1248:156.0' });
    assert.notEqual(newLoader, base);

    // Changing coi-serviceworker.js invalidates fingerprint.
    writeFileSync(join(dist, 'app-a/coi-serviceworker.js'), '// coi sw v2\n');
    const newSw = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: '1248:156.0' });
    assert.notEqual(newSw, newLoader);

    // Changing @brainchop/core API invalidates fingerprint.
    writeFileSync(apiPath, 'export async function segment() { return 2; }\n');
    const newApi = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: '1248:156.0' });
    assert.notEqual(newApi, newSw);

    // Changing WASM bytes invalidates fingerprint.
    writeFileSync(join(dist, '_runtime/mindgrab/brainchop-mindgrab.wasm'), Buffer.from('fake-wasm-v2'));
    const newWasm = await mindgrabParityFingerprint({ dist, repoRoot: scratch, registry, manifest, browserRevision: '1248:156.0' });
    assert.notEqual(newWasm, newApi);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('deploy-pages.yml and ci.yml enforce unified turbo-ci- cache, pruning, and main-push-only parity skip', () => {
  const pages = readWorkflow('deploy-pages.yml');
  const ci = readWorkflow('ci.yml');

  const pagesBuild = pages.jobs.build.steps;
  const ciComposite = ci.jobs['composite-site'].steps;

  // Both workflows share turbo-ci- with split restore + prune + main-only save.
  for (const [label, steps] of [['deploy-pages.yml', pagesBuild], ['ci.yml', ciComposite]]) {
    const restore = steps.find(step => step.id === 'turbo-cache');
    assert.ok(restore, `${label}: missing turbo-cache restore step`);
    assert.equal(restore.uses, 'actions/cache/restore@v6');
    assert.match(restore.with.key, /^turbo-ci-/);
    const pruneAt = steps.findIndex(step => (step.run ?? '').includes('scripts/prune-turbo-cache.mjs'));
    const saveAt = steps.findIndex(step => step.uses === 'actions/cache/save@v6' && step.with?.path === '.turbo');
    assert.ok(pruneAt > 0, `${label}: missing prune-turbo-cache step`);
    assert.ok(saveAt > pruneAt, `${label}: turbo cache must be pruned before saving`);
    assert.match(steps[saveAt].if, /github\.ref == 'refs\/heads\/main'/);
  }

  // Parity cache lookup in deploy-pages.yml has no restore-keys and only skips on push to main.
  const parityLookup = pagesBuild.find(step => step.id === 'parity-cache');
  assert.ok(parityLookup, 'deploy-pages.yml must look up mindgrab-parity cache');
  assert.equal(parityLookup.with['lookup-only'], true);
  assert.equal(parityLookup.with['restore-keys'], undefined, 'parity cache must require an exact fingerprint match');

  const verifyStep = pagesBuild.find(step => (step.run ?? '').includes('pnpm test:runtime-startup'));
  const expr = verifyStep.env.SHARED_BINARY_PARITY_VERIFIED_FINGERPRINT.replace(/^\$\{\{\s*|\s*\}\}$/g, '').replace(/\.(\w+-[\w-]+)/g, '["$1"]');
  const evalExpr = (eventName, ref, hit) => runInNewContext(expr, {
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

  // ci.yml site-runtime never skips MindGrab parity.
  const ciRuntimeYaml = JSON.stringify(ci.jobs['site-runtime']);
  assert.ok(!ciRuntimeYaml.includes('SHARED_BINARY_PARITY_VERIFIED_FINGERPRINT'), 'ci.yml site-runtime must never skip MindGrab parity');
});

test('pruneTurboCacheDirectory keeps active task hashes and removes stale artifacts', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'turbo-prune-test-'));
  try {
    writeFileSync(join(scratch, 'aaaa1111.tar.zst'), 'active-archive');
    writeFileSync(join(scratch, 'aaaa1111-meta.json'), '{}');
    writeFileSync(join(scratch, 'bbbb2222.tar.zst'), 'stale-archive');
    writeFileSync(join(scratch, 'bbbb2222-meta.json'), '{}');
    writeFileSync(join(scratch, 'unrelated.txt'), 'keep');

    const result = pruneTurboCacheDirectory(scratch, new Set(['aaaa1111']));
    assert.equal(result.kept, 2);
    assert.equal(result.removed, 2);
    assert.ok(existsSync(join(scratch, 'aaaa1111.tar.zst')));
    assert.ok(existsSync(join(scratch, 'aaaa1111-meta.json')));
    assert.ok(!existsSync(join(scratch, 'bbbb2222.tar.zst')));
    assert.ok(!existsSync(join(scratch, 'bbbb2222-meta.json')));
    assert.ok(existsSync(join(scratch, 'unrelated.txt')));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
