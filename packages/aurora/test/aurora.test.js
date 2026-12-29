import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNiftiHeader, parseNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti';
import {
  ATLAS_DIMS,
  checkLogits,
  checkPreparedGrid,
  densePatchOrigins,
  finalizeAuroraSegmentation,
  monaiGaussianWeights,
  monaiToNiftiFloat32,
  monaiToNiftiUint8,
  niftiToMonai,
  padReplicate,
  postprocessLogits,
  scaleIntensityPercentiles,
  segmentMetastasis,
  thresholdProbabilities,
} from '../src/pipeline.js';
import { DEFAULT_MODEL_ID, MODELS, modelById } from '../src/models.js';
import {
  compareLabels,
  connectedLesions,
  segmentationResults,
  stemName,
  volumeRows,
  volumeTable,
} from '../src/results.js';

const IDENTITY_AFFINE = [
  [1, 0, 0, 0],
  [0, 1, 0, 0],
  [0, 0, 1, 0],
  [0, 0, 0, 1],
];

test('manifest pins t1c-o_best model metadata', () => {
  assert.equal(MODELS.length, 1);
  const model = modelById(DEFAULT_MODEL_ID);
  assert.equal(model.filename, 'aurora-t1c-o_best.onnx');
  assert.deepEqual(model.channels, ['t1c']);
  assert.deepEqual(model.patch, [192, 192, 32]);
  assert.match(model.sha256, /^[0-9a-f]{64}$/);
  assert.throws(() => modelById('unknown'), /no model/);
});

test('checkPreparedGrid enforces 240x240x155 1 mm atlas grid', () => {
  assert.doesNotThrow(() => checkPreparedGrid({ dims: [...ATLAS_DIMS], affine: IDENTITY_AFFINE }));
  assert.throws(() => checkPreparedGrid({ dims: [128, 128, 128], affine: IDENTITY_AFFINE }), /240 × 240 × 155/);
  assert.throws(
    () => checkPreparedGrid({ dims: [...ATLAS_DIMS], affine: [[2, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }),
    /1 mm/,
  );
  assert.throws(
    () => checkPreparedGrid({ dims: [...ATLAS_DIMS], affine: [[0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }),
    /degenerate/,
  );
});

test('scaleIntensityPercentiles matches MONAI 0.5-99.5 percentile scaling and handles NaN/Inf', () => {
  const input = new Float32Array(201);
  for (let i = 0; i < 201; i++) input[i] = i;
  input[0] = Number.NaN; // becomes 0 -> 0.5 percentile is 1.0, 99.5 percentile is 199.0
  const scaled = scaleIntensityPercentiles(input, 0.5, 99.5);
  assert.equal(scaled[0], 0);
  assert.equal(scaled[1], 0);
  assert.ok(Math.abs(scaled[100] - (100 - 1) / (199 - 1)) < 1e-6);
  assert.equal(scaled[199], 1);
  assert.equal(scaled[200], 1);
});

test('niftiToMonai and monaiToNiftiUint8 invert cleanly across non-cubic dims', () => {
  const dims = [4, 5, 3];
  const nifti = new Float32Array(4 * 5 * 3);
  for (let z = 0; z < 3; z++) {
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 4; x++) {
        nifti[(z * 5 + y) * 4 + x] = x + y * 10 + z * 100;
      }
    }
  }
  const monai = niftiToMonai(nifti, dims);
  // Check C-order (x, y, z) indexing:
  assert.equal(monai[(2 * 5 + 3) * 3 + 1], 2 + 30 + 100);
  const back = monaiToNiftiUint8(Uint8Array.from(monai, (v) => v % 250), dims);
  assert.equal(back[(1 * 5 + 3) * 4 + 2], (2 + 30 + 100) % 250);
});

test('densePatchOrigins and monaiGaussianWeights match MONAI on 240x240x155 with 192x192x32', () => {
  const origins = densePatchOrigins([240, 240, 155], [192, 192, 32], 0.5);
  assert.equal(origins.length, 36);
  assert.deepEqual([...new Set(origins.map((o) => o[0]))], [0, 48]);
  assert.deepEqual([...new Set(origins.map((o) => o[1]))], [0, 48]);
  assert.deepEqual([...new Set(origins.map((o) => o[2]))], [0, 16, 32, 48, 64, 80, 96, 112, 123]);

  const weights = monaiGaussianWeights([192, 192, 32], 0.125);
  assert.equal(weights.length, 192 * 192 * 32);
  let minW = Infinity;
  let maxW = -Infinity;
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] < minW) minW = weights[i];
    if (weights[i] > maxW) maxW = weights[i];
  }
  assert.ok(Math.abs(minW - 1e-3) < 1e-6);
  assert.ok(maxW > 0.99 && maxW <= 1.0);
});

