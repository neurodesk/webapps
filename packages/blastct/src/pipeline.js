// Pure-JS BLAST-CT DeepMedic preprocessing, dynamic 80+15k patch planning,
// edge-padded patch extraction, and end-to-end 3D head CT segmentation pipeline.
import {
  niftiRasToSitkLps,
  prepareVolume1mm,
  resampleLabelsNearest,
} from './geometry.js';

export const HU_LOWER = -15.0;
export const HU_UPPER = 100.0;
export const RECEPTIVE_FIELD_MARGIN = 80; // input_size - output_size for 3-pathway (5, 3, 1) DeepMedic
export const STRIDE_LCM = 15; // lcm(5, 3, 1)
export const WEBGPU_OUTPUT_PATCH = 45; // 125^3 input -> 91 MiB max tensor (< 128 MiB WebGPU buffer limit)
export const CPU_OUTPUT_PATCH = 75; // 155^3 input -> 18 patches on 201x201x149 CT (~2x faster on WASM)

export const CLASSES = Object.freeze([
  Object.freeze({ id: 1, key: 'iph', shortLabel: 'IPH', label: 'Intraparenchymal haemorrhage', color: [230, 57, 70] }),
  Object.freeze({ id: 2, key: 'eah', shortLabel: 'EAH', label: 'Extra-axial haemorrhage', color: [244, 162, 97] }),
  Object.freeze({ id: 3, key: 'oedema', shortLabel: 'Oedema', label: 'Perilesional oedema', color: [42, 157, 143] }),
  Object.freeze({ id: 4, key: 'ivh', shortLabel: 'IVH', label: 'Intraventricular haemorrhage', color: [69, 123, 157] }),
]);

/**
 * Check whether a 3D volume's intensity distribution is consistent with a non-contrast
 * head CT calibrated in Hounsfield Units (air near -1000 HU, soft tissue in [-15, 100] HU).
 * Returns `{ ok: true, warning: string | null, stats }` or `{ ok: false, reason, stats }`.
 */
