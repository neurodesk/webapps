// The Deface pipeline without a viewer. The web app and the deface command line inject their own
// niimath and MindGrab runtimes and run the same argv, so both write the same files.
//
// niimath: `run(args, { inputs, output })` runs one niimath argv over named files and resolves to
// the named output. mindgrab: `{ version, segment }` with @brainchop/core's `segment`.

import { createFaceMask } from './face-mask.js';

/** The web app's methods (apps/deface/automation.json), in its menu order. */
export const METHODS = Object.freeze({
  allineate: { engine: 'allineate', robustfov: false, hellinger: false },
  allineate_robustfov: { engine: 'allineate', robustfov: true, hellinger: false },
  allineate_hel: { engine: 'allineate', robustfov: false, hellinger: true },
  allineate_hel_robustfov: { engine: 'allineate', robustfov: true, hellinger: true },
  mindgrab: { engine: 'mindgrab', robustfov: false, borderMm: 0 },
  mindgrab_robust: { engine: 'mindgrab', robustfov: true, borderMm: 0 },
  mindgrab8: { engine: 'mindgrab', robustfov: false, borderMm: 8 },
  mindgrab_robust8: { engine: 'mindgrab', robustfov: true, borderMm: 8 },
});

export const DEFAULT_METHOD = 'allineate';

export const OUTPUT_NAMES = Object.freeze({ image: 'defaced.nii', mask: 'brain-mask.nii' });

// The MNI template that -deface registers to the subject (model.manifest.json).
export const TEMPLATE_NAME = 'tpl-MNI152NLin2009cAsym_res-01_T1w.nii.gz';

const FACE_MASK_NAME = 'face-mask.nii';

export function resolveMethod(name = DEFAULT_METHOD) {
  if (!Object.hasOwn(METHODS, name)) {
    const names = Object.keys(METHODS);
    throw new Error(`Method must be ${names.slice(0, -1).join(', ')} or ${names.at(-1)}, not "${name}".`);
  }
  return METHODS[name];
}

const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

// niimath picks gzip from the name, so the staged name follows the bytes, not the user's file name.
const inputName = (bytes) => (isGzip(bytes) ? 'input.nii.gz' : 'input.nii');

// Every niimath call writes uncompressed NIfTI in the input's datatype.
const command = (input, operations, output) => [input, '-gz', '0', ...operations, output, '-odt', 'input'];

const NIFTI_READERS = {
  2: (view, off) => view.getUint8(off),
  4: (view, off, le) => view.getInt16(off, le),
  8: (view, off, le) => view.getInt32(off, le),
  16: (view, off, le) => view.getFloat32(off, le),
  64: (view, off, le) => view.getFloat64(off, le),
  256: (view, off) => view.getInt8(off),
  512: (view, off, le) => view.getUint16(off, le),
  768: (view, off, le) => view.getUint32(off, le),
};

async function maybeGunzip(bytes) {
  if (!isGzip(bytes)) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function parseNifti1(bytes) {
  if (!bytes || bytes.byteLength < 352) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let le;
  if (view.getInt32(0, true) === 348) le = true;
  else if (view.getInt32(0, false) === 348) le = false;
  else return null;
  const dims = [view.getInt16(42, le), view.getInt16(44, le), view.getInt16(46, le)];
  if (dims.some((d) => d <= 0)) return null;
  const datatype = view.getInt16(70, le);
  const read = NIFTI_READERS[datatype];
  const bitpix = view.getInt16(72, le);
  const step = bitpix / 8;
  const voxOffset = Math.max(352, Math.round(view.getFloat32(108, le) || 352));
  const rawSlope = view.getFloat32(112, le);
  const rawInter = view.getFloat32(116, le);
  const slope = Number.isFinite(rawSlope) && rawSlope !== 0 ? rawSlope : 1;
  const inter = Number.isFinite(rawInter) ? rawInter : 0;
  const pixdim = [view.getFloat32(80, le), view.getFloat32(84, le), view.getFloat32(88, le)].map((v) => Math.abs(v) || 1);
  const qformCode = view.getInt16(252, le);
  const sformCode = view.getInt16(254, le);
  const srowX = [view.getFloat32(280, le), view.getFloat32(284, le), view.getFloat32(288, le)];
  const srowY = [view.getFloat32(296, le), view.getFloat32(300, le), view.getFloat32(304, le)];
  const srowZ = [view.getFloat32(312, le), view.getFloat32(316, le), view.getFloat32(320, le)];
  let maxShearDeg = 0;
  let maxObliquityDeg = 0;
  if (sformCode > 0) {
    const cols = [0, 1, 2].map((c) => {
      const v = [srowX[c], srowY[c], srowZ[c]];
      const len = Math.hypot(v[0], v[1], v[2]);
      return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : null;
    });
    if (cols.every(Boolean)) {
      for (const col of cols) {
        const maxComp = Math.min(1, Math.max(Math.abs(col[0]), Math.abs(col[1]), Math.abs(col[2])));
        const deg = (Math.acos(maxComp) * 180) / Math.PI;
        if (deg > maxObliquityDeg) maxObliquityDeg = deg;
      }
      for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
        const dot = Math.abs(cols[a][0] * cols[b][0] + cols[a][1] * cols[b][1] + cols[a][2] * cols[b][2]);
        const deg = (Math.asin(Math.min(1, dot)) * 180) / Math.PI;
        if (deg > maxShearDeg) maxShearDeg = deg;
      }
    }
  }
  const count = dims[0] * dims[1] * dims[2];
  const canReadVoxels = Boolean(read && step > 0 && voxOffset + count * step <= bytes.byteLength);
  return { view, le, dims, pixdim, qformCode, sformCode, maxShearDeg, maxObliquityDeg, read, step, voxOffset, slope, inter, count, canReadVoxels };
}

