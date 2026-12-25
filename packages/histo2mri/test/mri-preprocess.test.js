// Raw-MRI preparation (histo2mri v0.2.0 preprocess-mri): the N4 argv, the browser preflight and the
// orchestration over the module's mriprep exports, with stand-ins for N4 and SynthSeg. One test runs
// the real ANTs N4 module on a small phantom with the argv. Nothing is downloaded.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { HmmError, HmmWasm } from '../src/index.js';
import { compileHmmModuleNode } from '../src/node.js';
import {
  ANISO_RATIO_THRESHOLD, CROP_MARGIN_MM, ELSEWHERE, EXCLUDE_LABELS, MAX_N4_NATIVE_VOXELS, MRIPREP_REFERENCE_VERSION, SYNTHSEG_MODEL, SYNTHSEG_OPTIONS,
  assessBrowserMriPreprocess, gzipBytes, inspectRawMri, mriPreprocessN4Arguments, mriPreprocessSidecar, niftiXformProblem, runMriPreprocess,
} from '../src/mri-preprocess.js';

const WASM = fileURLToPath(new URL('../wasm/histo2mri.wasm', import.meta.url));
const noWasm = existsSync(WASM) ? false : 'module not built (pnpm build:wasm)';
let module;
async function instance() {
  module ??= await compileHmmModuleNode();
  return HmmWasm.instantiate(module);
}

/**
 * An uncompressed NIfTI-1 volume (x fastest) with qform = sform: `affine` is the RAS 3x4 of a
 * diagonal (axis-aligned) grid; `datatype` 16 (float32), 2 (uint8) or 8 (int32).
 */
function nifti(size, spacing, origin, values, { datatype = 16, sformShift = 0, negateX = true } = {}) {
  const width = { 2: 1, 8: 4, 16: 4 }[datatype];
  const bytes = new Uint8Array(352 + values.length * width);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, 348, true);
  [3, ...size, 1, 1, 1, 1].forEach((v, k) => view.setInt16(40 + 2 * k, v, true));
  view.setInt16(70, datatype, true);
  view.setInt16(72, width * 8, true);
  const qfac = 1;
  view.setFloat32(76, qfac, true);
  spacing.forEach((v, k) => view.setFloat32(80 + 4 * k, v, true));
  view.setFloat32(108, 352, true);
  view.setFloat32(112, 1, true);
  bytes[123] = 10;
  view.setInt16(252, 1, true);
  view.setInt16(254, 1, true);
  // RAS rotation diag(sx, 1, sz): with negateX, x runs to the left (an LPS-identity image), which
  // is quaternion (0, 0, 1) with qfac -1 ... kept simple: diag(-1, -1, 1) = 180 degrees about z.
  const signs = negateX ? [-1, -1, 1] : [1, 1, 1];
  if (negateX) view.setFloat32(264, 1, true); // quatern_d = 1: diag(-1, -1, 1)
  origin.forEach((v, k) => view.setFloat32(268 + 4 * k, v, true));
  for (let i = 0; i < 3; i++) {
    view.setFloat32(280 + 16 * i + 4 * i, signs[i] * spacing[i], true);
    view.setFloat32(280 + 16 * i + 12, origin[i] + (i === 0 ? sformShift : 0), true);
  }
  bytes.set([0x6e, 0x2b, 0x31, 0], 344);
  for (let v = 0; v < values.length; v++) {
    if (datatype === 16) view.setFloat32(352 + 4 * v, values[v], true);
    else if (datatype === 8) view.setInt32(352 + 4 * v, values[v], true);
    else bytes[352 + v] = values[v];
  }
  return bytes;
}

const header = (size, spacing, dims0 = 3, frames = 1) => ({
  dims: [dims0, ...size, frames, 1, 1, 1],
  pixDims: [1, ...spacing, 1, 0, 0, 0],
  affine: [[spacing[0], 0, 0, 0], [0, spacing[1], 0, 0], [0, 0, spacing[2], 0], [0, 0, 0, 1]],
});

