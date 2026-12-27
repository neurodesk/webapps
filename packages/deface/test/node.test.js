import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { MODEL_ASSETS, checkInstallation, defaultCacheDir, downloadModels } from '../src/node.js';
import { createFaceMask, isKept } from '../src/face-mask.js';
import * as defacePipeline from '../src/pipeline.js';
const { METHODS, TEMPLATE_NAME, deface } = defacePipeline;

const cli = fileURLToPath(new URL('../bin/deface.js', import.meta.url));
const fixture = fileURLToPath(new URL('../../../apps/calmar/tests/fixtures/synthstrip-mini/T1.nii.gz', import.meta.url));
const automation = JSON.parse(await readFile(new URL('../../../apps/deface/automation.json', import.meta.url), 'utf8'));

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'deface-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, cache: join(root, 'templates') };
}

function forbidNetwork(t) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    throw new Error('network is not available in this test');
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, NEURODESK_OFFLINE: '1', ...env } });
  if (result.error) throw result.error;
  return result;
}

// A niimath stand-in that records each argv and its staged inputs, and returns the output's name.
function recordingNiimath() {
  const calls = [];
  return {
    calls,
    async run(args, { inputs, output }) {
      calls.push({ args, inputs: Object.keys(inputs), output });
      return new TextEncoder().encode(output);
    },
  };
}

const gzipped = Uint8Array.of(0x1f, 0x8b, 0);
const template = Uint8Array.of(1);

test('the command line offers exactly the web app\'s methods', () => {
  assert.deepEqual(Object.keys(METHODS), automation.operations.deface.parameters.method.enum);
  assert.equal(automation.operations.deface.parameters.method.default, 'allineate');
});

