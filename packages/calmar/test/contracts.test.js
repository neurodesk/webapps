import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import manifest from '../model.manifest.json' with { type: 'json' };
import assets from '../assets.lock.json' with { type: 'json' };

test('CLI model pins and defaults equal the browser manifest', async () => {
  const browser = JSON.parse(
    await readFile(new URL('../../../apps/calmar/web/models/manifest.json', import.meta.url))
  );
  assert.deepEqual(manifest, browser);
  assert.equal(
    manifest.modelAssets.find((asset) => asset.id === 'lnm-stroke-lesion').preprocessing.paddingMode,
    'minimum'
  );
  for (const id of ['lnm-synthstrip', 'lnm-stroke-lesion', 'lnm-synthmorph-mni']) {
    const model = manifest.modelAssets.find((asset) => asset.id === id);
    assert.equal(assets.find((asset) => asset.id === id).sha256, model.checksum.replace(/^sha256:/, ''));
  }
  assert.equal(assets.length, 20);
  const filenames = new Set();
  for (const asset of assets) {
    assert.match(asset.url, /(?:\/resolve\/|raw\.githubusercontent\.com\/[^/]+\/[^/]+\/)[0-9a-f]{40}\//);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(asset.bytes) && asset.bytes > 0);
    assert.equal(filenames.has(asset.filename), false);
    filenames.add(asset.filename);
    assert.equal(asset.filename.includes('..'), false);
  }
});

test('command parser refuses unknown, repeated and missing-value flags', () => {
  for (const args of [
    ['prepare', 'input', 'output', '--threads', '4', '--threads', '2'],
    ['prepare', 'input', 'output', '--threads'],
    ['prepare', 'input', 'output', '--report'],
    ['prepare', 'input', 'output', '--offline', '--offline'],
    ['map', 'input', 'output', '--reviewed', '--reviewed'],
    ['map', 'input', 'output', '--deepisles'],
    ['download-models', 'extra'],
  ]) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../bin/calmar.js', import.meta.url)), ...args],
      { encoding: 'utf8' }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid option|Repeated option|Unexpected positional/);
    assert.equal(result.stdout, '');
  }
});


test('CT preparation refuses to run without a model that is described as reading CT', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadCtLesionModel, prepareLesion } = await import('../src/node.js');
  const dir = await mkdtemp(join(tmpdir(), 'calmar-ct-model-'));
  try {
    const cli = (...args) =>
      spawnSync(process.execPath, [fileURLToPath(new URL('../bin/calmar.js', import.meta.url)), ...args], {
        encoding: 'utf8',
      });
    // No CT model is bundled, and the T1 model is never used in its place.
    const bare = cli('prepare', 'ct.nii.gz', join(dir, 'out'), '--modality', 'ct');
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /CT needs --model/);
    assert.match(cli('prepare', 'ct.nii.gz', join(dir, 'out'), '--modality', 'pet').stderr, /Modality must be t1 or ct/);
    await assert.rejects(prepareLesion({ input: 't1.nii', output: join(dir, 'out'), model: 'x.onnx' }), /--model goes with --modality ct/);

    const model = join(dir, 'ct-lesion.onnx');
    await writeFile(model, 'not a real model');
    await assert.rejects(loadCtLesionModel(model), /ct-lesion\.json is missing/);
    await writeFile(join(dir, 'ct-lesion.json'), JSON.stringify({ inputModality: 'T1' }));
    await assert.rejects(loadCtLesionModel(model), /not described as a CT model/);
    await writeFile(
      join(dir, 'ct-lesion.json'),
      JSON.stringify({ inputModality: 'CT', probabilityThreshold: 0.55, preprocessing: { brainMasked: true }, training: { dataset: 'AISD' } })
    );
    const loaded = await loadCtLesionModel(model);
    assert.equal(loaded.entry.id, 'ct-lesion');
    assert.equal(loaded.entry.probabilityThreshold, 0.55);
    // What the description leaves out is what the app's lesion model runs with.
    const base = manifest.modelAssets.find((asset) => asset.id === 'lnm-stroke-lesion');
    assert.deepEqual(loaded.entry.patchSize, base.patchSize);
    assert.equal(loaded.entry.overlap, base.overlap);
    assert.equal(loaded.entry.preprocessing.paddingMode, 'minimum');
    assert.equal(loaded.entry.preprocessing.brainMasked, true);
    assert.match(loaded.sha256, /^[0-9a-f]{64}$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('release validation refuses absent model configuration before preparation', () => {
  const env = { ...process.env };
  delete env.NEURODESK_CALMAR_MODEL_DIR;
  const result = spawnSync(process.execPath, ['packages/calmar/validation/cli-check.mjs'], {
    cwd: new URL('../../../', import.meta.url),
    env,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Set NEURODESK_CALMAR_MODEL_DIR or pass --executable/);
});