test('the N4 argv is mriprep.n4_correct: Otsu mask as -x, shrink 4, 4 x 50 iterations at 1e-6, SimpleITK defaults', () => {
  const argv = mriPreprocessN4Arguments({ input: '/n4-0/in.nii', weight: '/n4-0/weight.nii', corrected: '/n4-0/corrected.nii', bias: '/n4-0/bias.nii' });
  assert.deepEqual(argv, [
    '-d', '3', '-i', '/n4-0/in.nii', '-x', '/n4-0/weight.nii', '-o', '[/n4-0/corrected.nii,/n4-0/bias.nii]',
    '-s', '4', '-b', '[1x1x1,3]', '-c', '[50x50x50x50,1e-6]', '-t', '[0.15,0.01,200]',
  ]);
  assert.ok(!argv.includes('-w'), 'no weight image: the mask restricts the fit as SimpleITK does');
  assert.throws(() => mriPreprocessN4Arguments({ input: 'a', corrected: 'b', bias: 'c' }), /Otsu foreground mask/);
});

test('the reference constants are histo2mri 0.2.0 mriprep', () => {
  assert.equal(MRIPREP_REFERENCE_VERSION, '0.2.0');
  assert.deepEqual(EXCLUDE_LABELS, [0, 4, 5, 14, 24, 31, 43, 44, 63]);
  assert.ok(!EXCLUDE_LABELS.includes(15), 'the fourth ventricle stays in the mask');
  assert.equal(CROP_MARGIN_MM, 5);
  assert.equal(ANISO_RATIO_THRESHOLD, 1.05);
  assert.deepEqual({ ...SYNTHSEG_OPTIONS }, { fast: false, ct: false, voxelSizeMm: 1 });
  assert.equal(SYNTHSEG_MODEL.bytes, 52983030);
  assert.equal(SYNTHSEG_MODEL.sha256, '94412cd4ece229cee1ec21ac05d9aa6f084ea7b600303d2e598707d86a9a9b13');
  assert.match(SYNTHSEG_MODEL.url, /^https:\/\/huggingface\.co\/datasets\/neurodeskorg\/webapps\/resolve\/[0-9a-f]{40}\/synthseg\/models\/synthseg-2\.0\.onnx$/);
});

test('the browser preflight passes a T1w that fits and names the way out when it cannot run', () => {
  const ok = assessBrowserMriPreprocess({ header: header([160, 192, 192], [1, 1, 1]), hasWebGpu: true, maxBufferBytes: 2 ** 31 - 1 });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(ok.plan.paddedShape, [160, 192, 192]);
  const noGpu = assessBrowserMriPreprocess({ header: header([160, 192, 192], [1, 1, 1]), hasWebGpu: false });
  assert.equal(noGpu.ok, false);
  assert.match(noGpu.reason, /WebGPU/);
  assert.ok(noGpu.reason.endsWith(ELSEWHERE));
  assert.match(ELSEWHERE, /Run on compute server/);
  assert.match(ELSEWHERE, /Export CLI/);
  // A whole 1 mm head (256³) needs a 4.5 GiB buffer at 1 mm: refused, with no neck crop and no
  // coarser grid offered (preprocess-mri runs SynthSeg on the whole volume at 1 mm).
  const head = assessBrowserMriPreprocess({ header: header([256, 256, 256], [1, 1, 1]), hasWebGpu: true });
  assert.equal(head.ok, false);
  assert.match(head.detail, /SynthSeg 2\.0 at 1 mm needs a \d+ MiB GPU buffer \(256 × 256 × 256 grid\); this GPU allows 2048 MiB\./);
  assert.doesNotMatch(`${head.reason} ${head.detail}`, /mm voxels to reduce|neck/);
  // A small GPU: the 1 mm grid does not fit its buffer limit.
  const small = assessBrowserMriPreprocess({ header: header([160, 192, 192], [1, 1, 1]), hasWebGpu: true, maxBufferBytes: 2 ** 30 });
  assert.equal(small.ok, false);
  assert.match(small.detail, /this GPU allows 1024 MiB/);
  // Past N4's wasm32 ceiling: 600³ at 0.3 mm is 180³ at 1 mm (fits SynthSeg) but 216 M voxels for N4.
  const big = assessBrowserMriPreprocess({ header: header([600, 600, 600], [0.3, 0.3, 0.3]), hasWebGpu: true });
  assert.equal(big.ok, false);
  assert.match(big.detail, /216\.0 M voxels \(600 × 600 × 600\); N4 in the browser handles at most 96\.0 M/);
  assert.ok(big.voxels > MAX_N4_NATIVE_VOXELS);
  // The public NextBrain T1w (450³ at 0.4 mm, 192³ padded at 1 mm) fits both.
  const nextbrain = assessBrowserMriPreprocess({ header: header([450, 450, 450], [0.4, 0.4, 0.4]), hasWebGpu: true });
  assert.equal(nextbrain.ok, true, nextbrain.reason);
  assert.deepEqual(nextbrain.plan.paddedShape, [192, 192, 192]);
  assert.equal(assessBrowserMriPreprocess({ header: header([64, 64, 64], [1, 1, 1], 4, 3), hasWebGpu: true }).ok, false);
  const xform = assessBrowserMriPreprocess({ header: header([64, 64, 64], [1, 1, 1]), hasWebGpu: true, xformProblem: 'The NIfTI qform and sform place the volume differently.' });
  assert.equal(xform.ok, false);
  assert.match(xform.reason, /qform and sform/);
  assert.equal(assessBrowserMriPreprocess({ header: null, hasWebGpu: true }).ok, false);
});

