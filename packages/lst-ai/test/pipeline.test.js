import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { readVolume } from '@neurodesk/synthsr';
import { planGpuGraph } from '@neurodesk/runtime-support/gpu-unet';
import { LST_ATLAS, LST_MODELS, modelsForMode } from '../src/assets.js';
import { affineToQuaternion, loadAndHarmonize, writeHarmonizedNifti } from '../src/nifti.js';
import {
  adaptShapeToCOrder,
  annotateLesions,
  connectedComponents3D,
  convertAsegToMsMask,
  preprocessIntensities,
  removeSmallObjects,
  unpadCOrderToNifti,
} from '../src/pipeline.js';
import { buildLstResults, computeAnnotatedStats, computeBinaryStats, computeLesionTable, outputNames } from '../src/results.js';
import { resolveAnnotation, resolveLesionThreshold, resolveMode, resolveThreads, resolveThreshold } from '../src/node.js';

test('model.manifest.json matches models/lst-ai.manifest.json and all three models plan on 192^3', async () => {
  const pkgManifest = await readFile(new URL('../model.manifest.json', import.meta.url), 'utf8');
  const rootManifest = await readFile(new URL('../../../models/lst-ai.manifest.json', import.meta.url), 'utf8');
  assert.equal(pkgManifest, rootManifest);
  assert.equal(LST_MODELS.length, 3);
  assert.equal(modelsForMode('fast').length, 1);
  assert.equal(modelsForMode('ensemble').length, 3);
  assert.ok(LST_ATLAS.t1.url.includes('54c14abbd35ca30834914f1eca83aa7f839a7025'));
  for (const model of LST_MODELS) {
    const plan = planGpuGraph([192, 192, 192], model.graph, { inputChannels: 2, outputChannels: 1, label: model.variant });
    assert.deepEqual(plan.outputShape, { dims: [192, 192, 192], channels: 1 });
  }
});

test('writeHarmonizedNifti writes matching qform and sform affines for both right- and left-handed grids', () => {
  for (const affine of [
    [[1, 0, 0, -90], [0, 1, 0, -126], [0, 0, 1, -72], [0, 0, 0, 1]],
    [[-1, 0, 0, 90], [0, 1, 0, -126], [0, 0, 1, -72], [0, 0, 0, 1]],
  ]) {
    const data = Float32Array.from({ length: 8 }, (_, i) => i + 1);
    const buf = writeHarmonizedNifti({ data, dims: [2, 2, 2], affine }, 'test');
    const view = new DataView(buf);
    assert.equal(view.getInt16(252, true), 1);
    assert.equal(view.getInt16(254, true), 1);
    const { qfac, pixdim } = affineToQuaternion(affine);
    assert.equal(qfac, affine[0][0] > 0 ? 1 : -1);
    assert.deepEqual(pixdim, [1, 1, 1]);
    const back = readVolume(buf);
    assert.deepEqual(back.dims, [2, 2, 2]);
    assert.deepEqual(Array.from(back.data), Array.from(data));
    const harmonized = loadAndHarmonize(buf);
    assert.equal(harmonized.bytes.byteLength, buf.byteLength);
  }
});

test('adaptShapeToCOrder and unpadCOrderToNifti round-trip exact coordinates', () => {
  const dims = [6, 7, 6];
  const target = [4, 4, 4];
  const nifti = new Float32Array(6 * 7 * 6);
  // Put a known marker at voxel (2, 3, 4)
  nifti[2 + 6 * (3 + 7 * 4)] = 42;
  const { data: cropped } = adaptShapeToCOrder(nifti, dims, null, target);
  // Offsets: x=(6-4)=2 -> l=1; y=(7-4)=3 -> l=2; z=(6-4)=2 -> l=1
  // So (2,3,4) lands at cropped (1,1,3)
  assert.equal(cropped[(1 * 4 + 1) * 4 + 3], 42);
  const restored = unpadCOrderToNifti(cropped, target, dims, Float32Array);
  assert.equal(restored[2 + 6 * (3 + 7 * 4)], 42);
  assert.equal(restored[0], 0);
});

test('preprocessIntensities clips brain voxels to [0.5, 99.5] percentiles and scales to [0, 1]', () => {
  const arr = new Float32Array(102);
  // 2 zeros (background) + 100 values: outlier -500, 1..98, outlier +500
  arr[0] = 0;
  arr[1] = 0;
  arr[2] = -500;
  for (let i = 1; i <= 98; i++) arr[i + 2] = i;
  arr[101] = 500;
  const norm = preprocessIntensities(arr, [1, 99]);
  assert.equal(norm[0], 0);
  assert.equal(norm[1], 0);
  assert.ok(Math.abs(norm[2] - 0) < 1e-6);
  assert.ok(Math.abs(norm[101] - 1) < 1e-6);
  assert.ok(norm[50] > 0.4 && norm[50] < 0.6);
});

