// Optional raw-MRI preparation, histo2mri v0.2.0 `preprocess-mri` (histo2mri/mriprep.py): N4
// bias-field correction with an Otsu foreground mask, SynthSeg 2.0 labels, the brain mask (every
// label except the ventricles, CSF and choroid plexus, then a 6-connected 3D closing), masking,
// the crop around the mask plus 5 mm and, for anisotropic voxels only, isotropic resampling.
//
// DOM-free. The caller injects the runtimes: `runN4` (ANTs N4BiasFieldCorrection, e.g.
// @neurodesk/n4 with `mriPreprocessN4Arguments`), `runSynthseg` (@neurodesk/synthseg in default
// mode at 1 mm) and `wasm` (an HmmWasm instance of this package's module, which does everything
// else in Rust: exes/histo2mri/core/src/mriprep.rs). Nothing is downloaded here.
import { planInputMemory } from '@neurodesk/synthseg/input-memory';

/** The histo2mri release whose preprocess-mri this reproduces. */
export const MRIPREP_REFERENCE_VERSION = '0.2.0';
export const EXCLUDE_LABELS = Object.freeze([0, 4, 5, 14, 24, 31, 43, 44, 63]);
export const CROP_MARGIN_MM = 5.0;
export const ANISO_RATIO_THRESHOLD = 1.05;
/** mriprep.n4_correct: SimpleITK N4BiasFieldCorrectionImageFilter settings and defaults. */
export const N4_SETTINGS = Object.freeze({
  shrink: 4,
  iterations: Object.freeze([50, 50, 50, 50]),
  convergence: 1e-6,
  // SimpleITK defaults: 4 control points per axis (mesh 1, spline order 3) and the histogram
  // sharpening FWHM 0.15, Wiener noise 0.01 and 200 bins.
  meshResolution: Object.freeze([1, 1, 1]),
  splineOrder: 3,
  sharpening: Object.freeze([0.15, 0.01, 200]),
});
/** The SynthSeg 2.0 model histo2mri pins (histo2mri.synthseg MODEL_URL / MODEL_SHA256). */
export const SYNTHSEG_MODEL = Object.freeze({
  filename: 'synthseg-2.0.onnx',
  url: 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/356a4adbce52cf9052d61ef90b14ba263e7c25e9/synthseg/models/synthseg-2.0.onnx',
  bytes: 52983030,
  sha256: '94412cd4ece229cee1ec21ac05d9aa6f084ea7b600303d2e598707d86a9a9b13',
});
/** SynthSeg as preprocess-mri runs it: default mode (flip averaging), T1w, 1 mm. */
export const SYNTHSEG_OPTIONS = Object.freeze({ fast: false, ct: false, voxelSizeMm: 1 });
/**
 * The largest raw T1w (voxels) N4 runs on in wasm32 (4 GiB address space). Measured with this
 * argv on crops of the public NextBrain T1w, the module's heap grows to about 0.21 GB + 38.9
 * bytes per voxel: 0.82 GB at 250³, 1.88 GB at 350³ and 3.71 GB at 450³ (91.1 M voxels).
 * 96 M voxels keeps the peak near 3.95 GB, below the 4.29 GB ceiling.
 */
export const MAX_N4_NATIVE_VOXELS = 96_000_000;
/** WebGPU buffer ceiling SynthSeg's planner uses when the adapter allows more. */
export const MAX_GPU_BUFFER_BYTES = 2 ** 31 - 1;

/** Said when the browser cannot prepare the MRI: where it can be done instead. */
export const ELSEWHERE = 'Use Run on compute server or Export CLI.';
const HEADER_UNREADABLE = 'The MRI header could not be read.';

/**
 * N4BiasFieldCorrection argv equal to mriprep.n4_correct: `-x` takes the Otsu foreground mask
 * (the weight image @neurodesk/n4 writes), and no DWI rescaling follows. Pass it to
 * `createN4({ buildArguments })`.
 */
export function mriPreprocessN4Arguments({ input, weight, corrected, bias }) {
  if (!weight) throw new Error('MRI preprocessing runs N4 with its Otsu foreground mask.');
  const { shrink, iterations, convergence, meshResolution, splineOrder, sharpening } = N4_SETTINGS;
  return [
    '-d', '3',
    '-i', input,
    '-x', weight,
    '-o', `[${corrected},${bias}]`,
    '-s', String(shrink),
    '-b', `[${meshResolution.join('x')},${splineOrder}]`,
    '-c', `[${iterations.join('x')},${convergence.toExponential()}]`,
    '-t', `[${sharpening.join(',')}]`,
  ];
}

