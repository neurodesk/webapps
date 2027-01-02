/**
 * Exact O(N) 3D anisotropic Euclidean Distance Transform (Felzenszwalb & Huttenlocher 2012)
 * and bilaminar (Deep vs. Superficial) articular cartilage depth stratification.
 */
import { EDT_INF as INF, computeSquaredEdt3D } from '@neurodesk/image-ops/edt';

export { computeSquaredEdt3D };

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