test('installation holds the MNI template the registry pins', async () => {
  const registry = JSON.parse(await readFile(new URL('../../../models/deface.manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(MODEL_ASSETS.map(({ filename }) => filename), [TEMPLATE_NAME]);
  for (const asset of MODEL_ASSETS) {
    const pinned = registry.assets.find(({ filename }) => filename === asset.filename);
    assert.deepEqual({ ...pinned, url: undefined }, { filename: asset.filename, bytes: asset.bytes, sha256: asset.sha256, url: undefined });
    assert.equal(asset.url, pinned.url);
  }
});

test('each allineate method is one niimath -deface argv in the input datatype', async () => {
  const expected = {
    allineate: ['-deface', TEMPLATE_NAME, 'face-mask.nii'],
    allineate_robustfov: ['-robustfov', '-deface', TEMPLATE_NAME, 'face-mask.nii'],
    allineate_hel: ['-deface', TEMPLATE_NAME, 'face-mask.nii', '-cost', 'hel'],
    allineate_hel_robustfov: ['-robustfov', '-deface', TEMPLATE_NAME, 'face-mask.nii', '-cost', 'hel'],
  };
  for (const [method, operations] of Object.entries(expected)) {
    const niimath = recordingNiimath();
    const result = await deface({ input: gzipped, method, template, niimath });
    assert.deepEqual(niimath.calls, [{
      args: ['input.nii.gz', '-gz', '0', ...operations, 'defaced.nii', '-odt', 'input'],
      inputs: ['input.nii.gz', TEMPLATE_NAME, 'face-mask.nii'],
      output: 'defaced.nii',
    }], method);
    assert.equal(result.image.name, 'defaced.nii');
    assert.equal(result.mask, undefined);
  }
});

test('the face mask lies on the template grid and separates the face from the brain', () => {
  const mask = createFaceMask();
  const view = new DataView(mask.buffer);
  assert.deepEqual([42, 44, 46].map((offset) => view.getInt16(offset, true)), [193, 229, 193]);
  assert.equal(mask.length, 352 + 193 * 229 * 193);
  // Millimetre position (x, y, z) through the header's sform.
  const origin = [292, 308, 324].map((offset) => view.getFloat32(offset, true));
  assert.deepEqual(origin, [-96, -132, -78]);
  assert.deepEqual([268, 272, 276].map((offset) => view.getFloat32(offset, true)), origin, 'qform');
  const at = (x, y, z) => mask[352 + (x - origin[0]) + 193 * ((y - origin[1]) + 229 * (z - origin[2]))];
  const landmarks = {
    'frontal pole': [0, 72, 0, 1], 'orbitofrontal cortex': [20, 60, -24, 1], 'temporal pole': [40, 24, -36, 1],
    cerebellum: [20, -60, -40, 1], 'occipital pole': [0, -104, 0, 1], vertex: [0, -20, 82, 1],
    'nose tip': [0, 96, -45, 0], eye: [32, 70, -36, 0], 'back of the eye': [32, 54, -34, 0], 'air above the forehead': [0, 75, 80, 0], 'air behind the neck': [0, -120, -60, 0],
    mouth: [0, 80, -72, 0], ear: [82, -20, -30, 0],
  };
  for (const [name, [x, y, z, kept]] of Object.entries(landmarks)) {
    assert.equal(at(x, y, z), kept, name);
    assert.equal(isKept(x, y, z), kept === 1, name);
  }
  assert.equal(isKept(0, 0, -100), false, 'below the template');
});

test('an uncompressed input is staged under a .nii name', async () => {
  const niimath = recordingNiimath();
  await deface({ input: Uint8Array.of(92, 1, 0, 0), method: 'allineate', template, niimath });
  assert.equal(niimath.calls[0].args[0], 'input.nii');
});

test('the allineate methods refuse to run without the template', async () => {
  await assert.rejects(deface({ input: gzipped, method: 'allineate', niimath: recordingNiimath() }), /need the MNI template/);
});

test('MindGrab methods multiply the (cropped) input by its mask, grown for a border', async () => {
  const requests = [];
  const mindgrab = {
    version: '0.1.20260925',
    async segment(input, options) {
      requests.push({ input: new TextDecoder().decode(input), options });
      return { mask: new TextEncoder().encode('mask').buffer, backend: 'cpu', elapsedMs: 1 };
    },
  };
  const mul = (native) => ({ args: [native, '-gz', '0', '-mul', 'brain-mask.nii', 'defaced.nii', '-odt', 'input'], inputs: [native, 'brain-mask.nii'], output: 'defaced.nii' });
  const robustfov = { args: ['input.nii.gz', '-gz', '0', '-robustfov', 'robustfov.nii', '-odt', 'input'], inputs: ['input.nii.gz'], output: 'robustfov.nii' };
  const close = { args: ['mindgrab-mask.nii', '-gz', '0', '-close', '1', '8', '0', 'brain-mask.nii', '-odt', 'input'], inputs: ['mindgrab-mask.nii'], output: 'brain-mask.nii' };
  const expected = {
    mindgrab: [mul('input.nii.gz')],
    mindgrab_robust: [robustfov, mul('robustfov.nii')],
    mindgrab8: [close, mul('input.nii.gz')],
    mindgrab_robust8: [robustfov, close, mul('robustfov.nii')],
  };
  for (const [method, calls] of Object.entries(expected)) {
    const niimath = recordingNiimath();
    requests.length = 0;
    const result = await deface({ input: gzipped, method, niimath, mindgrab, mindgrabOptions: { backend: 'cpu' } });
    assert.deepEqual(niimath.calls, calls, method);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].options, { backend: 'cpu', model: 'mindgrab', mask: true, gzipOutput: false });
    assert.equal(requests[0].input, method.includes('robust') ? 'robustfov.nii' : '\u001f�\u0000');
    assert.equal(result.mask.name, 'brain-mask.nii');
    assert.deepEqual(result.provenance.mindgrab, { version: '0.1.20260925', model: 'mindgrab', backend: 'cpu', elapsedMs: 1 });
  }
});

test('an unknown method is refused before anything runs', async () => {
  const niimath = recordingNiimath();
  await assert.rejects(deface({ input: gzipped, method: 'spm', template, niimath }), /Method must be allineate, .* or mindgrab_robust8, not "spm"/);
  assert.deepEqual(niimath.calls, []);
});

test('the template directory comes from the launcher variable', () => {
  const original = process.env.NEURODESK_DEFACE_MODEL_DIR;
  process.env.NEURODESK_DEFACE_MODEL_DIR = '/opt/deface/models';
  try {
    assert.equal(defaultCacheDir(), '/opt/deface/models');
  } finally {
    if (original === undefined) delete process.env.NEURODESK_DEFACE_MODEL_DIR;
    else process.env.NEURODESK_DEFACE_MODEL_DIR = original;
  }
});

test('offline installation names the missing template and never downloads', async (t) => {
  const { cache } = await workspace(t);
  const requests = forbidNetwork(t);
  await assert.rejects(downloadModels({ cacheDir: cache, offline: true }), /res-01_T1w\.nii\.gz is missing from the offline model directory/);
  assert.deepEqual(requests, []);
});

test('a corrupted cached template fails verification instead of loading', async (t) => {
  const { cache } = await workspace(t);
  forbidNetwork(t);
  await mkdir(cache);
  await writeFile(join(cache, TEMPLATE_NAME), 'not the template');
  await assert.rejects(downloadModels({ cacheDir: cache }), /Cached .*res-01_T1w\.nii\.gz failed checksum verification/);
});

test('the launcher environment alone keeps the methods offline and writes nothing', async (t) => {
  const { root, cache } = await workspace(t);
  const input = join(root, 'head.nii.gz');
  await copyFile(fixture, input);
  const result = run([input, join(root, 'out')], { NEURODESK_DEFACE_MODEL_DIR: cache });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /res-01_T1w\.nii\.gz is missing from the offline model directory/);
  // The face check of the MindGrab methods needs it too.
  assert.match(run([input, join(root, 'out'), '--method', 'mindgrab'], { NEURODESK_DEFACE_MODEL_DIR: cache }).stderr, /res-01_T1w\.nii\.gz is missing/);
  assert.deepEqual(await readdir(root), ['head.nii.gz']);
});