test('removeSmallObjects removes 18-connected lesions below mm^3 threshold', () => {
  const dims = [6, 6, 6];
  const mask = new Uint8Array(216);
  // Small lesion: 2 voxels at (1,1,1) and (2,1,1)
  mask[1 + 6 * (1 + 6 * 1)] = 1;
  mask[2 + 6 * (1 + 6 * 1)] = 1;
  // Large lesion: 5 voxels at (4,4,1..5)
  for (let z = 1; z <= 5; z++) mask[4 + 6 * (4 + 6 * z)] = 1;
  const filtered = removeSmallObjects(mask, dims, [1, 1, 1], 3);
  assert.equal(filtered[1 + 6 * (1 + 6 * 1)], 0);
  assert.equal(filtered[4 + 6 * (4 + 6 * 3)], 1);
  assert.equal(connectedComponents3D(filtered, dims, 2).components.length, 1);
});

test('annotateLesions enforces McDonald hierarchy PV > IT > JC > SC and maps SynthSeg aseg labels', () => {
  const dims = [9, 9, 9];
  const idx = (x, y, z) => x + 9 * (y + 9 * z);
  const aseg = new Float32Array(729);
  aseg.fill(2); // Cerebral WM -> class 3
  aseg[idx(1, 1, 1)] = 4;  // Lateral ventricle -> class 4 (PV)
  aseg[idx(4, 1, 1)] = 16; // Brainstem -> class 5 (IT)
  aseg[idx(7, 1, 1)] = 3;  // Cortex -> class 2 (JC)
  aseg[idx(4, 7, 7)] = 44; // SynthSeg Right-Inf-Lat-Vent -> class 4 (PV)
  const msMask = convertAsegToMsMask(aseg);
  assert.equal(msMask[idx(1, 1, 1)], 4);
  assert.equal(msMask[idx(4, 7, 7)], 4);
  assert.equal(msMask[idx(4, 1, 1)], 5);
  assert.equal(msMask[idx(7, 1, 1)], 2);

  const lesions = new Uint8Array(729);
  lesions[idx(2, 1, 1)] = 1; // Adjacent to PV (4) -> 1 (Periventricular)
  lesions[idx(4, 2, 1)] = 1; // Adjacent to IT (5) -> 4 (Infratentorial)
  lesions[idx(7, 2, 1)] = 1; // Adjacent to JC (2) -> 2 (Juxtacortical)
  lesions[idx(4, 4, 4)] = 1; // Deep WM only -> 3 (Subcortical)
  // Lesion touching both PV and JC should get PV (1)
  lesions[idx(2, 1, 1)] = 1;

  const annotated = annotateLesions(lesions, msMask, dims);
  assert.equal(annotated[idx(2, 1, 1)], 1);
  assert.equal(annotated[idx(4, 2, 1)], 4);
  assert.equal(annotated[idx(7, 2, 1)], 2);
  assert.equal(annotated[idx(4, 4, 4)], 3);

  const binStats = computeBinaryStats(lesions, dims, [1, 1, 1]);
  assert.equal(binStats.numLesions, 4);
  assert.equal(binStats.numVox, 4);
  const annStats = computeAnnotatedStats(annotated, dims, [1, 1, 1]);
  assert.equal(annStats.rows.length, 4);
  assert.ok(annStats.rows.every((r) => r.numLesions === 1 && r.numVox === 1));
  const table = computeLesionTable(lesions, annotated, dims, [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]);
  assert.equal(table.rows.length, 4);
  assert.match(table.tsv, /Periventricular/);
  assert.match(table.tsv, /Infratentorial/);

  const built = buildLstResults({
    flairVolume: { dims, affine: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] },
    mask: lesions,
    annotatedMask: annotated,
    probability: Float32Array.from(lesions),
  });
  assert.equal(built.summary.count, 4);
  assert.ok(built.annotated instanceof ArrayBuffer);
  assert.equal(outputNames('sub-01_FLAIR.nii.gz').mask, 'sub-01_FLAIR_space-flair_seg-lst.nii');
});

test('CLI resolvers validate option bounds', () => {
  assert.equal(resolveMode('fast'), 'fast');
  assert.equal(resolveMode('ensemble'), 'ensemble');
  assert.throws(() => resolveMode('bogus'));
  assert.equal(resolveAnnotation('atlas'), 'atlas');
  assert.equal(resolveAnnotation('synthseg'), 'synthseg');
  assert.equal(resolveAnnotation('none'), 'none');
  assert.throws(() => resolveAnnotation('other'));
  assert.equal(resolveThreshold('0.5'), 0.5);
  assert.throws(() => resolveThreshold('1.2'));
  assert.equal(resolveLesionThreshold('10'), 10);
  assert.throws(() => resolveLesionThreshold('-1'));
  assert.equal(resolveThreads('4'), 4);
  assert.throws(() => resolveThreads('0'));
});