test('padReplicate pads smaller dimensions symmetrically using edge replication', () => {
  const data = new Float32Array([1, 2, 3, 4]); // 2x2x1
  const padded = padReplicate(data, [2, 2, 1], [4, 2, 3]);
  assert.deepEqual(padded.shape, [4, 2, 3]);
  assert.deepEqual(padded.before, [1, 0, 1]);
  assert.equal(padded.data[0], 1); // replicated edge (x=0 -> rx=0, y=0, z=0 -> rz=0)
});

test('postprocessLogits preserves upstream 2-region convention (enhancing overwrites whole)', () => {
  const logits = new Float32Array([
    -5, 2, 2, -2, // channel 0: whole
    -5, -2, 2, 2, // channel 1: enhancing (voxel 3 has enh=1, whole=0 -> label 2)
  ]);
  const { labels, wholeMask, enhancingMask } = postprocessLogits(logits, 4, 0.5);
  assert.deepEqual(Array.from(labels), [0, 1, 2, 2]);
  assert.deepEqual(Array.from(wholeMask), [0, 1, 1, 0]);
  assert.deepEqual(Array.from(enhancingMask), [0, 0, 1, 1]);
  assert.throws(() => checkLogits(new Float32Array([0, 0, 0, 0])), /same score/);
  assert.throws(() => checkLogits(new Float32Array([0, Number.NaN])), /non-finite/);
});

test('segmentMetastasis, connectedLesions, and segmentationResults integrate end to end', async () => {
  const dims = [8, 8, 8];
  const data = new Float32Array(512);
  for (let z = 0; z < 8; z++) {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        data[(z * 8 + y) * 8 + x] = x + y + z;
      }
    }
  }
  const result = await segmentMetastasis({
    volume: { data, dims, affine: IDENTITY_AFFINE },
    model: { patch: [6, 6, 6], overlap: 0.5 },
    skipGridCheck: true,
    runPatch: async (tile) => {
      const n = tile.length;
      const out = new Float32Array(2 * n);
      for (let i = 0; i < n; i++) {
        out[i] = tile[i] > 0.5 ? 3.0 : -3.0; // whole
        out[n + i] = tile[i] > 0.75 ? 3.0 : -3.0; // enhancing
      }
      return out;
    },
  });
  assert.equal(result.windows, 8);
  const rows = volumeRows(result.labels, IDENTITY_AFFINE);
  assert.equal(rows[0].id, '1');
  assert.equal(rows[1].id, '2');
  assert.ok(rows[0].voxels > 0 && rows[1].voxels > 0);
  const lesions = connectedLesions(result.labels, dims, IDENTITY_AFFINE, { minVoxels: 2 });
  assert.equal(lesions.length, 1);
  assert.equal(lesions[0].voxels, rows[1].voxels);
  const pack = segmentationResults(result, stemName('BraTS-MET-00110-000-t1c.nii.gz'));
  assert.equal(pack.segmentation.name, 'BraTS-MET-00110-000-t1c_aurora_seg.nii');
  const tableText = volumeTable(rows, lesions);
  assert.match(tableText, /region\tstructure\tvoxels\tvolume_ml\tlesions_26conn_ge5/);
  assert.match(tableText, /^MET\tMetastasis \(label 2\)\t\d+\t[\d.]+\t1$/m);
  const cmp = compareLabels(result.labels, result.labels);
  assert.equal(cmp.differing, 0);
  assert.equal(cmp.dice.WL, 1);
  assert.equal(cmp.dice.MET, 1);
});

