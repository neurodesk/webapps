// EdgeReg's method, shared by the web app and the edgereg command line:
//
//   niimath MOVING -gz 0 [-robustfov] -allineate FIXED OUT -odt input
//
// niimath's affine registration (AFNI 3dAllineate's fast engine) reslices the moving image onto the
// fixed grid, uncompressed and in the moving image's datatype.

import { decodeNiftiBuffer } from '@neurodesk/webapp-components/file-io/nifti';
import { parseNiftiVolumeHeader } from '@neurodesk/webapp-components/file-io/nifti-volume';

export const OUTPUT_DATA_TYPE = 'input';

// Minimum Szymkiewicz-Simpson foreground overlap (overlap / min(fixedFg, movingFg)) before warning.
// Small slabs/ROIs aligned accurately reach ~0.85-1.0; diverged registrations or air-only outputs fall below 0.15.
export const MIN_REGISTRATION_OVERLAP = 0.15;

// Below 50% initial bounding-box overlap (e.g. corner-origin headers or partial-FOV pairs),
// EdgeReg runs both the original header and a centre-aligned start and compares them with
// contrast-invariant Normalized Mutual Information (NMI) inside the overlap.
export const INITIAL_BOX_OVERLAP_THRESHOLD = 0.5;

// Prefer the original header unless the centre-aligned start improves NMI by at least 0.05.
// Empirically, true-header partial-overlap pairs vary by <= 0.006 NMI between starts, while
// broken-header fixes (e.g. corner-origin scans) improve NMI by +0.09 to +0.77.
export const CENTERED_NMI_MARGIN = 0.05;

// Below 1.05 NMI both starts failed to find a plausible alignment (empirically misaligned runs
// score 1.009-1.042, whereas valid multimodal and partial-overlap alignments score >= 1.084).
export const MIN_PLAUSIBLE_NMI = 1.05;

const SPATIAL_UNIT_MM = { 1: 1000, 2: 1, 3: 0.001 };

const NIIMATH_CONVERT_TYPES = Object.freeze({
  768: 'uint32',
  1024: 'int64',
  1280: 'uint64',
});

const SCALAR_TYPES = Object.freeze({
  2: { read: 'getUint8', write: 'setUint8', bytes: 1, bigint: false, isFloat: false },
  4: { read: 'getInt16', write: 'setInt16', bytes: 2, bigint: false, isFloat: false },
  8: { read: 'getInt32', write: 'setInt32', bytes: 4, bigint: false, isFloat: false },
  16: { read: 'getFloat32', write: 'setFloat32', bytes: 4, bigint: false, isFloat: true },
  64: { read: 'getFloat64', write: 'setFloat64', bytes: 8, bigint: false, isFloat: true },
  256: { read: 'getInt8', write: 'setInt8', bytes: 1, bigint: false, isFloat: false },
  512: { read: 'getUint16', write: 'setUint16', bytes: 2, bigint: false, isFloat: false },
  768: { read: 'getUint32', write: 'setUint32', bytes: 4, bigint: false, isFloat: false },
  1024: { read: 'getBigInt64', write: 'setBigInt64', bytes: 8, bigint: true, isFloat: false },
  1280: { read: 'getBigUint64', write: 'setBigUint64', bytes: 8, bigint: true, isFloat: false },
});

export const registeredName = (movingName) => `${movingName.replace(/\.nii(\.gz)?$/i, '')}_registered.nii`;

/**
 * Chains the registration onto `image`, a `@niivue/niimath` image processor for the moving image.
 * The processor's Niimath instance must output OUTPUT_DATA_TYPE.
 */
export function registrationChain(image, fixed, { robustFov = false } = {}) {
  const source = image.gz(0);
  const cropped = robustFov ? source.robustfov() : source;
  return cropped.allineate(fixed);
}

function scalingParams(header) {
  const scaled = Number.isFinite(header.sclSlope) && header.sclSlope !== 0;
  return {
    slope: scaled ? header.sclSlope : 1,
    inter: scaled && Number.isFinite(header.sclInter) ? header.sclInter : 0,
  };
}