export function checkHounsfieldUnits(data) {
  if (!data || data.length === 0) {
    return { ok: false, reason: 'Volume has no voxel data.', stats: null };
  }
  const maxSamples = 200000;
  let stride = Math.max(1, Math.floor(data.length / maxSamples));
  // Ensure the sampling step has no common factor with typical power-of-2 / decimal row lengths
  // (e.g. 256, 300, 512, 1024) so a 512x512x391 volume does not sample a single air column.
  while (stride > 1 && (stride % 2 === 0 || stride % 3 === 0 || stride % 5 === 0)) {
    stride += 1;
  }

  const sample = [];
  let min = Infinity;
  let max = -Infinity;
  let finiteCount = 0;
  let nonFiniteCount = 0;
  let allInt0to255 = true;
  let inBrainWindow = 0;
  let inShiftedBrainBand = 0;

  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) {
      nonFiniteCount += 1;
      continue;
    }
    finiteCount += 1;
    if (v < min) min = v;
    if (v > max) max = v;
    if (allInt0to255 && (v < 0 || v > 255 || !Number.isInteger(v))) {
      allInt0to255 = false;
    }
    if (i % stride === 0) {
      sample.push(v);
      if (v >= HU_LOWER && v <= HU_UPPER) inBrainWindow += 1;
      if (v >= 980 && v <= 1150) inShiftedBrainBand += 1;
    }
  }

  if (finiteCount === 0 || sample.length === 0) {
    return { ok: false, reason: 'Volume contains no finite voxel values.', stats: null };
  }
  sample.sort((a, b) => a - b);
  const p01 = sample[Math.floor((sample.length - 1) * 0.01)];
  const p99 = sample[Math.floor((sample.length - 1) * 0.99)];
  const windowFraction = inBrainWindow / sample.length;
  const shiftedFraction = inShiftedBrainBand / sample.length;

  // Interior voxels excluding background 0 and the clipped floor value (min), used when a
  // valid head CT has been skull-stripped, cropped inside the head, or clipped (no air <= -200 HU).
  const interior = [];
  let interiorInWindow = 0;
  const minTol = 1e-6;
  for (let i = 0; i < sample.length; i++) {
    const v = sample[i];
    if (v === 0 || Math.abs(v - min) <= minTol) continue;
    interior.push(v);
    if (v >= HU_LOWER && v <= HU_UPPER) interiorInWindow += 1;
  }
  const interiorMedian = interior.length > 0 ? interior[interior.length >> 1] : null;
  const interiorWindowFraction = interior.length > 0 ? interiorInWindow / interior.length : 0;

  const stats = {
    min,
    max,
    p01,
    p99,
    windowFraction,
    interiorMedian,
    interiorWindowFraction,
    nonFiniteCount,
  };

  const withNonFiniteNote = (baseWarning) => {
    if (nonFiniteCount <= 0) return baseWarning;
    const note = `Replaced ${nonFiniteCount.toLocaleString()} non-finite (NaN/Inf) voxels with air (-1000 HU) before normalisation.`;
    return baseWarning ? `${baseWarning} ${note}` : note;
  };

  if (min <= -200) {
    if (windowFraction < 0.005 && interiorWindowFraction < 0.05) {
      return {
        ok: false,
        reason: `Almost no voxels fall inside the [-15, 100] HU brain window (range ${Math.round(min)} to ${Math.round(max)}). Verify the scan is calibrated in Hounsfield units.`,
        stats,
      };
    }
    return { ok: true, warning: withNonFiniteNote(null), stats };
  }

  // Check for HU + 1024 (lost rescale intercept) before the no-air acceptance so noisy shifted
  // air near 24 (-1000 + 1024) is not mistaken for soft tissue when brain sits near ~1059.
  if (min >= -100 && p99 >= 900 && shiftedFraction >= 0.05) {
    return {
      ok: false,
      reason: `Intensity range (${Math.round(min)} to ${Math.round(max)}) lacks negative Hounsfield units (air near -1000 HU) and may be a CT stored at HU + 1024 (rescale intercept lost) or an MRI. Convert to Hounsfield units before running BLAST-CT.`,
      stats,
    };
  }

  // Refuse 8-bit integer images saturated at 255 before the no-air fallback so
  // display-windowed exports with dark background cannot slip through as soft-tissue HU.
  if (allInt0to255 && max === 255) {
    return {
      ok: false,
      reason: `Intensity range (${Math.round(min)} to ${Math.round(max)}) looks like an 8-bit or windowed image rather than Hounsfield units (air near -1000 HU). Load the original CT in Hounsfield units.`,
      stats,
    };
  }

  // No air (min > -200 HU): accept with a warning if non-background/non-minimum voxels sit in
  // the soft-tissue Hounsfield range (median ~10 to 65 HU), e.g. skull-stripped or clipped CT.
  if (
    interior.length >= 32
    && interiorMedian >= 10
    && interiorMedian <= 65
    && interiorWindowFraction >= 0.45
  ) {
    return {
      ok: true,
      warning: withNonFiniteNote(
        `No air background detected (min ${Math.round(min)} HU, interior median ${Math.round(interiorMedian)} HU); proceeding assuming a skull-stripped or clipped CT in Hounsfield units.`,
      ),
      stats,
    };
  }

  if (min >= -50 && max <= 260 && p99 >= 100) {
    return {
      ok: false,
      reason: `Intensity range (${Math.round(min)} to ${Math.round(max)}) looks like an 8-bit or windowed image rather than Hounsfield units (air near -1000 HU). Load the original CT in Hounsfield units.`,
      stats,
    };
  }
  return {
    ok: false,
    reason: `Intensity range (${Math.round(min)} to ${Math.round(max)}) is not a head CT in Hounsfield units (expected air near -1000 HU; MRI and windowed exports are not supported).`,
    stats,
  };
}

/**
 * Exact port of `blast_ct.nifti.transformation.IntensityWindowNormalization(-15.0, 100.0)`:
 * clamps HU to [-15, 100] and linearly maps to [-1, 1].
 */
