// Affine grid alignment, RAS/LAS flip detection, integer-offset crop alignment,
// and world-mm trilinear / nearest-neighbor resampling to a target MNI152 prior grid.

const AFFINE_TOL = 1e-4;

export function invertAffine4(affine) {
  const a = [
    [affine[0][0], affine[0][1], affine[0][2], affine[0][3], 1, 0, 0, 0],
    [affine[1][0], affine[1][1], affine[1][2], affine[1][3], 0, 1, 0, 0],
    [affine[2][0], affine[2][1], affine[2][2], affine[2][3], 0, 0, 1, 0],
    [0, 0, 0, 1, 0, 0, 0, 1],
  ];
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    let best = Math.abs(a[col][col]);
    for (let r = col + 1; r < 4; r++) {
      const v = Math.abs(a[r][col]);
      if (v > best) {
        best = v;
        pivot = r;
      }
    }
    if (best < 1e-12) return null;
    if (pivot !== col) {
      const tmp = a[col];
      a[col] = a[pivot];
      a[pivot] = tmp;
    }
    const diag = a[col][col];
    for (let j = 0; j < 8; j++) a[col][j] /= diag;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = a[r][col];
      if (f === 0) continue;
      for (let j = 0; j < 8; j++) a[r][j] -= f * a[col][j];
    }
  }
  return a.map((row) => row.slice(4));
}

export function multiplyAffine4(a, b) {
  const out = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 1],
  ];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      out[r][c] =
        a[r][0] * b[0][c] +
        a[r][1] * b[1][c] +
        a[r][2] * b[2][c] +
        a[r][3] * b[3][c];
    }
  }
  return out;
}

function close(a, b, tol = AFFINE_TOL) {
  return Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
}

function isDiagonalAffine(aff) {
  return (
    Math.abs(aff[0][1]) <= AFFINE_TOL &&
    Math.abs(aff[0][2]) <= AFFINE_TOL &&
    Math.abs(aff[1][0]) <= AFFINE_TOL &&
    Math.abs(aff[1][2]) <= AFFINE_TOL &&
    Math.abs(aff[2][0]) <= AFFINE_TOL &&
    Math.abs(aff[2][1]) <= AFFINE_TOL
  );
}

export function voxelSizesFromAffine(aff) {
  const colNorm = (c) => Math.hypot(aff[0][c], aff[1][c], aff[2][c]);
  return [colNorm(0), colNorm(1), colNorm(2)];
}

/**
 * Compute world-mm bounding box overlap fraction between input grid and prior grid.
 * Used as a sanity check to warn/reject volumes clearly outside MNI152 space.
 */
export function computeFovOverlapFraction(inDims, inAffine, priorDims, priorAffine) {
  const invIn = invertAffine4(inAffine);
  if (!invIn) return 0;
  const map = multiplyAffine4(invIn, priorAffine);
  const [px, py, pz] = priorDims;
  const [ix, iy, iz] = inDims;
  // Subsample stride 2 for fast overlap estimate
  let total = 0;
  let inside = 0;
  for (let z = 0; z < pz; z += 2) {
    for (let y = 0; y < py; y += 2) {
      for (let x = 0; x < px; x += 2) {
        total++;
        const sx = map[0][0] * x + map[0][1] * y + map[0][2] * z + map[0][3];
        const sy = map[1][0] * x + map[1][1] * y + map[1][2] * z + map[1][3];
        const sz = map[2][0] * x + map[2][1] * y + map[2][2] * z + map[2][3];
        if (sx >= -0.5 && sx <= ix - 0.5 && sy >= -0.5 && sy <= iy - 0.5 && sz >= -0.5 && sz <= iz - 0.5) {
          inside++;
        }
      }
    }
  }
  return total > 0 ? inside / total : 0;
}

/**
 * Classify how an input NIfTI grid aligns with the prior MNI152 grid:
 *   - "exact": identical dims and affine.
 *   - "flip-x": identical dims, RAS<->LAS x-flip (matches upstream Functionnectome flipLR).
 *   - "integer-offset": same diagonal voxel size, exact integer voxel shift (e.g. SPM 2mm crop).
 *   - "resample-required": different resolution or oblique affine (requires explicit confirmation).
 */