function readVolumeInfo(decoded) {
  const bytes = decoded instanceof Uint8Array ? decoded : new Uint8Array(decoded);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = parseNiftiVolumeHeader(bytes);
  const type = SCALAR_TYPES[header.datatype];
  if (!type) throw new Error(`Unsupported NIfTI datatype: ${header.datatype}`);
  const minHeader = header.version === 2 ? 540 : 348;
  const offset = Math.ceil(header.voxOffset);
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = header.dims[3];
  const count = nx * ny * nz;
  if (
    nx < 1 || ny < 1 || nz < 1
    || !Number.isSafeInteger(count) || count < 1
    || !Number.isSafeInteger(offset) || offset < minHeader
    || offset + count * type.bytes > view.byteLength
  ) {
    throw new Error('Invalid image size.');
  }
  return { bytes, view, header, type, offset, count };
}

function voxelVolumeMm3(header) {
  const a = header.affine;
  const det =
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
    - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
    + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const vol = Math.abs(det);
  return Number.isFinite(vol) && vol > 0 ? vol : 1;
}

function readScaledValues(decoded) {
  const { view, header, type, offset, count } = readVolumeInfo(decoded);
  const data = new Float32Array(count);
  const le = header.littleEndian;
  const { slope, inter } = scalingParams(header);
  for (let i = 0; i < count; i += 1) {
    const raw = view[type.read](offset + i * type.bytes, le);
    data[i] = (type.bigint ? Number(raw) : raw) * slope + inter;
  }
  return { data, header };
}

function formatFillValue(value) {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}

/**
 * Validate and sanitize a NIfTI-1 or NIfTI-2 image (gzipped or uncompressed) before EdgeReg runs.
 * Non-finite voxels (NaN/Infinity) are replaced with the finite minimum when below -500 (CT air)
 * or 0 otherwise, with a notice. Datatypes niimath cannot output via `-odt input` (uint32, int64,
 * uint64) are promoted to float32 before calling the kernel. Volumes with no remaining finite
 * intensity variation are refused.
 */
