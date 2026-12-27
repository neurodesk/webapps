import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MANIFEST,
  OPENADS_LIMITATION_NOTICE,
  applyDwiAdcPlan,
  assetByPath,
  writeNiftiFloat32,
  writeNiftiGz,
  readNifti,
  readNifti4D,
  reorientVolumeToRAS,
  parseBvals,
  parseBvalFromJson,
  extractDwiB0From4D,
  planDwiAdcSelection,
  resolveAdcBValue,
  prepareDwiAdc,
  computeAdcVoxels,
  dagmnetPostprocess,
  runDagmnetDwi,
  runDagmnetPwi,
  computeTtpVolume,
  computeSymClassicPrior,
  sliceTimeCorrection,
  computeIcvMl,
  computeLesionVolumes,
  computeMismatch,
  computeAtlasOverlap,
  computeVentricleFeatures,
  computeQfvVectors,
  buildRfFeatureRequests,
  buildQfvCsv,
  buildRadiologicalReportText,
  csvCell,
  treeShapForest,
  evaluateAtlasShap,
  projectSubjectOntoCohort,
  cohortSummaryCsv,
} from '../src/index.js';

test('manifest pins all 82 OpenADS & StrokeView runtime assets on Hugging Face', () => {
  assert.equal(MANIFEST.app, 'openads');
  assert.equal(MANIFEST.assets.length, 82);
  const dwi = assetByPath('models/dagmnet_dwi_ch3.onnx');
  assert.match(dwi.url, /^https:\/\/huggingface\.co\/datasets\/neurodeskorg\/webapps\/resolve\/[0-9a-f]{40}\//);
  assert.equal(dwi.sha256.length, 64);
  assert.ok(assetByPath('cohort/cluster_lobe.json').bytes > 500_000);
  assert.ok(assetByPath('atlases/ArterialAtlas_MNI182.nii.gz').bytes > 100_000);
});

test('NIfTI round-trip and RAS reorientation preserve coordinates and voxels', () => {
  const dims = [4, 3, 2];
  const voxels = Float32Array.from({ length: 24 }, (_, i) => i + 1);
  // LPS affine (negative X and Y diagonals)
  const affine = new Float32Array([
    -1, 0, 0, 3,
    0, -1, 0, 2,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  const bytes = writeNiftiFloat32({ dims, pixdim: [1, 1, 1], affine, voxels });
  const parsed = readNifti(bytes);
  assert.deepEqual(parsed.dims, dims);
  const ras = reorientVolumeToRAS(parsed);
  assert.equal(ras.affine[0], 1);
  assert.equal(ras.affine[5], 1);
  assert.equal(ras.affine[10], 1);
  // Voxel (0,0,0) in LPS moved to (3,2,0) in RAS
  assert.equal(ras.voxels[3 + 2 * 4], 1);
});

test('prepareDwiAdc computes ADC from DWI + b0 with explicit b-value and detects swapped 4D order', () => {
  const b0Vox = new Float32Array([500, 600, 700, 0]);
  const dwiVox = new Float32Array([200, 240, 280, 0]);
  const mk = (voxels) => ({ dims: [2, 2, 1], pixdim: [1, 1, 1], affine: new Float32Array(16), voxels });
  const res = prepareDwiAdc({ dwi: mk(b0Vox), b0: mk(dwiVox), bvalue: 1000, checkSwap: true });
  assert.equal(res.adcWasComputed, true);
  assert.equal(res.orderWasSwapped, true);
  assert.equal(res.effectiveB, 1000);
  const expected = -Math.log((200 + 1e-10) / (500 + 1e-10)) / 1000;
  assert.ok(Math.abs(res.adc.voxels[0] - expected) < 1e-6);
  assert.equal(res.adc.voxels[3], 0);
});

test('dagmnetPostprocess removes small components and fills interior holes', () => {
  const dims = [10, 10, 10];
  const mask = new Uint8Array(1000);
  // A 4x4x4 cube (64 voxels >= minSize 50) with an interior hole at (4,4,4)
  for (let z = 2; z < 6; z++) {
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 6; x++) {
        mask[x + y * 10 + z * 100] = 1;
      }
    }
  }
  mask[4 + 4 * 10 + 4 * 100] = 0;
  // Tiny stray noise voxel far away
  mask[9 + 9 * 10 + 9 * 100] = 1;
  const clean = dagmnetPostprocess(mask, dims, 50);
  assert.equal(clean[4 + 4 * 10 + 4 * 100], 1);
  assert.equal(clean[9 + 9 * 10 + 9 * 100], 0);
});

test('DAGMNet DWI and PWI drivers invoke exactly 16 strided passes with expected tensor shapes', async () => {
  const dims = [16, 16, 16];
  const zeros = new Float32Array(16 * 16 * 16);
  const dwiShapes = [];
  const dwiRes = await runDagmnetDwi({
    dwi: zeros,
    adc: zeros,
    dims,
    runPass: async (_tensor, shape) => {
      dwiShapes.push(shape);
      return new Float32Array(shape[2] * shape[3] * shape[4]);
    },
  });
  assert.equal(dwiShapes.length, 16);
  assert.deepEqual(dwiShapes[0], [1, 3, 96, 112, 48]);
  assert.equal(dwiRes.lesionVoxels, 0);

  const pwiShapes = [];
  const pwiRes = await runDagmnetPwi({
    dwi: zeros,
    adc: zeros,
    ttp: zeros,
    dims,
    runPass: async (_tensor, shape) => {
      pwiShapes.push(shape);
      return new Float32Array(shape[2] * shape[3] * shape[4]).fill(-10);
    },
  });
  assert.equal(pwiShapes.length, 16);
  assert.deepEqual(pwiShapes[0], [1, 4, 48, 112, 96]);
  assert.equal(pwiRes.lesionVoxels, 0);
});

test('computeTtpVolume detects synthetic bolus arrival time on a 4D PWI block', () => {
  const dims = [4, 4, 3, 30];
  const n3 = 4 * 4 * 3;
  const tr = 1.5;
  const pwi = new Float32Array(n3 * 30);
  const mask = new Uint8Array(n3).fill(1);
  // Synthetic bolus drop around frame 15 -> high Gd concentration peak at t = 15 * 1.5 = 22.5s
  for (let t = 0; t < 30; t++) {
    const drop = Math.exp(-0.5 * ((t - 15) / 2.2) ** 2);
    const sig = 1000 * Math.exp(-0.5 * drop);
    for (let v = 0; v < n3; v++) {
      pwi[v + t * n3] = sig;
    }
  }
  const { ttp, dims: outDims } = computeTtpVolume({
    pwi,
    dims,
    pixdim: [2, 2, 5, tr],
    mask,
    sliceTiming: [0, 0.5, 1.0],
  });
  assert.deepEqual(outDims, [4, 4, 3]);
  const centerVal = ttp[2 + 2 * 4 + 1 * 16];
  assert.ok(centerVal > 18 && centerVal < 27, `expected TTP near 22.5s, got ${centerVal}`);
});

test('atlas overlap, QFV, mismatch, and radiological report work end-to-end', () => {
  const dims = [4, 4, 4];
  const pixdim = [2, 2, 2];
  const core = new Float32Array(64);
  const hp = new Float32Array(64);
  // 8 voxels in left hemisphere (x < 2) for core (0.064 mL), 24 voxels for hp (0.192 mL)
  for (let z = 0; z < 2; z++) {
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 2; x++) core[x + y * 4 + z * 16] = 1;
    }
  }
  for (let z = 0; z < 3; z++) {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 2; x++) hp[x + y * 4 + z * 16] = 1;
    }
  }
  const volumes = computeLesionVolumes(core, dims, pixdim);
  assert.equal(volumes.totalVoxels, 8);
  assert.ok(Math.abs(volumes.leftMl - 0.064) < 1e-6);
  assert.equal(volumes.rightMl, 0);

  const mismatch = computeMismatch(core, hp, dims, pixdim);
  assert.ok(Math.abs(mismatch.mismatchRatio - 3) < 1e-6);

  const atlas = new Float32Array(64).fill(1);
  const lookup = { regions: ['MCAFL'], volumeVoxels: [64] };
  const overlap = computeAtlasOverlap(volumes.binaryMask, dims, atlas, dims, lookup);
  assert.equal(overlap[0].overlapVoxels, 8);

  const qfv = computeQfvVectors({ vascular: overlap }, volumes.totalMl);
  assert.ok(qfv.vascular.byRegion.MCA > 0);
  assert.match(buildQfvCsv('sub-test', qfv.vascular), /^subject_id,volml,ACA,MCA,/);

  const rfReqs = buildRfFeatureRequests({ vascular: overlap, lobe: [], aspects: [] }, volumes.totalMl, pixdim);
  assert.equal(rfReqs.vascular.length, 7);
  assert.equal(rfReqs.lobe.length, 11);
  assert.equal(rfReqs.aspects.length, 10);

  const report = buildRadiologicalReportText({
    subjectId: 'sub-test',
    volumes,
    icvMl: 1200,
    interpretation: {
      vascular: [{ region: 'MCA', predict: 'AFFECTED', probability: 0.92, volumeMl: 10 }],
      lobe: [{ region: 'insula', predict: 'AFFECTED', probability: 0.85, volumeMl: 4 }],
      aspects: [
        { region: 'insula', predict: 'AFFECTED', probability: 0.85, volumeMl: 4 },
        { region: 'M1', predict: 'NORMAL', probability: 0.1, volumeMl: 0 },
      ],
    },
    hydrocephalus: { predict: 'NORMAL', probability: 0.05 },
    mismatch,
  });
  assert.equal(report.aspectsScore, 9);
  assert.match(report.text, /middle cerebral artery/);
  assert.match(report.text, /Predicted MCA-ASPECTS: 9 \/ 10/);
  assert.match(report.text, /Core-penumbra mismatch/);
});

