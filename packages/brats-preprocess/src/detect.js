// Atlas-grid and skull-stripped detection for --preprocess auto|always|never.
//
// Auto-bypass requires POSITIVE evidence that every input is already in canonical BraTS/SRI24
// position AND skull-stripped:
//   1. Exact 240 x 240 x 155 dimensions, 1 mm isotropic diagonal affine, right-handed (+Z superior),
//      and canonical BraTS/SRI24 origin (LPS [0, 239, 0] or BraTS-MET RAS [0, 239, 0] / [-239, 0, 0]).
//   2. Clean uniform background on all 8 corners and >= 70% background occupancy (zero or
//      constant non-zero background, e.g. z-scored over the whole image).
//   3. Plausible brain foreground volume (300..2200 mL), virtually empty outer boundary faces (< 1%),
//      and low inferior neck-slab occupancy (< 5%).
//   4. Positive anatomical agreement with the SRI24 brain prior: Dice >= 0.80, <= 2% foreground
//      outside the +8 mm dilated SRI24 brain envelope, and centroid within 12 mm of SRI24 brain centre.
// When in doubt, `auto` runs preprocessing; `--preprocess never` remains the explicit override.
import { determinant3 } from './matrix.js';
import { compareMaskToSri24Prior } from './sri24-prior.js';
import { SRI24_DIMS } from './template.js';

export const PREPROCESS_MODES = Object.freeze(['auto', 'always', 'never']);
export const SKULL_STRIP_METHODS = Object.freeze(['synthstrip', 'bet', 'mindgrab', 'none']);

// Centre-sequence priority when T1c is absent (GlioMODA): T1-weighted sequences first so
// rigid registration to the T1 SRI24 template and skull stripping get highest anatomical contrast.
export const CENTRE_PRIORITY = Object.freeze(['t1c', 't1n', 't2f', 't2w']);

const CANONICAL_LPS_ORIGIN = Object.freeze([0, 239, 0]);
const CANONICAL_RAS_ORIGINS = Object.freeze([
  Object.freeze([0, 239, 0]),
  Object.freeze([-239, 0, 0]),
]);
const ORIGIN_TOL_MM = 3.0;

export function validatePreprocessMode(mode = 'auto') {
  if (!PREPROCESS_MODES.includes(mode)) {
    throw new Error(`--preprocess must be one of ${PREPROCESS_MODES.join(', ')}, not "${mode}".`);
  }
  return mode;
}

export function validateSkullStripMethod(method = 'synthstrip') {
  if (!SKULL_STRIP_METHODS.includes(method)) {
    throw new Error(`--skull-strip must be one of ${SKULL_STRIP_METHODS.join(', ')}, not "${method}".`);
  }
  return method;
}

export function selectCentreRole(roles) {
  for (const candidate of CENTRE_PRIORITY) {
    if (roles.includes(candidate)) return candidate;
  }
  if (roles.length) return roles[0];
  throw new Error('At least one input sequence is required.');
}

export function voxelSpacingMm(affine) {
  return [0, 1, 2].map((axis) => Math.hypot(affine[0][axis], affine[1][axis], affine[2][axis]));
}

export function voxelVolumeMl(affine) {
  return Math.abs(determinant3(affine)) / 1000;
}

/** Check whether two 4x4 affines agree within tolerance (matching GlioMODA's 1e-5 contract). */
export function affinesMatch(a, b, tol = 1e-5) {
  if (!a || !b || a.length !== 4 || b.length !== 4) return false;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      if (Math.abs(a[r][c] - b[r][c]) > tol) return false;
    }
  }
  return true;
}

function originMatches(affine, target, tol = ORIGIN_TOL_MM) {
  return Math.abs(affine[0][3] - target[0]) <= tol
    && Math.abs(affine[1][3] - target[1]) <= tol
    && Math.abs(affine[2][3] - target[2]) <= tol;
}

/**
 * True iff the volume is 3D with dims 240 x 240 x 155, a cardinal (diagonal) 1 mm isotropic
 * right-handed (+Z superior) affine, and a canonical BraTS/SRI24 origin:
 *   - LPS (-1, -1, +1) with origin [0, 239, 0] (CaPTk / UPENN-GBM / BraTS-GLI / brainles)
 *   - BraTS-MET RAS (+1, +1, +1) with origin [0, 239, 0] or [-239, 0, 0]
 * Rejects oblique, axis-flipped (L-R or H-F), and arbitrarily shifted 240x240x155 volumes.
 */