test('parseNiftiVolume preserves NaN/Inf for nanToNum and segmentationResults preserves qform/sform headers', async () => {
  const dims = [8, 8, 8];
  const nvox = 8 * 8 * 8;
  const buf = new ArrayBuffer(352 + nvox * 4);
  const dv = new DataView(buf);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, 3, true);
  dv.setInt16(42, dims[0], true);
  dv.setInt16(44, dims[1], true);
  dv.setInt16(46, dims[2], true);
  dv.setInt16(48, 1, true);
  dv.setInt16(70, 16, true); // float32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 1, true);
  dv.setFloat32(84, 1, true);
  dv.setFloat32(88, 1, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  dv.setUint8(123, 2);
  dv.setInt16(252, 1, true); // qform_code = 1
  dv.setInt16(254, 1, true); // sform_code = 1
  dv.setFloat32(280, 1, true);
  dv.setFloat32(300, 1, true);
  dv.setFloat32(320, 1, true);
  new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
  const voxels = new Float32Array(buf, 352, nvox);
  for (let i = 0; i < nvox; i++) voxels[i] = i / nvox;
  voxels[0] = Number.NaN;
  voxels[1] = Number.POSITIVE_INFINITY;

  const parsed = parseNiftiVolume(buf);
  assert.ok(Number.isNaN(parsed.imageData[0]));
  const result = await segmentMetastasis({
    volume: { data: parsed.imageData, dims: parsed.dims, affine: parsed.affine },
    model: { patch: [6, 6, 6], overlap: 0.5 },
    skipGridCheck: true,
    runPatch: async (tile) => {
      for (let i = 0; i < tile.length; i++) assert.ok(Number.isFinite(tile[i]));
      const out = new Float32Array(2 * tile.length);
      for (let i = 0; i < tile.length; i++) {
        out[i] = tile[i] > 0.5 ? 2 : -2;
        out[tile.length + i] = tile[i] > 0.8 ? 2 : -2;
      }
      return out;
    },
  });
  const pack = segmentationResults({ ...result, headerBytes: parsed.headerBytes }, 'nan_case');
  const outHeader = parseNiftiHeader(pack.segmentation.bytes);
  assert.equal(outHeader.qformCode, 1);
  assert.equal(outHeader.sformCode, 1);
  assert.equal(outHeader.datatype, 2);
});

test('returnProbabilities matches direct postprocessLogits and supports native grid table + brainMask', async () => {
  const dims = [8, 8, 8];
  const data = Float32Array.from({ length: 512 }, (_, i) => i % 29);
  const result = await segmentMetastasis({
    volume: { data, dims, affine: IDENTITY_AFFINE },
    model: { patch: [6, 6, 6], overlap: 0.5 },
    skipGridCheck: true,
    returnProbabilities: true,
    runPatch: async (tile) => {
      const n = tile.length;
      const out = new Float32Array(2 * n);
      for (let i = 0; i < n; i++) {
        out[i] = tile[i] > 0.4 ? 2.5 : -2.5;
        out[n + i] = tile[i] > 0.7 ? 2.5 : -2.5;
      }
      return out;
    },
  });
  assert.equal(result.probabilities.length, 2);
  const recomputed = thresholdProbabilities(result.probabilities[0], result.probabilities[1], 0.5);
  assert.deepEqual(recomputed.labels, result.labels);
  assert.deepEqual(recomputed.wholeMask, result.wholeMask);
  assert.deepEqual(recomputed.enhancingMask, result.enhancingMask);
  const brainMask = Uint8Array.from(data, (v) => (v > 0 ? 1 : 0));
  const pack = segmentationResults({ ...result, brainMask, grid: 'native' }, 'native_case');
  assert.equal(pack.brainMask.name, 'native_case_aurora_brain_mask.nii');
  assert.match(pack.table.text, /region\tstructure\tvoxels\tvolume_ml\tlesions_26conn_ge5\tgrid\n/);
  assert.match(pack.table.text, /\tnative\n/);
  // Verify float32 MONAI reorder matches uint8 reorder on non-cubic dims
  const f32 = Float32Array.from([1, 2, 3, 4, 5, 6]);
  assert.deepEqual(Array.from(monaiToNiftiFloat32(f32, [2, 3, 1])), [1, 4, 2, 5, 3, 6]);
});