test('every refusal fits a visible hint with its info icon, says what to do, and keeps its numbers in the detail', () => {
  const t1w = header([160, 192, 192], [1, 1, 1]);
  const values = new Array(8 * 8 * 8).fill(1);
  const conflict = niftiXformProblem(nifti([8, 8, 8], [1, 1, 1], [10, 20, 30], values, { sformShift: 4321.123 }));
  const refusals = {
    'unreadable header': [{ header: null, hasWebGpu: true }, null],
    'truncated header': [{ header: t1w, hasWebGpu: true, xformProblem: niftiXformProblem(new Uint8Array(10)) }, null],
    '4D volume': [{ header: header([64, 64, 64], [1, 1, 1], 4, 3), hasWebGpu: true }, null],
    'qform and sform': [{ header: t1w, hasWebGpu: true, xformProblem: conflict }, /up to 4321\.123 mm apart\); keep the correct one in both/],
    'no WebGPU': [{ header: t1w, hasWebGpu: false }, /SynthSeg 2\.0/],
    'voxel size': [{ header: header([64, 64, 64], [40, 40, 40]), hasWebGpu: true }, /0\.05–20 mm/],
    'GPU buffer': [{ header: header([2048, 2048, 2048], [1, 1, 1]), hasWebGpu: true }, /this GPU allows 2048 MiB/],
    'N4 voxels': [{ header: header([1600, 1600, 1600], [0.1, 0.1, 0.1]), hasWebGpu: true }, /at most 96\.0 M/],
  };
  for (const [name, [options, detail]] of Object.entries(refusals)) {
    const refused = assessBrowserMriPreprocess(options);
    assert.equal(refused.ok, false, name);
    // 90 characters for a visible hint (docs/architecture/interface-standard.md), " i" for the icon.
    assert.ok(refused.reason.length + ' i'.length <= 90, `${name}: ${refused.reason.length} characters in "${refused.reason}"`);
    // Two placements of the head are fixed in the file; everything else can run on another route.
    if (name === 'qform and sform') assert.match(refused.reason, /Keep the correct one in both and load it again\.$/);
    else assert.ok(refused.reason.endsWith(ELSEWHERE), name);
    if (detail) assert.match(refused.detail, detail, name);
    else assert.equal(refused.detail, null, name);
  }
  assert.equal(assessBrowserMriPreprocess({ header: t1w, hasWebGpu: true }).detail, null);
});

