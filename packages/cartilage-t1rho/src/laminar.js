/**
 * Exact O(N) 3D anisotropic Euclidean Distance Transform (Felzenszwalb & Huttenlocher 2012)
 * and bilaminar (Deep vs. Superficial) articular cartilage depth stratification.
 */

const INF = 1e30;

/**
 * 1D squared Euclidean distance transform with physical spacing s (s2 = s * s).
 * f[0..n-1] holds input squared distances; out[0..n-1] receives output squared distances.
 */
function edt1dSquared(f, n, s2, out, vBuf, zBuf) {
  let k = 0;
  vBuf[0] = 0;
  zBuf[0] = -Infinity;
  zBuf[1] = Infinity;

  for (let q = 1; q < n; q += 1) {
    const fq = f[q];
    if (fq >= INF) continue;
    let s;
    while (true) {
      const vk = vBuf[k];
      const fvk = f[vk];
      if (fvk >= INF) {
        s = -Infinity;
      } else {
        s = ((fq + s2 * q * q) - (fvk + s2 * vk * vk)) / (2 * s2 * (q - vk));
      }
      if (s <= zBuf[k]) {
        k -= 1;
        if (k < 0) {
          k = 0;
          vBuf[0] = q;
          zBuf[0] = -Infinity;
          zBuf[1] = Infinity;
          break;
        }
      } else {
        k += 1;
        vBuf[k] = q;
        zBuf[k] = s;
        zBuf[k + 1] = Infinity;
        break;
      }
    }
  }

  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (zBuf[k + 1] < q) k += 1;
    const vk = vBuf[k];
    const fvk = f[vk];
    if (fvk >= INF) {
      out[q] = INF;
    } else {
      const dq = q - vk;
      out[q] = s2 * dq * dq + fvk;
    }
  }
}

/**
 * Compute exact 3D anisotropic squared Euclidean distance transform in physical mm^2
 * to all voxels where seedMask[idx] === 1 (zero distance at seeds, INF if no seeds exist).
 * Index layout matches NIfTI Fortran order: idx = x + nx * (y + ny * z).
 */
export function computeSquaredEdt3D(seedMask, dims, spacingMm) {
  const [nx, ny, nz] = dims;
  const [dx, dy, dz] = spacingMm;
  const total = nx * ny * nz;
  const distSq = new Float64Array(total);
  let seedCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (seedMask[i]) {
      distSq[i] = 0;
      seedCount += 1;
    } else {
      distSq[i] = INF;
    }
  }
  if (seedCount === 0) return distSq;

  const maxDim = Math.max(nx, ny, nz);
  const fBuf = new Float64Array(maxDim);
  const outBuf = new Float64Array(maxDim);
  const vBuf = new Int32Array(maxDim);
  const zBuf = new Float64Array(maxDim + 1);
  const sliceSize = nx * ny;

  // Pass 1: X axis
  if (nx > 1) {
    const dx2 = dx * dx;
    for (let z = 0; z < nz; z += 1) {
      const zOff = z * sliceSize;
      for (let y = 0; y < ny; y += 1) {
        const rowOff = zOff + y * nx;
        for (let x = 0; x < nx; x += 1) fBuf[x] = distSq[rowOff + x];
        edt1dSquared(fBuf, nx, dx2, outBuf, vBuf, zBuf);
        for (let x = 0; x < nx; x += 1) distSq[rowOff + x] = outBuf[x];
      }
    }
  }

  // Pass 2: Y axis
  if (ny > 1) {
    const dy2 = dy * dy;
    for (let z = 0; z < nz; z += 1) {
      const zOff = z * sliceSize;
      for (let x = 0; x < nx; x += 1) {
        for (let y = 0; y < ny; y += 1) fBuf[y] = distSq[zOff + y * nx + x];
        edt1dSquared(fBuf, ny, dy2, outBuf, vBuf, zBuf);
        for (let y = 0; y < ny; y += 1) distSq[zOff + y * nx + x] = outBuf[y];
      }
    }
  }

  // Pass 3: Z axis
  if (nz > 1) {
    const dz2 = dz * dz;
    for (let y = 0; y < ny; y += 1) {
      const yOff = y * nx;
      for (let x = 0; x < nx; x += 1) {
        const colOff = yOff + x;
        for (let z = 0; z < nz; z += 1) fBuf[z] = distSq[z * sliceSize + colOff];
        edt1dSquared(fBuf, nz, dz2, outBuf, vBuf, zBuf);
        for (let z = 0; z < nz; z += 1) distSq[z * sliceSize + colOff] = outBuf[z];
      }
    }
  }

  return distSq;
}

/**
 * Check whether a 3x3 or 4x4 affine matrix has orthogonal columns (no shear).
 * Returns max off-diagonal cosine magnitude.
 */