/**
 * Why the browser refuses a NIfTI header, or null: the qform and sform both set and placing the
 * volume more than a tenth of a voxel apart (the check the module repeats before N4). A browser has
 * no basis to choose between two placements of the head.
 * @param {Uint8Array|ArrayBuffer} headerBytes the first 348 bytes (or more) of the uncompressed file
 */
export function niftiXformProblem(headerBytes) {
  const bytes = headerBytes instanceof Uint8Array ? headerBytes : new Uint8Array(headerBytes);
  if (bytes.byteLength < 348) return HEADER_UNREADABLE;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = view.getInt32(0, true) === 348;
  const i16 = (at) => view.getInt16(at, little);
  const f32 = (at) => view.getFloat32(at, little);
  if (i16(252) <= 0 || i16(254) <= 0) return null;
  const size = [1, 2, 3].map((k) => i16(40 + 2 * k));
  const pixdim = [0, 1, 2, 3].map((k) => f32(76 + 4 * k));
  let [b, c, d] = [f32(256), f32(260), f32(264)];
  let a = 1 - (b * b + c * c + d * d);
  if (a < 1e-7) {
    const n = Math.hypot(b, c, d);
    [a, b, c, d] = [0, b / n, c / n, d / n];
  } else a = Math.sqrt(a);
  const qfac = pixdim[0] < 0 ? -1 : 1;
  const scale = [pixdim[1] > 0 ? pixdim[1] : 1, pixdim[2] > 0 ? pixdim[2] : 1, (pixdim[3] > 0 ? pixdim[3] : 1) * qfac];
  const r = [
    [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
    [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
    [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - c * c - b * b],
  ];
  const qoffset = [f32(268), f32(272), f32(276)];
  const srow = Array.from({ length: 12 }, (_, k) => f32(280 + 4 * k));
  let worst = 0;
  for (let corner = 0; corner < 8; corner++) {
    const idx = [0, 1, 2].map((axis) => (corner & (1 << axis) ? size[axis] - 1 : 0));
    for (let i = 0; i < 3; i++) {
      const q = r[i][0] * scale[0] * idx[0] + r[i][1] * scale[1] * idx[1] + r[i][2] * scale[2] * idx[2] + qoffset[i];
      const s = srow[4 * i] * idx[0] + srow[4 * i + 1] * idx[1] + srow[4 * i + 2] * idx[2] + srow[4 * i + 3];
      worst = Math.max(worst, Math.abs(q - s));
    }
  }
  const tolerance = 0.1 * Math.min(...pixdim.slice(1, 4).map(Math.abs));
  return worst <= tolerance ? null
    : `The NIfTI qform and sform place the volume differently (up to ${worst.toFixed(3)} mm apart); fix the header (e.g. make them equal) before preprocessing.`;
}

const product = (values) => values.reduce((total, value) => total * value, 1);
const mib = (bytes) => `${Math.round(bytes / 2 ** 20)} MiB`;

/**
 * Whether this browser can prepare the raw MRI: WebGPU for SynthSeg (no CPU fallback, no coarser
 * voxels, no other skull stripping), the 1 mm SynthSeg grid within the GPU's buffer limit, and the
 * raw volume within N4's wasm32 ceiling.
 * @param {object} options
 * @param {object} options.header parsed NIfTI header (dims, pixDims, affine), see parseNiftiHeader
 * @param {boolean} options.hasWebGpu a WebGPU adapter was found
 * @param {number} [options.maxBufferBytes] min(adapter maxBufferSize, maxStorageBufferBindingSize)
 * @param {number} [options.maxNativeVoxels]
 * @param {string|null} [options.xformProblem] qform/sform conflict found by the module, if any
 * @returns {{ ok: boolean, reason: string|null, detail: string|null, plan: object|null, voxels: number }}
 *   `reason` is one line for the interface, what is wrong and what to do about it, in at most 88
 *   characters: a visible hint has 90, and an info icon follows it. `detail` explains it (the
 *   measurements and limits) for that icon's tooltip and the log, or is null.
 */
export function assessBrowserMriPreprocess({ header, hasWebGpu, maxBufferBytes = MAX_GPU_BUFFER_BYTES,
  maxNativeVoxels = MAX_N4_NATIVE_VOXELS, xformProblem = null }) {
  const fail = (problem, { detail = null, next = ELSEWHERE, plan = null, voxels = 0 } = {}) => (
    { ok: false, reason: `${problem} ${next}`, detail, plan, voxels });
  if (!header?.dims || xformProblem === HEADER_UNREADABLE) return fail(HEADER_UNREADABLE);
  const dims = header.dims.slice(1, 4);
  if (header.dims[0] > 4 || (header.dims[0] === 4 && header.dims[4] > 1)) return fail('The MRI is not one 3D volume.');
  const voxels = product(dims);
  if (xformProblem) {
    return fail("The MRI's qform and sform disagree.", { detail: xformProblem, next: 'Keep the correct one in both and load it again.', voxels });
  }
  if (!hasWebGpu) {
    return fail('This browser has no WebGPU for preprocessing.', {
      detail: 'In the browser, SynthSeg 2.0 makes the brain mask on WebGPU only. There is no slower fallback.', voxels });
  }
  let plan;
  try {
    plan = planInputMemory(header, SYNTHSEG_OPTIONS.voxelSizeMm);
  } catch (error) {
    return fail("SynthSeg cannot use this MRI's voxel size.", { detail: error.message, voxels });
  }
  const limit = Math.min(MAX_GPU_BUFFER_BYTES, Number.isFinite(maxBufferBytes) ? maxBufferBytes : MAX_GPU_BUFFER_BYTES);
  if (plan.requiredBufferBytes > limit) {
    return fail('SynthSeg needs more GPU memory for this MRI.', {
      detail: `SynthSeg 2.0 at 1 mm needs a ${mib(plan.requiredBufferBytes)} GPU buffer (${plan.paddedShape.join(' × ')} grid); this GPU allows ${mib(limit)}.`, plan, voxels });
  }
  if (voxels > maxNativeVoxels) {
    return fail('This MRI has too many voxels for the browser.', {
      detail: `The MRI has ${(voxels / 1e6).toFixed(1)} M voxels (${dims.join(' × ')}); N4 in the browser handles at most ${(maxNativeVoxels / 1e6).toFixed(1)} M.`, plan, voxels });
  }
  return { ok: true, reason: null, detail: null, plan, voxels };
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('MRI preprocessing was cancelled.', 'AbortError');
}

/** gzip with the platform's CompressionStream (browsers and Node 22). */
export async function gzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Run one mriprep export of the module and take its blobs (copied out, then released). */
function callBlobs(wasm, fn, buffers, extra = []) {
  wasm.callWith(fn, buffers, (blocks) => [...blocks.flatMap((block) => [block.ptr, block.len]), ...extra]);
  const meta = wasm.outJson();
  const blobs = [];
  for (let index = 0; ; index++) {
    const len = wasm.x.hmm_blob_len(index);
    if (!len) break;
    blobs.push(wasm.u8(wasm.x.hmm_blob_ptr(index), len).slice());
  }
  wasm.x.hmm_blobs_clear();
  return { meta, blobs };
}

/** The raw T1w's header as the module reads it, or the module's error (e.g. qform/sform conflict). */
export function inspectRawMri(wasm, raw) {
  return callBlobs(wasm, 'hmm_mri_inspect', [raw]).meta;
}

/** The provenance sidecar preprocess_file writes, for a run in this package. */
export function mriPreprocessSidecar({ source, measurements, runtime = {}, cropMarginMm = CROP_MARGIN_MM }) {
  return {
    SkullStripped: true,
    Sources: [source],
    GeneratedBy: [{
      Name: 'histo2mri',
      Version: MRIPREP_REFERENCE_VERSION,
      Description: 'histo2mri preprocess-mri, reproduced in the browser (@neurodesk/histo2mri)',
      ...(runtime.app ? { Container: { Type: 'browser', Tag: runtime.app } } : {}),
    }],
    Parameters: {
      N4: {
        ShrinkFactor: N4_SETTINGS.shrink,
        MaximumNumberOfIterations: [...N4_SETTINGS.iterations],
        ConvergenceThreshold: N4_SETTINGS.convergence,
        Mask: 'Otsu',
        Implementation: runtime.n4 ?? 'ANTs N4BiasFieldCorrection (WebAssembly)',
      },
      SynthSeg: {
        Model: SYNTHSEG_MODEL.filename,
        ModelSHA256: SYNTHSEG_MODEL.sha256,
        Mode: 'default (flip averaging, topology postprocessing)',
        Runtime: runtime.synthseg ?? '@neurodesk/synthseg WebGPU',
      },
      ExcludedLabels: [...EXCLUDE_LABELS],
      Closing: '3D binary closing, 6-connected structuring element',
      CropMarginMM: cropMarginMm,
      AnisotropyRatioThreshold: ANISO_RATIO_THRESHOLD,
    },
    Measurements: measurements,
  };
}

const round1 = (value) => Math.round(value * 10) / 10;
const MEASUREMENT_KEYS = ['raw_size', 'raw_spacing_mm', 'crop_index_xyz', 'crop_size_xyz', 'resampled_isotropic', 'final_size', 'final_spacing_mm', 'brain_mask_cm3'];

/**
 * Prepare one raw T1w: N4 → SynthSeg → mask, crop and resample.
 * @param {object} options
 * @param {Uint8Array} options.raw the raw T1w (.nii or .nii.gz bytes)
 * @param {string} options.source the raw T1w's file name (recorded in the sidecar)
 * @param {import('./wasm.js').HmmWasm} options.wasm
 * @param {(inputs: { image: Uint8Array, mask: Uint8Array }) => Promise<{ bias: Uint8Array }>} options.runN4
 *   N4 on the shifted float32 T1w with the Otsu mask (both uncompressed NIfTI); returns the bias field
 * @param {(t1w: Uint8Array) => Promise<{ labels: Uint8Array|ArrayBuffer, provenance?: object }>} options.runSynthseg
 *   SynthSeg 2.0 (SYNTHSEG_OPTIONS) on the N4 T1w (uncompressed float32 NIfTI); returns its label NIfTI
 * @param {number} [options.cropMarginMm]
 * @param {(fraction: number, message: string) => void} [options.onProgress]
 * @param {(line: string) => void} [options.onLog]
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.runtime] names of the runtimes, recorded in the sidecar
 * @returns {Promise<{ t1w: Uint8Array, mask: Uint8Array, sidecar: object, measurements: object, details: object }>}
 *   `t1w` and `mask` are gzipped NIfTI
 */
export async function runMriPreprocess({ raw, source, wasm, runN4, runSynthseg, cropMarginMm = CROP_MARGIN_MM,
  onProgress = () => {}, onLog = () => {}, signal, runtime = {} }) {
  if (!(cropMarginMm >= 0)) throw new Error(`crop margin must be >= 0 mm, got ${cropMarginMm}`);
  const started = performance.now();
  throwIfAborted(signal);
  onProgress(0.01, 'Reading the raw MRI and its Otsu foreground…');
  let n4In = callBlobs(wasm, 'hmm_mri_n4_inputs', [raw]);
  const inputs = n4In.meta;
  onLog(`MRI preprocessing (histo2mri ${MRIPREP_REFERENCE_VERSION} preprocess-mri): ${source} ${inputs.raw_size.join('×')} voxels at ${inputs.raw_spacing_mm.map((v) => +v.toFixed(4)).join('×')} mm; `
    + `${inputs.shift ? `shifted by ${inputs.shift} to non-negative, ` : ''}Otsu threshold ${inputs.otsu_threshold.toPrecision(6)} (${inputs.otsu_foreground_voxels} foreground voxels)`);
  onProgress(0.04, 'N4 bias-field correction…');
  throwIfAborted(signal);
  const t0 = performance.now();
  let [image, otsu] = n4In.blobs;
  n4In = null;
  const { bias } = await runN4({ image, mask: otsu });
  otsu = null;
  throwIfAborted(signal);
  let corrected = callBlobs(wasm, 'hmm_mri_apply_bias', [image, bias]).blobs[0];
  image = null;
  const n4Sec = (performance.now() - t0) / 1000;
  onLog(`N4 bias-field correction: ${n4Sec.toFixed(1)} s`);
  onProgress(0.3, 'SynthSeg 2.0…');
  throwIfAborted(signal);
  const t1 = performance.now();
  const seg = await runSynthseg(corrected);
  const synthsegSec = (performance.now() - t1) / 1000;
  onLog(`SynthSeg 2.0: ${synthsegSec.toFixed(1)} s`);
  throwIfAborted(signal);
  onProgress(0.9, 'Brain mask, crop and resample…');
  const labels = seg.labels instanceof Uint8Array ? seg.labels : new Uint8Array(seg.labels);
  const done = callBlobs(wasm, 'hmm_mri_finish', [corrected, labels], [cropMarginMm]);
  corrected = null;
  const [t1Bytes, maskBytes] = done.blobs;
  onProgress(0.96, 'Compressing the prepared MRI…');
  const [t1w, mask] = [await gzipBytes(t1Bytes), await gzipBytes(maskBytes)];
  // preprocess_file's key order (the module's JSON object is sorted).
  const measurements = {
    ...Object.fromEntries(MEASUREMENT_KEYS.map((key) => [key, done.meta.measurements[key]])),
    n4_sec: round1(n4Sec),
    synthseg_sec: round1(synthsegSec),
    total_sec: round1((performance.now() - started) / 1000),
  };
  const sidecar = mriPreprocessSidecar({ source, measurements, runtime, cropMarginMm });
  return {
    t1w,
    mask,
    sidecar,
    measurements,
    details: { inputs, maskVoxels: done.meta.mask_voxels, geometry: done.meta.geometry, synthseg: seg.provenance ?? null },
  };
}
