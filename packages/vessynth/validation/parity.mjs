#!/usr/bin/env node
// Validate @neurodesk/vessynth + FP16-weight/FP32-compute ONNX models against reference
// container outputs (vnmd/vessynth_2026.10.9:20261010) on real neuroimaging volumes.
// Exits non-zero if any quantitative parity threshold fails.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import ort from 'onnxruntime-node';
import { parseNiftiVolume } from '@neurodesk/webapp-components/file-io/nifti';
import {
  buildAxisReflectMap,
  extractPatch,
  quantileNormalizePatchInPlace,
  segmentVessels,
} from '../src/pipeline.js';
import { compareVesselPredictions, measureVessels, spacingMmFromHeader } from '../src/results.js';

async function loadNifti(path) {
  const buf = await readFile(path);
  const raw = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf;
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  return parseNiftiVolume(ab);
}

async function loadNpyFloat32(path) {
  const buf = await readFile(path);
  const headerLen = buf.readUInt16LE(8);
  const offset = 10 + headerLen;
  const raw = buf.buffer.slice(buf.byteOffset + offset, buf.byteOffset + buf.byteLength);
  return new Float32Array(raw);
}

function cropVolume(vol, [x1, x2, y1, y2, z1, z2]) {
  const [nx, ny] = vol.dims;
  const cx = x2 - x1;
  const cy = y2 - y1;
  const cz = z2 - z1;
  const out = new Float32Array(cx * cy * cz);
  const srcPlane = nx * ny;
  const dstPlane = cx * cy;
  for (let z = 0; z < cz; z++) {
    const sz = (z1 + z) * srcPlane;
    const dz = z * dstPlane;
    for (let y = 0; y < cy; y++) {
      const sy = sz + (y1 + y) * nx;
      const dy = dz + y * cx;
      for (let x = 0; x < cx; x++) {
        out[dy + x] = vol.imageData[sy + (x1 + x)];
      }
    }
  }
  return { data: out, dimsXYZ: [cx, cy, cz] };
}

async function runContainerParityCase({
  name,
  inputPath,
  cutout,
  refProbPath,
  modelPath,
  patchSize,
  stepSize,
  threshold = 0.3,
  minDice = 0.99,
  maxMae = 0.002,
  minPearson = 0.999,
}) {
  const vol = await loadNifti(inputPath);
  const ref = await loadNifti(refProbPath);
  const spacingMm = spacingMmFromHeader(vol.headerBytes);
  const { data, dimsXYZ } = cutout
    ? cropVolume(vol, cutout)
    : { data: vol.imageData, dimsXYZ: vol.dims.slice(0, 3) };

  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });
  const t0 = performance.now();
  let pred;
  try {
    pred = await segmentVessels({
      data,
      dimsXYZ,
      patchSize,
      stepSize,
      threshold,
      useWeights: true,
      runModel: async (patch, dims) => {
        const input = new ort.Tensor('float32', patch, dims);
        const outputs = await session.run({ [session.inputNames[0]]: input });
        return outputs[session.outputNames[0]].data;
      },
    });
  } finally {
    await session.release();
  }
  const seconds = Number(((performance.now() - t0) / 1000).toFixed(2));
  const metrics = compareVesselPredictions(pred.probabilities, ref.imageData, threshold);
  const volume = measureVessels(pred.probabilities, pred.binaryMask, spacingMm, threshold);
  const record = {
    kind: 'container-e2e',
    name,
    dimsXYZ,
    patchSize,
    stepSize,
    patches: pred.patches,
    seconds,
    vesselVolumeMm3: Number(volume.vesselVolumeMm3.toFixed(2)),
    ...metrics,
  };
  console.log(JSON.stringify(record));
  assert.ok(metrics.dice >= minDice, `${name}: Dice ${metrics.dice} < ${minDice}`);
  assert.ok(metrics.mae <= maxMae, `${name}: MAE ${metrics.mae} > ${maxMae}`);
  assert.ok(metrics.pearsonR >= minPearson, `${name}: Pearson r ${metrics.pearsonR} < ${minPearson}`);
  assert.ok(Math.abs(metrics.volumeRatio - 1) <= 0.02, `${name}: volumeRatio ${metrics.volumeRatio} outside 1.00 ± 0.02`);
  return record;
}

async function runDeterministicPatchParity({ name, inputPath, cutout, refNpyPath, modelPath, patchSize }) {
  const vol = await loadNifti(inputPath);
  const ref = await loadNpyFloat32(refNpyPath);
  const { data, dimsXYZ } = cutout
    ? cropVolume(vol, cutout)
    : { data: vol.imageData, dimsXYZ: vol.dims.slice(0, 3) };

  const axisMaps = dimsXYZ.map((d) => buildAxisReflectMap(d, patchSize));
  const patch = extractPatch(data, dimsXYZ, axisMaps, [patchSize, patchSize, patchSize], patchSize);
  const ok = quantileNormalizePatchInPlace(patch);
  assert.equal(ok, true, `${name}: expected non-degenerate patch`);

  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });
  let outData;
  try {
    const input = new ort.Tensor('float32', patch, [1, 1, patchSize, patchSize, patchSize]);
    const outputs = await session.run({ [session.inputNames[0]]: input });
    outData = outputs[session.outputNames[0]].data;
  } finally {
    await session.release();
  }
  const metrics = compareVesselPredictions(outData, ref, 0.3);
  const record = { kind: 'deterministic-patch', name, patchSize, ...metrics };
  console.log(JSON.stringify(record));
  assert.ok(metrics.dice >= 0.995, `${name}: deterministic Dice ${metrics.dice} < 0.995`);
  assert.ok(metrics.mae <= 0.0005, `${name}: deterministic MAE ${metrics.mae} > 0.0005`);
  assert.ok(metrics.pearsonR >= 0.9999, `${name}: deterministic Pearson r ${metrics.pearsonR} < 0.9999`);
  return record;
}