/**
 * Check orientation metadata and removed-tissue plausibility after defacing.
 * Returns human-readable warnings when registration or orientation looks implausible,
 * and an empty list for ordinary head scans.
 */
export async function inspectDefaceResult(inputBytes, outputBytes, methodName = DEFAULT_METHOD) {
  const warnings = [];
  let rawIn;
  let rawOut;
  try {
    rawIn = await maybeGunzip(inputBytes);
    rawOut = await maybeGunzip(outputBytes);
  } catch {
    return { warnings };
  }
  const src = parseNifti1(rawIn);
  const dst = parseNifti1(rawOut);
  if (!src) return { warnings };

  if (src.qformCode === 0 && src.sformCode === 0) {
    warnings.push('Input header has no anatomical orientation (qform and sform are 0); verify that only facial features were removed and brain tissue is intact.');
  }
  if (src.maxShearDeg > 5) {
    warnings.push(`Input has ${src.maxShearDeg.toFixed(1)}° gantry tilt / sheared axes; affine defacing can miss facial features — verify the output.`);
  }

  const method = METHODS[methodName];
  if (!dst || !src.canReadVoxels || !dst.canReadVoxels || method?.engine !== 'allineate') {
    return { warnings };
  }

  if (src.count !== dst.count) {
    return { warnings };
  }

  const n = src.count;
  const stride = Math.max(1, Math.floor(n / 65536));
  const samples = [];
  let minVal = Infinity;
  for (let i = 0; i < n; i += stride) {
    const v = src.read(src.view, src.voxOffset + i * src.step, src.le) * src.slope + src.inter;
    if (!Number.isFinite(v)) continue;
    if (v < minVal) minVal = v;
    samples.push(v);
  }
  if (!samples.length) return { warnings };
  samples.sort((a, b) => a - b);
  const p98 = samples[Math.min(samples.length - 1, Math.floor(0.98 * (samples.length - 1)))];
  const bgCutoff = minVal + 0.05 * (p98 - minVal);

  let changed = 0;
  let foreground = 0;
  let removedForeground = 0;
  for (let i = 0; i < n; i++) {
    const inVal = src.read(src.view, src.voxOffset + i * src.step, src.le) * src.slope + src.inter;
    const outVal = dst.read(dst.view, dst.voxOffset + i * dst.step, dst.le) * dst.slope + dst.inter;
    const diff = Number.isFinite(inVal) && Number.isFinite(outVal) && Math.abs(outVal - inVal) > 1e-6;
    if (diff) changed++;
    if (Number.isFinite(inVal) && inVal > bgCutoff) {
      foreground++;
      if (diff) removedForeground++;
    }
  }

  const removedTotalPct = (changed / n) * 100;
  const removedFgPct = foreground > 0 ? (removedForeground / foreground) * 100 : 0;
  const voxelMm3 = src.pixdim[0] * src.pixdim[1] * src.pixdim[2];
  const foregroundLiters = (foreground * voxelMm3) / 1e6;

  // Thresholds derived from MNI152 head geometry (createFaceMask removes ~10-40% of head tissue
  // on normal head scans; tilted/failed fits remove <2.5% of total volume or <8% of tissue, while
  // non-head or misregistered scans erase >55% of foreground tissue or exceed human head volume;
  // full human heads have ~2.5-6 L of foreground tissue, so an oblique scan >12° with <2 L
  // foreground tissue indicates a tilted partial/hollow skull scan where affine defacing can miss orbits).
  if (removedTotalPct < 2.5 || removedFgPct < 8) {
    warnings.push(`Only ${removedTotalPct.toFixed(1)}% of voxels (${removedFgPct.toFixed(1)}% of tissue) were removed; registration may have failed and facial features may remain.`);
  } else if (removedFgPct > 55) {
    warnings.push(`${removedFgPct.toFixed(1)}% of foreground tissue (${removedTotalPct.toFixed(1)}% of voxels) was removed; registration may have failed or this scan may not be a head.`);
  } else if (foregroundLiters > 10) {
    warnings.push(`Foreground tissue volume (${foregroundLiters.toFixed(1)} L) is larger than a human head; verify the defaced output.`);
  } else if (src.maxObliquityDeg > 12 && foregroundLiters > 0.1 && foregroundLiters < 2) {
    warnings.push(`Input is oblique (${src.maxObliquityDeg.toFixed(1)}° from plumb) with small foreground volume (${foregroundLiters.toFixed(1)} L); affine defacing may miss facial features — verify the output.`);
  }

  return {
    warnings,
    metrics: {
      removedTotalPct: Number(removedTotalPct.toFixed(2)),
      removedForegroundPct: Number(removedFgPct.toFixed(2)),
      foregroundLiters: Number(foregroundLiters.toFixed(2)),
      maxShearDeg: Number(src.maxShearDeg.toFixed(1)),
      maxObliquityDeg: Number(src.maxObliquityDeg.toFixed(1)),
    },
  };
}

