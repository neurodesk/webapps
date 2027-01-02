// Pure companion-volume alignment checks, integer label validation, and strict decimal parsing.
// Zero DOM, zero Node-only imports.

/**
 * Verify that a companion volume (mask, B1 map, phase map, etc.) aligns spatially
 * with a primary volume across all 8 grid corners.
 *
 * Accepts either an options object `{ allowFrames = '3d', maxCornerErrorMm = 0.01 }`
 * or a numeric `maxCornerErrorMm` (legacy positional form).
 */
export function assertAlignedCompanion(primary, companion, label = 'Companion volume', opts = {}) {
  const isNumeric = typeof opts === 'number';
  const allowFrames = isNumeric ? '3d' : (opts.allowFrames ?? '3d');
  const maxCornerErrorMm = isNumeric ? opts : (opts.maxCornerErrorMm ?? 0.01);
  if (allowFrames === '3d' && companion.frames !== 1) {
    throw new Error(`${label} must be a 3D volume (got ${companion.frames} frames).`);
  }
  if (allowFrames === 'match' && companion.frames !== primary.frames) {
    throw new Error(`${label} frame count (${companion.frames}) does not match primary (${primary.frames}).`);
  }
  if (allowFrames === '3d-or-match' && companion.frames !== 1 && companion.frames !== primary.frames) {
    throw new Error(`${label} must be 3D or match primary frame count ${primary.frames} (got ${companion.frames}).`);
  }
  if (companion.dims.some((d, i) => d !== primary.dims[i])) {
    throw new Error(`${label} dimensions ${companion.dims.join('x')} do not match primary ${primary.dims.join('x')}.`);
  }
  const [nx, ny, nz] = primary.dims;
  const corners = [
    [0, 0, 0],
    [nx - 1, 0, 0],
    [0, ny - 1, 0],
    [0, 0, nz - 1],
    [nx - 1, ny - 1, 0],
    [nx - 1, 0, nz - 1],
    [0, ny - 1, nz - 1],
    [nx - 1, ny - 1, nz - 1],
  ];
  const a1 = primary.affine;
  const a2 = companion.affine;
  for (const [i, j, k] of corners) {
    let distSq = 0;
    for (let r = 0; r < 3; r += 1) {
      const p1 = a1[r][0] * i + a1[r][1] * j + a1[r][2] * k + a1[r][3];
      const p2 = a2[r][0] * i + a2[r][1] * j + a2[r][2] * k + a2[r][3];
      const diff = p1 - p2;
      if (!Number.isFinite(diff)) {
        throw new Error(`${label} has a non-finite spatial transform.`);
      }
      distSq += diff * diff;
    }
    const dist = Math.sqrt(distSq);
    if (dist > maxCornerErrorMm) {
      const precision = isNumeric ? 2 : 4;
      throw new Error(
        `${label} spatial grid is misaligned with primary image (corner displacement ${dist.toFixed(precision)} mm > ${maxCornerErrorMm} mm).`,
      );
    }
  }
}

/**
 * Verify that a 2D/in-plane companion slice matches the primary volume's in-plane dimensions
 * and physical corner coordinates (used by phase-contrast flow).
 */
export function assertAlignedInPlaneCompanion(primary, companion, label = 'Companion volume', opts = {}) {
  const maxCornerErrorMm = opts.maxCornerErrorMm ?? 0.01;
  if (companion.dims[0] !== primary.dims[0] || companion.dims[1] !== primary.dims[1]) {
    throw new Error(
      `${label} in-plane dimensions ${companion.dims[0]}x${companion.dims[1]} do not match primary ${primary.dims[0]}x${primary.dims[1]}.`,
    );
  }
  const [nx, ny] = primary.dims;
  const corners = [
    [0, 0, 0],
    [nx - 1, 0, 0],
    [0, ny - 1, 0],
    [nx - 1, ny - 1, 0],
  ];
  const a1 = primary.affine;
  const a2 = companion.affine;
  for (const [i, j, k] of corners) {
    let distSq = 0;
    for (let r = 0; r < 3; r += 1) {
      const p1 = a1[r][0] * i + a1[r][1] * j + a1[r][2] * k + a1[r][3];
      const p2 = a2[r][0] * i + a2[r][1] * j + a2[r][2] * k + a2[r][3];
      const diff = p1 - p2;
      if (!Number.isFinite(diff)) {
        throw new Error(`${label} has a non-finite spatial transform.`);
      }
      distSq += diff * diff;
    }
    const dist = Math.sqrt(distSq);
    if (dist > maxCornerErrorMm) {
      throw new Error(
        `${label} in-plane spatial grid is misaligned with primary image (corner displacement ${dist.toFixed(4)} mm > ${maxCornerErrorMm} mm).`,
      );
    }
  }
}

/** Validate that every voxel holds a finite integer label in `0..maxLabel`, returning a Uint16Array. */
export function validateIntegerLabels(data, label = 'ROI mask', maxLabel = 65535) {
  const out = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (!Number.isFinite(v) || v < 0 || v > maxLabel || Math.abs(v - Math.round(v)) > 1e-4) {
      throw new Error(`${label} must contain finite integer labels in 0..${maxLabel} (got ${v} at index ${i}).`);
    }
    out[i] = Math.round(v);
  }
  return out;
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Parse a strictly formatted finite decimal string (rejects trailing garbage or non-numbers). */
export function parseStrictDecimal(raw, name) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || !STRICT_DECIMAL_RE.test(trimmed)) {
    throw new Error(`${name} must be a finite decimal number (got "${raw}").`);
  }
  const v = Number(trimmed);
  if (!Number.isFinite(v)) {
    throw new Error(`${name} must be finite (got "${raw}").`);
  }
  return v;
}