test('finalizeAuroraSegmentation preserves NIfTI probability order on non-cubic grids without double-transposing', async () => {
  const dims = [8, 10, 6];
  const nvox = 8 * 10 * 6;
  const data = new Float32Array(nvox);
  // Put an asymmetric 2x2x2 bright block at NIfTI (x=5..6, y=1..2, z=3..4) so any transpose bug shifts it.
  const targetIdx = 6 + 8 * (2 + 10 * 4);
  for (let z = 3; z <= 4; z++) {
    for (let y = 1; y <= 2; y++) {
      for (let x = 5; x <= 6; x++) {
        data[x + 8 * (y + 10 * z)] = 100;
      }
    }
  }
  const seg = await segmentMetastasis({
    volume: { data, dims, affine: IDENTITY_AFFINE },
    model: { patch: [6, 6, 6], overlap: 0.5 },
    skipGridCheck: true,
    returnProbabilities: true,
    runPatch: async (tile) => {
      const n = tile.length;
      const out = new Float32Array(2 * n);
      for (let i = 0; i < n; i++) {
        const jitter = (i % 7) * 0.01;
        out[i] = (tile[i] > 0.5 ? 5 : -5) + jitter;
        out[n + i] = (tile[i] > 0.5 ? 5 : -5) + jitter;
      }
      return out;
    },
  });
  const brainMask = new Uint8Array(nvox).fill(1);
  const finalized = await finalizeAuroraSegmentation({
    seg,
    prep: {
      preprocessed: true,
      atlasDims: dims,
      atlasAffine: IDENTITY_AFFINE,
      nativeCentreNii: new Uint8Array(0),
      centerToAtlasMatrix: '',
      nativeBrainMask: brainMask,
    },
    nativeVolume: { dims, affine: IDENTITY_AFFINE, headerBytes: null },
    threshold: 0.5,
    backprojectProbabilities: async ({ channels }) => channels,
  });
  assert.equal(finalized.grid, 'native');
  assert.equal(finalized.labels[targetIdx], 2);
  assert.equal(finalized.labels[0], 0);
  assert.deepEqual(finalized.labels, seg.labels);
});

test('AURORA CLI omits identifying input filenames from errors, stderr, stdout and warnings', async (t) => {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { promisify } = await import('node:util');
  const { gzipSync } = await import('node:zlib');
  const execFileAsync = promisify(execFile);
  const binPath = fileURLToPath(new URL('../bin/aurora.js', import.meta.url));
  const scratch = await mkdtemp(join(tmpdir(), 'aurora-privacy-cli-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const token = 'PATIENT_SECRET_987654';
  const makeNifti = ({ dims = [8, 8, 8], pixdim0 = 1, qformCode = 1, sformCode = 1, srows = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] } = {}) => {
    const [nx, ny, nz] = dims;
    const buf = new ArrayBuffer(352 + nx * ny * nz * 4);
    const dv = new DataView(buf);
    dv.setInt32(0, 348, true);
    dv.setInt16(40, 3, true);
    dv.setInt16(42, nx, true);
    dv.setInt16(44, ny, true);
    dv.setInt16(46, nz, true);
    dv.setInt16(48, 1, true);
    dv.setInt16(70, 16, true);
    dv.setInt16(72, 32, true);
    dv.setFloat32(76, pixdim0, true);
    dv.setFloat32(80, 1, true);
    dv.setFloat32(84, 1, true);
    dv.setFloat32(88, 1, true);
    dv.setFloat32(108, 352, true);
    dv.setFloat32(112, 1, true);
    dv.setUint8(123, 2);
    dv.setInt16(252, qformCode, true);
    dv.setInt16(254, sformCode, true);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) dv.setFloat32(280 + r * 16 + c * 4, srows[r][c], true);
    new Uint8Array(buf).set([0x6e, 0x2b, 0x31, 0x00], 344);
    return gzipSync(new Uint8Array(buf));
  };

  // 1. Conflicting sform/qform handedness
  const conflictPath = join(scratch, `${token}_conflict_t1c.nii.gz`);
  await writeFile(conflictPath, makeNifti({ pixdim0: -1 }));
  await assert.rejects(
    execFileAsync(process.execPath, [binPath, conflictPath, join(scratch, 'out1'), '--offline']),
    (err) => {
      assert.match(err.stderr, /opposite handedness/i);
      assert.match(err.stderr, /T1c/);
      assert.ok(!err.stderr.includes(token), `filename leaked to stderr: ${err.stderr}`);
      assert.ok(!(err.stdout || '').includes(token), `filename leaked to stdout: ${err.stdout}`);
      return true;
    },
  );

  // 2. Corrupt gzip file
  const corruptPath = join(scratch, `${token}_corrupt_t1c.nii.gz`);
  await writeFile(corruptPath, Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]));
  await assert.rejects(
    execFileAsync(process.execPath, [binPath, corruptPath, join(scratch, 'out2'), '--offline']),
    (err) => {
      assert.ok(!err.stderr.includes(token), `filename leaked on corrupt gzip: ${err.stderr}`);
      assert.ok(!(err.stdout || '').includes(token));
      return true;
    },
  );

  // 3. Missing input file
  const missingPath = join(scratch, `${token}_missing_t1c.nii.gz`);
  await assert.rejects(
    execFileAsync(process.execPath, [binPath, missingPath, join(scratch, 'out3'), '--offline']),
    (err) => {
      assert.ok(!err.stderr.includes(token), `filename leaked on missing file: ${err.stderr}`);
      assert.ok(!(err.stdout || '').includes(token));
      return true;
    },
  );
});