export function intensityWindowNormalize(data, lower = HU_LOWER, upper = HU_UPPER) {
  const out = new Float32Array(data.length);
  const invSpan = 1 / (upper - lower);
  const sum = lower + upper;
  for (let i = 0; i < data.length; i++) {
    let v = data[i];
    if (!Number.isFinite(v) || v <= lower) v = lower;
    else if (v >= upper) v = upper;
    out[i] = (2 * v - sum) * invSpan;
  }
  return out;
}

/**
 * Plan non-overlapping output patches covering `shapeZYX = [nz, ny, nx]` where every
 * output dimension is a multiple of 15 (`<= maxOutputPatch`) and every patch start
 * is a multiple of 15. Edge patches shrink to the smallest multiple of 15 covering
 * the remaining voxels, matching upstream 110^3 DeepMedic logits identically.
 */
export function planPatches(shapeZYX, maxOutputPatch = CPU_OUTPUT_PATCH) {
  const stepMax = Math.max(STRIDE_LCM, Math.floor(maxOutputPatch / STRIDE_LCM) * STRIDE_LCM);
  const axisPlans = shapeZYX.map((size) => {
    const segs = [];
    for (let start = 0; start < size; start += stepMax) {
      const rem = size - start;
      const outSize = Math.min(stepMax, Math.max(STRIDE_LCM, Math.ceil(rem / STRIDE_LCM) * STRIDE_LCM));
      segs.push({ start, outSize, inSize: outSize + RECEPTIVE_FIELD_MARGIN });
    }
    return segs;
  });

  const patches = [];
  for (const z of axisPlans[0]) {
    for (const y of axisPlans[1]) {
      for (const x of axisPlans[2]) {
        patches.push({
          outStart: [z.start, y.start, x.start],
          outSize: [z.outSize, y.outSize, x.outSize],
          inSize: [z.inSize, y.inSize, x.inSize],
        });
      }
    }
  }
  return patches;
}

/**
 * Extract an edge-padded input patch centered on `[outStart, outStart + outSize)`
 * with margin `RECEPTIVE_FIELD_MARGIN / 2 = 40` voxels on each side (exact match to
 * `PatchSampler.get_image_patch` with `np.pad(..., mode='edge')`).
 */
export function extractPaddedPatch(vol, shapeZYX, outStart, outSize) {
  const [nz, ny, nx] = shapeZYX;
  const [oz, oy, ox] = outStart;
  const [dz, dy, dx] = outSize;
  const halfMargin = RECEPTIVE_FIELD_MARGIN / 2; // 40
  const izSize = dz + RECEPTIVE_FIELD_MARGIN;
  const iySize = dy + RECEPTIVE_FIELD_MARGIN;
  const ixSize = dx + RECEPTIVE_FIELD_MARGIN;
  const z0 = oz - halfMargin;
  const y0 = oy - halfMargin;
  const x0 = ox - halfMargin;

  const patch = new Float32Array(izSize * iySize * ixSize);
  const plane = ny * nx;
  const maxZ = nz - 1;
  const maxY = ny - 1;
  const maxX = nx - 1;

  const xMap = new Int32Array(ixSize);
  for (let ix = 0; ix < ixSize; ix++) {
    const sx = x0 + ix;
    xMap[ix] = sx < 0 ? 0 : sx > maxX ? maxX : sx;
  }

  let dst = 0;
  for (let iz = 0; iz < izSize; iz++) {
    const sz = z0 + iz;
    const cz = sz < 0 ? 0 : sz > maxZ ? maxZ : sz;
    const zOff = cz * plane;
    for (let iy = 0; iy < iySize; iy++) {
      const sy = y0 + iy;
      const cy = sy < 0 ? 0 : sy > maxY ? maxY : sy;
      const rowOff = zOff + cy * nx;
      for (let ix = 0; ix < ixSize; ix++) {
        patch[dst++] = vol[rowOff + xMap[ix]];
      }
    }
  }
  return patch;
}