test('the page refuses a header whose qform and sform disagree, as the module does', () => {
  const values = new Array(8 * 8 * 8).fill(1);
  assert.equal(niftiXformProblem(nifti([8, 8, 8], [1, 1, 1], [10, 20, 30], values)), null);
  assert.equal(niftiXformProblem(nifti([8, 8, 8], [1, 1, 1], [10, 20, 30], values, { sformShift: 0.05 })), null, 'within a tenth of a voxel');
  assert.match(niftiXformProblem(nifti([8, 8, 8], [1, 1, 1], [10, 20, 30], values, { sformShift: 4 })), /qform and sform place the volume differently \(up to 4\.000 mm apart\)/);
  const qOnly = nifti([8, 8, 8], [1, 1, 1], [10, 20, 30], values, { sformShift: 4 });
  new DataView(qOnly.buffer).setInt16(254, 0, true);
  assert.equal(niftiXformProblem(qOnly), null, 'one transform alone is used as it is');
  assert.match(niftiXformProblem(new Uint8Array(10)), /could not be read/);
});

test('the module refuses a T1w whose qform and sform disagree, and reads one where they agree', { skip: noWasm }, async () => {
  const wasm = await instance();
  const values = new Array(8 * 8 * 8).fill(1);
  const good = inspectRawMri(wasm, nifti([8, 8, 8], [1, 1, 1], [10, 20, 30], values));
  assert.equal(good.reference, '0.2.0');
  assert.deepEqual(good.header.size, [8, 8, 8]);
  assert.ok(good.header.xform_difference_mm < 1e-4);
  assert.throws(() => inspectRawMri(wasm, nifti([8, 8, 8], [1, 1, 1], [10, 20, 30], values, { sformShift: 4 })),
    (error) => error instanceof HmmError && /qform and sform place the volume differently/.test(error.message));
});

/** A 24 x 24 x 12 phantom at 1 x 1 x 2 mm: a bright block with a soft bias, on a dark background. */
function phantom() {
  const size = [24, 24, 12];
  const values = new Float32Array(24 * 24 * 12);
  for (let k = 0; k < 12; k++) for (let j = 0; j < 24; j++) for (let i = 0; i < 24; i++) {
    const inside = i >= 6 && i < 18 && j >= 6 && j < 18 && k >= 3 && k < 9;
    values[i + 24 * (j + 24 * k)] = inside ? 100 * (1 + 0.01 * i) : 5 + ((i + j + k) % 3);
  }
  return { size, spacing: [1, 1, 2], values };
}

/** SynthSeg stand-in: 1 mm labels over the T1w's box, cerebral white matter (2) on the block, a ventricle (4) inside. */
function fakeLabels() {
  const size = [24, 24, 24];
  const values = new Int32Array(24 ** 3);
  for (let k = 0; k < 24; k++) for (let j = 0; j < 24; j++) for (let i = 0; i < 24; i++) {
    const brain = i >= 6 && i < 18 && j >= 6 && j < 18 && k >= 6 && k < 18;
    values[i + 24 * (j + 24 * k)] = brain ? (i === 12 && j === 12 && k === 12 ? 4 : 2) : 0;
  }
  return { size, values };
}