test('TreeSHAP satisfies exact efficiency sum(phi) + base === f(x) on a 1-tree forest', () => {
  // Single stump: root splits on feature 0 <= 0.5 -> left leaf (val 0.2, cover 60), right leaf (val 0.8, cover 40)
  const forest = {
    nTrees: 1,
    offsets: new Int32Array([0, 3]),
    threshold: new Float32Array([0.5, 0, 0]),
    right: new Int16Array([2, -1, -1]),
    feature: new Int8Array([0, -2, -2]),
    cover: new Float64Array([100, 60, 40]),
    value1: new Float64Array([0.44, 0.2, 0.8]),
    value0: new Float64Array([0.56, 0.8, 0.2]),
    maxDepth: 1,
  };
  const { values, base } = treeShapForest(forest, new Float32Array([0.9, 0.1]), 1);
  assert.ok(Math.abs(base - 0.44) < 1e-6);
  assert.ok(Math.abs(base + values[0] + values[1] - 0.8) < 1e-6);
  assert.equal(values[1], 0);
});

test('StrokeView UMAP cohort projection finds nearest neighbors and summarizes phenotypes', () => {
  const refData = {
    title: 'Lobe Model UMAP',
    features: ['QFV_frontal', 'QFV_insula'],
    scaler_mean: [0, 0],
    scaler_scale: [1, 1],
    points: [
      { x: 1, y: 1, ColorLabel: 'frontal', scaled_features: [0.8, 0.1], phenotype: { Age: 70, NIHSS: 8, '90days-mRS': 2, Sex: 'F', Side: 'left' } },
      { x: 1.2, y: 0.9, ColorLabel: 'frontal', scaled_features: [0.7, 0.15], phenotype: { Age: 60, NIHSS: 6, '90days-mRS': 1, Sex: 'M', Side: 'left' } },
      { x: -5, y: -5, ColorLabel: 'insula', scaled_features: [0.0, 0.9], phenotype: { Age: 80, NIHSS: 16, '90days-mRS': 5, Sex: 'F', Side: 'right' } },
    ],
  };
  const proj = projectSubjectOntoCohort({
    qfvByRegion: { frontal: 0.78, insula: 0.12 },
    refData,
    kNeighbors: 2,
    kProject: 2,
  });
  assert.equal(proj.dominantLabel, 'frontal');
  assert.equal(proj.neighbors.length, 2);
  assert.ok(proj.position.x > 0.5);
  const ageStat = proj.summary.continuous.find((c) => c.key === 'Age');
  assert.equal(ageStat.mean, 65);
  assert.match(cohortSummaryCsv(proj.summary), /Age \(years\),65\.0 \(5\.0\),2/);
});

