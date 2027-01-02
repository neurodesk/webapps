// Exact O(N) anisotropic 1D and 3D Euclidean Distance Transform
// (Felzenszwalb & Huttenlocher 2012, Theory of Computing 8:415-428).
// Pure ES module, zero dependencies.

export const EDT_INF = 1e30;

function edt1dHot(f, n, stepSq, out, v, z, inf) {
  const halfInf = inf * 0.5;
  let first = -1;
  for (let q = 0; q < n; q += 1) {
    if (f[q] < halfInf) {
      first = q;
      break;
    }
  }
  if (first < 0) {
    for (let q = 0; q < n; q += 1) out[q] = inf;
    return;
  }

  let k = 0;
  v[0] = first;
  z[0] = -Infinity;
  z[1] = Infinity;
  const twoStepSq = 2 * stepSq;

  for (let q = first + 1; q < n; q += 1) {
    const fq = f[q];
    if (fq >= halfInf) continue;
    const qq = fq + q * q * stepSq;
    let s;
    while (true) {
      const r = v[k];
      s = (qq - (f[r] + r * r * stepSq)) / (twoStepSq * (q - r));
      if (s <= z[k]) {
        k -= 1;
      } else {
        break;
      }
    }
    k += 1;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }

  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1] < q) k += 1;
    const r = v[k];
    const dq = q - r;
    out[q] = dq * dq * stepSq + f[r];
  }
}

/**
 * 1D exact lower envelope of parabolas: min_q (f[q] + stepSq * (p - q)^2) in O(n) time.
 * Supports arbitrary physical squared spacing `stepSq` and handles all-INF lines safely.
 */
export function edt1dSquared(f, n, stepSq, out, vBuf = null, zBuf = null, inf = EDT_INF) {
  edt1dHot(f, n, stepSq, out, vBuf ?? new Int32Array(n), zBuf ?? new Float64Array(n + 1), inf);
}

function normalizeSpacing(spacing) {
  if (Array.isArray(spacing) || ArrayBuffer.isView(spacing)) {
    return [spacing[0] ?? 1, spacing[1] ?? 1, spacing[2] ?? 1];
  }
  if (spacing && typeof spacing === 'object') {
    return [spacing.dx ?? 1, spacing.dy ?? 1, spacing.dz ?? 1];
  }
  return [1, 1, 1];
}

function runEdt3dPasses(distSq, nx, ny, nz, dx, dy, dz, inf) {
  const maxDim = Math.max(nx, ny, nz);
  const fBuf = new Float64Array(maxDim);
  const outBuf = new Float64Array(maxDim);
  const vBuf = new Int32Array(maxDim);
  const zBuf = new Float64Array(maxDim + 1);
  const sliceSize = nx * ny;

  if (nx > 1) {
    const dx2 = dx * dx;
    for (let z = 0; z < nz; z += 1) {
      const zOff = z * sliceSize;
      for (let y = 0; y < ny; y += 1) {
        const rowOff = zOff + y * nx;
        for (let x = 0; x < nx; x += 1) fBuf[x] = distSq[rowOff + x];
        edt1dHot(fBuf, nx, dx2, outBuf, vBuf, zBuf, inf);
        for (let x = 0; x < nx; x += 1) distSq[rowOff + x] = outBuf[x];
      }
    }
  }

  if (ny > 1) {
    const dy2 = dy * dy;
    for (let z = 0; z < nz; z += 1) {
      const zOff = z * sliceSize;
      for (let x = 0; x < nx; x += 1) {
        for (let y = 0; y < ny; y += 1) fBuf[y] = distSq[zOff + y * nx + x];
        edt1dHot(fBuf, ny, dy2, outBuf, vBuf, zBuf, inf);
        for (let y = 0; y < ny; y += 1) distSq[zOff + y * nx + x] = outBuf[y];
      }
    }
  }

  if (nz > 1) {
    const dz2 = dz * dz;
    for (let y = 0; y < ny; y += 1) {
      const yOff = y * nx;
      for (let x = 0; x < nx; x += 1) {
        const colOff = yOff + x;
        for (let z = 0; z < nz; z += 1) fBuf[z] = distSq[z * sliceSize + colOff];
        edt1dHot(fBuf, nz, dz2, outBuf, vBuf, zBuf, inf);
        for (let z = 0; z < nz; z += 1) distSq[z * sliceSize + colOff] = outBuf[z];
      }
    }
  }
}