export function classifyGridAlignment(inDims, inAffine, priorDims, priorAffine) {
  const sameDims =
    inDims[0] === priorDims[0] &&
    inDims[1] === priorDims[1] &&
    inDims[2] === priorDims[2];

  if (sameDims) {
    let exact = true;
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 4; c++) {
        if (!close(inAffine[r][c], priorAffine[r][c])) exact = false;
      }
    }
    if (exact) {
      return { kind: "exact", flipLR: false, overlapFraction: 1 };
    }

    // Check exact RAS<->LAS x-flip: row 0 negated, rows 1 & 2 identical.
    let flipX = true;
    for (let c = 0; c < 4; c++) {
      if (!close(inAffine[0][c], -priorAffine[0][c])) flipX = false;
      if (!close(inAffine[1][c], priorAffine[1][c])) flipX = false;
      if (!close(inAffine[2][c], priorAffine[2][c])) flipX = false;
    }
    if (flipX) {
      return { kind: "flip-x", flipLR: true, overlapFraction: 1 };
    }
  }

  const overlapFraction = computeFovOverlapFraction(inDims, inAffine, priorDims, priorAffine);

  if (isDiagonalAffine(inAffine) && isDiagonalAffine(priorAffine)) {
    const sameStep =
      close(Math.abs(inAffine[0][0]), Math.abs(priorAffine[0][0])) &&
      close(inAffine[1][1], priorAffine[1][1]) &&
      close(inAffine[2][2], priorAffine[2][2]);
    if (sameStep) {
      const invIn = invertAffine4(inAffine);
      if (invIn) {
        const map = multiplyAffine4(invIn, priorAffine);
        const flipLR = map[0][0] < 0;
        const ox = map[0][3];
        const oy = map[1][3];
        const oz = map[2][3];
        if (
          Math.abs(ox - Math.round(ox)) <= AFFINE_TOL &&
          Math.abs(oy - Math.round(oy)) <= AFFINE_TOL &&
          Math.abs(oz - Math.round(oz)) <= AFFINE_TOL
        ) {
          return {
            kind: "integer-offset",
            flipLR,
            offset: [Math.round(ox), Math.round(oy), Math.round(oz)],
            overlapFraction,
          };
        }
      }
    }
  }

  return {
    kind: "resample-required",
    flipLR: false,
    inVoxelSize: voxelSizesFromAffine(inAffine),
    priorVoxelSize: voxelSizesFromAffine(priorAffine),
    overlapFraction,
  };
}

/**
 * Resample a single 3D frame from input grid onto the prior grid via world-mm affine mapping.
 * Supports order=1 (trilinear, for BOLD / stat maps) and order=0 (nearest-neighbor, for masks).
 * Also builds fovMask (Uint8Array) marking target voxels inside the source FOV.
 */
