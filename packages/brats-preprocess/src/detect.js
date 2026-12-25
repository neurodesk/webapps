// Atlas-grid and skull-stripped detection for --preprocess auto|always|never.
import { determinant3 } from './matrix.js';
import { SRI24_DIMS } from './template.js';

export const PREPROCESS_MODES = Object.freeze(['auto', 'always', 'never']);
export const SKULL_STRIP_METHODS = Object.freeze(['synthstrip', 'bet', 'mindgrab', 'none']);

// Centre-sequence priority when T1c is absent (GlioMODA): T1-weighted sequences first so
// rigid registration to the T1 SRI24 template and skull stripping get highest anatomical contrast.
export const CENTRE_PRIORITY = Object.freeze(['t1c', 't1n', 't2f', 't2w']);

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

/**
 * True iff the volume is 3D with dims 240 x 240 x 155 and a cardinal (axis-aligned),
 * 1 mm isotropic, non-degenerate affine (matching BraTS/SRI24 atlas grid requirements).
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
  // Require axis-aligned (diagonal) 3x3 linear block so an oblique 240x240x155 scan is never
  // mistaken for an atlas-registered volume.
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      if (r !== c && Math.abs(a[r][c]) > 1e-3) return false;
    }
  }
  return true;
}

/**
 * Conservatively determine whether an atlas-grid volume (240 x 240 x 155, 1 mm) is already
 * skull-stripped. A skull-on image on the SRI24 grid fails one or more of:
 *   - clean zeroed background on all 8 corners and >= 70% of voxels
 *   - plausible skull-stripped foreground volume (300..2200 mL vs 2500..7000 mL for head+skull)
 *   - virtually empty 6 outer volume boundary faces (< 1% foreground; rejects background noise and neck)
 *   - low inferior neck-slab occupancy (< 5% foreground in the bottom 8 slices)
 * When uncertain, returns looksSkullStripped: false so auto mode runs preprocessing instead of
 * silently feeding a skull-on scan into a BraTS model.
 */
export function inspectSkullState(volume) {
  const { data, dims, affine } = volume;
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
      looksSkullStripped: false,
      foregroundVolumeMl: 0,
      bgFraction: 1,
      borderForegroundFraction: 0,
      inferiorSlabFraction: 0,
      cornersClean: false,
      reason: 'Image is constant or empty.',
    };
  }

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
  const bg = corners[0];
  const eps = 1e-5 * span;
  const cornersClean = corners.every((v) => Math.abs(v - bg) <= eps) && Math.abs(bg) <= 1e-3 * span;

  let foregroundVoxels = 0;
  let borderVoxels = 0;
  let borderForeground = 0;
  let inferiorVoxels = 0;
  let inferiorForeground = 0;
  // Determine which end of the Z axis is inferior from affine[2][2].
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
        const isFg = Math.abs(data[yOff + x] - bg) > eps;
        if (isFg) foregroundVoxels++;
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

  let reason = 'Appears skull-stripped on the SRI24 grid.';
  let looksSkullStripped = true;
  if (!cornersClean) {
    looksSkullStripped = false;
    reason = 'Volume corners are non-zero or non-uniform (background noise or unstripped head).';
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
  }

  return {
    looksSkullStripped,
    foregroundVolumeMl: Number(foregroundVolumeMl.toFixed(1)),
    bgFraction: Number(bgFraction.toFixed(4)),
    borderForegroundFraction: Number(borderForegroundFraction.toFixed(4)),
    inferiorSlabFraction: Number(inferiorSlabFraction.toFixed(4)),
    cornersClean,
    reason,
  };
}

/**
 * Decide whether BraTS preprocessing should run for a map of `{ role: volume }`.
 * Guarantees that under `auto`, inputs already on the exact 240x240x155 1 mm SRI24 grid
 * AND skull-stripped take the untouched legacy path for byte-identical outputs.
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
        reason: `${role.toUpperCase()} (${dims}) is not on the 240×240×155 1 mm cardinal SRI24 grid.`,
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
      reason: 'Inputs already match the 240×240×155 1 mm atlas grid (--skull-strip none).',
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
        reason: `${role.toUpperCase()} is on the 240×240×155 grid but appears unstripped (${state.reason}).`,
        inspections,
      };
    }
  }

  return {
    run: false,
    reason: 'Inputs are on the 240×240×155 1 mm atlas grid and appear skull-stripped.',
    inspections,
  };
}