export function isOnAtlasGrid(volume) {
  if (!volume || !Array.isArray(volume.dims) || volume.dims.length !== 3) return false;
  if (volume.dims.some((n, axis) => n !== SRI24_DIMS[axis])) return false;
  const a = volume.affine;
  if (!a || a.length !== 4 || a.some((row) => row.length !== 4 || Array.from(row).some((v) => !Number.isFinite(v)))) {
    return false;
  }
  const det = determinant3(a);
  if (Math.abs(det) < 1e-6) return false;
  const spacing = voxelSpacingMm(a);
  if (spacing.some((s) => Math.abs(s - 1) > 1e-3)) return false;
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      if (r !== c && Math.abs(a[r][c]) > 1e-3) return false;
    }
  }
  // Reject head-foot flip (a[2][2] < 0) and left-right reflection (det < 0).
  if (a[2][2] <= 0 || det <= 0) return false;
  const isLps = a[0][0] < 0 && a[1][1] < 0;
  const isRas = a[0][0] > 0 && a[1][1] > 0;
  if (isLps) return originMatches(a, CANONICAL_LPS_ORIGIN);
  if (isRas) return CANONICAL_RAS_ORIGINS.some((o) => originMatches(a, o));
  return false;
}

/**
 * Estimate whether a 3D volume has a clear constant background value:
 *   - Robust consensus (`known`, `value`): dominant finite corner value shared by at least 6 of
 *     the 8 corners within `eps` AND confirmed by at least 85% of the 6 outer-face voxels.
 *     Immune to single-corner noise while still rejecting noisy clinical scans.
 *   - Strict corner check (`cornersUniform`, `strictCornerValue`): all 8 corners equal within
 *     `eps`, preserved for the stricter `auto` bypass decision in `inspectSkullState`.
 */
export function estimateVolumeBackground(volume) {
  const { data, dims } = volume;
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  if (!(span > 0)) {
    return {
      known: false,
      value: null,
      eps: 0,
      span: 0,
      cornersUniform: false,
      cornerConsensusCount: 0,
      borderBackgroundFraction: 0,
      isConstant: true,
    };
  }
  const eps = 1e-5 * span;
  const idx = (x, y, z) => x + nx * (y + ny * z);
  const corners = [
    data[idx(0, 0, 0)],
    data[idx(nx - 1, 0, 0)],
    data[idx(0, ny - 1, 0)],
    data[idx(nx - 1, ny - 1, 0)],
    data[idx(0, 0, nz - 1)],
    data[idx(nx - 1, 0, nz - 1)],
    data[idx(0, ny - 1, nz - 1)],
    data[idx(nx - 1, ny - 1, nz - 1)],
  ];

  // Strict bypass uniformity check, independent of the background consensus: all 8 corners
  // must be finite, within eps of the first corner, and span at most eps across all pairs
  // (preventing +0.8*eps / -0.8*eps around 0 from passing by triangle inequality).
  const firstCorner = corners[0];
  let cornerMin = Infinity;
  let cornerMax = -Infinity;
  let allCornersFinite = Number.isFinite(firstCorner);
  for (let i = 0; i < corners.length; i++) {
    const c = corners[i];
    if (!Number.isFinite(c)) {
      allCornersFinite = false;
      break;
    }
    if (c < cornerMin) cornerMin = c;
    if (c > cornerMax) cornerMax = c;
  }
  const cornersUniform = allCornersFinite
    && corners.every((v) => Math.abs(v - firstCorner) <= eps)
    && (cornerMax - cornerMin) <= eps;

  // Find dominant corner value cluster (immune to 1-2 noisy corner voxels) for coverage QC.
  let candidate = null;
  let bestCount = 0;
  for (let i = 0; i < corners.length; i++) {
    const ci = corners[i];
    if (!Number.isFinite(ci)) continue;
    let count = 0;
    for (let j = 0; j < corners.length; j++) {
      const cj = corners[j];
      if (Number.isFinite(cj) && Math.abs(cj - ci) <= eps) count++;
    }
    if (count > bestCount) {
      bestCount = count;
      candidate = ci;
    }
  }
  if (bestCount < 6 || candidate === null) {
    return {
      known: false,
      value: null,
      cornerValue: candidate,
      eps,
      span,
      cornersUniform: false,
      cornerConsensusCount: bestCount,
      borderBackgroundFraction: 0,
      isConstant: false,
    };
  }

  let borderVoxels = 0;
  let borderMatches = 0;
  const plane = nx * ny;
  for (let z = 0; z < nz; z++) {
    const onZBorder = z === 0 || z === nz - 1;
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const onYBorder = y === 0 || y === ny - 1;
      const yOff = zOff + y * nx;
      if (onZBorder || onYBorder) {
        for (let x = 0; x < nx; x++) {
          borderVoxels++;
          const v = data[yOff + x];
          if (Number.isFinite(v) && Math.abs(v - candidate) <= eps) borderMatches++;
        }
      } else {
        borderVoxels += 2;
        const v0 = data[yOff];
        const v1 = data[yOff + nx - 1];
        if (Number.isFinite(v0) && Math.abs(v0 - candidate) <= eps) borderMatches++;
        if (Number.isFinite(v1) && Math.abs(v1 - candidate) <= eps) borderMatches++;
      }
    }
  }
  const borderBackgroundFraction = borderVoxels > 0 ? borderMatches / borderVoxels : 0;
  const known = bestCount >= 6 && borderBackgroundFraction >= 0.85;
  return {
    known,
    value: known ? candidate : null,
    cornerValue: candidate,
    eps,
    span,
    cornersUniform,
    cornerConsensusCount: bestCount,
    borderBackgroundFraction: Number(borderBackgroundFraction.toFixed(4)),
    isConstant: false,
  };
}

