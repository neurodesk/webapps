/**
 * Automated real-data reference parity & regression tests against the official
 * TractSeg 2.10.0 container.
 *
 * Uses pinned OpenNeuro ds006676 CSD peaks, raw DWI + bval/bvec, both FP16-stored
 * ONNX models (bundles & endings), and the container's 3-orientation ground-truth
 * 72-tract segmentation mask (cached under $TMPDIR).
 *
 * Run via:
 *   node --test packages/tractseg/test/reference-parity.mjs
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as ort from 'onnxruntime-web';
import {
  BUNDLES_72,
  computeCsdPeaksFromDwi,
  parseBvals,
  parseBvecs,
  parseNifti,
  runTractSegInference,
} from '../src/index.js';

const REV = '644f1a6b74eb748b359c2f755cc8f61dfb0c23e6';
const BASE = `https://huggingface.co/datasets/neurodeskorg/webapps/resolve/${REV}/tractseg`;
const DWI_REV = '6f80d6d7790bc000afe0b6e59d165cd7d8b60730';
const DWI_BASE = `https://huggingface.co/datasets/neurodeskorg/webapps/resolve/${DWI_REV}/examples-wave2/dwicorrect/ds006676-s3p1-compact`;

const ASSETS = {
  peaks: {
    url: `${BASE}/examples/sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_peaks.nii.gz`,
    sha256: 'b1a9735f1aa7dfdd3c8bc6596b9a7b9aa8c56cd70f982e36d8f5096be38ea538',
    name: 'ds006676_peaks.nii.gz',
  },
  bundlesModel: {
    url: `${BASE}/models/tractseg-bundles-v3-fp16.onnx`,
    sha256: '3b5e5ad8b9ebf6245042dee0d5f7a97ecadd29484ccef9b600831aee8dcfa0e1',
    name: 'tractseg-bundles-v3-fp16.onnx',
  },
  endingsModel: {
    url: `${BASE}/models/tractseg-endings-v4-fp16.onnx`,
    sha256: 'ce42f8e061015d26083c171792369ad664696fc2983c4c85b1670b1eccf94478',
    name: 'tractseg-endings-v4-fp16.onnx',
  },
  refBinary: {
    url: `${BASE}/validation/ds006676_ref_bundle_binary.nii.gz`,
    sha256: '646e336a757ea30e2eef10e5a6aa700969c23376aba5d76b86d6781a2a267a8b',
    name: 'ds006676_ref_bundle_binary.nii.gz',
  },
  dwi: {
    url: `${DWI_BASE}/sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_dwi.nii.gz`,
    sha256: 'f496ff5647a89c5de565ce883706568fce5ac925a3bed3d8ea2196d7047c007d',
    name: 'ds006676_dwi.nii.gz',
  },
  bval: {
    url: `${DWI_BASE}/sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_dwi.bval`,
    sha256: 'e49acbd3fa276191b983932830563d77a23b5699e868abbf8ca545e4a9ca9b19',
    name: 'ds006676_dwi.bval',
  },
  bvec: {
    url: `${DWI_BASE}/sub-001_ses-001_acq-S3P1_dir-AP_desc-36vol_dwi.bvec`,
    sha256: '038c135a99f0a1132d51550528e70e7ca952a40c4caaeef2537e1a8947580b4e',
    name: 'ds006676_dwi.bvec',
  },
};

async function fetchCached({ url, sha256, name }) {
  const dir = join(process.env.TMPDIR || tmpdir(), 'tractseg-parity-cache');
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, name);
  try {
    const existing = await readFile(filePath);
    if (createHash('sha256').update(existing).digest('hex') === sha256) return existing;
  } catch {
    // fetch below
  }
  const resp = await fetch(url);
  assert.equal(resp.ok, true, `Failed to fetch ${url}: HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  assert.equal(createHash('sha256').update(buf).digest('hex'), sha256, `SHA-256 mismatch for ${name}`);
  await writeFile(filePath, buf);
  return buf;
}

function computeBundleDices(refData, gotBinary, nxyz, nClasses) {
  const dices = [];
  let minDice = 1;
  let minIdx = 0;
  for (let c = 0; c < nClasses; c++) {
    const off = c * nxyz;
    let rSum = 0;
    let gSum = 0;
    let inter = 0;
    for (let i = 0; i < nxyz; i++) {
      const r = refData[off + i] > 0 ? 1 : 0;
      const g = gotBinary[off + i] > 0 ? 1 : 0;
      rSum += r;
      gSum += g;
      if (r && g) inter++;
    }
    const dice = rSum + gSum === 0 ? 1 : (2 * inter) / (rSum + gSum);
    dices.push(dice);
    if (dice < minDice) {
      minDice = dice;
      minIdx = c;
    }
  }
  const meanDice = dices.reduce((a, b) => a + b, 0) / dices.length;
  return { meanDice, minDice, minIdx };
}

test('pure-JS + ONNX Runtime Web matches TractSeg 2.10.0 container across all 72 white-matter tracts and raw-DWI regression bounds', async () => {
  const [peaksBytes, modelBytes, refBytes, dwiBytes, bvalBytes, bvecBytes] = await Promise.all([
    fetchCached(ASSETS.peaks),
    fetchCached(ASSETS.bundlesModel),
    fetchCached(ASSETS.refBinary),
    fetchCached(ASSETS.dwi),
    fetchCached(ASSETS.bval),
    fetchCached(ASSETS.bvec),
  ]);

  const peaks = parseNifti(peaksBytes);
  const ref = parseNifti(refBytes);
  const dwi = parseNifti(dwiBytes);
  assert.deepEqual(peaks.dims, [90, 90, 57, 9]);
  assert.deepEqual(ref.dims, [90, 90, 57, 72]);

  const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'] });
  try {
    // 1. Reference-grade 3-orientation parity on MRtrix3 CSD peaks
    const result = await runTractSegInference({
      peaksData: peaks.data,
      dims: peaks.dims,
      affine: peaks.affine,
      xyztUnits: peaks.xyztUnits,
      session,
      Tensor: ort.Tensor,
      options: {
        task: 'tract_segmentation',
        singleOrientation: false,
        threshold: 0.5,
        bundleSpecificPostprocessing: true,
        postprocess: true,
        blobSizeThr: 25,
        batchSize: 4,
      },
    });

    const nxyz = peaks.dims[0] * peaks.dims[1] * peaks.dims[2];
    const { meanDice, minDice, minIdx } = computeBundleDices(ref.data, result.binary4d, nxyz, 72);
    assert.equal(result.detectedCount, 72, 'All 72 white-matter tracts must be detected');
    assert.ok(meanDice >= 0.999, `Expected mean Dice >= 0.999 across 72 bundles, got ${meanDice.toFixed(6)}`);
    assert.ok(minDice >= 0.998, `Expected min Dice >= 0.998 (worst=${BUNDLES_72[minIdx]}), got ${minDice.toFixed(6)}`);

    // 2. End-to-end raw-DWI approximate browser CSD regression test (single-orientation Y vs 3-dir container ref)
    const bvals = parseBvals(bvalBytes.toString('utf8'));
    const bvecs = parseBvecs(bvecBytes.toString('utf8'), dwi.dims[3]);
    const csd = computeCsdPeaksFromDwi({
      dwiData: dwi.data,
      dims: dwi.dims,
      affine: dwi.affine,
      bvals,
      bvecs,
    });
    assert.equal(csd.meta.method, 'browser-csd-approx');

    const dwiResult = await runTractSegInference({
      peaksData: csd.peaks,
      dims: csd.dims,
      affine: dwi.affine,
      xyztUnits: dwi.xyztUnits,
      session,
      Tensor: ort.Tensor,
      options: {
        task: 'tract_segmentation',
        singleOrientation: true,
        threshold: 0.5,
        bundleSpecificPostprocessing: true,
        postprocess: true,
        blobSizeThr: 25,
        batchSize: 4,
      },
    });
    const dwiMetrics = computeBundleDices(ref.data, dwiResult.binary4d, nxyz, 72);
    assert.equal(dwiResult.detectedCount, 72, 'Raw-DWI approximate browser CSD must detect all 72 tracts');
    assert.ok(
      dwiMetrics.meanDice >= 0.84,
      `Expected raw-DWI single-orientation mean Dice >= 0.84, got ${dwiMetrics.meanDice.toFixed(4)}`,
    );
    assert.ok(
      dwiMetrics.minDice >= 0.55,
      `Expected raw-DWI single-orientation min Dice >= 0.55 (worst=${BUNDLES_72[dwiMetrics.minIdx]}), got ${dwiMetrics.minDice.toFixed(4)}`,
    );
  } finally {
    await session.release();
  }
});

test('endings model detects all 144 regions with consistent unified Uint16 probabilities and binary masks', async () => {
  const [peaksBytes, endingsBytes] = await Promise.all([
    fetchCached(ASSETS.peaks),
    fetchCached(ASSETS.endingsModel),
  ]);
  const peaks = parseNifti(peaksBytes);
  const session = await ort.InferenceSession.create(endingsBytes, { executionProviders: ['wasm'] });
  try {
    const res = await runTractSegInference({
      peaksData: peaks.data,
      dims: peaks.dims,
      affine: peaks.affine,
      xyztUnits: peaks.xyztUnits,
      session,
      Tensor: ort.Tensor,
      options: {
        task: 'endings_segmentation',
        singleOrientation: true,
        threshold: 0.5,
        returnProbs: true,
        batchSize: 4,
      },
    });

    assert.equal(res.detectedCount, 144, 'All 144 bundle endings must be detected');
    assert.ok(res.probs4d instanceof Float32Array);
    // Verify exported probabilities agree strictly with binary4d at threshold=0.5 (same Uint16 accumulator)
    let mismatches = 0;
    for (let i = 0; i < res.binary4d.length; i++) {
      const expected = res.probs4d[i] >= 0.5 ? 1 : 0;
      if (res.binary4d[i] !== expected) mismatches++;
    }
    assert.equal(mismatches, 0, `Expected exact agreement between probs4d >= 0.5 and binary4d, found ${mismatches}`);
  } finally {
    await session.release();
  }
});