export function maxAffineShearCosine(affine) {
  if (!affine || affine.length < 3) return 0;
  const cols = [0, 1, 2].map((c) => [affine[0][c], affine[1][c], affine[2][c]]);
  const norms = cols.map((v) => Math.hypot(v[0], v[1], v[2]));
  let maxCos = 0;
  for (let i = 0; i < 3; i += 1) {
    for (let j = i + 1; j < 3; j += 1) {
      if (norms[i] <= 0 || norms[j] <= 0) continue;
      const dot = cols[i][0] * cols[j][0] + cols[i][1] * cols[j][1] + cols[i][2] * cols[j][2];
      const cos = Math.abs(dot) / (norms[i] * norms[j]);
      if (cos > maxCos) maxCos = cos;
    }
  }
  return maxCos;
}

/**
 * Compute per-compartment bilaminar depth stratification (1 = Deep, 2 = Superficial)
 * using exact Float64 squared distances so dBoneSq < dSurfSq is immune to sqrt ULP tie flips.
 */
export function computeLaminarZones({ cartMask, boneMask, dims, spacingMm, affine }) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const warnings = [];
  const zoneMap = new Uint8Array(total);
  const normDepthMap = new Float32Array(total);
  normDepthMap.fill(NaN);

  if (!cartMask || !boneMask) {
    return { applied: false, zoneMap, normDepthMap, warnings, equidistantTieCount: 0, overlapCount: 0 };
  }

  // Reject sheared grids where separable axis-aligned EDT would distort physical distances
  if (affine) {
    const shear = maxAffineShearCosine(affine);
    if (shear > 1e-3) {
      warnings.push(
        `Laminar depth analysis skipped: image affine has non-orthogonal shear (max cosine ${shear.toFixed(4)} > 0.001). Resample to an orthogonal grid first.`
      );
      return { applied: false, zoneMap, normDepthMap, warnings, equidistantTieCount: 0, overlapCount: 0 };
    }
  }

  const boneClean = new Uint8Array(total);
  const labelSet = new Set();
  let boneCount = 0;
  let overlapCount = 0;
  let borderTouchCount = 0;
  const sliceSize = nx * ny;

  for (let z = 0; z < nz; z += 1) {
    const zEdge = nz > 1 && (z === 0 || z === nz - 1);
    const zOff = z * sliceSize;
    for (let y = 0; y < ny; y += 1) {
      const yEdge = ny > 1 && (y === 0 || y === ny - 1);
      const rowOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const idx = rowOff + x;
        const c = cartMask[idx];
        const b = boneMask[idx] > 0;
        if (c > 0) {
          labelSet.add(c);
          if (b) overlapCount += 1;
          if (zEdge || yEdge || (nx > 1 && (x === 0 || x === nx - 1))) {
            borderTouchCount += 1;
          }
        } else if (b) {
          boneClean[idx] = 1;
          boneCount += 1;
        }
      }
    }
  }

  if (overlapCount > 0) {
    warnings.push(
      `${overlapCount} voxels overlapped between cartilage and bone masks; kept as cartilage and excluded from bone seeds.`
    );
  }
  if (borderTouchCount > 0) {
    warnings.push(
      `${borderTouchCount} cartilage voxels touch a volume boundary; surface distances near clipped edges may be biased.`
    );
  }
  if (boneCount === 0 || labelSet.size === 0) {
    warnings.push("Laminar depth analysis skipped: subchondral bone mask has no non-overlapping voxels.");
    return { applied: false, zoneMap, normDepthMap, warnings, equidistantTieCount: 0, overlapCount };
  }

  const dBoneSq = computeSquaredEdt3D(boneClean, dims, spacingMm);
  // Exclude ALL cartilage labels and bone from articular surface seeds so internal
  // ROI subdivisions within a continuous cartilage plate never create false surface boundaries.
  const surfSeed = new Uint8Array(total);
  let surfCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (cartMask[i] === 0 && !boneClean[i]) {
      surfSeed[i] = 1;
      surfCount += 1;
    }
  }
  if (surfCount === 0) {
    warnings.push("Laminar depth analysis skipped: no non-cartilage, non-bone articular surface voxels found.");
    return { applied: false, zoneMap, normDepthMap, warnings, equidistantTieCount: 0, overlapCount };
  }

  const dSurfSq = computeSquaredEdt3D(surfSeed, dims, spacingMm);
  let equidistantTieCount = 0;
  let anyAssigned = false;

  for (let i = 0; i < total; i += 1) {
    if (cartMask[i] <= 0) continue;
    const db2 = dBoneSq[i];
    const ds2 = dSurfSq[i];
    if (!(db2 < INF && ds2 < INF)) continue;
    const db = Math.sqrt(db2);
    const ds = Math.sqrt(ds2);
    const denom = db + ds;
    if (!(denom > 0)) continue;
    normDepthMap[i] = db / denom;
    // Compare squared distances directly (with tiny relative tie tol) to avoid sqrt ULP flips
    const relDiff = (db2 - ds2) / Math.max(db2, ds2, 1e-30);
    if (Math.abs(relDiff) <= 1e-12) {
      equidistantTieCount += 1;
      zoneMap[i] = 2; // Equidistant voxels assigned to Superficial (>= 0.5)
    } else {
      zoneMap[i] = db2 < ds2 ? 1 : 2;
    }
    anyAssigned = true;
  }

  return {
    applied: anyAssigned,
    zoneMap,
    normDepthMap,
    warnings,
    equidistantTieCount,
    overlapCount,
  };
}