export async function prepareEdgeregImage(bufferLike, label = 'The image') {
  const decoded = await decodeNiftiBuffer(bufferLike);
  const { bytes, view, header, type, offset, count } = readVolumeInfo(decoded);
  const le = header.littleEndian;
  const { slope, inter } = scalingParams(header);
  let min = Infinity;
  let max = -Infinity;
  let finiteCount = 0;
  let nonFiniteCount = 0;
  for (let i = 0; i < count; i += 1) {
    const raw = view[type.read](offset + i * type.bytes, le);
    const val = (type.bigint ? Number(raw) : raw) * slope + inter;
    if (!Number.isFinite(val)) {
      nonFiniteCount += 1;
      continue;
    }
    finiteCount += 1;
    if (val < min) min = val;
    if (val > max) max = val;
  }
  const fillValue = Number.isFinite(min) && min < -500 ? min : 0;
  const hasVariation = finiteCount > 0 && (max > min || (nonFiniteCount > 0 && min !== fillValue));
  if (!hasVariation) {
    const valueText = finiteCount > 0 ? ` (all finite voxels equal ${min})` : ' (no finite voxels)';
    throw new Error(`${label} has no finite intensity variation${valueText} and cannot be registered.`);
  }
  const convertName = NIIMATH_CONVERT_TYPES[header.datatype] ?? null;
  if (nonFiniteCount === 0 && !convertName) {
    return { decoded: bytes, sanitized: false, nonFiniteCount: 0, notice: null };
  }

  let totalCount = count;
  const rank = Math.max(1, Math.min(7, header.dims[0]));
  for (let d = 4; d <= rank; d += 1) totalCount *= Math.max(1, header.dims[d]);
  const maxVoxels = Math.min(totalCount, Math.floor((view.byteLength - offset) / type.bytes));
  const noticeParts = [];
  let out;

  if (convertName) {
    if (header.version === 2) {
      out = new Uint8Array(544 + maxVoxels * 4);
      out.set(bytes.subarray(0, 540), 0);
      const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
      outView.setInt16(12, 16, le);
      outView.setInt16(14, 32, le);
      outView.setBigInt64(168, 544n, le);
      outView.setFloat64(176, 1, le);
      outView.setFloat64(184, 0, le);
      for (let i = 0; i < maxVoxels; i += 1) {
        const raw = view[type.read](offset + i * type.bytes, le);
        const val = (type.bigint ? Number(raw) : raw) * slope + inter;
        outView.setFloat32(544 + i * 4, Number.isFinite(val) ? val : fillValue, le);
      }
    } else {
      out = new Uint8Array(352 + maxVoxels * 4);
      out.set(bytes.subarray(0, 348), 0);
      const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
      outView.setInt16(70, 16, le);
      outView.setInt16(72, 32, le);
      outView.setFloat32(108, 352, le);
      outView.setFloat32(112, 1, le);
      outView.setFloat32(116, 0, le);
      for (let i = 0; i < maxVoxels; i += 1) {
        const raw = view[type.read](offset + i * type.bytes, le);
        const val = (type.bigint ? Number(raw) : raw) * slope + inter;
        outView.setFloat32(352 + i * 4, Number.isFinite(val) ? val : fillValue, le);
      }
    }
    noticeParts.push(`Converted ${convertName} to float32 in ${label}.`);
  } else {
    out = new Uint8Array(bytes);
    const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const rawFill = slope !== 0 ? (fillValue - inter) / slope : fillValue;
    const fillRaw = Number.isFinite(rawFill) ? rawFill : 0;
    for (let i = 0; i < maxVoxels; i += 1) {
      const raw = outView[type.read](offset + i * type.bytes, le);
      const val = (type.bigint ? Number(raw) : raw) * slope + inter;
      if (!Number.isFinite(val)) {
        outView[type.write](offset + i * type.bytes, fillRaw, le);
      }
    }
  }

  if (nonFiniteCount > 0) {
    const noun = nonFiniteCount === 1 ? 'voxel' : 'voxels';
    noticeParts.push(`Replaced ${nonFiniteCount} non-finite ${noun} with ${formatFillValue(fillValue)} in ${label}.`);
  }
  return {
    decoded: out,
    sanitized: true,
    nonFiniteCount,
    notice: noticeParts.join(' '),
  };
}

/** Backwards-compatible alias that validates/sanitizes and returns the decoded buffer. */
export async function validateEdgeregImage(bufferLike, label = 'The image') {
  const result = await prepareEdgeregImage(bufferLike, label);
  return result.decoded;
}

function worldBoundsAndCenter(header) {
  const scale = SPATIAL_UNIT_MM[header.xyztUnits & 7] || 1;
  const dims = [header.dims[1], header.dims[2], header.dims[3]];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; corner += 1) {
    const vx = corner & 1 ? dims[0] - 1 : 0;
    const vy = corner & 2 ? dims[1] - 1 : 0;
    const vz = corner & 4 ? dims[2] - 1 : 0;
    for (let r = 0; r < 3; r += 1) {
      const row = header.affine[r];
      const world = row[0] * vx + row[1] * vy + row[2] * vz + row[3];
      if (world < min[r]) min[r] = world;
      if (world > max[r]) max[r] = world;
    }
  }
  const cx = (dims[0] - 1) / 2;
  const cy = (dims[1] - 1) / 2;
  const cz = (dims[2] - 1) / 2;
  const center = [0, 1, 2].map((r) => {
    const row = header.affine[r];
    return row[0] * cx + row[1] * cy + row[2] * cz + row[3];
  });
  return { min, max, center, scale };
}

