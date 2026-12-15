// Exact 3D anisotropic Euclidean Distance Transform (Felzenszwalb & Huttenlocher 2012)
// and Hildebrand & Rüegsegger (1997) sphere-fitting 3D local thickness / separation.

export const DEFAULT_MAX_PAINT_VISITS = 8_000_000_000;
const EDT_INF = 1e30;

/**
 * 1D exact lower envelope of parabolas f[q] + stepSq * (x - q)^2 (Felzenszwalb & Huttenlocher 2012).
 */
function edt1dAniso(f, n, stepSq, d, v, z) {
  let first = -1;
  for (let q = 0; q < n; q++) {
    if (f[q] < EDT_INF * 0.5) {
      first = q;
      break;
    }
  }
  if (first < 0) {
    for (let q = 0; q < n; q++) d[q] = EDT_INF;
    return;
  }

  let k = 0;
  v[0] = first;
  z[0] = -Infinity;
  z[1] = Infinity;
  const twoStepSq = 2 * stepSq;

  for (let q = first + 1; q < n; q++) {
    const fq = f[q];
    if (fq >= EDT_INF * 0.5) continue;
    const qq = fq + q * q * stepSq;
    let s;
    while (true) {
      const r = v[k];
      s = (qq - (f[r] + r * r * stepSq)) / (twoStepSq * (q - r));
      if (s <= z[k]) {
        k--;
      } else {
        break;
      }
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }

  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const r = v[k];
    const dq = q - r;
    d[q] = dq * dq * stepSq + f[r];
  }
}

/**
 * Exact 3D anisotropic squared Euclidean Distance Transform in mm^2 (Float64Array).
 * Open-boundary convention: voxels outside the grid are NOT zero-distance background walls.
 * Foreground voxels (`fg[i] !== 0`) receive squared distance to the nearest background voxel (`fg[j] === 0`).
 * If there are no background voxels anywhere in the grid, returns `{ distSq: null, hasBackground: false }`.
 */
export function edt3dSquaredMm(fg, dims, spacingMm) {
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const { dx, dy, dz } = spacingMm;
  const distSq = new Float64Array(N);

  let bgCount = 0;
  for (let i = 0; i < N; i++) {
    if (fg[i]) {
      distSq[i] = EDT_INF;
    } else {
      distSq[i] = 0;
      bgCount++;
    }
  }
  if (bgCount === 0) {
    return { distSq: null, hasBackground: false };
  }

  const maxDim = Math.max(nx, ny, nz);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);
  const xy = nx * ny;

  // Pass 1: X axis
  const dx2 = dx * dx;
  for (let zc = 0; zc < nz; zc++) {
    const zOff = zc * xy;
    for (let yc = 0; yc < ny; yc++) {
      const base = zOff + yc * nx;
      for (let xc = 0; xc < nx; xc++) f[xc] = distSq[base + xc];
      edt1dAniso(f, nx, dx2, d, v, z);
      for (let xc = 0; xc < nx; xc++) distSq[base + xc] = d[xc];
    }
  }

  // Pass 2: Y axis
  const dy2 = dy * dy;
  for (let zc = 0; zc < nz; zc++) {
    const zOff = zc * xy;
    for (let xc = 0; xc < nx; xc++) {
      const base = zOff + xc;
      for (let yc = 0; yc < ny; yc++) f[yc] = distSq[base + yc * nx];
      edt1dAniso(f, ny, dy2, d, v, z);
      for (let yc = 0; yc < ny; yc++) distSq[base + yc * nx] = d[yc];
    }
  }

  // Pass 3: Z axis
  const dz2 = dz * dz;
  for (let yc = 0; yc < ny; yc++) {
    const yOff = yc * nx;
    for (let xc = 0; xc < nx; xc++) {
      const base = yOff + xc;
      for (let zc = 0; zc < nz; zc++) f[zc] = distSq[base + zc * xy];
      edt1dAniso(f, nz, dz2, d, v, z);
      for (let zc = 0; zc < nz; zc++) distSq[base + zc * xy] = d[zc];
    }
  }

  return { distSq, hasBackground: true };
}

/**
 * Compute exact Hildebrand & Rüegsegger (1997) 3D local thickness diameter map (in mm) for foreground `fg`.
 * Uses exact Float64 anisotropic EDT, lossless 26-neighbor triangle-inequality pruning,
 * post-EDT work budget enforcement, and strict open-ball inclusion (`distSqMm < rSq - 1e-12`).
 *
 * `centerMask` (optional Uint8Array): restricts eligible sphere centers (e.g., to VOI on pre-masked scans).
 */