test('the command line refuses bad arguments before reading the input', async (t) => {
  const { root } = await workspace(t);
  const output = join(root, 'out');
  assert.match(run([fixture, output, '--method', 'spm']).stderr, /--method must be one of allineate, .*mindgrab_robust8, not "spm"/);
  assert.match(run([join(root, 'head.mgz'), output]).stderr, /is not NIfTI/);
  assert.match(run([fixture]).stderr, /Give one NIfTI image and a new output directory/);
  assert.match(run(['self-check', 'extra']).stderr, /self-check does not accept arguments/);
  assert.match(run(['download-models', '--method', 'mindgrab']).stderr, /download-models does not accept --method/);
  await mkdir(output);
  await writeFile(join(output, 'keep.txt'), 'existing');
  assert.match(run([fixture, output, '--method', 'mindgrab']).stderr, /is not empty/);
  assert.match(run(['--help']).stdout, /mindgrab_robust8/);
});

test('self-check runs the vendored niimath WebAssembly and loads MindGrab', async () => {
  const report = await checkInstallation();
  assert.equal(report.niimathSmokeTestVoxels, 512);
  assert.equal(report.mindgrab, '1.0.0');
});

function makeSyntheticNifti({ dims = [10, 10, 10], pixdim = [2, 2, 2], qform = 1, sform = 1, srows = null, fill }) {
  const n = dims[0] * dims[1] * dims[2];
  const bytes = new Uint8Array(352 + n * 4);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, dims[0], true);
  view.setInt16(44, dims[1], true);
  view.setInt16(46, dims[2], true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(76, 1, true);
  view.setFloat32(80, pixdim[0], true);
  view.setFloat32(84, pixdim[1], true);
  view.setFloat32(88, pixdim[2], true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(252, qform, true);
  view.setInt16(254, sform, true);
  if (srows) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < srows[r].length; c++) {
        view.setFloat32(280 + r * 16 + c * 4, srows[r][c], true);
      }
    }
  }
  bytes.set([0x6e, 0x2b, 0x31, 0], 344);
  const voxels = new Float32Array(bytes.buffer, 352, n);
  for (let i = 0; i < n; i++) voxels[i] = fill(i, n);
  return bytes;
}