test('runMriPreprocess shifts, masks, crops and resamples, and writes the reference sidecar', { skip: noWasm }, async () => {
  const wasm = await instance();
  const { size, spacing, values } = phantom();
  // One negative voxel: the raw T1w is shifted by +3 before Otsu and N4.
  const shifted = Float32Array.from(values);
  shifted[0] = -3;
  const raw = await gzipBytes(nifti(size, spacing, [0, 0, 0], shifted));
  const seen = {};
  const progress = [];
  const result = await runMriPreprocess({
    raw,
    source: 'sub-01_T1w.nii.gz',
    wasm,
    runN4: async ({ image, mask }) => {
      seen.image = image;
      seen.mask = mask;
      // A flat bias of 2: the corrected T1w is the (shifted) T1w halved.
      return { bias: nifti(size, spacing, [0, 0, 0], new Array(values.length).fill(2)) };
    },
    runSynthseg: async (t1w) => {
      seen.t1w = t1w;
      const labels = fakeLabels();
      return { labels: await gzipBytes(nifti(labels.size, [1, 1, 1], [0, 0, 0], labels.values, { datatype: 8 })), provenance: { model: 'synthseg_2.0' } };
    },
    onProgress: (fraction, message) => progress.push([fraction, message]),
    runtime: { app: 'histo2mri web test' },
  });
  // N4's inputs: float32 T1w shifted by 3, and a uint8 Otsu mask of the block.
  const image = new DataView(seen.image.buffer, seen.image.byteOffset);
  assert.equal(image.getInt16(70, true), 16);
  assert.equal(image.getFloat32(352, true), 0, 'the minimum (-3) became 0');
  assert.equal(image.getFloat32(352 + 4, true), values[1] + 3);
  const mask = seen.mask.subarray(352);
  assert.equal(new DataView(seen.mask.buffer, seen.mask.byteOffset).getInt16(70, true), 2);
  assert.equal(mask.reduce((a, b) => a + b, 0), 12 * 12 * 6, 'Otsu keeps the block');
  // The T1w SynthSeg sees is the corrected one: (value + 3) / 2.
  const corrected = new DataView(seen.t1w.buffer, seen.t1w.byteOffset);
  const at = 352 + 4 * (6 + 24 * (6 + 24 * 3));
  assert.equal(corrected.getFloat32(at, true), Math.fround(values[6 + 24 * (6 + 24 * 3)] + 3) / 2);
  // Labels on the 2 mm T1w grid: z slices 3..8 (6..17 mm), x and y 6..17; the ventricle voxel at
  // 12 mm falls on slice 6 and is closed back in. The FOV border is not touched.
  const m = result.measurements;
  assert.deepEqual(m.raw_size, [24, 24, 12]);
  assert.deepEqual(m.raw_spacing_mm, [1, 1, 2]);
  assert.equal(result.details.maskVoxels, 12 * 12 * 6);
  assert.equal(m.brain_mask_cm3, Math.round(12 * 12 * 6 * 2) / 1000);
  assert.deepEqual(m.crop_index_xyz, [1, 1, 0]);
  assert.deepEqual(m.crop_size_xyz, [22, 22, 12]);
  assert.equal(m.resampled_isotropic, true);
  assert.deepEqual(m.final_spacing_mm, [1, 1, 1]);
  assert.deepEqual(m.final_size, [22, 22, 24]);
  for (const key of ['n4_sec', 'synthseg_sec', 'total_sec']) assert.ok(Number.isFinite(m[key]), key);
  // Outputs: gzipped NIfTI on the final grid, float32 T1w (0 outside) and uint8 mask.
  const t1w = gunzipSync(result.t1w);
  const outMask = gunzipSync(result.mask);
  const t1View = new DataView(t1w.buffer, t1w.byteOffset);
  assert.equal(t1View.getInt16(70, true), 16);
  assert.deepEqual([1, 2, 3].map((k) => t1View.getInt16(40 + 2 * k, true)), [22, 22, 24]);
  assert.equal(t1View.getInt16(252, true), 1);
  assert.equal(t1View.getInt16(254, true), 1);
  assert.equal(new DataView(outMask.buffer, outMask.byteOffset).getInt16(70, true), 2);
  assert.equal(t1View.getFloat32(352, true), 0, 'background is 0');
  // Sidecar: the reference's keys.
  const sidecar = result.sidecar;
  assert.equal(sidecar.SkullStripped, true);
  assert.deepEqual(sidecar.Sources, ['sub-01_T1w.nii.gz']);
  assert.equal(sidecar.GeneratedBy[0].Name, 'histo2mri');
  assert.equal(sidecar.GeneratedBy[0].Version, '0.2.0');
  assert.deepEqual(sidecar.Parameters.N4.MaximumNumberOfIterations, [50, 50, 50, 50]);
  assert.equal(sidecar.Parameters.N4.Mask, 'Otsu');
  assert.equal(sidecar.Parameters.SynthSeg.ModelSHA256, SYNTHSEG_MODEL.sha256);
  assert.deepEqual(sidecar.Parameters.ExcludedLabels, [...EXCLUDE_LABELS]);
  assert.equal(sidecar.Parameters.CropMarginMM, 5);
  assert.equal(sidecar.Parameters.AnisotropyRatioThreshold, 1.05);
  assert.deepEqual(sidecar.Measurements, m);
  assert.deepEqual(Object.keys(m), ['raw_size', 'raw_spacing_mm', 'crop_index_xyz', 'crop_size_xyz', 'resampled_isotropic', 'final_size', 'final_spacing_mm', 'brain_mask_cm3', 'n4_sec', 'synthseg_sec', 'total_sec']);
  assert.ok(progress.length >= 4 && progress.every(([fraction], i) => i === 0 || fraction >= progress[i - 1][0]));
});

