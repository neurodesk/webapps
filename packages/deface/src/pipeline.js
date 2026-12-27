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
export const inputName = (bytes) => (isGzip(bytes) ? 'input.nii.gz' : 'input.nii');

// Every niimath call writes uncompressed NIfTI in the input's datatype.
const command = (input, operations, output) => [input, '-gz', '0', ...operations, output, '-odt', 'input'];

const NIFTI_READERS = {
  2: [1, (view, off) => view.getUint8(off)],
  4: [2, (view, off, le) => view.getInt16(off, le)],
  8: [4, (view, off, le) => view.getInt32(off, le)],
  16: [4, (view, off, le) => view.getFloat32(off, le)],
  64: [8, (view, off, le) => view.getFloat64(off, le)],
  256: [1, (view, off) => view.getInt8(off)],
  512: [2, (view, off, le) => view.getUint16(off, le)],
  768: [4, (view, off, le) => view.getUint32(off, le)],
};

const INTEGER_DATATYPES = new Set([2, 4, 8, 256, 512, 768]);

function otsuThreshold(samples, minVal, maxVal) {
  const span = maxVal - minVal;
  if (!(span > 0) || samples.length === 0) return minVal;
  const bins = 256;
  const hist = new Uint32Array(bins);
  let total = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    if (v < minVal || v > maxVal) continue;
    const b = Math.min(bins - 1, Math.floor(((v - minVal) / span) * bins));
    hist[b]++;
    total++;
  }
  if (total === 0) return minVal;
  let sumAll = 0;
  for (let b = 0; b < bins; b++) sumAll += b * hist[b];
  let wBg = 0;
  let sumBg = 0;
  let bestVar = -1;
  let bestBin = 0;
  for (let b = 0; b < bins - 1; b++) {
    wBg += hist[b];
    if (wBg === 0) continue;
    const wFg = total - wBg;
    if (wFg === 0) break;
    sumBg += b * hist[b];
    const mBg = sumBg / wBg;
    const mFg = (sumAll - sumBg) / wFg;
    const diff = mBg - mFg;
    const between = wBg * wFg * diff * diff;
    if (between > bestVar) {
      bestVar = between;
      bestBin = b;
    }
  }
  return minVal + ((bestBin + 0.5) / bins) * span;
}

function gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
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
  const [step, read] = NIFTI_READERS[datatype] ?? [];
  const bitpix = view.getInt16(72, le);
  const voxOffset = Math.max(352, Math.round(view.getFloat32(108, le)));
  const rawSlope = view.getFloat32(112, le);
  const rawInter = view.getFloat32(116, le);
  const slope = Number.isFinite(rawSlope) && rawSlope !== 0 ? rawSlope : 1;
  const inter = Number.isFinite(rawInter) ? rawInter : 0;
  const pixdim = [view.getFloat32(80, le), view.getFloat32(84, le), view.getFloat32(88, le)].map((v) => Math.abs(v) || 1);
  const qformCode = view.getInt16(252, le);
  const sformCode = view.getInt16(254, le);
  // NIfTI xyzt_units uses metres, millimetres or micrometres. As in
  // sameNiftiGrid, interpret unspecified spatial units as millimetres.
  const mm = [1, 1000, 1, 0.001][view.getUint8(123) & 7];
  const sform = [280, 296, 312].map((offset) =>
    [0, 4, 8, 12].map((col) => view.getFloat32(offset + col, le)));
  let maxObliquityDeg = 0;
  if (sformCode > 0) {
    const cols = [0, 1, 2].map((c) => {
      const v = sform.map((row) => row[c]);
      const len = Math.hypot(v[0], v[1], v[2]);
      return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : null;
    });
    if (cols.every(Boolean)) {
      for (const col of cols) {
        const maxComp = Math.min(1, Math.max(Math.abs(col[0]), Math.abs(col[1]), Math.abs(col[2])));
        const deg = (Math.acos(maxComp) * 180) / Math.PI;
        if (deg > maxObliquityDeg) maxObliquityDeg = deg;
      }
    }
  }
  const count = dims[0] * dims[1] * dims[2];
  const end = voxOffset + count * step;
  const volumeBytes = read && bitpix === step * 8 && Number.isSafeInteger(end) ? end : null;
  const canReadVoxels = volumeBytes !== null && volumeBytes <= bytes.byteLength;
  return { view, le, dims, pixdim, datatype, qformCode, sformCode, sform, mm, maxObliquityDeg, read, step, voxOffset, slope, inter, count, volumeBytes, canReadVoxels };
}