function boxOverlapFraction(a, b) {
  let volA = 1;
  let volB = 1;
  let volInter = 1;
  for (let axis = 0; axis < 3; axis += 1) {
    const lenA = Math.max(0, a.max[axis] - a.min[axis]);
    const lenB = Math.max(0, b.max[axis] - b.min[axis]);
    const inter = Math.max(0, Math.min(a.max[axis], b.max[axis]) - Math.max(a.min[axis], b.min[axis]));
    volA *= lenA;
    volB *= lenB;
    volInter *= inter;
  }
  const denom = Math.min(volA, volB);
  return denom > 0 ? volInter / denom : 0;
}

/**
 * When moving and fixed physical bounding boxes overlap by less than INITIAL_BOX_OVERLAP_THRESHOLD,
 * builds a centre-aligned moving copy so callers can test both the original header and the
 * centre-aligned start and keep the better registration.
 */
export async function alignMovingCenterIfNeeded(movingBuffer, fixedBuffer) {
  const [movingDecoded, fixedDecoded] = await Promise.all([
    decodeNiftiBuffer(movingBuffer),
    decodeNiftiBuffer(fixedBuffer),
  ]);
  const movingHeader = parseNiftiVolumeHeader(movingDecoded);
  const fixedHeader = parseNiftiVolumeHeader(fixedDecoded);
  const movingBox = worldBoundsAndCenter(movingHeader);
  const fixedBox = worldBoundsAndCenter(fixedHeader);
  const boxOverlap = boxOverlapFraction(movingBox, fixedBox);
  if (boxOverlap >= INITIAL_BOX_OVERLAP_THRESHOLD) {
    return { shifted: false, boxOverlap, shiftMm: [0, 0, 0], bytes: null };
  }
  const shiftMm = [0, 1, 2].map((axis) => fixedBox.center[axis] - movingBox.center[axis]);
  const delta = shiftMm.map((d) => d / movingBox.scale);
  const out = new Uint8Array(movingDecoded).slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const le = movingHeader.littleEndian;
  if (movingHeader.version === 2) {
    if (movingHeader.sformCode > 0) {
      view.setFloat64(424, view.getFloat64(424, le) + delta[0], le);
      view.setFloat64(456, view.getFloat64(456, le) + delta[1], le);
      view.setFloat64(488, view.getFloat64(488, le) + delta[2], le);
    }
    if (movingHeader.qformCode > 0) {
      view.setFloat64(376, view.getFloat64(376, le) + delta[0], le);
      view.setFloat64(384, view.getFloat64(384, le) + delta[1], le);
      view.setFloat64(392, view.getFloat64(392, le) + delta[2], le);
    }
    if (movingHeader.sformCode <= 0 && movingHeader.qformCode <= 0) {
      const invScale = 1 / movingBox.scale;
      view.setInt32(348, 1, le);
      for (let r = 0; r < 3; r += 1) {
        const base = 400 + r * 32;
        const row = movingHeader.affine[r];
        view.setFloat64(base, row[0] * invScale, le);
        view.setFloat64(base + 8, row[1] * invScale, le);
        view.setFloat64(base + 16, row[2] * invScale, le);
        view.setFloat64(base + 24, row[3] * invScale + delta[r], le);
      }
    }
  } else {
    if (movingHeader.sformCode > 0) {
      view.setFloat32(292, view.getFloat32(292, le) + delta[0], le);
      view.setFloat32(308, view.getFloat32(308, le) + delta[1], le);
      view.setFloat32(324, view.getFloat32(324, le) + delta[2], le);
    }
    if (movingHeader.qformCode > 0) {
      view.setFloat32(268, view.getFloat32(268, le) + delta[0], le);
      view.setFloat32(272, view.getFloat32(272, le) + delta[1], le);
      view.setFloat32(276, view.getFloat32(276, le) + delta[2], le);
    }
    if (movingHeader.sformCode <= 0 && movingHeader.qformCode <= 0) {
      const invScale = 1 / movingBox.scale;
      view.setInt16(254, 1, le);
      for (let r = 0; r < 3; r += 1) {
        const base = 280 + r * 16;
        const row = movingHeader.affine[r];
        view.setFloat32(base, row[0] * invScale, le);
        view.setFloat32(base + 4, row[1] * invScale, le);
        view.setFloat32(base + 8, row[2] * invScale, le);
        view.setFloat32(base + 12, row[3] * invScale + delta[r], le);
      }
    }
  }
  return { shifted: true, boxOverlap, shiftMm, bytes: out };
}

