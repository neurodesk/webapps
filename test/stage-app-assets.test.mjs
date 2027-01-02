import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stageAppAssets } from '../scripts/stage-app-assets.mjs';

test('stageAppAssets copies relative directories, selected files, cleans targets, removes excluded paths, and surfaces missingHint', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'stage-app-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const appDir = join(root, 'apps', 'demo');
  const wasmDir = join(root, 'packages', 'demo', 'wasm');
  await mkdir(join(wasmDir, 'single'), { recursive: true });
  await mkdir(join(appDir, 'public', 'demo-wasm'), { recursive: true });
  await writeFile(join(appDir, 'public', 'demo-wasm', 'stale.txt'), 'stale');
  await writeFile(join(wasmDir, 'single', 'mod.wasm'), 'wasm-bytes');
  await writeFile(join(wasmDir, 'single', 'package.json'), '{"type":"module"}');
  await writeFile(join(wasmDir, 'selected.mjs'), 'export const ok = 1;');
  await writeFile(join(wasmDir, 'ignored.txt'), 'do not copy');

  await writeFile(join(appDir, 'package.json'), JSON.stringify({
    name: 'demo',
    neurodeskWebapp: {
      stageAssets: [
        { from: '../../packages/demo/wasm', to: 'public/demo-wasm', remove: ['single/package.json'] },
        { from: '../../packages/demo/wasm', to: 'public/selected', files: ['selected.mjs'] },
      ],
    },
  }));

  await stageAppAssets(appDir);

  assert.equal(existsSync(join(appDir, 'public', 'demo-wasm', 'stale.txt')), false);
  assert.equal(await readFile(join(appDir, 'public', 'demo-wasm', 'single', 'mod.wasm'), 'utf8'), 'wasm-bytes');
  assert.equal(existsSync(join(appDir, 'public', 'demo-wasm', 'single', 'package.json')), false);
  assert.equal(await readFile(join(appDir, 'public', 'selected', 'selected.mjs'), 'utf8'), 'export const ok = 1;');
  assert.equal(existsSync(join(appDir, 'public', 'selected', 'ignored.txt')), false);

  await writeFile(join(appDir, 'package.json'), JSON.stringify({
    name: 'demo',
    neurodeskWebapp: {
      stageAssets: [
        { from: '../../packages/missing/wasm', to: 'public/missing', missingHint: 'build the missing wasm package first.' },
      ],
    },
  }));
  await assert.rejects(() => stageAppAssets(appDir), /build the missing wasm package first\./);
});

test('stageAppAssets resolves package assets, rootFiles, and versioned directories with stale version pruning', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'stage-app-pkg-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const appDir = join(root, 'apps', 'demo');
  const pkgDir = join(appDir, 'node_modules', '@example', 'runtime');
  await mkdir(join(pkgDir, 'dist', 'models'), { recursive: true });
  await mkdir(join(appDir, 'public', 'runtime', '0.9.0'), { recursive: true });
  await writeFile(join(appDir, 'public', 'runtime', '0.9.0', 'old.bin'), 'old');
  await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: '@example/runtime', version: '1.2.3' }));
  await writeFile(join(pkgDir, 'LICENSE'), 'MIT');
  await writeFile(join(pkgDir, 'dist', 'worker.js'), 'self.postMessage("ready");');
  await writeFile(join(pkgDir, 'dist', 'models', 'weights.bin'), 'weights');

  await writeFile(join(appDir, 'package.json'), JSON.stringify({
    name: 'demo',
    neurodeskWebapp: {
      stageAssets: [
        {
          package: '@example/runtime',
          from: 'dist',
          to: 'public/runtime',
          versioned: true,
          files: ['worker.js', 'models/weights.bin'],
          rootFiles: ['LICENSE'],
        },
      ],
    },
  }));

  await stageAppAssets(appDir);

  assert.equal(existsSync(join(appDir, 'public', 'runtime', '0.9.0')), false);
  assert.equal(await readFile(join(appDir, 'public', 'runtime', '1.2.3', 'worker.js'), 'utf8'), 'self.postMessage("ready");');
  assert.equal(await readFile(join(appDir, 'public', 'runtime', '1.2.3', 'models', 'weights.bin'), 'utf8'), 'weights');
  assert.equal(await readFile(join(appDir, 'public', 'runtime', '1.2.3', 'LICENSE'), 'utf8'), 'MIT');
});