async function readFirstVolume(bytes) {
  if (!bytes || !isGzip(bytes)) return parseNifti1(bytes);
  try {
    return await inflateFirstVolume(bytes, 'gzip');
  } catch {
    // Some decoders discard the final output on a missing gzip trailer. Retry
    // the DEFLATE payload after the fixed header and optional RFC 1952 fields.
    const flags = bytes[3];
    if (bytes.length < 10 || bytes[2] !== 8 || (flags & 0xe0)) return null;
    let start = 10;
    if (flags & 4) {
      if (bytes.length < 12) return null;
      start += 2 + bytes[start] + 256 * bytes[start + 1];
    }
    for (const flag of [8, 16]) {
      if (!(flags & flag)) continue;
      const end = bytes.indexOf(0, start);
      if (end < 0) return null;
      start = end + 1;
    }
    if (flags & 2) start += 2;
    if (start >= bytes.length) return null;
    return inflateFirstVolume(bytes.subarray(start), 'deflate-raw');
  }
}

// Feed the gzip trailer separately so a bad CRC cannot discard the last
// voxel chunk in the same decompressor write.
async function inflateFirstVolume(bytes, format) {
  let offset = 0;
  const trailer = format === 'gzip' ? bytes.length - 8 : bytes.length;
  const compressed = new ReadableStream({
    pull(controller) {
      // Small writes bound how far the decoder can inflate past the volume in one go.
      const end = Math.min(offset + 4096, offset < trailer ? trailer : bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
      if (offset === bytes.length) controller.close();
    },
  });
  const reader = compressed.pipeThrough(new DecompressionStream(format)).getReader();
  const prefix = new Uint8Array(352);
  const chunks = [];
  let header;
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return header;
      if (!header) {
        prefix.set(value.subarray(0, prefix.length - size), size);
        if (size + value.length >= prefix.length) {
          header = parseNifti1(prefix);
          if (!header?.volumeBytes) return header;
        }
      }
      const chunk = header ? value.subarray(0, header.volumeBytes - size) : value;
      chunks.push(chunk);
      size += chunk.length;
      if (size === header?.volumeBytes) {
        // Allocate only for bytes actually received, never for an untrusted header alone.
        const volume = new Uint8Array(size);
        let start = 0;
        for (const part of chunks) {
          volume.set(part, start);
          start += part.length;
        }
        return parseNifti1(volume);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// -robustfov removes whole slices without resampling. Solve for the output
// origin in input voxels, then verify that the entire output is an aligned
// subvolume. This also handles oblique, flipped and non-axial acquisitions.
function cropIndex(src, dst) {
  if (src.sformCode <= 0 || dst.sformCode <= 0) return null;
  const inMm = ({ sform, mm }) => sform.map((row) => row.map((v) => v * mm));
  const a = inMm(src);
  const b = inMm(dst);
  const column = (c) => a.map((row) => row[c]);
  const [x, y, z] = [0, 1, 2].map(column);
  const shift = b.map((row, r) => row[3] - a[r][3]);
  const det = (u, v, w) => u[0] * (v[1] * w[2] - v[2] * w[1])
    - u[1] * (v[0] * w[2] - v[2] * w[0]) + u[2] * (v[0] * w[1] - v[1] * w[0]);
  const volume = det(...a);
  const outputVolume = det(...b);
  if (![volume, outputVolume].every((v) => Number.isFinite(v) && v !== 0)) return null;
  // Cramer's rule for the translation in the three input basis vectors.
  const start = [det(shift, y, z), det(x, shift, z), det(x, y, shift)].map((v) => Math.round(v / volume));
  if (start.some((v, i) => !Number.isSafeInteger(v) || v < 0 || v + dst.dims[i] > src.dims[i])) return null;

  // As in validation/cli-check.mjs, allow 0.001 mm for float32 header rounding.
  // Check corners so small changes in voxel spacing cannot accumulate unnoticed.
  for (let corner = 0; corner < 8; corner++) {
    for (let r = 0; r < 3; r++) {
      let delta = -shift[r];
      for (let c = 0; c < 3; c++) {
        const end = corner & (1 << c) ? dst.dims[c] - 1 : 0;
        delta += a[r][c] * start[c] + (a[r][c] - b[r][c]) * end;
      }
      if (!Number.isFinite(delta) || Math.abs(delta) > 0.001) return null;
    }
  }

  const [sx, sy] = src.dims;
  const [nx, ny] = dst.dims;
  const first = start[0] + sx * (start[1] + sy * start[2]);
  if (nx === sx && ny === sy) return (i) => first + i;
  return (i) => first + i % nx + sx * (Math.floor(i / nx) % ny + sy * Math.floor(i / (nx * ny)));
}

/**
 * Check orientation metadata and removed-tissue plausibility after defacing.
 * Returns human-readable warnings when registration or orientation looks implausible,
 * and an empty list for ordinary head scans.
 */
export async function inspectDefaceResult(inputBytes, outputBytes, methodName = DEFAULT_METHOD) {
  const warnings = [];
  const method = METHODS[methodName];
  // MindGrab masks everything outside the brain and optional border. The
  // registration thresholds below apply only to allineate face removal.
  const checkTissue = method?.engine === 'allineate';
  const unchecked = () => checkTissue
    ? { warnings: [...warnings, 'The result could not be checked automatically. Look at the face area before you share this image.'] }
    : { warnings };
  let src;
  let dst;
  try {
    src = await readFirstVolume(inputBytes);
    if (checkTissue) dst = await readFirstVolume(outputBytes);
  } catch {
    return unchecked();
  }
  if (!src) return unchecked();

  if (src.qformCode === 0 && src.sformCode === 0) {
    warnings.push('Input header has no anatomical orientation (qform and sform are 0); verify that only facial features were removed and brain tissue is intact.');
  }

  if (!checkTissue) return { warnings };
  if (!src.canReadVoxels || !dst?.canReadVoxels) return unchecked();
  const sameShape = src.dims.every((size, axis) => size === dst.dims[axis]);
  if (method.robustfov && sameShape && src.sformCode > 0 && dst.sformCode > 0) {
    const unchanged = src.mm === dst.mm && src.sform.every((row, r) => row.every((v, c) => v === dst.sform[r][c]));
    if (!unchanged && !cropIndex(src, dst)) return unchecked();
  }
  if (!sameShape && !method.robustfov) return unchecked();
  const sourceIndex = sameShape ? (i) => i : cropIndex(src, dst);
  if (!sourceIndex) return unchecked();

  // Sample and count on the retained grid. The discarded neck affects neither
  // the Otsu cutoff nor the fraction of tissue removed by defacing.
  const n = dst.count;
  const [nx, ny] = dst.dims;
  let stride = Math.max(1, Math.floor(n / 65536));
  while (stride > 1 && (gcd(stride, nx) > 1 || gcd(stride, ny) > 1)) stride++;
  const samples = [];
  let minVal = Infinity;
  let outMin = Infinity;
  for (let i = 0; i < n; i += stride) {
    const v = src.read(src.view, src.voxOffset + sourceIndex(i) * src.step, src.le) * src.slope + src.inter;
    if (Number.isFinite(v)) {
      if (v < minVal) minVal = v;
      samples.push(v);
    }
    const ov = dst.read(dst.view, dst.voxOffset + i * dst.step, dst.le) * dst.slope + dst.inter;
    if (Number.isFinite(ov) && ov < outMin) outMin = ov;
  }
  if (!samples.length || !Number.isFinite(outMin)) return unchecked();
  samples.sort((a, b) => a - b);
  const p98 = samples[Math.min(samples.length - 1, Math.floor(0.98 * (samples.length - 1)))];
  const bgCutoff = otsuThreshold(samples, minVal, p98);

  const storageStep = INTEGER_DATATYPES.has(src.datatype) ? Math.abs(src.slope) : 0;
  let changed = 0;
  let foreground = 0;
  let removedForeground = 0;
  for (let i = 0; i < n; i++) {
    const inVal = src.read(src.view, src.voxOffset + sourceIndex(i) * src.step, src.le) * src.slope + src.inter;
    const outVal = dst.read(dst.view, dst.voxOffset + i * dst.step, dst.le) * dst.slope + dst.inter;
    if (!Number.isFinite(inVal)) continue;
    const tol = Math.max(1e-4, storageStep, Math.abs(inVal) * 1e-5);
    const isFill = Number.isFinite(outVal) && (Math.abs(outVal - outMin) <= tol || Math.abs(outVal) <= tol);
    const removed = isFill && Math.abs(outVal - inVal) > tol;
    if (removed) changed++;
    if (inVal > bgCutoff) {
      foreground++;
      if (removed) removedForeground++;
    }
  }

  const removedTotalPct = (changed / n) * 100;
  const removedFgPct = foreground > 0 ? (removedForeground / foreground) * 100 : 0;
  const voxelMm3 = src.pixdim[0] * src.pixdim[1] * src.pixdim[2] * (sameShape ? 1 : src.mm ** 3);
  const foregroundLiters = (foreground * voxelMm3) / 1e6;

  // Thresholds derived from real head MRI/CT defacing benchmarks using an Otsu foreground
  // cutoff: well-defaced heads remove ~5-71% of Otsu foreground tissue; already defaced
  // or skull-stripped scans remove <4% of foreground tissue and <10% of total voxels;
  // misregistered or non-head scans erase >75% of foreground tissue or exceed 10 L
  // foreground volume; oblique small-volume skulls (>15° from plumb, <1.5 L, <10% total
  // removed) can leave facial structures intact.
  if (removedFgPct < 4 && removedTotalPct < 10) {
    warnings.push(`Only ${removedFgPct.toFixed(1)}% of tissue (${removedTotalPct.toFixed(1)}% of voxels) was removed; the image seems to be defaced or skull-stripped already, or registration missed the face — verify the output.`);
  } else if (removedFgPct > 75) {
    warnings.push(`${removedFgPct.toFixed(1)}% of foreground tissue (${removedTotalPct.toFixed(1)}% of voxels) was removed; registration may have failed or this scan may not be a head.`);
  } else if (foregroundLiters > 10) {
    warnings.push(`Foreground tissue volume (${foregroundLiters.toFixed(1)} L) is larger than a human head; verify the defaced output.`);
  } else if (src.maxObliquityDeg > 15 && foregroundLiters > 0.1 && foregroundLiters < 1.5 && removedTotalPct < 10) {
    warnings.push(`Input is oblique (${src.maxObliquityDeg.toFixed(1)}° from plumb) with small foreground volume (${foregroundLiters.toFixed(1)} L); affine defacing may miss facial features — verify the output.`);
  }

  return {
    warnings,
    metrics: {
      removedTotalPct: Number(removedTotalPct.toFixed(2)),
      removedForegroundPct: Number(removedFgPct.toFixed(2)),
      foregroundLiters: Number(foregroundLiters.toFixed(2)),
      maxObliquityDeg: Number(src.maxObliquityDeg.toFixed(1)),
    },
  };
}

/**
 * Deface one NIfTI image (gzipped or not) with a method from METHODS.
 * `template` holds the bytes of TEMPLATE_NAME, needed by the allineate methods.
 * Returns the defaced image, provenance and, for the MindGrab methods, the mask the image was
 * multiplied by and the brain without a border.
 *
 * @param {object} options
 * @param {Uint8Array} options.input
 * @param {string} [options.method]
 * @param {Uint8Array} [options.template]
 * @param {{ run(args: string[], files: { inputs: Record<string, Uint8Array>, output: string }): Promise<Uint8Array> }} options.niimath
 * @param {{ version: string, segment(input: Uint8Array, options: object): Promise<{ mask?: ArrayBuffer, backend: string, elapsedMs: number }> }} [options.mindgrab]
 * @param {object} [options.mindgrabOptions]
 * @param {(message: string) => void} [options.onProgress]
 * @returns {Promise<{ image: { name: string, bytes: Uint8Array }, mask?: { name: string, bytes: Uint8Array }, brain?: Uint8Array, warnings: string[], provenance: object }>}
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
    brain: new Uint8Array(result.mask),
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