function foregroundStats(data) {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < data.length; i += 1) {
    const val = data[i];
    if (!Number.isFinite(val)) continue;
    if (val < min) min = val;
    if (val > max) max = val;
  }
  if (!Number.isFinite(min) || min === max) {
    return { min, max, threshold: Infinity, count: 0, constant: true };
  }
  const threshold = min < -500 ? -500 : min + 0.05 * (max - min);
  let count = 0;
  for (let i = 0; i < data.length; i += 1) {
    const val = data[i];
    if (Number.isFinite(val) && val > threshold) count += 1;
  }
  return { min, max, threshold, count, constant: false };
}

function isBinaryForeground(data) {
  let fgValue = null;
  for (let i = 0; i < data.length; i += 1) {
    const val = data[i];
    if (!Number.isFinite(val) || val === 0) continue;
    if (fgValue === null) {
      fgValue = val;
    } else if (val !== fgValue) {
      return false;
    }
  }
  return fgValue !== null;
}

/**
 * Score a candidate resliced image against the fixed image using contrast-invariant 32-bin
 * Normalized Mutual Information (NMI = (H(F) + H(R)) / H(F, R)), requiring non-degenerate
 * foreground overlap support. Uses nonzero overlap for multi-valued images and full-volume NMI
 * for binary/constant-foreground moving masks (chosen once from the moving image so both
 * candidates are always compared with the same measure).
 */