const root = process.env.VESSYNTH_WORK_DIR || `${process.env.TMPDIR || '/storage/tmp'}/vessynth-work`;
const cow64 = `${root}/cow64/sub-000_ses-20110101_desc-cow64_angio.nii.gz`;
const tof = `${root}/data/sub-000_ses-20110101_desc-cow_angio.nii.gz`;
const t2s = `${root}/data/sub-HML0096_ses-01_echo-4_desc-brain_T2starw.nii.gz`;

// 1. End-to-end 8x overlapping (64/32 default) parity against untouched container CLI outputs
await runContainerParityCase({
  name: 'TOF CoW 64x64x64 primary example (64/32 default)',
  inputPath: cow64,
  refProbPath: `${root}/ref_out/cow64_p64_s32/sub-000_ses-20110101_desc-cow64_angio_vessels_prob.nii.gz`,
  modelPath: `${root}/models/vessynth-tof.onnx`,
  patchSize: 64,
  stepSize: 32,
});

await runContainerParityCase({
  name: 'TOF CoW 96x96x64 (64/32 default)',
  inputPath: tof,
  cutout: [48, 144, 48, 144, 0, 64],
  refProbPath: `${root}/ref_out/tof_cow_p64_s32/sub-000_ses-20110101_desc-cow_angio_cutout_48_144_48_144_0_64_vessels_prob.nii.gz`,
  modelPath: `${root}/models/vessynth-tof.onnx`,
  patchSize: 64,
  stepSize: 32,
});

await runContainerParityCase({
  name: 'T2star brain GRE 64x64x64 (64/32 default)',
  inputPath: t2s,
  cutout: [96, 160, 112, 176, 0, 64],
  refProbPath: `${root}/ref_out/t2s64_p64_s32/sub-HML0096_ses-01_echo-4_desc-brain_T2starw_cutout_96_160_112_176_0_64_vessels_prob.nii.gz`,
  modelPath: `${root}/models/vessynth-t2star.onnx`,
  patchSize: 64,
  stepSize: 32,
});

// 2. Deterministic-quantile engine + FP16-weight ONNX parity across all 5 models (plus 128^3 dynamic shape)
await runDeterministicPatchParity({
  name: 'TOF 64^3 (on real TOF CoW)',
  inputPath: cow64,
  refNpyPath: `${root}/ref_out/det_TOF.npy`,
  modelPath: `${root}/models/vessynth-tof.onnx`,
  patchSize: 64,
});
await runDeterministicPatchParity({
  name: 'TOF 128^3 dynamic shape (on real TOF CoW)',
  inputPath: cow64,
  refNpyPath: `${root}/ref_out/det_TOF_128.npy`,
  modelPath: `${root}/models/vessynth-tof.onnx`,
  patchSize: 128,
});
await runDeterministicPatchParity({
  name: 'T2star 64^3 (on real T2* GRE)',
  inputPath: t2s,
  cutout: [96, 160, 112, 176, 0, 64],
  refNpyPath: `${root}/ref_out/det_T2star.npy`,
  modelPath: `${root}/models/vessynth-t2star.onnx`,
  patchSize: 64,
});
await runDeterministicPatchParity({
  name: 'HiPCT 64^3 weight/engine parity (cross-modal T2* GRE subvolume)',
  inputPath: t2s,
  cutout: [96, 160, 112, 176, 0, 64],
  refNpyPath: `${root}/ref_out/det_HiPCT.npy`,
  modelPath: `${root}/models/vessynth-hipct.onnx`,
  patchSize: 64,
});
await runDeterministicPatchParity({
  name: 'OCT 64^3 weight/engine parity (cross-modal T2* GRE subvolume)',
  inputPath: t2s,
  cutout: [96, 160, 112, 176, 0, 64],
  refNpyPath: `${root}/ref_out/det_OCT.npy`,
  modelPath: `${root}/models/vessynth-oct.onnx`,
  patchSize: 64,
});
await runDeterministicPatchParity({
  name: 'fibers 64^3 weight/engine parity (cross-modal TOF CoW subvolume)',
  inputPath: cow64,
  refNpyPath: `${root}/ref_out/det_fibers.npy`,
  modelPath: `${root}/models/vessynth-fibers.onnx`,
  patchSize: 64,
});

console.log('ALL_PARITY_ASSERTIONS_PASSED');