/** Write patch argmax class labels (0..4) into the reconstructed 1 mm volume. */
export function writePatchArgmax(logits, outSize, outStart, dstLabels, shapeZYX) {
  const [nz, ny, nx] = shapeZYX;
  const [oz, oy, ox] = outStart;
  const [dz, dy, dx] = outSize;
  const patchVox = dz * dy * dx;
  const dstPlane = ny * nx;

  const limZ = Math.min(dz, nz - oz);
  const limY = Math.min(dy, ny - oy);
  const limX = Math.min(dx, nx - ox);

  for (let z = 0; z < limZ; z++) {
    const dstZ = (oz + z) * dstPlane;
    const pZ = z * dy * dx;
    for (let y = 0; y < limY; y++) {
      const dstRow = dstZ + (oy + y) * nx + ox;
      const pRow = pZ + y * dx;
      for (let x = 0; x < limX; x++) {
        const p = pRow + x;
        let bestC = 0;
        let bestV = logits[p];
        for (let c = 1; c < 5; c++) {
          const v = logits[c * patchVox + p];
          if (v > bestV) {
            bestV = v;
            bestC = c;
          }
        }
        dstLabels[dstRow + x] = bestC;
      }
    }
  }
}

/**
 * End-to-end BLAST-CT head CT lesion segmentation over an injected ONNX DeepMedic runner.
 * `runModel(patchFloat32, [1, 1, iz, iy, ix])` -> Promise<Float32Array> `[1, 5, oz, oy, ox]`.
 */
export async function segmentHeadCt({
  data,
  dimsXYZ,
  rasAffine,
  maxOutputPatch = CPU_OUTPUT_PATCH,
  runModel,
  onPatch = () => {},
  signal,
}) {
  if (!dimsXYZ || dimsXYZ.length !== 3 || dimsXYZ.some((d) => d < 8)) {
    throw new Error('Expected a 3D head CT volume with at least 8 voxels along each axis.');
  }
  const expectedVox = dimsXYZ[0] * dimsXYZ[1] * dimsXYZ[2];
  if (data.length !== expectedVox) {
    throw new Error(`Volume buffer length (${data.length}) does not match dimensions ${dimsXYZ.join(' × ')}.`);
  }

  signal?.throwIfAborted();
  let nonFiniteCount = 0;
  for (let i = 0; i < data.length; i++) {
    if (!Number.isFinite(data[i])) nonFiniteCount += 1;
  }
  if (nonFiniteCount === data.length) {
    throw new Error('Volume contains no finite voxel values.');
  }
  let cleanData = data;
  if (nonFiniteCount > 0) {
    cleanData = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) {
      cleanData[i] = Number.isFinite(data[i]) ? data[i] : -1000;
    }
  }

  const nativeGeom = niftiRasToSitkLps(dimsXYZ, rasAffine);
  const { data: isoData, isoGeom } = prepareVolume1mm(cleanData, nativeGeom);
  signal?.throwIfAborted();

  const norm = intensityWindowNormalize(isoData, HU_LOWER, HU_UPPER);
  const shapeZYX = [isoGeom.size[2], isoGeom.size[1], isoGeom.size[0]];
  const patches = planPatches(shapeZYX, maxOutputPatch);
  const isoLabels = new Uint8Array(isoData.length);

  for (let idx = 0; idx < patches.length; idx++) {
    signal?.throwIfAborted();
    const { outStart, outSize, inSize } = patches[idx];
    const patch = extractPaddedPatch(norm, shapeZYX, outStart, outSize);
    const logits = await runModel(patch, [1, 1, inSize[0], inSize[1], inSize[2]]);
    signal?.throwIfAborted();
    writePatchArgmax(logits, outSize, outStart, isoLabels, shapeZYX);
    onPatch(idx + 1, patches.length);
  }

  const nativeLabels = resampleLabelsNearest(isoLabels, isoGeom, nativeGeom);
  return {
    labels: nativeLabels,
    isoLabels,
    nativeGeom,
    isoGeom,
    patches: patches.length,
    nonFiniteReplaced: nonFiniteCount,
  };
}