export function computeLocalThicknessMm(
  fg,
  dims,
  spacingMm,
  { centerMask = null, maxPaintVisits = DEFAULT_MAX_PAINT_VISITS, phaseLabel = 'thickness' } = {},
) {
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const xy = nx * ny;
  const { dx, dy, dz } = spacingMm;

  const edt = edt3dSquaredMm(fg, dims, spacingMm);
  if (!edt.hasBackground) {
    return {
      mapMm: new Float32Array(N),
      defined: false,
      maxRadiusMm: null,
      survivingCenters: 0,
      estimatedVisits: 0,
    };
  }

  const d2 = edt.distSq;
  const rMm = new Float64Array(N);
  let maxRadiusMm = 0;
  for (let i = 0; i < N; i++) {
    if (fg[i]) {
      const r = Math.sqrt(d2[i]);
      rMm[i] = r;
      if (r > maxRadiusMm) maxRadiusMm = r;
    }
  }

  // Precompute 26-neighbor offsets and exact physical step lengths for lossless triangle-inequality pruning
  const nbrOffX = [];
  const nbrOffY = [];
  const nbrOffZ = [];
  const nbrStep = [];
  for (let oz = -1; oz <= 1; oz++) {
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        if (ox === 0 && oy === 0 && oz === 0) continue;
        nbrOffX.push(ox);
        nbrOffY.push(oy);
        nbrOffZ.push(oz);
        nbrStep.push(Math.hypot(ox * dx, oy * dy, oz * dz));
      }
    }
  }

  const centers = [];
  let estimatedVisits = 0;
  const invDx = 1 / dx;
  const invDy = 1 / dy;
  const invDz = 1 / dz;

  for (let z = 0; z < nz; z++) {
    const zOff = z * xy;
    for (let y = 0; y < ny; y++) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x++) {
        const i = yOff + x;
        if (!fg[i]) continue;
        if (centerMask && !centerMask[i]) continue;
        const r = rMm[i];
        if (!(r > 0)) continue;

        let redundant = false;
        for (let k = 0; k < 26; k++) {
          const xx = x + nbrOffX[k];
          const yy = y + nbrOffY[k];
          const zz = z + nbrOffZ[k];
          if (xx < 0 || xx >= nx || yy < 0 || yy >= ny || zz < 0 || zz >= nz) continue;
          const q = zz * xy + yy * nx + xx;
          if (!fg[q]) continue;
          if (centerMask && !centerMask[q]) continue;
          // Exact sufficient containment: B(p, r_p) ⊂ B(q, r_q) whenever r_q >= r_p + ||q - p||
          if (rMm[q] >= r + nbrStep[k]) {
            redundant = true;
            break;
          }
        }
        if (!redundant) {
          centers.push(i);
          // Conservative discrete bound on the clipped 3D loop iterations (accurate even on extreme anisotropy)
          const rx = Math.ceil(r * invDx);
          const ry = Math.ceil(r * invDy);
          const rz = Math.ceil(r * invDz);
          const spanX = Math.min(nx - 1, x + rx) - Math.max(0, x - rx) + 1;
          const spanY = Math.min(ny - 1, y + ry) - Math.max(0, y - ry) + 1;
          const spanZ = Math.min(nz - 1, z + rz) - Math.max(0, z - rz) + 1;
          estimatedVisits += spanX * spanY * spanZ;
          if (estimatedVisits > maxPaintVisits) {
            throw new Error(
              `3D local ${phaseLabel} sphere painting exceeds the interactive browser work budget (>${(maxPaintVisits / 1e9).toFixed(1)}B discrete loop-bound visits; max radius ${(maxRadiusMm * 1000).toFixed(1)} µm). Crop the ROI or downsample the volume.`,
            );
          }
        }
      }
    }
  }

  // Sort surviving centers strictly descending by radius (tie-break deterministically by voxel index)
  centers.sort((a, b) => {
    const dr = d2[b] - d2[a];
    return dr !== 0 ? dr : a - b;
  });

  const outR = new Float64Array(N);
  const dx2 = dx * dx;
  const dy2 = dy * dy;
  const dz2 = dz * dz;

  for (let c = 0; c < centers.length; c++) {
    const idx = centers[c];
    const r = rMm[idx];
    const rSq = d2[idx];
    // Reject ULP-level rounding on exact boundary points (<= 16*eps ~ 3.55e-15) while preserving
    // strictly interior points (e.g. d = r * (1 - 1e-13) has rSq - d^2 = 2e-13 * rSq >> 16*eps * rSq).
    const rSqStrict = rSq * (1 - 16 * Number.EPSILON);
    const z = Math.floor(idx / xy);
    const rem = idx - z * xy;
    const y = Math.floor(rem / nx);
    const x = rem - y * nx;

    const rz = Math.ceil(r * invDz);
    const ry = Math.ceil(r * invDy);
    const z0 = z - rz < 0 ? 0 : z - rz;
    const z1 = z + rz >= nz ? nz - 1 : z + rz;
    const y0 = y - ry < 0 ? 0 : y - ry;
    const y1 = y + ry >= ny ? ny - 1 : y + ry;

    for (let zz = z0; zz <= z1; zz++) {
      const dzMm2 = (zz - z) * (zz - z) * dz2;
      if (dzMm2 >= rSqStrict) continue;
      const zOff = zz * xy;
      for (let yy = y0; yy <= y1; yy++) {
        const dyMm2 = (yy - y) * (yy - y) * dy2;
        if (dyMm2 + dzMm2 >= rSqStrict) continue;
        const remMm2 = rSqStrict - (dyMm2 + dzMm2);
        const maxDx = Math.ceil(Math.sqrt(remMm2) * invDx);
        const x0 = x - maxDx < 0 ? 0 : x - maxDx;
        const x1 = x + maxDx >= nx ? nx - 1 : x + maxDx;
        const row = zOff + yy * nx;
        for (let xx = x0; xx <= x1; xx++) {
          const dxMm2 = (xx - x) * (xx - x) * dx2;
          if (dxMm2 + dyMm2 + dzMm2 < rSqStrict) {
            const p = row + xx;
            if (outR[p] < r) outR[p] = r;
          }
        }
      }
    }
  }

  // Convert radius to diameter (2 * r) in mm, masked strictly to foreground `fg`
  const mapMm = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if (fg[i]) mapMm[i] = 2.0 * outR[i];
  }

  return {
    mapMm,
    defined: true,
    maxRadiusMm,
    survivingCenters: centers.length,
    estimatedVisits: Math.round(estimatedVisits),
  };
}