test('NIfTI-1 qform-only scans preserve quaternion, qfac, origin and disable scaling when scl_slope is 0', () => {
  const buf = new ArrayBuffer(352 + 8 * 4);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, 2, true);
  view.setInt16(44, 2, true);
  view.setInt16(46, 2, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(76, -1, true); // qfac = -1 -> negative Z direction
  view.setFloat32(80, 2, true);
  view.setFloat32(84, 2, true);
  view.setFloat32(88, 3, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 0, true); // scl_slope = 0 disables scaling
  view.setFloat32(116, 10, true); // scl_inter = 10 must be ignored when slope = 0
  view.setInt8(123, 2); // mm
  view.setInt16(252, 1, true); // qform_code = 1
  view.setInt16(254, 0, true); // sform_code = 0 (qform-only)
  view.setFloat32(256, 0, true);
  view.setFloat32(260, 0, true);
  view.setFloat32(264, 0, true);
  view.setFloat32(268, 42, true); // qoffset_x = 42 mm
  view.setFloat32(272, -10, true);
  view.setFloat32(276, 5, true);
  view.setFloat32(352, 600, true);
  new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);

  const vol = readNifti(new Uint8Array(buf));
  assert.equal(vol.voxels[0], 600);
  assert.equal(vol.affine[3], 42);
  assert.equal(vol.affine[7], -10);
  assert.equal(vol.affine[10], -3);

  // Round-trip write preserves matching qform and sform
  const written = writeNiftiFloat32(vol);
  const wv = new DataView(written.buffer, written.byteOffset, written.byteLength);
  assert.equal(wv.getInt16(252, true), 1);
  assert.equal(wv.getFloat32(76, true), -1);
  assert.equal(wv.getFloat32(268, true), 42);
  // Force qform-only read on written bytes -> must match sform
  wv.setInt16(254, 0, true);
  const rereadQform = readNifti(written);
  for (let i = 0; i < 16; i++) {
    assert.ok(Math.abs(rereadQform.affine[i] - vol.affine[i]) < 1e-4, `affine[${i}] mismatch`);
  }

  // Sheared sform must unset qform_code so qform never contradicts sform
  const sheared = writeNiftiFloat32({
    dims: [2, 2, 2],
    pixdim: [1, 1, 1],
    voxels: new Float32Array(8),
    affine: new Float32Array([1, 0.5, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  });
  const sv = new DataView(sheared.buffer, sheared.byteOffset, sheared.byteLength);
  assert.equal(sv.getInt16(252, true), 0);
  assert.equal(sv.getInt16(254, true), 1);
});

test('voxelwise pairings reject mismatched physical affines and short buffers', () => {
  const idAffine = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const shiftedAffine = new Float32Array([1, 0, 0, 15, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const dims = [2, 2, 2];

  assert.throws(
    () =>
      computeAtlasOverlap(new Uint8Array(8), dims, new Float32Array(8), dims, { regions: ['R1'], volumeVoxels: [8] }, {
        maskAffine: idAffine,
        atlasAffine: shiftedAffine,
      }),
    /Physical affine mismatch/,
  );
  assert.throws(
    () =>
      computeVentricleFeatures(
        new Float32Array(8),
        new Uint8Array(8),
        dims,
        new Float32Array(8),
        dims,
        { regions: [], lvorVolumeVoxels: new Array(10).fill(1), lvirVolumeVoxels: new Array(10).fill(1) },
        0.549,
        { adcAffine: idAffine, brainMaskAffine: shiftedAffine, ventAffine: idAffine },
      ),
    /Physical affine mismatch/,
  );
  assert.throws(
    () =>
      prepareDwiAdc({
        dwi: { dims, pixdim: [1, 1, 1], affine: idAffine, voxels: new Float32Array(8).fill(100) },
        b0: { dims, pixdim: [1, 1, 1], affine: shiftedAffine, voxels: new Float32Array(8).fill(500) },
        bvalue: 1000,
      }),
    /Physical affine mismatch/,
  );
  assert.throws(() => computeAdcVoxels(new Float32Array(8), new Float32Array(4), 1000), /identical length/);
});

test('DAGMNet PWI feeds strokeMask into channel 4 and DWI feeds explicit probIs into channel 3', async () => {
  const dims = [4, 4, 4];
  const n = 64;
  const dwi = new Float32Array(n).fill(10);
  const adc = new Float32Array(n).fill(2);
  const ttp = new Float32Array(n).fill(5);
  const strokeMask = new Float32Array(n);
  strokeMask[0] = 1;
  strokeMask[1] = 1;

  let ch4NonZero = false;
  await runDagmnetPwi({
    dwi,
    adc,
    ttp,
    strokeMask,
    dims,
    runPass: async (tensor, shape) => {
      const cSize = shape[2] * shape[3] * shape[4];
      for (let i = 3 * cSize; i < 4 * cSize; i++) {
        if (Math.abs(tensor[i]) > 1e-6) ch4NonZero = true;
      }
      return new Float32Array(cSize).fill(-10);
    },
  });
  assert.equal(ch4NonZero, true, 'expected non-zero normalized stroke mask in PWI channel 4');

  const probIs = new Float32Array(n);
  probIs[0] = 0.75;
  let ch3NonZero = false;
  await runDagmnetDwi({
    dwi,
    adc,
    dims,
    probIs,
    runPass: async (tensor, shape) => {
      const cSize = shape[2] * shape[3] * shape[4];
      for (let i = 2 * cSize; i < 3 * cSize; i++) {
        if (Math.abs(tensor[i]) > 1e-6) ch3NonZero = true;
      }
      return new Float32Array(cSize);
    },
  });
  assert.equal(ch3NonZero, true, 'expected non-zero Prob_IS prior in DWI channel 3');
});

test('TreeSHAP aspectpc resolves case-insensitive features and matches base + sum(SHAP) === probability', () => {
  const manifest = {
    atlas: 'ASPECTSPC',
    features: ['volml', 'PCA', 'Thalamus', 'cerebellum', 'pons', 'midbrain'],
    models: [
      {
        roi: 'Cerebellum',
        kind: 'forest',
        featureCols: [
          'volml', 'PCA', 'Thalamus', 'Cerebellum', 'Pons', 'Midbrain',
          'logvol', 'sqrtvol', 'PCA_x_vol', 'Thalamus_x_vol', 'Cerebellum_x_vol', 'Pons_x_vol', 'Midbrain_x_vol',
        ],
        scalerMean: new Array(13).fill(0),
        scalerScale: new Array(13).fill(1),
      },
    ],
  };
  // Stump splits on feature 3 (Cerebellum) <= 0.25 -> left 0.1, right 0.9
  const forest = {
    nTrees: 1,
    offsets: new Int32Array([0, 3]),
    threshold: new Float32Array([0.25, 0, 0]),
    right: new Int16Array([2, -1, -1]),
    feature: new Int8Array([3, -2, -2]),
    cover: new Float64Array([100, 50, 50]),
    value1: new Float64Array([0.5, 0.1, 0.9]),
    value0: new Float64Array([0.5, 0.9, 0.1]),
    maxDepth: 1,
  };
  const qfvMap = new Map([
    ['volml', 1.2],
    ['PCA', 0.1],
    ['Thalamus', 0.05],
    ['cerebellum', 0.42],
    ['pons', 0.15],
    ['midbrain', 0.08],
  ]);
  const [res] = evaluateAtlasShap({
    atlasKey: 'aspectpc',
    manifest,
    forestsByRoi: new Map([['Cerebellum', forest]]),
    qfvMap,
  });
  const cerebAttr = res.attributions.find((a) => a.feature === 'Cerebellum');
  const cerebInter = res.attributions.find((a) => a.feature === 'Cerebellum_x_vol');
  assert.ok(Math.abs(cerebAttr.value - 0.42) < 1e-4);
  assert.ok(Math.abs(cerebInter.value) > 0, 'expected non-zero Cerebellum_x_vol interaction');
  const sumShap = res.attributions.reduce((acc, a) => acc + a.attribution, 0);
  assert.ok(Math.abs(res.baseValue + sumShap - res.probability) < 1e-6);
  assert.ok(Math.abs(res.probability - 0.9) < 1e-6);
});

test('PWI validation rejects 3D or short series and respects millisecond xyzt_units', () => {
  assert.throws(
    () => computeTtpVolume({ pwi: new Float32Array(8), dims: [2, 2, 2, 1], pixdim: [1, 1, 1, 1.5], mask: new Uint8Array(8).fill(1) }),
    /at least 10 time frames/,
  );
  // 4D header with xyzt_units = 2 (mm) | 16 (ms) = 18 and pixdim[4] = 1700 ms -> 1.7 s
  const buf = new ArrayBuffer(352 + 2 * 4);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 4, true);
  view.setInt16(42, 1, true);
  view.setInt16(44, 1, true);
  view.setInt16(46, 1, true);
  view.setInt16(48, 2, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(80, 1, true);
  view.setFloat32(84, 1, true);
  view.setFloat32(88, 1, true);
  view.setFloat32(92, 1700, true);
  view.setFloat32(108, 352, true);
  view.setInt8(123, 18); // mm + ms
  new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
  const vol4d = readNifti4D(new Uint8Array(buf));
  assert.ok(Math.abs(vol4d.pixdim[3] - 1.7) < 1e-5);
});

test('ICV returns null without a brain mask and CSV cells neutralize spreadsheet formulas', () => {
  assert.equal(computeIcvMl(null, [2, 2, 2], [1, 1, 1]), null);
  assert.equal(computeIcvMl(new Uint8Array(8), [2, 2, 2], [1, 1, 1]), null);
  assert.equal(csvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(csvCell('+cmd'), "'+cmd");
  assert.equal(csvCell("a\rb"), '"a\rb"');
});

test('readNifti derives voxel spacing from affine, rejects oversized buffers, and honors BIDS SliceEncodingDirection', () => {
  // Header claims pixdim[1]=2 mm while sform has 1 mm spacing -> pixdim must match sform (1 mm)
  const buf = new ArrayBuffer(352 + 8 * 4);
  const view = new DataView(buf);
  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, 2, true);
  view.setInt16(44, 2, true);
  view.setInt16(46, 2, true);
  view.setInt16(70, 16, true);
  view.setInt16(72, 32, true);
  view.setFloat32(80, 2, true);
  view.setFloat32(84, 1, true);
  view.setFloat32(88, 1, true);
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  view.setInt16(254, 1, true);
  view.setFloat32(280, 1, true);
  view.setFloat32(300, 1, true);
  view.setFloat32(320, 1, true);
  new Uint8Array(buf, 344, 4).set([0x6e, 0x2b, 0x31, 0x00]);
  const vol = readNifti(new Uint8Array(buf));
  assert.equal(vol.pixdim[0], 1);

  // Oversized buffer rejected by computeAtlasOverlap
  assert.throws(
    () => computeAtlasOverlap(new Uint8Array(8), [2, 2, 2], new Float32Array(12), [2, 2, 2], { regions: ['R1'], volumeVoxels: [8] }),
    /does not match its grid/,
  );

  // SliceEncodingDirection k- reverses slice timing order; j applies timing along axis 1
  const dims = [2, 3, 2, 4];
  const n3 = 12;
  const pwi = new Float32Array(n3 * 4);
  for (let t = 0; t < 4; t++) {
    for (let z = 0; z < 2; z++) {
      for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 2; x++) {
          // Linear ramp in time: signal(t) = 10 + 2 * (t_sample)
          pwi[x + y * 2 + z * 6 + t * n3] = 10 + 2 * t;
        }
      }
    }
  }
  const kPos = sliceTimeCorrection(pwi, dims, 2.0, [0.0, 1.0], { sliceEncodingDirection: 'k' });
  const kNeg = sliceTimeCorrection(pwi, dims, 2.0, [0.0, 1.0], { sliceEncodingDirection: 'k-' });
  // Under k, z=0 has offset 0 (unchanged); under k-, z=1 has offset 0 and z=0 has offset 1.0
  assert.ok(Math.abs(kPos.data[0 + n3] - 12) < 1e-4);
  assert.ok(Math.abs(kNeg.data[6 + n3] - 12) < 1e-4);
  assert.ok(Math.abs(kNeg.data[0 + n3] - 11) < 1e-4);

  const jDir = sliceTimeCorrection(pwi, dims, 2.0, [0.0, 0.5, 1.0], { sliceEncodingDirection: 'j' });
  assert.ok(Math.abs(jDir.data[0 + n3] - 12) < 1e-4);
  assert.ok(Math.abs(jDir.data[4 + n3] - 11) < 1e-4);

  assert.throws(
    () => sliceTimeCorrection(pwi, dims, 2.0, null, { sliceEncodingDirection: 'constructor' }),
    /Unsupported BIDS SliceEncodingDirection/,
  );
});

test('Opus 5.5 parity fixes: multi-volume 4D DWI + bval, DWI small lacunes & brain mask, logistic SHAP, null hydrocephalus prob', async () => {
  // 4-volume clinical DWI (1 b0 + 3 b=1000 directions) with .bval and without .bval
  const dims4d = [2, 2, 2, 4];
  const n3 = 8;
  const vox4d = new Float32Array(n3 * 4);
  for (let i = 0; i < n3; i++) {
    vox4d[i] = 1000; // b0
    vox4d[n3 + i] = 200; // dir 1
    vox4d[2 * n3 + i] = 400; // dir 2
    vox4d[3 * n3 + i] = 800; // dir 3 -> geometric mean = 400
  }
  const vol4d = { dims: dims4d, pixdim: [1, 1, 1, 1], affine: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], voxels: vox4d };
  const bvals = parseBvals('0 1000 1000 1000');
  const withBval = extractDwiB0From4D(vol4d, bvals);
  assert.equal(withBval.usedBvals, true);
  assert.equal(withBval.bvalue, 1000);
  assert.ok(Math.abs(withBval.b0.voxels[0] - 1000) < 1e-4);
  assert.ok(Math.abs(withBval.dwi.voxels[0] - 400) < 1e-3);

  const withoutBval = extractDwiB0From4D(vol4d, null);
  assert.equal(withoutBval.usedBvals, false);
  assert.equal(withoutBval.bvalue, null);
  assert.ok(Math.abs(withoutBval.b0.voxels[0] - 1000) < 1e-4);
  assert.ok(Math.abs(withoutBval.dwi.voxels[0] - 400) < 1e-3);

  // DWI postprocessing preserves small (<50-voxel) lacunes and zeros outside brain mask
  const smallDims = [8, 8, 8];
  const smallN = 512;
  const dwiSmall = new Float32Array(smallN).fill(100);
  const adcSmall = new Float32Array(smallN).fill(0.0008);
  const brainMask = new Uint8Array(smallN);
  // Brain inside x=1..5, y=1..5, z=1..5
  for (let z = 1; z <= 5; z++) {
    for (let y = 1; y <= 5; y++) {
      for (let x = 1; x <= 5; x++) {
        brainMask[x + y * 8 + z * 64] = 1;
      }
    }
  }
  const dwiRes = await runDagmnetDwi({
    dwi: dwiSmall,
    adc: adcSmall,
    dims: smallDims,
    mask: brainMask,
    runPass: async (_t, shape) => {
      const out = new Float32Array(shape[2] * shape[3] * shape[4]);
      out.fill(0.9);
      return out;
    },
  });
  // Outside brain mask must be zeroed, while inside brain (125 voxels -> wait, test a 2x2x2 = 8-voxel lacune!)
  assert.equal(dwiRes.mask[0], 0);
  const lacuneMask = new Uint8Array(smallN);
  for (let z = 2; z <= 3; z++) {
    for (let y = 2; y <= 3; y++) {
      for (let x = 2; x <= 3; x++) lacuneMask[x + y * 8 + z * 64] = 1;
    }
  }
  const postLacune = dagmnetPostprocess(lacuneMask, smallDims, 0);
  let lacuneCount = 0;
  for (let i = 0; i < postLacune.length; i++) if (postLacune[i]) lacuneCount++;
  assert.equal(lacuneCount, 8);

  // Logistic regression aspectpc entry uses sigmoid(logit) and logit > 0 with non-zero attributions
  const linearManifest = {
    features: ['volml', 'PCA', 'Thalamus', 'Cerebellum', 'Pons', 'Midbrain'],
    models: [
      {
        roi: 'midbrain',
        kind: 'linear',
        featureCols: ['volml', 'Midbrain'],
        scalerMean: [0, 0],
        scalerScale: [1, 1],
        coef: [0.5, 2.0],
        intercept: -1.5,
      },
    ],
  };
  const qfvPos = new Map([['volml', 1.0], ['Midbrain', 1.0]]);
  const [linPos] = evaluateAtlasShap({ atlasKey: 'aspectpc', manifest: linearManifest, forestsByRoi: new Map(), qfvMap: qfvPos });
  // logit = -1.5 + 0.5*1 + 2.0*1 = +1.0 -> sigmoid(1) ≈ 0.7311
  assert.equal(linPos.kind, 'logistic');
  assert.equal(linPos.predictedAffected, true);
  assert.ok(Math.abs(linPos.probability - 1 / (1 + Math.exp(-1))) < 1e-6);
  assert.equal(linPos.attributions.length, 2);
  assert.equal(linPos.attributions[0].feature, 'Midbrain');
  assert.ok(Math.abs(linPos.attributions[0].attribution - 2.0) < 1e-6);

  // Null hydrocephalus probability does not throw and report includes space + native mL
  const report = buildRadiologicalReportText({
    subjectId: 'sub-test',
    modality: 'DWI',
    volumes: { totalMl: 12.5, leftMl: 12.5, rightMl: 0 },
    icvMl: 1400,
    interpretation: { vascular: [], lobe: [], aspects: [] },
    hydrocephalus: { predict: 'NORMAL', probability: null },
    spaceLabel: 'MNI152 affsyn',
    nativeVolumeMl: 11.2,
  });
  assert.match(report.text, /p = N\.A\./);
  assert.match(report.text, /MNI152 affsyn/);
  assert.match(report.text, /native-space 11\.20 mL/);

  // computeSymClassicPrior flags delayed hemisphere and suppresses contralateral side
  const symDims = [12, 8, 2];
  const symN = 192;
  const symMask = new Uint8Array(symN).fill(1);
  const symTtp = new Float32Array(symN).fill(10);
  // Left hemisphere (x >= 6) delayed by +5s -> should be flagged
  for (let z = 0; z < 2; z++) {
    for (let y = 2; y < 6; y++) {
      for (let x = 7; x < 11; x++) {
        symTtp[x + y * 12 + z * 96] = 15;
      }
    }
  }
  const symPrior = computeSymClassicPrior(symTtp, symMask, symDims, { minSize: 4 });
  assert.equal(symPrior[8 + 3 * 12], 1);
  assert.equal(symPrior[2 + 3 * 12], 0);
});

