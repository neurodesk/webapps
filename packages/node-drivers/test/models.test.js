import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  IDENTITY_MODEL,
  createModelCache,
  defaultCacheDir,
  installedSha256,
  probeOnnxRuntime,
  resolveThreads,
  sha256Bytes,
  verifyCachedAsset,
} from '../src/models.js';

test('defaultCacheDir honors env override, XDG_CACHE_HOME, revision, and deterministic asset digest', () => {
  const prevEnv = process.env.NEURODESK_DEMO_MODEL_DIR;
  const prevXdg = process.env.XDG_CACHE_HOME;
  try {
    process.env.NEURODESK_DEMO_MODEL_DIR = '/custom/models';
    assert.equal(defaultCacheDir({ app: 'demo', envVar: 'NEURODESK_DEMO_MODEL_DIR', revision: 'rev1' }), '/custom/models');

    process.env.NEURODESK_DEMO_MODEL_DIR = '   ';
    assert.throws(
      () => defaultCacheDir({ app: 'demo', envVar: 'NEURODESK_DEMO_MODEL_DIR', strictEnv: true }),
      /NEURODESK_DEMO_MODEL_DIR must be a non-empty string/,
    );

    delete process.env.NEURODESK_DEMO_MODEL_DIR;
    process.env.XDG_CACHE_HOME = '/xdg/cache';
    assert.equal(defaultCacheDir({ app: 'demo', envVar: 'NEURODESK_DEMO_MODEL_DIR', revision: 'rev1' }), join('/xdg/cache', 'neurodesk', 'demo', 'rev1'));
    assert.equal(defaultCacheDir({ app: 'demo', revision: '' }), join('/xdg/cache', 'neurodesk', 'demo'));

    const assets = [
      { filename: 'b.onnx', sha256: '2'.repeat(64) },
      { filename: 'a.onnx', sha256: '1'.repeat(64) },
    ];
    const digestA = installedSha256(assets);
    const digestB = installedSha256([...assets].reverse());
    assert.equal(digestA, digestB);
    assert.equal(
      defaultCacheDir({ app: 'demo', assets, digestLength: 12 }),
      join('/xdg/cache', 'neurodesk', 'demo', digestA.slice(0, 12)),
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NEURODESK_DEMO_MODEL_DIR;
    else process.env.NEURODESK_DEMO_MODEL_DIR = prevEnv;
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
  }
});

test('resolveThreads validates positive integers and supports custom flag errors', () => {
  assert.equal(resolveThreads('4'), 4);
  assert.equal(resolveThreads(' 8 '), 8);
  assert.equal(resolveThreads(2), 2);
  assert.throws(() => resolveThreads('0'), /positive integer/);
  assert.throws(() => resolveThreads('-3', { flag: '--threads' }), /--threads must be a positive integer/);
  assert.throws(() => resolveThreads('2.5'), /positive integer/);
});

test('createModelCache verifies cached files, rejects corrupt/missing offline assets, and atomically stores downloads', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'node-drivers-models-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  const payload = Buffer.from('verified-model-bytes-v1');
  const asset = {
    filename: 'sub/demo.onnx',
    bytes: payload.byteLength,
    sha256: sha256Bytes(payload),
    url: 'https://example.invalid/sub/demo.onnx',
  };
  let downloads = 0;
  const cache = createModelCache({
    app: 'demo',
    tool: 'demo-cli',
    assets: [asset],
    fetchBytes: async () => {
      downloads += 1;
      return payload;
    },
  });

  // Missing in offline mode fails with actionable command hint.
  await assert.rejects(
    () => cache.downloadModels({ cacheDir: work, offline: true }),
    /missing from the offline model directory.*demo-cli download-models/,
  );

  // Online download verifies checksum and writes atomically (creating nested parent directories).
  const summary = await cache.downloadModels({ cacheDir: work, offline: false });
  assert.equal(summary.count, 1);
  assert.equal(summary.installedSha256, installedSha256([asset]));
  assert.equal(downloads, 1);
  assert.deepEqual(await readFile(join(work, 'sub', 'demo.onnx')), payload);

  // Second call hits verified cache without downloading again.
  const loaded = await cache.loadAsset(asset, { cacheDir: work, offline: true });
  assert.deepEqual(loaded, payload);
  assert.equal(downloads, 1);

  // Corrupt cached file fails verification clearly.
  await writeFile(join(work, 'sub', 'demo.onnx'), Buffer.from('corrupted-model-bytes!!'));
  await assert.rejects(
    () => verifyCachedAsset(join(work, 'sub', 'demo.onnx'), asset),
    /failed checksum verification/,
  );
  await assert.rejects(
    () => cache.loadAsset(asset, { cacheDir: work, offline: true }),
    /failed checksum verification/,
  );
});

test('probeOnnxRuntime runs IDENTITY_MODEL, releases session even on error, and validates output 42', async () => {
  let released = false;
  const fakeOrt = {
    env: { versions: { node: '1.22.0-test' } },
    Tensor: class {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
      }
    },
    InferenceSession: {
      async create(modelBytes, opts) {
        assert.deepEqual(modelBytes, IDENTITY_MODEL);
        assert.deepEqual(opts.executionProviders, ['cpu']);
        return {
          async run({ x }) {
            return { y: { data: Float32Array.of(x.data[0]) } };
          },
          async release() {
            released = true;
          },
        };
      },
    },
  };
  const info = await probeOnnxRuntime(fakeOrt);
  assert.deepEqual(info, { onnxRuntime: '1.22.0-test', executionProvider: 'cpu' });
  assert.equal(released, true);

  // Wrong output value fails while still releasing the session.
  let releasedBad = false;
  const badOrt = {
    ...fakeOrt,
    InferenceSession: {
      async create() {
        return {
          async run() { return { y: { data: Float32Array.of(0) } }; },
          async release() { releasedBad = true; },
        };
      },
    },
  };
  await assert.rejects(() => probeOnnxRuntime(badOrt), /ONNX Runtime CPU check failed/);
  assert.equal(releasedBad, true);
});