test('allineate checks the complete first volume even when the gzip trailer fails', async () => {
  const head = makeSyntheticNifti({ fill: (i) => i < 500 ? 100 : 0 });
  const expected = await defacePipeline.inspectDefaceResult(head, head);
  assert.match(expected.warnings[0], /registration missed the face/);
  assert.equal(expected.metrics.removedForegroundPct, 0);

  // Stored blocks let us flip a low mantissa bit inside a foreground voxel.
  // That breaks the CRC without changing which tissue was removed.
  const packed = gzipSync(head, { level: 0 });
  const badCrc = Buffer.from(packed);
  badCrc[packed.length - 8] ^= 1;
  const changed = Buffer.from(packed);
  changed[packed.length - 8 - head.length + 352 + 450 * 4] ^= 1;
  const named = gzipSync(head);
  named[3] = 8; // FNAME before the DEFLATE payload
  for (const [name, bytes] of Object.entries({
    intact: packed,
    namedWithoutTrailer: Buffer.concat([named.subarray(0, 10), Buffer.from('head.nii\0'), named.subarray(10, -8)]),
    missingTrailer: packed.subarray(0, -8),
    badCrc,
    changed,
    trailingBytes: Buffer.concat([packed, Buffer.from([1, 2, 3])]),
  })) {
    assert.deepEqual(await defacePipeline.inspectDefaceResult(bytes, head), expected, name);
  }
});

test('the deface check stops inflating after the first volume including its voxel offset', async (t) => {
  const head = makeSyntheticNifti({ fill: (i) => i < 500 ? 100 : 0 });
  const offset = 8192;
  const extended = new Uint8Array(offset + head.length - 352 + 8 * 1024 * 1024);
  extended.set(head.subarray(0, 352));
  new DataView(extended.buffer).setFloat32(108, offset, true);
  extended.set(head.subarray(352), offset);
  const packed = gzipSync(extended);
  const NativeStream = DecompressionStream;
  let inflated = 0;
  t.mock.method(globalThis, 'DecompressionStream', function (format) {
    const { readable, writable } = new NativeStream(format);
    const counted = readable.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        inflated += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }));
    return { readable: counted, writable };
  });
  const expected = await defacePipeline.inspectDefaceResult(head, head);
  assert.deepEqual(await defacePipeline.inspectDefaceResult(packed, head), expected);
  assert.ok(inflated >= offset + head.length - 352 && inflated < extended.length / 2, `read ${inflated} bytes`);
});

test('allineate reports an unavailable check through the result and command-line provenance', async () => {
  const head = makeSyntheticNifti({ fill: (i) => i < 500 ? 100 : 0 });
  const unsupported = head.slice();
  new DataView(unsupported.buffer).setInt16(70, 128, true);
  const mismatchedWidth = head.slice();
  new DataView(mismatchedWidth.buffer).setInt16(72, 8, true);
  const noSamples = makeSyntheticNifti({ fill: () => NaN });
  const nifti2 = head.slice();
  new DataView(nifti2.buffer).setInt32(0, 540, true);
  const warning = 'The result could not be checked automatically. Look at the face area before you share this image.';
  const result = await deface({ input: gzipSync(nifti2), method: 'allineate_hel', template, niimath: { run: async () => head } });
  assert.deepEqual(result.warnings, [warning]);
  assert.deepEqual(result.provenance.warnings, [warning]);
  for (const unreadable of [gzipped, unsupported, mismatchedWidth, noSamples, gzipSync(head.subarray(0, -1)), head.subarray(0, 100)]) {
    assert.deepEqual(await defacePipeline.inspectDefaceResult(unreadable, head), { warnings: [warning] });
    assert.deepEqual(await defacePipeline.inspectDefaceResult(head, unreadable), { warnings: [warning] });
  }
});