/**
 * Deface one NIfTI image (gzipped or not) with a method from METHODS.
 * `template` holds the bytes of TEMPLATE_NAME, needed by the allineate methods.
 * Returns the defaced image, the brain mask for the MindGrab methods, and provenance.
 *
 * @param {object} options
 * @param {Uint8Array} options.input
 * @param {string} [options.method]
 * @param {Uint8Array} [options.template]
 * @param {{ run(args: string[], files: { inputs: Record<string, Uint8Array>, output: string }): Promise<Uint8Array> }} options.niimath
 * @param {{ version: string, segment(input: Uint8Array, options: object): Promise<{ mask?: ArrayBuffer, backend: string, elapsedMs: number }> }} [options.mindgrab]
 * @param {object} [options.mindgrabOptions]
 * @param {(message: string) => void} [options.onProgress]
 * @returns {Promise<{ image: { name: string, bytes: Uint8Array }, mask?: { name: string, bytes: Uint8Array }, warnings: string[], provenance: object }>}
 */
export async function deface({ input, method: methodName = DEFAULT_METHOD, template, niimath, mindgrab, mindgrabOptions = {}, onProgress = () => {} }) {
  const method = resolveMethod(methodName);
  const source = { name: inputName(input), bytes: input };
  const niimathRun = async (name, operations, inputs) => ({
    name,
    bytes: await niimath.run(command(inputs[0].name, operations, name), {
      inputs: Object.fromEntries(inputs.map((file) => [file.name, file.bytes])),
      output: name,
    }),
  });

  if (method.engine === 'allineate') {
    if (!template) throw new Error('The allineate methods need the MNI template.');
    onProgress(`Defacing with allineate (${method.hellinger ? 'Hellinger' : 'fast'}${method.robustfov ? ', robustfov' : ''})…`);
    // Registers the MNI template to the subject and zeroes the voxels under its face mask.
    // -cost hel selects the exhaustive Hellinger engine; without -cost niimath uses its fast engine.
    const operations = [
      ...(method.robustfov ? ['-robustfov'] : []),
      '-deface', TEMPLATE_NAME, FACE_MASK_NAME,
      ...(method.hellinger ? ['-cost', 'hel'] : []),
    ];
    const image = await niimathRun(OUTPUT_NAMES.image, operations, [
      source,
      { name: TEMPLATE_NAME, bytes: template },
      { name: FACE_MASK_NAME, bytes: createFaceMask() },
    ]);
    const check = await inspectDefaceResult(input, image.bytes, methodName);
    return {
      image,
      warnings: check.warnings,
      provenance: {
        method: methodName,
        engine: 'niimath -deface',
        operations,
        ...(check.warnings.length ? { warnings: check.warnings } : {}),
      },
    };
  }

  // robustfov crops the neck first, and the whole pipeline then runs on that crop.
  const native = method.robustfov ? await niimathRun('robustfov.nii', ['-robustfov'], [source]) : source;
  onProgress('Extracting the brain with MindGrab…');
  const result = await mindgrab.segment(native.bytes, { ...mindgrabOptions, model: 'mindgrab', mask: true, gzipOutput: false });
  if (!result.mask) throw new Error('MindGrab did not return a brain mask.');
  let mask = { name: 'mindgrab-mask.nii', bytes: new Uint8Array(result.mask) };
  if (method.borderMm > 0) {
    // Keep a shell of tissue around the brain: binarize, dilate borderMm mm, erode 0 mm.
    mask = await niimathRun(OUTPUT_NAMES.mask, ['-close', '1', String(method.borderMm), '0'], [mask]);
  }
  mask = { name: OUTPUT_NAMES.mask, bytes: mask.bytes };
  onProgress('Removing everything outside the brain…');
  const image = await niimathRun(OUTPUT_NAMES.image, ['-mul', mask.name], [native, mask]);
  const check = await inspectDefaceResult(input, image.bytes, methodName);
  return {
    image,
    mask,
    warnings: check.warnings,
    provenance: {
      method: methodName,
      engine: 'MindGrab and niimath',
      robustfov: method.robustfov,
      borderMm: method.borderMm,
      mindgrab: { version: mindgrab.version, model: 'mindgrab', backend: result.backend, elapsedMs: result.elapsedMs },
      ...(check.warnings.length ? { warnings: check.warnings } : {}),
    },
  };
}