test('ADC calculation honors b=800, 1000, 1800, non-zero low b, strict sidecar checks, refuses ambiguous/missing b-values, and skips sidecars when ADC or explicit values are supplied', async () => {
  const { resolveCliDwiAdc } = await import('../src/node.js');
  const idAffine = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const mk3 = (vals) => ({ dims: [2, 1, 1], pixdim: [1, 1, 1], affine: idAffine, voxels: Float32Array.from(vals) });

  // Exact ln(S_low / S_high) / (b_high - b_low) across b = 800, 1000, 1800 and non-zero low b
  const sLow = 800;
  const sHigh = 240;
  for (const [bLow, bHigh] of [[0, 800], [0, 1000], [0, 1800], [50, 800], [100, 1800]]) {
    const expected = Math.log(sLow / sHigh) / (bHigh - bLow);
    const prep = prepareDwiAdc({ dwi: mk3([sHigh, 0]), b0: mk3([sLow, 0]), bvalue: bHigh, bLow });
    assert.equal(prep.adcWasComputed, true);
    assert.equal(prep.bHigh, bHigh);
    assert.equal(prep.bLow, bLow);
    assert.equal(prep.effectiveB, bHigh - bLow);
    assert.ok(Math.abs(prep.adc.voxels[0] - expected) < 1e-6, `b=[${bLow},${bHigh}]: got ${prep.adc.voxels[0]} vs ${expected}`);
    assert.equal(prep.adc.voxels[1], 0);
  }

  // Missing b-value is NEVER assumed to be 1000
  assert.throws(() => computeAdcVoxels(new Float32Array([200]), new Float32Array([800])), /positive diffusion b-value/i);
  assert.throws(() => prepareDwiAdc({ dwi: mk3([200, 0]), b0: mk3([800, 0]) }), /without a known diffusion b-value/i);
  assert.throws(() => resolveAdcBValue({ context: 'cli' }), /--b-value.*--adc/i);
  assert.throws(() => resolveAdcBValue({ context: 'browser' }), /DWI b-value.*ADC image/i);
  assert.throws(() => resolveAdcBValue({ explicitBHigh: 800, explicitBLow: 800 }), /must be greater than low b-value/i);
  assert.throws(() => resolveAdcBValue({ explicitBHigh: -800 }), /expected a positive number/i);
  assert.throws(() => resolveAdcBValue({ explicitBHigh: 800, explicitBLow: -10 }), /expected a non-negative number/i);

  // Explicit separate b0 without low-b metadata uses 0 and records "assumed 0"
  const assumed = resolveAdcBValue({ explicitBHigh: 1000, hasSeparateB0: true, context: 'cli' });
  assert.deepEqual(
    { bHigh: assumed.bHigh, highSource: assumed.highSource, bLow: assumed.bLow, lowSource: assumed.lowSource, deltaB: assumed.deltaB },
    { bHigh: 1000, highSource: 'entered', bLow: 0, lowSource: 'assumed 0', deltaB: 1000 },
  );

  // Supplied ADC works without any b-value
  const suppliedAdc = mk3([0.0009, 0]);
  const withAdc = prepareDwiAdc({ dwi: mk3([200, 0]), adc: suppliedAdc });
  assert.equal(withAdc.adcWasComputed, false);
  assert.equal(withAdc.adc, suppliedAdc);
  assert.equal(withAdc.bHigh, null);

  // Ambiguous or invalid metadata (low JSON [50, 100], conflicting .bval/.json, "unknown", multi-value 3D) is refused
  assert.throws(
    () => resolveAdcBValue({
      nt: 1,
      hasSeparateB0: true,
      dwiSidecars: { jsonText: '{"DiffusionBValue":800}', jsonName: 'dwi.json' },
      b0Sidecars: { jsonText: '{"DiffusionBValues":[50,100]}', jsonName: 'low.json' },
      context: 'cli',
    }),
    /low\.json.*2 b-values for a 3D image.*--b-value/i,
  );
  assert.throws(
    () => resolveAdcBValue({
      nt: 1,
      hasSeparateB0: true,
      dwiSidecars: { bvalText: '1000', bvalName: 'dwi.bval', jsonText: '{"DiffusionBValue":800}', jsonName: 'dwi.json' },
      context: 'cli',
    }),
    /Conflicting b-values/i,
  );
  assert.throws(
    () => resolveAdcBValue({
      nt: 1,
      hasSeparateB0: true,
      dwiSidecars: { bvalText: '1000', bvalName: 'dwi.bval', jsonText: '{"DiffusionBValue":"unknown"}', jsonName: 'dwi.json' },
      context: 'cli',
    }),
    /Invalid b-value/i,
  );
  assert.throws(() => parseBvalFromJson('{"DiffusionBValues":[]}'), /empty/i);
  assert.equal(parseBvalFromJson({ EchoTime: 0.08 }), null);

  // 4D DWI with non-zero low b-value shell (100 / 800 / 1800) -> high=1800, low=100, delta=1700
  const vox4d = new Float32Array([800, 0, 450, 0, 240, 0]);
  const vol4d = { dims: [2, 1, 1, 3], pixdim: [1, 1, 1, 1], affine: idAffine, voxels: vox4d };
  const resolved4d = resolveAdcBValue({
    nt: 3,
    hasSeparateB0: false,
    dwiSidecars: { bvalText: '100 800 1800', bvalName: 'raw.bval' },
    context: 'cli',
  });
  assert.equal(resolved4d.bHigh, 1800);
  assert.equal(resolved4d.highSource, 'raw.bval');
  assert.equal(resolved4d.bLow, 100);
  assert.equal(resolved4d.lowSource, 'raw.bval');
  assert.equal(resolved4d.deltaB, 1700);
  assert.deepEqual(resolved4d.shells, [100, 1800]);
  const { prep: prep4d } = applyDwiAdcPlan(vol4d, resolved4d);
  assert.ok(Math.abs(prep4d.adc.voxels[0] - Math.log(800 / 240) / 1700) < 1e-6);

  // CLI end-to-end input resolution checks (order, exact stem, supplied ADC, low JSON [50, 100], explicit wins)
  const dir = await mkdtemp(join(tmpdir(), 'openads-bval-cli-'));
  try {
    const dwiPath = join(dir, 'test_dwi.nii.gz');
    const b0Path = join(dir, 'test_b0.nii.gz');
    const adcPath = join(dir, 'test_adc.nii.gz');
    await writeFile(dwiPath, await writeNiftiGz(mk3([240, 0])));
    await writeFile(b0Path, await writeNiftiGz(mk3([800, 0])));
    await writeFile(adcPath, await writeNiftiGz(mk3([0.0009, 0])));

    // 1. 3D DWI + supplied ADC next to a 0 800 800 .bval and invalid JSON must succeed without reading sidecars.
    await writeFile(join(dir, 'test_dwi.bval'), '0 800 800\n');
    await writeFile(join(dir, 'test_dwi.json'), '{"DiffusionBValue":"unknown"}');
    const supplied = await resolveCliDwiAdc({ dwi: dwiPath, adc: adcPath });
    assert.equal(supplied.adcMeta.adc_source, 'supplied');
    assert.equal(supplied.prep.adcWasComputed, false);

    // 2. Explicit --b-value and --b0-value win over broken sibling sidecars.
    const explicit = await resolveCliDwiAdc({ dwi: dwiPath, b0: b0Path, bValue: 800, b0Value: 50 });
    assert.equal(explicit.adcMeta.b_value_high, 800);
    assert.equal(explicit.adcMeta.b_value_high_source, 'entered');
    assert.equal(explicit.adcMeta.b_value_low, 50);
    assert.equal(explicit.adcMeta.b_value_low_source, 'entered');
    assert.equal(explicit.adcMeta.b_value_delta, 750);

    // 3. Low JSON [50, 100] is refused cleanly (never silently becomes 0).
    const lowJsonPath = join(dir, 'low.json');
    await writeFile(lowJsonPath, '{"DiffusionBValues":[50,100]}');
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: dwiPath, b0: b0Path, bValue: 800, b0Json: lowJsonPath }),
      /low\.json.*2 b-values/i,
    );

    // 4. Unrelated lone .bval in the same folder is ignored -> refused with missing b-value error.
    const otherDwi = join(dir, 'other_dwi.nii.gz');
    await writeFile(otherDwi, await writeNiftiGz(mk3([240, 0])));
    await writeFile(join(dir, 'unrelated.bval'), '800\n');
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: otherDwi, b0: b0Path }),
      /without a known diffusion b-value/i,
    );

    // 5. Missing low-b on explicit b0 records "assumed 0" in CLI JSON metadata and text report.
    const assumedCli = await resolveCliDwiAdc({ dwi: otherDwi, b0: b0Path, bValue: 1000 });
    assert.equal(assumedCli.adcMeta.b_value_low, 0);
    assert.equal(assumedCli.adcMeta.b_value_low_source, 'assumed 0');

    // 6. Blank 0-byte b0 JSON sidecar is refused (never silently assumed 0).
    const blankB0Path = join(dir, 'blank_b0.nii.gz');
    await writeFile(blankB0Path, await writeNiftiGz(mk3([800, 0])));
    await writeFile(join(dir, 'blank_b0.json'), '');
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: otherDwi, b0: blankB0Path, bValue: 800 }),
      /empty JSON/i,
    );

    // 7. Case-only filename mismatch (b_dwi.nii vs B_dwi.bval) is NOT matched even on case-insensitive filesystems.
    const lowerDwi = join(dir, 'b_dwi.nii.gz');
    await writeFile(lowerDwi, await writeNiftiGz(mk3([240, 0])));
    await writeFile(join(dir, 'B_dwi.bval'), '1600\n');
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: lowerDwi, b0: b0Path }),
      /without a known diffusion b-value/i,
    );

    // 8. Finding 1: 4D DWI with JSON [100, 800, 1800] gives identical ADC automatically and with explicit 1800/100;
    //    explicit 800/100 selects the b=800 shell frame, and unmatched 1000 is refused listing available shells.
    const make4dNii = (vals) => {
      const nt = vals.length;
      const buf = Buffer.alloc(352 + 8 * nt * 4);
      buf.writeInt32LE(348, 0);
      buf.writeInt16LE(4, 40);
      buf.writeInt16LE(2, 42);
      buf.writeInt16LE(2, 44);
      buf.writeInt16LE(2, 46);
      buf.writeInt16LE(nt, 48);
      buf.writeInt16LE(16, 70);
      buf.writeInt16LE(32, 72);
      for (const off of [76, 80, 84, 88, 92, 112, 280, 300, 320]) buf.writeFloatLE(1, off);
      buf.writeFloatLE(352, 108);
      buf.writeUInt8(2, 123);
      buf.writeInt16LE(1, 254);
      buf.write('n+1\0', 344, 'latin1');
      vals.forEach((v, t) => new Float32Array(buf.buffer, buf.byteOffset + 352 + t * 32, 8).fill(v));
      return buf;
    };
    const multi4dPath = join(dir, 'multi_dwi.nii');
    await writeFile(multi4dPath, make4dNii([800, 450, 240]));
    await writeFile(join(dir, 'multi_dwi.json'), '{"DiffusionBValues":[100,800,1800]}');
    const auto4d = await resolveCliDwiAdc({ dwi: multi4dPath });
    const expl4d = await resolveCliDwiAdc({ dwi: multi4dPath, bValue: 1800, b0Value: 100 });
    assert.ok(Math.abs(auto4d.prep.adc.voxels[0] - expl4d.prep.adc.voxels[0]) < 1e-8);
    assert.ok(Math.abs(auto4d.prep.adc.voxels[0] - Math.log(800 / 240) / 1700) < 1e-6);
    const mid4d = await resolveCliDwiAdc({ dwi: multi4dPath, bValue: 800, b0Value: 100 });
    assert.ok(Math.abs(mid4d.prep.adc.voxels[0] - Math.log(800 / 450) / 700) < 1e-6);
    assert.deepEqual(mid4d.adcInfo.shells, [100, 800]);
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: multi4dPath, bValue: 1000, b0Value: 100 }),
      /available shells: 100, 800, 1800/i,
    );

    // 9. Finding 2: 4D DWI with JSON [50, 800] + supplied ADC selects the b=800 frame (voxel 240, not 800);
    //    4D DWI with [0, 0] + supplied ADC refuses with a clear message.
    const pair4dPath = join(dir, 'pair_dwi.nii');
    const pairAdcPath = join(dir, 'pair_adc.nii');
    await writeFile(pair4dPath, make4dNii([800, 240]));
    await writeFile(join(dir, 'pair_dwi.json'), '{"DiffusionBValues":[50,800]}');
    await writeFile(pairAdcPath, make4dNii([0.001]).subarray(0, 352 + 32));
    // Write proper 3D header for pair_adc.nii
    const adc3dBuf = make4dNii([0.001]);
    adc3dBuf.writeInt16LE(3, 40);
    await writeFile(pairAdcPath, adc3dBuf);
    const pairAdcRes = await resolveCliDwiAdc({ dwi: pair4dPath, adc: pairAdcPath });
    assert.equal(pairAdcRes.prep.dwi.voxels[0], 240);
    assert.deepEqual(pairAdcRes.adcInfo.shells, [800]);

    const zero4dPath = join(dir, 'zero_dwi.nii');
    await writeFile(zero4dPath, make4dNii([800, 800]));
    await writeFile(join(dir, 'zero_dwi.bval'), '0 0\n');
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: zero4dPath, adc: pairAdcPath }),
      /no diffusion-weighted shell/i,
    );

    // 9b. 4D DWI + ADC without per-volume b-values (no sidecar or scalar JSON):
    //     supplied ADC does not change frame choice; high b not entered refuses, high b entered uses volume 1 = low-b, volumes 2..N = high-b (or all volumes with separate b0), with frameNote.
    const noSidecar4dPath = join(dir, 'nosidecar4d_dwi.nii');
    await writeFile(noSidecar4dPath, make4dNii([800, 240]));
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: noSidecar4dPath, adc: pairAdcPath }),
      /without per-volume b-values.*\.bval.*--b-value.*3D DWI/i,
    );
    const noSidecar4dAdcEntered = await resolveCliDwiAdc({ dwi: noSidecar4dPath, adc: pairAdcPath, bValue: 1000 });
    assert.equal(noSidecar4dAdcEntered.adcMeta.adc_source, 'supplied');
    assert.equal(noSidecar4dAdcEntered.prep.dwi.voxels[0], 240);
    assert.match(noSidecar4dAdcEntered.adcInfo.frameNote, /volume 1 as low-b.*volume 2 as high-b/);
    assert.equal(noSidecar4dAdcEntered.adcMeta.b_value_frame_note, noSidecar4dAdcEntered.adcInfo.frameNote);
    const noSidecar4dAdcSepB0 = await resolveCliDwiAdc({ dwi: noSidecar4dPath, b0: pairAdcPath, adc: pairAdcPath, bValue: 1000 });
    assert.ok(Math.abs(noSidecar4dAdcSepB0.prep.dwi.voxels[0] - Math.sqrt(800 * 240)) < 1e-4);
    assert.match(noSidecar4dAdcSepB0.adcInfo.frameNote, /averaged all 2 volumes as high-b.*separate b0/i);

    const scalar4dPath = join(dir, 'scalar4d_dwi.nii');
    await writeFile(scalar4dPath, make4dNii([800, 450, 240]));
    await writeFile(join(dir, 'scalar4d_dwi.json'), '{"DiffusionBValue":1000}');
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: scalar4dPath, adc: pairAdcPath }),
      /without per-volume b-values.*\.bval.*--b-value.*3D DWI/i,
    );
    const scalar4dAdc = await resolveCliDwiAdc({ dwi: scalar4dPath, adc: pairAdcPath, bValue: 1000 });
    assert.equal(scalar4dAdc.adcMeta.adc_source, 'supplied');
    assert.ok(Math.abs(scalar4dAdc.prep.dwi.voxels[0] - Math.sqrt(450 * 240)) < 1e-4);
    assert.match(scalar4dAdc.adcInfo.frameNote, /volume 1 as low-b.*volumes 2–3 as high-b/);
    assert.equal(scalar4dAdc.adcMeta.b_value_frame_note, scalar4dAdc.adcInfo.frameNote);
    const scalar4dAdcReport = buildRadiologicalReportText({
      subjectId: 'sub-scalar',
      modality: 'DWI',
      volumes: { totalMl: 0, leftMl: 0, rightMl: 0 },
      icvMl: 1350,
      interpretation: { vascular: [], lobe: [], aspects: [] },
      adcInfo: scalar4dAdc.adcInfo,
    });
    assert.match(scalar4dAdcReport.text, /supplied ADC image\..*volume 1 as low-b.*volumes 2–3 as high-b/);
    const scalar4dEntered = await resolveCliDwiAdc({ dwi: scalar4dPath, bValue: 1000 });
    assert.equal(scalar4dEntered.adcInfo.bHigh, 1000);
    assert.equal(scalar4dEntered.adcInfo.bLow, 0);
    assert.match(scalar4dEntered.adcInfo.frameNote, /volume 1 as low-b/);
    await assert.rejects(
      () => resolveCliDwiAdc({ dwi: scalar4dPath }),
      /without per-volume b-values/i,
    );

    // 10. CLI and worker path (planDwiAdcSelection + applyDwiAdcPlan) produce bit-for-bit identical DWI and ADC.
    const raw4dVol = readNifti4D(make4dNii([800, 450, 240]));
    const workerPlan = planDwiAdcSelection({
      nt: 3,
      hasSeparateB0: false,
      hasSuppliedAdc: false,
      dwiSidecars: { jsonText: '{"DiffusionBValues":[100,800,1800]}', jsonName: 'multi_dwi.json' },
      enteredBHigh: 1800,
      enteredBLow: 100,
      context: 'browser',
    });
    const workerApplied = applyDwiAdcPlan(raw4dVol, workerPlan);
    assert.deepEqual(Array.from(workerApplied.prep.dwi.voxels), Array.from(expl4d.prep.dwi.voxels));
    assert.deepEqual(Array.from(workerApplied.prep.adc.voxels), Array.from(expl4d.prep.adc.voxels));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('planDwiAdcSelection matrix covers {3D+b0, 4D} x {.bval, JSON, both equal, conflicting, none} x {none, high, both entered} x {ADC supplied, computed}', () => {
  // Hand-written expectations across all 60 combinations (2 x 5 x 3 x 2).
  const sidecars3D = {
    bval: { bvalText: '800', bvalName: 'd.bval' },
    json: { jsonText: '{"DiffusionBValue":800}', jsonName: 'd.json' },
    equal: { bvalText: '800', bvalName: 'd.bval', jsonText: '{"DiffusionBValue":800}', jsonName: 'd.json' },
    conflict: { bvalText: '800', bvalName: 'd.bval', jsonText: '{"DiffusionBValue":1000}', jsonName: 'd.json' },
    none: null,
  };
  const sidecars4D = {
    bval: { bvalText: '100 800 1800', bvalName: 'd.bval' },
    json: { jsonText: '{"DiffusionBValues":[100,800,1800]}', jsonName: 'd.json' },
    equal: { bvalText: '100 800 1800', bvalName: 'd.bval', jsonText: '{"DiffusionBValues":[100,800,1800]}', jsonName: 'd.json' },
    conflict: { bvalText: '100 800 1800', bvalName: 'd.bval', jsonText: '{"DiffusionBValues":[0,800,1800]}', jsonName: 'd.json' },
    none: null,
  };
  const enteredSets3D = {
    none: { enteredBHigh: null, enteredBLow: null },
    high: { enteredBHigh: 1200, enteredBLow: null },
    both: { enteredBHigh: 1200, enteredBLow: 50 },
  };
  const enteredSets4D = {
    none: { enteredBHigh: null, enteredBLow: null },
    high: { enteredBHigh: 800, enteredBLow: null },
    both: { enteredBHigh: 800, enteredBLow: 100 },
  };

  const cases = [
    // --- 3D + b0, ADC supplied (all 15 succeed; frame [0], sidecars skipped) ---
    ...['bval', 'json', 'equal', 'conflict', 'none'].flatMap((sc) =>
      ['none', 'high', 'both'].map((ent) => ({
        label: `3D/${sc}/${ent}/adc`,
        input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: true, dwiSidecars: sidecars3D[sc], ...enteredSets3D[ent] },
        expect: { dwiFrames: [0], b0Frames: null, adcSource: 'supplied', bHigh: null, bLow: null },
      })),
    ),
    // --- 3D + b0, ADC computed ---
    { label: '3D/bval/none/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.bval, ...enteredSets3D.none }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 800, highSource: 'd.bval', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/bval/high/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.bval, ...enteredSets3D.high }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/bval/both/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.bval, ...enteredSets3D.both }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 50, lowSource: 'entered' } },
    { label: '3D/json/none/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.json, ...enteredSets3D.none }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 800, highSource: 'd.json', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/json/high/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.json, ...enteredSets3D.high }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/json/both/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.json, ...enteredSets3D.both }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 50, lowSource: 'entered' } },
    { label: '3D/equal/none/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.equal, ...enteredSets3D.none }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 800, highSource: 'd.bval', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/equal/high/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.equal, ...enteredSets3D.high }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/equal/both/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.equal, ...enteredSets3D.both }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 50, lowSource: 'entered' } },
    { label: '3D/conflict/none/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.conflict, ...enteredSets3D.none }, throws: /Conflicting b-values/i },
    { label: '3D/conflict/high/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.conflict, ...enteredSets3D.high }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/conflict/both/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.conflict, ...enteredSets3D.both }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 50, lowSource: 'entered' } },
    { label: '3D/none/none/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.none, ...enteredSets3D.none }, throws: /without a known diffusion b-value/i },
    { label: '3D/none/high/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.none, ...enteredSets3D.high }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 0, lowSource: 'assumed 0' } },
    { label: '3D/none/both/comp', input: { nt: 1, hasSeparateB0: true, hasSuppliedAdc: false, dwiSidecars: sidecars3D.none, ...enteredSets3D.both }, expect: { dwiFrames: [0], b0Source: 'separate', bHigh: 1200, highSource: 'entered', bLow: 50, lowSource: 'entered' } },

    // --- 4D ([100, 800, 1800]), ADC supplied ---
    { label: '4D/bval/none/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.bval, ...enteredSets4D.none }, expect: { dwiFrames: [2], b0Frames: null, adcSource: 'supplied', shells: [1800] } },
    { label: '4D/bval/high/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.bval, ...enteredSets4D.high }, expect: { dwiFrames: [1], b0Frames: null, adcSource: 'supplied', shells: [800] } },
    { label: '4D/bval/both/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.bval, ...enteredSets4D.both }, expect: { dwiFrames: [1], b0Frames: null, adcSource: 'supplied', shells: [800] } },
    { label: '4D/json/none/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.json, ...enteredSets4D.none }, expect: { dwiFrames: [2], b0Frames: null, adcSource: 'supplied', shells: [1800] } },
    { label: '4D/json/high/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.json, ...enteredSets4D.high }, expect: { dwiFrames: [1], b0Frames: null, adcSource: 'supplied', shells: [800] } },
    { label: '4D/json/both/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.json, ...enteredSets4D.both }, expect: { dwiFrames: [1], b0Frames: null, adcSource: 'supplied', shells: [800] } },
    { label: '4D/equal/none/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.equal, ...enteredSets4D.none }, expect: { dwiFrames: [2], b0Frames: null, adcSource: 'supplied', shells: [1800] } },
    { label: '4D/equal/high/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.equal, ...enteredSets4D.high }, expect: { dwiFrames: [1], b0Frames: null, adcSource: 'supplied', shells: [800] } },
    { label: '4D/equal/both/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.equal, ...enteredSets4D.both }, expect: { dwiFrames: [1], b0Frames: null, adcSource: 'supplied', shells: [800] } },
    { label: '4D/conflict/none/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.conflict, ...enteredSets4D.none }, throws: /Conflicting b-values/i },
    { label: '4D/conflict/high/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.conflict, ...enteredSets4D.high }, throws: /Conflicting b-values/i },
    { label: '4D/conflict/both/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.conflict, ...enteredSets4D.both }, throws: /Conflicting b-values/i },
    { label: '4D/none/none/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.none, ...enteredSets4D.none }, throws: /without per-volume b-values/i },
    { label: '4D/none/high/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.none, ...enteredSets4D.high }, expect: { dwiFrames: [1, 2], b0Frames: null, b0Source: null, adcSource: 'supplied', bHigh: null, bLow: null, frameSelection: 'first-low-rest-high' } },
    { label: '4D/none/both/adc', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: true, dwiSidecars: sidecars4D.none, ...enteredSets4D.both }, expect: { dwiFrames: [1, 2], b0Frames: null, b0Source: null, adcSource: 'supplied', bHigh: null, bLow: null, frameSelection: 'first-low-rest-high' } },

    // --- 4D ([100, 800, 1800]), ADC computed ---
    { label: '4D/bval/none/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.bval, ...enteredSets4D.none }, expect: { dwiFrames: [2], b0Frames: [0], bHigh: 1800, highSource: 'd.bval', bLow: 100, lowSource: 'd.bval', deltaB: 1700, shells: [100, 1800] } },
    { label: '4D/bval/high/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.bval, ...enteredSets4D.high }, expect: { dwiFrames: [1], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 100, lowSource: 'd.bval', deltaB: 700, shells: [100, 800] } },
    { label: '4D/bval/both/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.bval, ...enteredSets4D.both }, expect: { dwiFrames: [1], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 100, lowSource: 'entered', deltaB: 700, shells: [100, 800] } },
    { label: '4D/json/none/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.json, ...enteredSets4D.none }, expect: { dwiFrames: [2], b0Frames: [0], bHigh: 1800, highSource: 'd.json', bLow: 100, lowSource: 'd.json', deltaB: 1700, shells: [100, 1800] } },
    { label: '4D/json/high/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.json, ...enteredSets4D.high }, expect: { dwiFrames: [1], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 100, lowSource: 'd.json', deltaB: 700, shells: [100, 800] } },
    { label: '4D/json/both/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.json, ...enteredSets4D.both }, expect: { dwiFrames: [1], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 100, lowSource: 'entered', deltaB: 700, shells: [100, 800] } },
    { label: '4D/equal/none/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.equal, ...enteredSets4D.none }, expect: { dwiFrames: [2], b0Frames: [0], bHigh: 1800, highSource: 'd.bval', bLow: 100, lowSource: 'd.bval', deltaB: 1700, shells: [100, 1800] } },
    { label: '4D/equal/high/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.equal, ...enteredSets4D.high }, expect: { dwiFrames: [1], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 100, lowSource: 'd.bval', deltaB: 700, shells: [100, 800] } },
    { label: '4D/equal/both/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.equal, ...enteredSets4D.both }, expect: { dwiFrames: [1], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 100, lowSource: 'entered', deltaB: 700, shells: [100, 800] } },
    { label: '4D/conflict/none/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.conflict, ...enteredSets4D.none }, throws: /Conflicting b-values/i },
    { label: '4D/conflict/high/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.conflict, ...enteredSets4D.high }, throws: /Conflicting b-values/i },
    { label: '4D/conflict/both/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.conflict, ...enteredSets4D.both }, throws: /Conflicting b-values/i },
    { label: '4D/none/none/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.none, ...enteredSets4D.none }, throws: /without per-volume b-values/i },
    { label: '4D/none/high/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.none, ...enteredSets4D.high }, expect: { dwiFrames: [1, 2], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 0, lowSource: 'assumed 0', deltaB: 800, frameSelection: 'first-low-rest-high' } },
    { label: '4D/none/both/comp', input: { nt: 3, hasSeparateB0: false, hasSuppliedAdc: false, dwiSidecars: sidecars4D.none, ...enteredSets4D.both }, expect: { dwiFrames: [1, 2], b0Frames: [0], bHigh: 800, highSource: 'entered', bLow: 100, lowSource: 'entered', deltaB: 700, frameSelection: 'first-low-rest-high' } },
  ];

  assert.equal(cases.length, 60);
  for (const tc of cases) {
    if (tc.throws) {
      assert.throws(() => planDwiAdcSelection(tc.input), tc.throws, tc.label);
    } else {
      const got = planDwiAdcSelection(tc.input);
      for (const [k, v] of Object.entries(tc.expect)) {
        assert.deepEqual(got[k], v, `${tc.label}: field "${k}" mismatch`);
      }
      if (tc.expect.frameSelection === 'first-low-rest-high') {
        assert.match(got.frameNote, /volume 1 as low-b.*volumes 2–3 as high-b/);
      }
    }
  }
});

test('radiological text report carries the shared limitation notice and ADC b-value provenance with no [object Object]', () => {
  for (const vols of [
    { totalMl: 0, leftMl: 0, rightMl: 0 },
    { totalMl: 14.25, leftMl: 14.25, rightMl: 0 },
  ]) {
    const report = buildRadiologicalReportText({
      subjectId: 'sub-notice',
      modality: 'DWI',
      volumes: vols,
      icvMl: 1350,
      interpretation: {
        vascular: [{ region: 'MCA', predict: vols.totalMl > 0 ? 'AFFECTED' : 'NORMAL', probability: 0.5, volumeMl: vols.totalMl }],
        lobe: [{ region: 'frontal', predict: 'NORMAL', probability: 0.1, volumeMl: 0 }],
        aspects: [{ region: 'M1', predict: 'NORMAL', probability: 0.1, volumeMl: 0 }],
      },
      hydrocephalus: { predict: 'NORMAL', probability: 0.04 },
      spaceLabel: 'MNI152 affine',
      nativeVolumeMl: vols.totalMl,
      adcInfo: {
        source: 'computed',
        bHigh: 800,
        highSource: 'sub-notice_dwi.json',
        bLow: 0,
        lowSource: 'assumed 0',
        deltaB: 800,
      },
    });
    assert.ok(report.text.includes(OPENADS_LIMITATION_NOTICE), 'text report must include shared false-detection notice');
    assert.match(report.text, /b_high = 800 s\/mm² \(sub-notice_dwi\.json\), b_low = 0 s\/mm² \(assumed 0\), Δb = 800 s\/mm²/);
    assert.ok(!report.text.includes('[object Object]'), 'text report must never contain [object Object]');
    assert.ok(!report.text.includes('undefined'), 'text report must never contain undefined');
    assert.ok(!report.text.includes('NaN'), 'text report must never contain NaN');
  }
});