test('allineate neck crops compare only retained voxels, including on a tilted grid', async () => {
  // Removing four inferior slices moves the origin by (0, -4, 8) mm.
  // The neck alone accounts for more than half the original foreground.
  const srows = [[2, 0, 0, 10], [0, 2, -1, 20], [0, 1, 2, 30]];
  const head = makeSyntheticNifti({ srows, fill: (i) => i < 400 || i % 10 < 5 ? 100 : 0 });
  const crop = (removed) => makeSyntheticNifti({
    dims: [10, 10, 6],
    srows: [[2, 0, 0, 10], [0, 2, -1, 16], [0, 1, 2, 38]],
    fill: (i) => i % 10 >= removed && i % 10 < 5 ? 100 : 0,
  });
  for (const method of ['allineate_robustfov', 'allineate_hel_robustfov']) {
    const good = await defacePipeline.inspectDefaceResult(gzipSync(head), crop(1), method);
    assert.deepEqual(good.warnings, [], method);
    assert.equal(good.metrics.removedForegroundPct, 20, method);
    assert.equal(good.metrics.removedTotalPct, 10, method);
    const missed = await defacePipeline.inspectDefaceResult(head, crop(0), method);
    assert.match(missed.warnings[0], /registration missed the face/, method);
    const excessive = await defacePipeline.inspectDefaceResult(head, crop(4), method);
    assert.match(excessive.warnings[0], /80\.0% of foreground tissue/, method);
  }

  const result = await deface({ input: head, template, method: 'allineate_robustfov', niimath: { run: async () => crop(0) } });
  assert.match(result.warnings[0], /registration missed the face/);
  assert.deepEqual(result.provenance.warnings, result.warnings);
});

test('a reversed axis and non-contiguous crop retain the correct source rows', async () => {
  const srows = [[2, 0, 0, 0], [0, 0, 2, 0], [0, -2, 0, 20]];
  const head = makeSyntheticNifti({ srows, fill: (i) => i % 100 < 80 ? 100 : 0 });
  const cropped = makeSyntheticNifti({
    dims: [10, 6, 10],
    // The output expresses the same distances in micrometres.
    srows: [[2000, 0, 0, 0], [0, 0, 2000, 0], [0, -2000, 0, 12000]],
    fill: (i) => i % 60 < 40 ? 100 : 0,
  });
  cropped[123] = 3;
  for (const method of ['allineate_robustfov', 'allineate_hel_robustfov']) {
    const check = await defacePipeline.inspectDefaceResult(head, cropped, method);
    assert.equal(check.metrics.removedForegroundPct, 0);
    assert.match(check.warnings[0], /registration missed the face/);
  }
});

test('a neck crop reports an unchecked result if the grids cannot be matched reliably', async () => {
  const srows = [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0]];
  const head = makeSyntheticNifti({ srows, fill: (i) => i < 500 ? 100 : 0 });
  const cropped = makeSyntheticNifti({ dims: [10, 10, 5], fill: () => 100 });
  const qformOnly = makeSyntheticNifti({ sform: 0, fill: (i) => i < 500 ? 100 : 0 });
  const orientedCrop = makeSyntheticNifti({ dims: [10, 10, 5], srows, fill: () => 100 });
  for (const method of ['allineate_robustfov', 'allineate_hel_robustfov']) {
    const unmatched = await defacePipeline.inspectDefaceResult(qformOnly, orientedCrop, method);
    assert.match(unmatched.warnings[0], /could not be checked/);
    for (const output of [
      cropped,
      cropped.subarray(0, 180),
      makeSyntheticNifti({ dims: [10, 10, 1], srows: [srows[0], srows[1], [0, 0, 0, 0]], fill: () => 100 }),
      makeSyntheticNifti({ dims: [10, 10, 5], sform: 0, fill: () => 100 }),
      makeSyntheticNifti({ srows: [srows[0], srows[1], [0, 0, 2, 2]], fill: () => 100 }),
      ...[3, 50].map((z) => makeSyntheticNifti({
        dims: [10, 10, 5], srows: [srows[0], srows[1], [0, 0, 2, z]], fill: () => 100,
      })),
    ]) {
      const unchecked = await defacePipeline.inspectDefaceResult(head, output, method);
      assert.match(unchecked.warnings[0], /could not be checked/);
    }
    const sameGrid = await defacePipeline.inspectDefaceResult(head, head, method);
    assert.match(sameGrid.warnings[0], /registration missed the face/);
  }
  const mismatch = await defacePipeline.inspectDefaceResult(head, cropped);
  assert.match(mismatch.warnings[0], /could not be checked/);
});