/**
 * Exact 3D anisotropic squared Euclidean Distance Transform in NIfTI Fortran order
 * (`x + nx * (y + ny * z)`).
 *
 * Options:
 * - `seedIsZero` (default `true`): when `true`, truthy mask voxels are zero-distance seeds;
 *   when `false`, falsy/background voxels are zero-distance seeds (like `scipy.ndimage.distance_transform_edt`).
 * - `float32` (default `false`): return `Float32Array` instead of `Float64Array`.
 * - `inf` (default `EDT_INF`): sentinel squared distance when no seeds exist.
 */
export function computeSquaredEdt3D(
  mask,
  dims,
  spacing = [1, 1, 1],
  { seedIsZero = true, float32 = false, inf = EDT_INF } = {},
) {
  const [nx, ny, nz] = dims;
  const [dx, dy, dz] = normalizeSpacing(spacing);
  const total = nx * ny * nz;
  const distSq = float32 ? new Float32Array(total) : new Float64Array(total);

  let zeroCount = 0;
  if (seedIsZero) {
    for (let i = 0; i < total; i += 1) {
      if (mask[i]) {
        distSq[i] = 0;
        zeroCount += 1;
      } else {
        distSq[i] = inf;
      }
    }
  } else {
    for (let i = 0; i < total; i += 1) {
      if (mask[i]) {
        distSq[i] = inf;
      } else {
        distSq[i] = 0;
        zeroCount += 1;
      }
    }
  }
  if (zeroCount === 0 || zeroCount === total) {
    return distSq;
  }

  runEdt3dPasses(distSq, nx, ny, nz, dx, dy, dz, inf);
  return distSq;
}

/**
 * Exact anisotropic 3D Euclidean Distance Transform matching
 * `scipy.ndimage.distance_transform_edt(mask, sampling=spacing)`.
 * Background (falsy) voxels have distance 0; foreground (truthy) voxels receive
 * physical distance to the nearest background voxel (or 0 if no background exists).
 */
export function euclideanDistanceTransform3D(
  mask,
  dims,
  spacing = [1, 1, 1],
  { float32 = false, seedIsZero = false } = {},
) {
  const dist = computeSquaredEdt3D(mask, dims, spacing, { seedIsZero, float32 });
  const halfInf = EDT_INF * 0.5;
  for (let i = 0; i < dist.length; i += 1) {
    const val = dist[i];
    dist[i] = val > 0 && val < halfInf ? Math.sqrt(val) : 0;
  }
  return dist;
}

/**
 * Open-boundary squared EDT returning `{ distSq: Float64Array | null, hasBackground: boolean }`
 * for local-thickness / trabecular analysis (zero at background voxels `fg[i] === 0`).
 */
export function edt3dSquaredMm(fg, dims, spacingMm) {
  const [nx, ny, nz] = dims;
  const [dx, dy, dz] = normalizeSpacing(spacingMm);
  const total = nx * ny * nz;
  const distSq = new Float64Array(total);
  let bgCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (fg[i]) {
      distSq[i] = EDT_INF;
    } else {
      distSq[i] = 0;
      bgCount += 1;
    }
  }
  if (bgCount === 0) return { distSq: null, hasBackground: false };
  if (bgCount < total) runEdt3dPasses(distSq, nx, ny, nz, dx, dy, dz, EDT_INF);
  return { distSq, hasBackground: true };
}

/** Float32 interior Euclidean distance (mm) from mask voxels to nearest outside voxel. */
export function interiorDistanceTransformMm(mask, dims, spacingMm = [1, 1, 1]) {
  return euclideanDistanceTransform3D(mask, dims, spacingMm, { float32: true, seedIsZero: false });
}