/** True iff `value` is finite and differs from a known constant background. */
export function isForegroundVoxel(value, bgInfo) {
  if (!Number.isFinite(value)) return false;
  if (!bgInfo?.known) return true;
  return Math.abs(value - bgInfo.value) > bgInfo.eps;
}

/**
 * Conservatively determine whether a canonical SRI24-grid volume (240 x 240 x 155, 1 mm) is
 * already skull-stripped. Requires positive agreement with the anatomical SRI24 brain prior
 * (high overlap, <= 2% foreground outside +8 mm dilation, centered near SRI24 brain centroid)
 * in addition to clean uniform corners (zero or constant non-zero background), plausible volume,
 * and empty boundary faces.
 */
export function inspectSkullState(volume) {
  const { data, dims, affine } = volume;
  const [nx, ny, nz] = dims;
  const n = nx * ny * nz;
  const bgInfo = estimateVolumeBackground(volume);
  if (bgInfo.isConstant) {
    return {
      looksSkullStripped: false,
      foregroundVolumeMl: 0,
      bgFraction: 1,
      borderForegroundFraction: 0,
      inferiorSlabFraction: 0,
      sri24PriorDice: 0,
      outsideSri24Dilated8mmFraction: 1,
      centroidOffsetMm: Infinity,
      cornersClean: false,
      reason: 'Image is constant or empty.',
    };
  }

  const cornersClean = bgInfo.cornersUniform;
  const bg = bgInfo.known ? bgInfo.value : (bgInfo.cornerValue ?? 0);
  const eps = bgInfo.eps;

  const fgMask = new Uint8Array(n);
  let foregroundVoxels = 0;
  let borderVoxels = 0;
  let borderForeground = 0;
  let inferiorVoxels = 0;
  let inferiorForeground = 0;
  const zPositiveUp = affine[2][2] >= 0;
  const isInferior = (z) => (zPositiveUp ? z < 8 : z >= nz - 8);

  const plane = nx * ny;
  for (let z = 0; z < nz; z++) {
    const onZBorder = z === 0 || z === nz - 1;
    const inInferior = isInferior(z);
    const zOff = z * plane;
    for (let y = 0; y < ny; y++) {
      const onYBorder = y === 0 || y === ny - 1;
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const v = data[yOff + x];
        const isFg = Number.isFinite(v) && Math.abs(v - bg) > eps;
        if (isFg) {
          fgMask[yOff + x] = 1;
          foregroundVoxels++;
        }
        if (onZBorder || onYBorder || x === 0 || x === nx - 1) {
          borderVoxels++;
          if (isFg) borderForeground++;
        }
        if (inInferior) {
          inferiorVoxels++;
          if (isFg) inferiorForeground++;
        }
      }
    }
  }

  const bgFraction = (n - foregroundVoxels) / n;
  const foregroundVolumeMl = foregroundVoxels * voxelVolumeMl(affine);
  const borderForegroundFraction = borderVoxels ? borderForeground / borderVoxels : 0;
  const inferiorSlabFraction = inferiorVoxels ? inferiorForeground / inferiorVoxels : 0;

  const flipXY = affine[0][0] > 0 && affine[1][1] > 0;
  const prior = compareMaskToSri24Prior(fgMask, dims, { flipXY });
  const sri24PriorDice = prior?.dice ?? 0;
  const outsideSri24Dilated8mmFraction = prior?.outsideDilated8mmFraction ?? 1;
  const centroidOffsetMm = prior?.centroidOffsetMm ?? Infinity;

  let reason = 'Appears skull-stripped in canonical SRI24 position.';
  let looksSkullStripped = true;
  if (!cornersClean) {
    looksSkullStripped = false;
    reason = 'Volume corners are non-uniform (background noise or unstripped head).';
  } else if (bgFraction < 0.7) {
    looksSkullStripped = false;
    reason = `High non-background occupancy (${((1 - bgFraction) * 100).toFixed(1)}% of volume; skull/head likely present).`;
  } else if (foregroundVolumeMl > 2200) {
    looksSkullStripped = false;
    reason = `Foreground volume (${foregroundVolumeMl.toFixed(0)} mL) exceeds skull-stripped brain range (<= 2200 mL).`;
  } else if (foregroundVolumeMl < 300) {
    looksSkullStripped = false;
    reason = `Foreground volume (${foregroundVolumeMl.toFixed(0)} mL) is below plausible brain volume.`;
  } else if (borderForegroundFraction >= 0.01) {
    looksSkullStripped = false;
    reason = `Non-zero tissue reaches the volume boundary (${(borderForegroundFraction * 100).toFixed(1)}% of border voxels; neck or skull likely present).`;
  } else if (inferiorSlabFraction >= 0.05) {
    looksSkullStripped = false;
    reason = `Inferior neck/skull-base slab has ${(inferiorSlabFraction * 100).toFixed(1)}% foreground occupancy.`;
  } else if (outsideSri24Dilated8mmFraction > 0.02) {
    looksSkullStripped = false;
    reason = `${(outsideSri24Dilated8mmFraction * 100).toFixed(1)}% of foreground lies outside the dilated SRI24 brain envelope (extracranial tissue or misalignment).`;
  } else if (sri24PriorDice < 0.8) {
    looksSkullStripped = false;
    reason = `Foreground overlap with the SRI24 brain envelope is low (Dice ${sri24PriorDice.toFixed(3)} < 0.800).`;
  } else if (centroidOffsetMm > 12) {
    looksSkullStripped = false;
    reason = `Foreground centre is offset ${centroidOffsetMm.toFixed(1)} mm from the SRI24 brain centre (limit 12 mm).`;
  }

  return {
    looksSkullStripped,
    foregroundVolumeMl: Number(foregroundVolumeMl.toFixed(1)),
    bgFraction: Number(bgFraction.toFixed(4)),
    borderForegroundFraction: Number(borderForegroundFraction.toFixed(4)),
    inferiorSlabFraction: Number(inferiorSlabFraction.toFixed(4)),
    sri24PriorDice,
    outsideSri24Dilated8mmFraction,
    centroidOffsetMm,
    cornersClean,
    reason,
  };
}