test('MindGrab checks only orientation when a cropped brain mask keeps 20% of foreground tissue', async () => {
  const srows = [[2, 0, 0, 0], [0, 2, 0, 0], [0, 0, 2, 0]];
  const head = makeSyntheticNifti({ srows, fill: (i) => i % 10 < 5 ? 100 : 0 });
  const unoriented = makeSyntheticNifti({ qform: 0, sform: 0, fill: () => 100 });
  const cropped = makeSyntheticNifti({
    dims: [10, 10, 5],
    srows: [srows[0], srows[1], [0, 0, 2, 10]],
    fill: (i) => i % 10 === 0 ? 100 : 0,
  });
  for (const method of ['mindgrab', 'mindgrab8', 'mindgrab_robust', 'mindgrab_robust8']) {
    assert.deepEqual(await defacePipeline.inspectDefaceResult(head, cropped, method), { warnings: [] });
    assert.deepEqual(await defacePipeline.inspectDefaceResult(head, head, method), { warnings: [] });
    const check = await defacePipeline.inspectDefaceResult(gzipSync(unoriented), cropped, method);
    assert.equal(check.warnings.length, 1);
    assert.match(check.warnings[0], /no anatomical orientation/);
  }
});

test('deface warns on missing orientation, already-defaced scans, excessive erasure, and oblique small skulls while staying silent on ordinary and scaled heads', async () => {
  // 50% foreground (voxels 0..499 = 100), 50% background (500..999 = 0).
  const headIn = makeSyntheticNifti({ fill: (i) => (i < 500 ? 100 : 0) });
  const stubNiimath = (outputBytes) => ({ run: async () => outputBytes });

  // Normal head defacing via deface(): 20% of foreground (10% total) removed -> no warnings.
  const normalOut = makeSyntheticNifti({ fill: (i) => (i >= 100 && i < 500 ? 100 : 0) });
  const normalRes = await deface({
    input: headIn,
    method: 'allineate',
    template: new Uint8Array([1]),
    niimath: stubNiimath(normalOut),
  });
  assert.deepEqual(normalRes.warnings, []);

  // Scaled int16 -> float32 rounding jitter must not be counted as voxel removal.
  const jitterOut = makeSyntheticNifti({ fill: (i) => (i >= 100 && i < 500 ? 100.0002 : 0) });
  const jitterRes = await deface({
    input: headIn,
    method: 'allineate',
    template: new Uint8Array([1]),
    niimath: stubNiimath(jitterOut),
  });
  assert.deepEqual(jitterRes.warnings, []);

  // Missing qform & sform (Analyze-style): warns via deface() even when removal share looks normal.
  const noFormIn = makeSyntheticNifti({ qform: 0, sform: 0, fill: (i) => (i < 500 ? 100 : 0) });
  const noFormRes = await deface({
    input: noFormIn,
    method: 'allineate',
    template: new Uint8Array([1]),
    niimath: stubNiimath(normalOut),
  });
  assert.ok(noFormRes.warnings.some((w) => /no anatomical orientation/i.test(w)));

  // Already defaced / skull-stripped scan: <4% of tissue removed -> mentions already defaced.
  const tinyRemovalOut = makeSyntheticNifti({ fill: (i) => (i >= 15 && i < 500 ? 100 : 0) });
  const tinyCheck = await defacePipeline.inspectDefaceResult(headIn, tinyRemovalOut, 'allineate');
  assert.ok(tinyCheck.warnings.some((w) => /defaced or skull-stripped already/i.test(w)));

  // Misregistered / non-head scan: 80% of foreground erased.
  const excessiveOut = makeSyntheticNifti({ fill: (i) => (i >= 400 && i < 500 ? 100 : 0) });
  const excessiveCheck = await defacePipeline.inspectDefaceResult(headIn, excessiveOut, 'allineate');
  assert.ok(excessiveCheck.warnings.some((w) => /foreground tissue.*removed/i.test(w)));

  // Oblique 16.5-deg hollow skull phantom (~0.8 L foreground, 6.5% total removed): warns.
  const rad = (16.5 * Math.PI) / 180;
  const pitchRows = [
    [10, 0, 0],
    [0, 10 * Math.cos(rad), 10 * Math.sin(rad)],
    [0, -10 * Math.sin(rad), 10 * Math.cos(rad)],
  ];
  const tiltedSkullIn = makeSyntheticNifti({ pixdim: [13, 13, 13], srows: pitchRows, fill: (i) => (i < 360 ? 100 : 0) });
  const tiltedSkullOut = makeSyntheticNifti({ pixdim: [13, 13, 13], srows: pitchRows, fill: (i) => (i >= 65 && i < 360 ? 100 : 0) });
  const tiltedCheck = await defacePipeline.inspectDefaceResult(tiltedSkullIn, tiltedSkullOut, 'allineate');
  assert.ok(tiltedCheck.warnings.some((w) => /oblique.*from plumb/i.test(w)));

  // Ordinary oblique full-head MRI (16.5-deg pitch, ~3.4 L foreground, 18% removed): stays silent.
  const obliqueHeadIn = makeSyntheticNifti({ pixdim: [20, 20, 20], srows: pitchRows, fill: (i) => (i < 425 ? 100 : 0) });
  const obliqueHeadOut = makeSyntheticNifti({ pixdim: [20, 20, 20], srows: pitchRows, fill: (i) => (i >= 80 && i < 425 ? 100 : 0) });
  const obliqueHeadCheck = await defacePipeline.inspectDefaceResult(obliqueHeadIn, obliqueHeadOut, 'allineate');
  assert.deepEqual(obliqueHeadCheck.warnings, []);
});