export async function scoreRegistrationCandidate(
  fixedBuffer,
  reslicedBuffer,
  movingBuffer = null,
  { fullVolumeNmi = null } = {},
) {
  const [fixedDecoded, reslicedDecoded, movingDecoded] = await Promise.all([
    decodeNiftiBuffer(fixedBuffer),
    decodeNiftiBuffer(reslicedBuffer),
    movingBuffer ? decodeNiftiBuffer(movingBuffer) : null,
  ]);
  const { data: fixed, header: fixedHeader } = readScaledValues(fixedDecoded);
  const { data: resliced } = readScaledValues(reslicedDecoded);
  if (fixed.length !== resliced.length || fixed.length === 0) {
    return { nmi: -Infinity, overlapVoxels: 0, valid: false };
  }
  const fixedFg = foregroundStats(fixed);
  const fixedVoxVol = voxelVolumeMm3(fixedHeader);
  let minFgMm3 = fixedFg.count * fixedVoxVol;
  let useFullVolume = fullVolumeNmi === true;
  if (movingDecoded) {
    const { data: moving, header: movingHeader } = readScaledValues(movingDecoded);
    const movingFg = foregroundStats(moving);
    const movingMm3 = movingFg.count * voxelVolumeMm3(movingHeader);
    if (movingMm3 > 0) minFgMm3 = Math.min(minFgMm3, movingMm3);
    if (fullVolumeNmi === null) useFullVolume = isBinaryForeground(moving);
  }

  let n = 0;
  let minF = Infinity;
  let maxF = -Infinity;
  let minR = Infinity;
  let maxR = -Infinity;
  let fgOverlapVoxels = 0;
  const [, nx, ny] = fixedHeader.dims;
  const moments = [0, 0, 0];
  let mass = 0;
  for (let i = 0; i < fixed.length; i += 1) {
    const fv = fixed[i];
    const rv = resliced[i];
    if (!Number.isFinite(fv) || !Number.isFinite(rv)) continue;
    if (!useFullVolume && rv === 0) continue;
    n += 1;
    if (fv < minF) minF = fv;
    if (fv > maxF) maxF = fv;
    if (rv < minR) minR = rv;
    if (rv > maxR) maxR = rv;
    if (rv !== 0 && fv > fixedFg.threshold) fgOverlapVoxels += 1;
    if (useFullVolume && rv !== 0) {
      // Interpolation gives boundary voxels fractional weight on the fixed grid.
      const weight = Math.abs(rv);
      mass += weight;
      moments[0] += weight * (i % nx);
      moments[1] += weight * (Math.floor(i / nx) % ny);
      moments[2] += weight * Math.floor(i / (nx * ny));
    }
  }
  const minSupport = Math.max(32, Math.floor((0.05 * minFgMm3) / fixedVoxVol));
  if (n < 32 || fgOverlapVoxels < minSupport || maxF <= minF || maxR <= minR) {
    return { nmi: -Infinity, overlapVoxels: fgOverlapVoxels, valid: false };
  }

  const bins = 32;
  const joint = new Uint32Array(bins * bins);
  const margF = new Uint32Array(bins);
  const margR = new Uint32Array(bins);
  const scaleF = (bins - 1) / (maxF - minF);
  const scaleR = (bins - 1) / (maxR - minR);
  for (let i = 0; i < fixed.length; i += 1) {
    const fv = fixed[i];
    const rv = resliced[i];
    if (!Number.isFinite(fv) || !Number.isFinite(rv)) continue;
    if (!useFullVolume && rv === 0) continue;
    const bf = Math.min(bins - 1, Math.max(0, Math.floor((fv - minF) * scaleF)));
    const br = Math.min(bins - 1, Math.max(0, Math.floor((rv - minR) * scaleR)));
    joint[bf * bins + br] += 1;
    margF[bf] += 1;
    margR[br] += 1;
  }
  let hF = 0;
  let hR = 0;
  let hFR = 0;
  for (let i = 0; i < bins; i += 1) {
    if (margF[i]) {
      const p = margF[i] / n;
      hF -= p * Math.log(p);
    }
    if (margR[i]) {
      const p = margR[i] / n;
      hR -= p * Math.log(p);
    }
  }
  for (let i = 0; i < joint.length; i += 1) {
    if (joint[i]) {
      const p = joint[i] / n;
      hFR -= p * Math.log(p);
    }
  }
  const nmi = hFR > 0 ? (hF + hR) / hFR : -Infinity;
  const score = { nmi, overlapVoxels: fgOverlapVoxels, valid: Number.isFinite(nmi) };
  if (mass > 0) score.maskCenter = moments.map((value) => value / mass);
  return score;
}

/**
 * Choose between the original-header registration and the centre-aligned registration by
 * contrast-invariant NMI. The scoring mode (full-volume for binary/constant-foreground masks,
 * nonzero overlap otherwise) is chosen once from the moving image so both candidates use the
 * same measure. Prefers the original header unless it is invalid or the centre-aligned start
 * beats it by at least CENTERED_NMI_MARGIN (0.05); breaks ties between two invalid candidates
 * in favor of larger foreground overlap, and flags poorAlignment below MIN_PLAUSIBLE_NMI (1.05).
 */