test('an empty brain mask fails with the reference message, and a cancelled run stops before N4', { skip: noWasm }, async () => {
  const wasm = await instance();
  const { size, spacing, values } = phantom();
  const raw = nifti(size, spacing, [0, 0, 0], values);
  const bias = nifti(size, spacing, [0, 0, 0], new Array(values.length).fill(1));
  const empty = nifti([24, 24, 24], [1, 1, 1], [0, 0, 0], new Int32Array(24 ** 3).fill(24), { datatype: 8 });
  await assert.rejects(runMriPreprocess({ raw, source: 'a.nii', wasm, runN4: async () => ({ bias }), runSynthseg: async () => ({ labels: empty }) }),
    /the brain mask is empty after SynthSeg and closing/);
  const controller = new AbortController();
  let n4Ran = false;
  const pending = runMriPreprocess({ raw, source: 'a.nii', wasm, signal: controller.signal,
    onProgress: (fraction, message) => { if (message.startsWith('N4')) controller.abort(new DOMException('cancelled', 'AbortError')); },
    runN4: async () => { n4Ran = true; return { bias }; }, runSynthseg: async () => ({ labels: empty }) });
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(n4Ran, false);
});

test('the sidecar names the browser runtimes it ran on', () => {
  const sidecar = mriPreprocessSidecar({ source: 'x_T1w.nii', measurements: {}, runtime: { app: 'histo2mri web 0.1', n4: 'ANTs N4 (WebAssembly)', synthseg: 'WebGPU' } });
  assert.equal(sidecar.Parameters.N4.Implementation, 'ANTs N4 (WebAssembly)');
  assert.equal(sidecar.Parameters.SynthSeg.Runtime, 'WebGPU');
  assert.equal(sidecar.GeneratedBy[0].Container.Tag, 'histo2mri web 0.1');
});

// The argv runs on the committed ANTs module: N4 accepts -x and -t, and the field it returns
// corrects a linear bias of the phantom's block.
const N4_WASM = fileURLToPath(new URL('../../n4/wasm/n4-bias.wasm', import.meta.url));
test('the argv runs on the real ANTs N4 module and returns a bias field on the T1w grid', { skip: noWasm || (!existsSync(N4_WASM) && 'N4 module missing') }, async () => {
  const { createN4 } = await import('@neurodesk/n4');
  const { default: createModule } = await import('@neurodesk/n4/module');
  const n4 = await createN4({ createModule, wasmBinary: await readFile(N4_WASM), buildArguments: mriPreprocessN4Arguments, threads: 1 });
  try {
    const wasm = await instance();
    const { size, spacing, values } = phantom();
    const raw = nifti(size, spacing, [0, 0, 0], values);
    let bias;
    const result = await runMriPreprocess({
      raw, source: 'phantom_T1w.nii', wasm,
      runN4: async ({ image, mask }) => (bias = await n4.correct({ image, weight: mask })),
      runSynthseg: async () => { const l = fakeLabels(); return { labels: nifti(l.size, [1, 1, 1], [0, 0, 0], l.values, { datatype: 8 }) }; },
    });
    const view = new DataView(bias.bias.buffer, bias.bias.byteOffset);
    assert.deepEqual([1, 2, 3].map((k) => view.getInt16(40 + 2 * k, true)), size);
    assert.equal(result.measurements.brain_mask_cm3, 1.728);
  } finally {
    n4.terminate();
  }
});