test('deface Otsu sampling uses a stride coprime to power-of-two dimensions (256x256xn, 512x512xn, and small volumes)', async () => {
  const makeUint8Nifti = (dims, fill) => {
    const n = dims[0] * dims[1] * dims[2];
    const bytes = new Uint8Array(352 + n);
    const view = new DataView(bytes.buffer);
    view.setInt32(0, 348, true);
    view.setInt16(40, 3, true);
    view.setInt16(42, dims[0], true);
    view.setInt16(44, dims[1], true);
    view.setInt16(46, dims[2], true);
    view.setInt16(70, 2, true);
    view.setInt16(72, 8, true);
    view.setFloat32(76, 1, true);
    view.setFloat32(80, 1, true);
    view.setFloat32(84, 1, true);
    view.setFloat32(88, 1, true);
    view.setFloat32(108, 352, true);
    view.setFloat32(112, 1, true);
    view.setInt16(254, 1, true);
    view.setFloat32(280, 1, true);
    view.setFloat32(300, 1, true);
    view.setFloat32(320, 1, true);
    bytes.set([0x6e, 0x2b, 0x31, 0], 344);
    fill(bytes.subarray(352), dims);
    return bytes;
  };

  for (const dims of [[256, 256, 256], [512, 512, 64], [12, 12, 12]]) {
    const [nx, ny, nz] = dims;
    const total = nx * ny * nz;
    const tissueTarget = Math.floor(total * 0.18);
    const eraseTarget = Math.floor(tissueTarget * 0.8);
    const noiseTarget = Math.floor(total * 0.30);
    const src = makeUint8Nifti(dims, (vox) => {
      let t = 0;
      let b = 0;
      for (let i = 0; i < total; i++) {
        if (i % nx === 0) { vox[i] = 0; continue; }
        if (t < tissueTarget) { vox[i] = 200; t++; }
        else if (b < noiseTarget) { vox[i] = 5; b++; }
      }
    });
    const dst = new Uint8Array(src);
    const outVox = dst.subarray(352);
    let erased = 0;
    for (let i = 0; i < total && erased < eraseTarget; i++) {
      if (outVox[i] === 200) { outVox[i] = 0; erased++; }
    }
    const res = await defacePipeline.inspectDefaceResult(src, dst, 'allineate');
    assert.ok(
      res.warnings.some((w) => /foreground tissue.*removed/i.test(w)),
      `expected excessive removal warning for ${dims.join('x')}, got ${JSON.stringify(res)}`,
    );
  }
});