export async function selectBetterRegistration(fixedBuffer, originalResliced, centeredResliced, movingBuffer = null) {
  let fullVolumeNmi = false;
  if (movingBuffer) {
    const movingDecoded = await decodeNiftiBuffer(movingBuffer);
    fullVolumeNmi = isBinaryForeground(readScaledValues(movingDecoded).data);
  }
  const [originalScore, centeredScore] = await Promise.all([
    scoreRegistrationCandidate(fixedBuffer, originalResliced, movingBuffer, { fullVolumeNmi }),
    scoreRegistrationCandidate(fixedBuffer, centeredResliced, movingBuffer, { fullVolumeNmi }),
  ]);
  let useCentered = false;
  if (centeredScore.valid && !originalScore.valid) {
    useCentered = true;
  } else if (centeredScore.valid && originalScore.valid) {
    useCentered = centeredScore.nmi > originalScore.nmi + CENTERED_NMI_MARGIN;
  } else if (!centeredScore.valid && !originalScore.valid) {
    useCentered = centeredScore.overlapVoxels > originalScore.overlapVoxels;
  }
  const bestScore = useCentered ? centeredScore : originalScore;
  const poorAlignment = !bestScore.valid || bestScore.nmi < MIN_PLAUSIBLE_NMI;
  // A small mask contributes little to full-volume NMI, even when perfectly placed.
  // Ignore differences smaller than one grid step, the smallest whole-voxel
  // translation on the fixed grid. Subvoxel interpolation alone can shift NMI.
  const ambiguousMask = fullVolumeNmi && !useCentered && originalScore.valid && centeredScore.valid
    && centeredScore.nmi > originalScore.nmi
    && Math.hypot(...originalScore.maskCenter.map((v, i) => v - centeredScore.maskCenter[i])) >= 1;
  let warning = null;
  if (poorAlignment) {
    warning = `Warning: both original-header and centre-aligned starts produced weak image alignment (NMI ${Number.isFinite(bestScore.nmi) ? bestScore.nmi.toFixed(3) : 'n/a'} < ${MIN_PLAUSIBLE_NMI}); check the result.`;
  } else if (ambiguousMask) {
    warning = 'Warning: kept the original mask alignment despite a slightly better centre-aligned score. Check the mask position.';
  }
  return {
    winner: useCentered ? 'centered' : 'original',
    bytes: useCentered ? centeredResliced : originalResliced,
    originalScore,
    centeredScore,
    poorAlignment,
    warning,
  };
}

/**
 * Measure foreground overlap between fixed and resliced images: overlap volume divided by the
 * smaller of the fixed and moving foreground volumes (Szymkiewicz-Simpson coefficient), using a
 * foreground intensity threshold on the output rather than raw `!== 0` so air-only CT outputs do
 * not register as full overlap and small accurate slabs do not trigger false warnings.
 */
export async function computeRegistrationOverlap(fixedBuffer, reslicedBuffer, movingBuffer = null) {
  const [fixedDecoded, reslicedDecoded, movingDecoded] = await Promise.all([
    decodeNiftiBuffer(fixedBuffer),
    decodeNiftiBuffer(reslicedBuffer),
    movingBuffer ? decodeNiftiBuffer(movingBuffer) : null,
  ]);
  const { data: fixed, header: fixedHeader } = readScaledValues(fixedDecoded);
  const { data: resliced } = readScaledValues(reslicedDecoded);
  if (fixed.length !== resliced.length || fixed.length === 0) return null;

  const fixedFg = foregroundStats(fixed);
  const reslicedFg = foregroundStats(resliced);
  const fixedVoxVol = voxelVolumeMm3(fixedHeader);
  const fixedFgMm3 = fixedFg.count * fixedVoxVol;

  let outThreshold = reslicedFg.threshold;
  let movingFgMm3 = null;
  if (movingDecoded) {
    const { data: moving, header: movingHeader } = readScaledValues(movingDecoded);
    const movingFg = foregroundStats(moving);
    outThreshold = movingFg.threshold;
    movingFgMm3 = movingFg.count * voxelVolumeMm3(movingHeader);
  }

  let outputFgCount = 0;
  let overlapCount = 0;
  for (let i = 0; i < fixed.length; i += 1) {
    const rv = resliced[i];
    const isOutFg = Number.isFinite(rv) && rv !== 0 && rv > outThreshold;
    if (isOutFg) {
      outputFgCount += 1;
      if (fixed[i] > fixedFg.threshold) overlapCount += 1;
    }
  }
  const outputConstant = reslicedFg.constant || outputFgCount === 0;
  const overlapMm3 = overlapCount * fixedVoxVol;
  const denomMm3 = movingFgMm3 !== null && movingFgMm3 > 0
    ? Math.min(fixedFgMm3, movingFgMm3)
    : fixedFgMm3;
  const overlapFraction = !outputConstant && denomMm3 > 0 ? Math.min(1, overlapMm3 / denomMm3) : 0;
  return {
    overlapFraction,
    outputNonzeroFraction: outputFgCount / fixed.length,
    outputConstant,
  };
}