export function buildResampler(inDims, inAffine, priorDims, priorAffine, { order = 1 } = {}) {
  const invIn = invertAffine4(inAffine);
  if (!invIn) throw new Error("Input NIfTI affine matrix is singular.");
  const map = multiplyAffine4(invIn, priorAffine);
  const [ix, iy, iz] = inDims;
  const [px, py, pz] = priorDims;
  const inSlice = ix * iy;
  const outNvox = px * py * pz;

  const m00 = map[0][0], m01 = map[0][1], m02 = map[0][2], m03 = map[0][3];
  const m10 = map[1][0], m11 = map[1][1], m12 = map[1][2], m13 = map[1][3];
  const m20 = map[2][0], m21 = map[2][1], m22 = map[2][2], m23 = map[2][3];

  const EPS = 1e-6;

  // Precompute FOV mask once for all frames.
  const fovMask = new Uint8Array(outNvox);
  let inFovCount = 0;
  let idx = 0;
  for (let z = 0; z < pz; z++) {
    for (let y = 0; y < py; y++) {
      for (let x = 0; x < px; x++, idx++) {
        const sx = m00 * x + m01 * y + m02 * z + m03;
        const sy = m10 * x + m11 * y + m12 * z + m13;
        const sz = m20 * x + m21 * y + m22 * z + m23;
        if (
          sx >= -EPS &&
          sx <= ix - 1 + EPS &&
          sy >= -EPS &&
          sy <= iy - 1 + EPS &&
          sz >= -EPS &&
          sz <= iz - 1 + EPS
        ) {
          fovMask[idx] = 1;
          inFovCount++;
        }
      }
    }
  }

  function resampleFrame(inFrame, out = new Float32Array(outNvox)) {
    out.fill(0);
    let outIdx = 0;
    if (order === 0) {
      for (let z = 0; z < pz; z++) {
        for (let y = 0; y < py; y++) {
          for (let x = 0; x < px; x++, outIdx++) {
            const sx = Math.round(m00 * x + m01 * y + m02 * z + m03);
            const sy = Math.round(m10 * x + m11 * y + m12 * z + m13);
            const sz = Math.round(m20 * x + m21 * y + m22 * z + m23);
            if (sx >= 0 && sx < ix && sy >= 0 && sy < iy && sz >= 0 && sz < iz) {
              out[outIdx] = inFrame[sx + sy * ix + sz * inSlice];
            }
          }
        }
      }
      return out;
    }

    // Order 1: exact trilinear interpolation (matches scipy.ndimage.affine_transform / nibabel order=1, mode='constant', cval=0).
    for (let z = 0; z < pz; z++) {
      for (let y = 0; y < py; y++) {
        for (let x = 0; x < px; x++, outIdx++) {
          let sx = m00 * x + m01 * y + m02 * z + m03;
          let sy = m10 * x + m11 * y + m12 * z + m13;
          let sz = m20 * x + m21 * y + m22 * z + m23;
          if (
            sx < -EPS ||
            sx > ix - 1 + EPS ||
            sy < -EPS ||
            sy > iy - 1 + EPS ||
            sz < -EPS ||
            sz > iz - 1 + EPS
          ) {
            continue;
          }
          if (sx < 0) sx = 0;
          else if (sx > ix - 1) sx = ix - 1;
          if (sy < 0) sy = 0;
          else if (sy > iy - 1) sy = iy - 1;
          if (sz < 0) sz = 0;
          else if (sz > iz - 1) sz = iz - 1;
          const x0 = Math.floor(sx);
          const y0 = Math.floor(sy);
          const z0 = Math.floor(sz);
          const x1 = x0 + 1 < ix ? x0 + 1 : x0;
          const y1 = y0 + 1 < iy ? y0 + 1 : y0;
          const z1 = z0 + 1 < iz ? z0 + 1 : z0;
          const fx = sx - x0;
          const fy = sy - y0;
          const fz = sz - z0;
          const wx0 = 1 - fx;
          const wy0 = 1 - fy;
          const wz0 = 1 - fz;

          const z0Off = z0 * inSlice;
          const z1Off = z1 * inSlice;
          const y0Off = y0 * ix;
          const y1Off = y1 * ix;

          const c000 = inFrame[x0 + y0Off + z0Off];
          const c100 = inFrame[x1 + y0Off + z0Off];
          const c010 = inFrame[x0 + y1Off + z0Off];
          const c110 = inFrame[x1 + y1Off + z0Off];
          const c001 = inFrame[x0 + y0Off + z1Off];
          const c101 = inFrame[x1 + y0Off + z1Off];
          const c011 = inFrame[x0 + y1Off + z1Off];
          const c111 = inFrame[x1 + y1Off + z1Off];

          const c00 = c000 * wx0 + c100 * fx;
          const c10 = c010 * wx0 + c110 * fx;
          const c01 = c001 * wx0 + c101 * fx;
          const c11 = c011 * wx0 + c111 * fx;
          const c0 = c00 * wy0 + c10 * fy;
          const c1 = c01 * wy0 + c11 * fy;
          out[outIdx] = Math.fround(c0 * wz0 + c1 * fz);
        }
      }
    }
    return out;
  }

  return { fovMask, inFovCount, resampleFrame };
}