/**
 * Decide whether BraTS preprocessing should run for a map of `{ role: volume }`.
 * Guarantees that under `auto`, inputs already on the exact 240x240x155 1 mm canonical SRI24
 * grid AND skull-stripped take the untouched legacy path for byte-identical outputs.
 */
export function decidePreprocessing({ volumes, mode = 'auto', skullStrip = 'synthstrip' }) {
  validatePreprocessMode(mode);
  validateSkullStripMethod(skullStrip);
  const entries = Object.entries(volumes || {});
  if (!entries.length) throw new Error('At least one input volume is required.');

  if (mode === 'never') {
    return { run: false, reason: 'Preprocessing disabled (--preprocess never).', inspections: {} };
  }
  if (mode === 'always') {
    return { run: true, reason: 'Preprocessing forced (--preprocess always).', inspections: {} };
  }

  // mode === 'auto'
  const [, firstVol] = entries[0];
  for (const [role, vol] of entries) {
    if (!isOnAtlasGrid(vol)) {
      const dims = Array.isArray(vol?.dims) ? vol.dims.join('×') : 'invalid';
      return {
        run: true,
        reason: `${role.toUpperCase()} (${dims}) is not on the canonical 240×240×155 1 mm SRI24 grid.`,
        inspections: {},
      };
    }
    if (!affinesMatch(firstVol.affine, vol.affine)) {
      return {
        run: true,
        reason: `${role.toUpperCase()} affine does not match ${entries[0][0].toUpperCase()}; co-registration required.`,
        inspections: {},
      };
    }
  }

  if (skullStrip === 'none') {
    return {
      run: false,
      reason: 'Inputs already match the canonical 240×240×155 1 mm SRI24 grid (--skull-strip none).',
      inspections: {},
    };
  }

  const inspections = {};
  for (const [role, vol] of entries) {
    const state = inspectSkullState(vol);
    inspections[role] = state;
    if (!state.looksSkullStripped) {
      return {
        run: true,
        reason: `${role.toUpperCase()} is on the 240×240×155 grid but requires preprocessing (${state.reason}).`,
        inspections,
      };
    }
  }

  return {
    run: false,
    reason: 'Inputs are in canonical SRI24 position and appear skull-stripped.',
    inspections,
  };
}
