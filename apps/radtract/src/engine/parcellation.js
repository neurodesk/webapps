// RadTract tract parcellation and bundle envelope engine.
// Port of MIC-DKFZ/radtract (Apache-2.0): parcellation.py and tractdensity.py,
// plus mask-only geodesic along-tract parcellation when streamlines are not provided.

import { applyAffinePoint, invert4 } from "./streamlines.js";
import { fitRbfSvcMultiClass, predictRbfSvcMultiClass } from "./svm.js";

const MAX_AUTO_PARCELS = 64;
const MAX_HYPERPLANE_CENTROIDS = 1200;

/**
 * Exact port of radtract.parcellation.estimate_num_parcels.
 * Estimates the number of parcels targeting ~numVoxels voxels along the tract direction.
 */
export function estimateNumParcels(streamlines, voxelSize, numVoxels = 5) {
  if (!streamlines?.length) throw new Error("No streamlines found.");
  const avgSpacing = (voxelSize[0] + voxelSize[1] + voxelSize[2]) / 3;
  let totalVoxelsPassed = 0;
  for (let sIdx = 0; sIdx < streamlines.length; sIdx += 1) {
    const pts = streamlines[sIdx];
    const nPts = pts.length / 3;
    let len = 0;
    for (let j = 0; j < nPts - 1; j += 1) {
      const dx = pts[j * 3] - pts[(j + 1) * 3];
      const dy = pts[j * 3 + 1] - pts[(j + 1) * 3 + 1];
      const dz = pts[j * 3 + 2] - pts[(j + 1) * 3 + 2];
      len += Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    totalVoxelsPassed += len / avgSpacing;
  }
  const meanVoxels = totalVoxelsPassed / streamlines.length;
  const numParcels = Math.ceil(meanVoxels / numVoxels);
  if (numParcels < 3) {
    if (numVoxels > 2) {
      return estimateNumParcels(streamlines, voxelSize, numVoxels - 1);
    }
    return Math.max(1, numParcels);
  }
  return Math.min(MAX_AUTO_PARCELS, numParcels);
}

/**
 * Resample a single streamline (Float32Array/Float64Array of length 3 * n) to nbPoints
 * equally spaced along arc length, matching DIPY ResampleFeature(nb_points).
 */
export function resampleStreamline(pts, nbPoints) {
  const nPts = pts.length / 3;
  const out = new Float64Array(nbPoints * 3);
  if (nPts === 0) return out;
  if (nPts === 1 || nbPoints === 1) {
    for (let k = 0; k < nbPoints; k += 1) {
      out[k * 3] = pts[0];
      out[k * 3 + 1] = pts[1];
      out[k * 3 + 2] = pts[2];
    }
    return out;
  }

  const cumLen = new Float64Array(nPts);
  for (let i = 1; i < nPts; i += 1) {
    const dx = pts[i * 3] - pts[(i - 1) * 3];
    const dy = pts[i * 3 + 1] - pts[(i - 1) * 3 + 1];
    const dz = pts[i * 3 + 2] - pts[(i - 1) * 3 + 2];
    cumLen[i] = cumLen[i - 1] + Math.hypot(dx, dy, dz);
  }
  const totalLen = cumLen[nPts - 1];
  if (totalLen === 0) {
    for (let k = 0; k < nbPoints; k += 1) {
      out[k * 3] = pts[0];
      out[k * 3 + 1] = pts[1];
      out[k * 3 + 2] = pts[2];
    }
    return out;
  }

  const step = totalLen / (nbPoints - 1);
  out[0] = pts[0];
  out[1] = pts[1];
  out[2] = pts[2];
  let seg = 0;
  for (let k = 1; k < nbPoints - 1; k += 1) {
    const target = k * step;
    while (seg < nPts - 2 && cumLen[seg + 1] < target) seg += 1;
    const segLen = cumLen[seg + 1] - cumLen[seg];
    const t = segLen > 0 ? (target - cumLen[seg]) / segLen : 0;
    out[k * 3] = pts[seg * 3] + t * (pts[(seg + 1) * 3] - pts[seg * 3]);
    out[k * 3 + 1] = pts[seg * 3 + 1] + t * (pts[(seg + 1) * 3 + 1] - pts[seg * 3 + 1]);
    out[k * 3 + 2] = pts[seg * 3 + 2] + t * (pts[(seg + 1) * 3 + 2] - pts[seg * 3 + 2]);
  }
  out[(nbPoints - 1) * 3] = pts[(nPts - 1) * 3];
  out[(nbPoints - 1) * 3 + 1] = pts[(nPts - 1) * 3 + 1];
  out[(nbPoints - 1) * 3 + 2] = pts[(nPts - 1) * 3 + 2];
  return out;
}

export function flipStreamline(pts) {
  const nPts = pts.length / 3;
  const out = new pts.constructor(pts.length);
  for (let i = 0; i < nPts; i += 1) {
    const j = nPts - 1 - i;
    out[i * 3] = pts[j * 3];
    out[i * 3 + 1] = pts[j * 3 + 1];
    out[i * 3 + 2] = pts[j * 3 + 2];
  }
  return out;
}

/**
 * Exact port of radtract.parcellation.is_flipped (MDF direct vs flipped squared distance).
 */
export function isFlipped(s, ref) {
  const nPts = s.length / 3;
  let dDirect = 0;
  let dFlipped = 0;
  for (let i = 0; i < nPts; i += 1) {
    const rx = ref[i * 3];
    const ry = ref[i * 3 + 1];
    const rz = ref[i * 3 + 2];
    const ax = s[i * 3] - rx;
    const ay = s[i * 3 + 1] - ry;
    const az = s[i * 3 + 2] - rz;
    dDirect += ax * ax + ay * ay + az * az;

    const j = nPts - 1 - i;
    const bx = s[j * 3] - rx;
    const by = s[j * 3 + 1] - ry;
    const bz = s[j * 3 + 2] - rz;
    dFlipped += bx * bx + by * by + bz * bz;
  }
  return dDirect >= dFlipped;
}

/**
 * Average pointwise Euclidean distance (direct & flipped) with early exit for QuickBundles MDF.
 */
function mdfDistanceEarly(a, b, nbPoints, limitSum) {
  let dDir = 0;
  let dFlip = 0;
  let dirAlive = true;
  let flipAlive = true;
  for (let i = 0; i < nbPoints; i += 1) {
    const bi = i * 3;
    const bx = b[bi];
    const by = b[bi + 1];
    const bz = b[bi + 2];
    if (dirAlive) {
      const dx1 = a[bi] - bx;
      const dy1 = a[bi + 1] - by;
      const dz1 = a[bi + 2] - bz;
      dDir += Math.sqrt(dx1 * dx1 + dy1 * dy1 + dz1 * dz1);
      if (dDir >= limitSum) dirAlive = false;
    }
    if (flipAlive) {
      const aj = (nbPoints - 1 - i) * 3;
      const dx2 = a[aj] - bx;
      const dy2 = a[aj + 1] - by;
      const dz2 = a[aj + 2] - bz;
      dFlip += Math.sqrt(dx2 * dx2 + dy2 * dy2 + dz2 * dz2);
      if (dFlip >= limitSum) flipAlive = false;
    }
    if (!dirAlive && !flipAlive) return null;
  }
  if (dirAlive && (!flipAlive || dDir <= dFlip)) {
    return { sum: dDir, flipped: false };
  }
  if (flipAlive) {
    return { sum: dFlip, flipped: true };
  }
  return null;
}

/**
 * Port of DIPY QuickBundles(threshold, AveragePointwiseEuclideanMetric(ResampleFeature(nbPoints))).
 * Returns an array of Float64Array centroids (each length nbPoints * 3).
 */
export function quickBundles(streamlines, threshold, nbPoints, preResampled = null) {
  const resampled = preResampled || streamlines.map((s) => resampleStreamline(s, nbPoints));
  const centroids = [];
  const counts = [];
  const len3 = nbPoints * 3;
  const threshSum = threshold * nbPoints;

  for (let sIdx = 0; sIdx < resampled.length; sIdx += 1) {
    const s = resampled[sIdx];
    let bestIdx = -1;
    let bestSum = threshSum;
    let bestFlip = false;

    for (let cIdx = 0; cIdx < centroids.length; cIdx += 1) {
      const hit = mdfDistanceEarly(s, centroids[cIdx], nbPoints, bestSum);
      if (hit && hit.sum < bestSum) {
        bestSum = hit.sum;
        bestIdx = cIdx;
        bestFlip = hit.flipped;
      }
    }

    if (bestIdx >= 0) {
      const c = centroids[bestIdx];
      const n = counts[bestIdx];
      const inv = 1 / (n + 1);
      if (!bestFlip) {
        for (let k = 0; k < len3; k += 1) {
          c[k] = (c[k] * n + s[k]) * inv;
        }
      } else {
        for (let i = 0; i < nbPoints; i += 1) {
          const j = nbPoints - 1 - i;
          c[i * 3] = (c[i * 3] * n + s[j * 3]) * inv;
          c[i * 3 + 1] = (c[i * 3 + 1] * n + s[j * 3 + 1]) * inv;
          c[i * 3 + 2] = (c[i * 3 + 2] * n + s[j * 3 + 2]) * inv;
        }
      }
      counts[bestIdx] = n + 1;
    } else {
      centroids.push(new Float64Array(s));
      counts.push(1);
    }
  }
  return centroids;
}

/**
 * Exact 3D KD-tree nearest-neighbor lookup for start-region voxel coordinates.
 */
function buildVoxelDistanceLookup(maskData, dims) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const coords = [];
  for (let z = 0; z < nz; z += 1) {
    const zOff = z * xy;
    for (let y = 0; y < ny; y += 1) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        if (maskData[yOff + x] > 0) coords.push(x, y, z);
      }
    }
  }
  if (coords.length === 0) throw new Error("Start region mask is empty (contains no nonzero voxels).");
  const pts = new Float64Array(coords);
  const n = pts.length / 3;
  const order = new Int32Array(n);
  for (let i = 0; i < n; i += 1) order[i] = i;

  // Build balanced 3D KD-tree with leaf size 16
  function build(lo, hi, depth) {
    const count = hi - lo;
    if (count <= 16) return { leaf: true, lo, hi };
    const axis = depth % 3;
    const mid = (lo + hi) >> 1;
    // Partial quickselect around mid
    let l = lo, r = hi - 1;
    while (l < r) {
      const pivotVal = pts[order[(l + r) >> 1] * 3 + axis];
      let i = l, j = r;
      while (i <= j) {
        while (pts[order[i] * 3 + axis] < pivotVal) i += 1;
        while (pts[order[j] * 3 + axis] > pivotVal) j -= 1;
        if (i <= j) {
          const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
          i += 1; j -= 1;
        }
      }
      if (j < mid) l = i;
      if (mid < i) r = j;
    }
    const splitVal = pts[order[mid] * 3 + axis];
    return {
      leaf: false,
      axis,
      splitVal,
      left: build(lo, mid, depth + 1),
      right: build(mid, hi, depth + 1),
    };
  }

  const root = build(0, n, 0);

  return function nearestDist(px, py, pz) {
    let bestSq = Infinity;
    const q = [px, py, pz];
    function search(node) {
      if (node.leaf) {
        for (let k = node.lo; k < node.hi; k += 1) {
          const idx = order[k] * 3;
          const dx = pts[idx] - px;
          const dy = pts[idx + 1] - py;
          const dz = pts[idx + 2] - pz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestSq) bestSq = d2;
        }
        return;
      }
      const diff = q[node.axis] - node.splitVal;
      const first = diff <= 0 ? node.left : node.right;
      const second = diff <= 0 ? node.right : node.left;
      search(first);
      if (diff * diff < bestSq) search(second);
    }
    search(root);
    return Math.sqrt(bestSq);
  };
}

/**
 * Exact port of radtract.parcellation.reorient_streamlines.
 */
export function reorientStreamlines(
  streamlines,
  { startRegion = null, referenceStreamline = null, checkStartEnd = true } = {},
) {
  if (!startRegion && !referenceStreamline) {
    throw new Error("Provide either a start region mask or a reference streamline for reorientation.");
  }

  if (startRegion) {
    const invAff = invert4(startRegion.affine);
    const nearestDist = buildVoxelDistanceLookup(startRegion.data, startRegion.dims);
    const oriented = [];
    let countWrong = 0;
    for (let i = 0; i < streamlines.length; i += 1) {
      const s = streamlines[i];
      const nPts = s.length / 3;
      const sVox = applyAffinePoint(invAff, s[0], s[1], s[2]);
      const eVox = applyAffinePoint(invAff, s[(nPts - 1) * 3], s[(nPts - 1) * 3 + 1], s[(nPts - 1) * 3 + 2]);
      const ds = nearestDist(sVox[0], sVox[1], sVox[2]);
      const de = nearestDist(eVox[0], eVox[1], eVox[2]);
      if (checkStartEnd && ds < 1.5 && de < 1.5) {
        countWrong += 1;
        continue;
      }
      if (ds < de) oriented.push(s);
      else oriented.push(flipStreamline(s));
    }
    if (checkStartEnd && streamlines.length > 0 && (100 * countWrong) / streamlines.length > 95) {
      throw new Error("More than 95% of streamlines start and end in the same start region.");
    }
    return { streamlines: oriented, removedSameEnd: countWrong };
  }

  const nbPoints = referenceStreamline.length / 3;
  const oriented = [];
  for (let i = 0; i < streamlines.length; i += 1) {
    const s = streamlines[i];
    const res = s.length === referenceStreamline.length ? s : resampleStreamline(s, nbPoints);
    if (isFlipped(res, referenceStreamline)) oriented.push(flipStreamline(s));
    else oriented.push(s);
  }
  return { streamlines: oriented, removedSameEnd: 0 };
}

/**
 * 3D 6-connected binary dilation matching skimage.morphology.binary_dilation default footprint.
 */
export function binaryDilation3D(mask, dims) {
  const [nx, ny, nz] = dims;
  const out = new Uint8Array(mask.length);
  const xy = nx * ny;
  for (let z = 0; z < nz; z += 1) {
    const zOff = z * xy;
    for (let y = 0; y < ny; y += 1) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const idx = yOff + x;
        if (
          mask[idx] ||
          (x > 0 && mask[idx - 1]) ||
          (x + 1 < nx && mask[idx + 1]) ||
          (y > 0 && mask[idx - nx]) ||
          (y + 1 < ny && mask[idx + nx]) ||
          (z > 0 && mask[idx - xy]) ||
          (z + 1 < nz && mask[idx + xy])
        ) {
          out[idx] = 1;
        }
      }
    }
  }
  return out;
}

/**
 * 3D 6-connected binary erosion matching skimage.morphology.binary_erosion default footprint.
 */
export function binaryErosion3D(mask, dims) {
  const [nx, ny, nz] = dims;
  const out = new Uint8Array(mask.length);
  const xy = nx * ny;
  for (let z = 0; z < nz; z += 1) {
    const zOff = z * xy;
    for (let y = 0; y < ny; y += 1) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const idx = yOff + x;
        if (!mask[idx]) continue;
        // skimage binary_erosion pads border with 1 (True) for binary_closing? Actually
        // skimage.morphology.binary_closing pads with 0 (default mode='constant', cval=0) on dilation,
        // and erosion pads with 1 (border_value=True in scipy/skimage erosion). Wait: skimage binary_erosion
        // uses border_value=False -> edge voxels are eroded if neighbor is out of bounds unless inside!
        const xm = x === 0 || mask[idx - 1];
        const xp = x + 1 === nx || mask[idx + 1];
        const ym = y === 0 || mask[idx - nx];
        const yp = y + 1 === ny || mask[idx + nx];
        const zm = z === 0 || mask[idx - xy];
        const zp = z + 1 === nz || mask[idx + xy];
        if (xm && xp && ym && yp && zm && zp) out[idx] = 1;
      }
    }
  }
  return out;
}

export function binaryClosing3D(mask, dims) {
  return binaryErosion3D(binaryDilation3D(mask, dims), dims);
}

/**
 * Slab-method line segment vs axis-aligned box intersection (matches vtkBox.IntersectWithLine).
 */
function segmentIntersectsBox(x0, y0, z0, x1, y1, z1, minX, maxX, minY, maxY, minZ, maxZ) {
  let tmin = 0.0;
  let tmax = 1.0;

  const dx = x1 - x0;
  if (Math.abs(dx) < 1e-12) {
    if (x0 < minX || x0 > maxX) return false;
  } else {
    const inv = 1 / dx;
    let t1 = (minX - x0) * inv;
    let t2 = (maxX - x0) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }

  const dy = y1 - y0;
  if (Math.abs(dy) < 1e-12) {
    if (y0 < minY || y0 > maxY) return false;
  } else {
    const inv = 1 / dy;
    let t1 = (minY - y0) * inv;
    let t2 = (maxY - y0) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }

  const dz = z1 - z0;
  if (Math.abs(dz) < 1e-12) {
    if (z0 < minZ || z0 > maxZ) return false;
  } else {
    const inv = 1 / dz;
    let t1 = (minZ - z0) * inv;
    let t2 = (maxZ - z0) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  return true;
}

/**
 * Exact port of radtract.tractdensity.tract_envelope (binary tract envelope from streamlines).
 */
export function computeTractEnvelope(streamlines, dims, affine, { doClosing = false } = {}) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const mask = new Uint8Array(nx * ny * nz);
  const invAff = invert4(affine);

  const m00 = invAff[0][0], m01 = invAff[0][1], m02 = invAff[0][2], m03 = invAff[0][3];
  const m10 = invAff[1][0], m11 = invAff[1][1], m12 = invAff[1][2], m13 = invAff[1][3];
  const m20 = invAff[2][0], m21 = invAff[2][1], m22 = invAff[2][2], m23 = invAff[2][3];

  for (let sIdx = 0; sIdx < streamlines.length; sIdx += 1) {
    const pts = streamlines[sIdx];
    const nPts = pts.length / 3;
    if (nPts < 2) continue;

    let x0 = m00 * pts[0] + m01 * pts[1] + m02 * pts[2] + m03;
    let y0 = m10 * pts[0] + m11 * pts[1] + m12 * pts[2] + m13;
    let z0 = m20 * pts[0] + m21 * pts[1] + m22 * pts[2] + m23;
    let ix0 = Math.round(x0);
    let iy0 = Math.round(y0);
    let iz0 = Math.round(z0);

    for (let j = 1; j < nPts; j += 1) {
      const px = pts[j * 3];
      const py = pts[j * 3 + 1];
      const pz = pts[j * 3 + 2];
      const x1 = m00 * px + m01 * py + m02 * pz + m03;
      const y1 = m10 * px + m11 * py + m12 * pz + m13;
      const z1 = m20 * px + m21 * py + m22 * pz + m23;
      const ix1 = Math.round(x1);
      const iy1 = Math.round(y1);
      const iz1 = Math.round(z1);

      if (ix0 === ix1 && iy0 === iy1 && iz0 === iz1) {
        if (ix0 >= 0 && ix0 < nx && iy0 >= 0 && iy0 < ny && iz0 >= 0 && iz0 < nz) {
          mask[ix0 + iy0 * nx + iz0 * xy] = 1;
        }
      } else {
        const xLo = Math.max(0, Math.min(ix0, ix1));
        const xHi = Math.min(nx - 1, Math.max(ix0, ix1));
        const yLo = Math.max(0, Math.min(iy0, iy1));
        const yHi = Math.min(ny - 1, Math.max(iy0, iy1));
        const zLo = Math.max(0, Math.min(iz0, iz1));
        const zHi = Math.min(nz - 1, Math.max(iz0, iz1));
        for (let x = xLo; x <= xHi; x += 1) {
          for (let y = yLo; y <= yHi; y += 1) {
            for (let z = zLo; z <= zHi; z += 1) {
              const idx = x + y * nx + z * xy;
              if (mask[idx]) continue;
              if (segmentIntersectsBox(x0, y0, z0, x1, y1, z1, x - 0.5, x + 0.5, y - 0.5, y + 0.5, z - 0.5, z + 0.5)) {
                mask[idx] = 1;
              }
            }
          }
        }
      }
      x0 = x1; y0 = y1; z0 = z1;
      ix0 = ix1; iy0 = iy1; iz0 = iz1;
    }
  }
  return doClosing ? binaryClosing3D(mask, dims) : mask;
}

/**
 * 26-neighbor majority-vote outlier removal matching radtract.parcellation postprocess=True.
 */
export function postprocessParcellation(data, dims) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const out = new Uint8Array(data.length);
  const counts = new Int32Array(256);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const idx = x + y * nx + z * xy;
        if (data[idx] === 0) continue;
        counts.fill(0);
        let bestLabel = Infinity;
        let bestCount = 0;
        for (let dz = -1; dz <= 1; dz += 1) {
          const nzIdx = z + dz;
          if (nzIdx < 0 || nzIdx >= nz) continue;
          for (let dy = -1; dy <= 1; dy += 1) {
            const nyIdx = y + dy;
            if (nyIdx < 0 || nyIdx >= ny) continue;
            for (let dx = -1; dx <= 1; dx += 1) {
              const nxIdx = x + dx;
              if (nxIdx < 0 || nxIdx >= nx) continue;
              const lbl = data[nxIdx + nyIdx * nx + nzIdx * xy];
              if (lbl > 0) {
                const c = ++counts[lbl];
                if (c > bestCount || (c === bestCount && lbl < bestLabel)) {
                  bestCount = c;
                  bestLabel = lbl;
                }
              }
            }
          }
        }
        out[idx] = bestCount > 0 ? bestLabel : data[idx];
      }
    }
  }
  return out;
}

/**
 * Parcellate streamlines into voxel-space parcels (exact port of radtract.parcellation.parcellate_tract).
 * Supports parcellationType: 'hyperplane' | 'centerline'.
 */
export function parcellateStreamlines({
  streamlines,
  dims,
  affine,
  voxelSize,
  binaryEnvelope = null,
  startRegion = null,
  numParcels = null,
  parcellationType = "hyperplane",
  dilateEnvelope = false,
  closeEnvelope = true,
  postprocess = false,
  onProgress = null,
}) {
  if (!streamlines?.length) throw new Error("No streamlines provided for parcellation.");
  if (parcellationType !== "hyperplane" && parcellationType !== "centerline") {
    throw new Error(`Unsupported parcellation type: ${parcellationType}`);
  }

  const resolvedParcels = numParcels && numParcels >= 1
    ? Math.round(numParcels)
    : estimateNumParcels(streamlines, voxelSize, 5);

  onProgress?.(0.05, "Building binary tract envelope…");
  let envelope = binaryEnvelope
    ? Uint8Array.from(binaryEnvelope, (v) => (v > 0 ? 1 : 0))
    : computeTractEnvelope(streamlines, dims, affine, { doClosing: false });

  if (dilateEnvelope) envelope = binaryDilation3D(envelope, dims);
  if (closeEnvelope) envelope = binaryClosing3D(envelope, dims);

  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const envIndices = [];
  const envWorld = [];
  for (let z = 0; z < nz; z += 1) {
    const zOff = z * xy;
    for (let y = 0; y < ny; y += 1) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const idx = yOff + x;
        if (envelope[idx] > 0) {
          envIndices.push(idx);
          const w = applyAffinePoint(affine, x, y, z);
          envWorld.push(w[0], w[1], w[2]);
        }
      }
    }
  }
  if (envIndices.length === 0) {
    throw new Error("Tract envelope contains no nonzero voxels overlapping the reference image grid.");
  }

  const envWorldCoords = new Float64Array(envWorld);
  const parcellation = new Uint8Array(nx * ny * nz);

  if (resolvedParcels === 1) {
    for (let i = 0; i < envIndices.length; i += 1) parcellation[envIndices[i]] = 1;
    return {
      parcellation,
      labels: [1],
      numParcels: 1,
      requestedParcels: 1,
      parcellationType,
      envelopeVoxels: envIndices.length,
      reducedFibers: streamlines.length,
      removedSameEnd: 0,
      svmConvergence: null,
    };
  }

  onProgress?.(0.15, "Reorienting streamlines…");
  let referenceStreamline = null;
  if (!startRegion) {
    referenceStreamline = quickBundles(streamlines, 9999.0, resolvedParcels)[0];
  }
  const { streamlines: oriented, removedSameEnd } = reorientStreamlines(streamlines, {
    startRegion,
    referenceStreamline,
  });
  if (oriented.length === 0) {
    throw new Error("No oriented streamlines remain after start-region filtering.");
  }

  let reducedFibers = oriented.length;
  let svmConvergence = null;
  if (parcellationType === "hyperplane") {
    onProgress?.(0.25, "Clustering streamlines with QuickBundles…");
    const preResampled = oriented.map((s) => resampleStreamline(s, resolvedParcels));
    let threshold = 20.0;
    let reduced = null;
    let numCentroids = 0;
    while (numCentroids < 500 && threshold > 2.0) {
      reduced = quickBundles(oriented, threshold, resolvedParcels, preResampled);
      threshold *= 0.9;
      numCentroids = reduced.length;
    }
    if (reduced.length > MAX_HYPERPLANE_CENTROIDS) {
      // Deterministic strided downsampling keeps SVM binary subproblems bounded in browser memory
      const capped = [];
      const stride = reduced.length / MAX_HYPERPLANE_CENTROIDS;
      for (let k = 0; k < MAX_HYPERPLANE_CENTROIDS; k += 1) {
        capped.push(reduced[Math.floor(k * stride)]);
      }
      reduced = capped;
      numCentroids = reduced.length;
    }
    reducedFibers = numCentroids;
    const { streamlines: orientedReduced } = reorientStreamlines(reduced, {
      startRegion,
      referenceStreamline,
    });

    const nTrain = orientedReduced.length * resolvedParcels;
    const trainCoords = new Float64Array(nTrain * 3);
    const trainLabels = new Int32Array(nTrain);
    let ptr = 0;
    for (let r = 0; r < orientedReduced.length; r += 1) {
      const sl = orientedReduced[r];
      for (let p = 0; p < resolvedParcels; p += 1) {
        trainCoords[ptr * 3] = sl[p * 3];
        trainCoords[ptr * 3 + 1] = sl[p * 3 + 1];
        trainCoords[ptr * 3 + 2] = sl[p * 3 + 2];
        trainLabels[ptr] = p + 1;
        ptr += 1;
      }
    }

    onProgress?.(0.35, `Fitting hyperplane RBF-SVM on ${nTrain.toLocaleString()} tract points…`);
    const svc = fitRbfSvcMultiClass(trainCoords, trainLabels, {
      C: 1.0,
      tol: 1e-3,
      onProgress: (frac) => onProgress?.(0.35 + frac * 0.45, "Fitting hyperplane RBF-SVM…"),
    });
    svmConvergence = svc.convergence;

    onProgress?.(0.82, `Predicting ${envIndices.length.toLocaleString()} voxel parcel labels…`);
    const preds = predictRbfSvcMultiClass(svc, envWorldCoords);
    for (let i = 0; i < envIndices.length; i += 1) {
      parcellation[envIndices[i]] = preds[i];
    }
  } else {
    onProgress?.(0.35, "Computing tract centerline…");
    let centerline = quickBundles(oriented, 9999.0, resolvedParcels)[0];
    centerline = reorientStreamlines([centerline], {
      startRegion,
      referenceStreamline,
      checkStartEnd: false,
    }).streamlines[0];

    onProgress?.(0.65, "Assigning voxels to nearest centerline parcel…");
    for (let i = 0; i < envIndices.length; i += 1) {
      const wx = envWorldCoords[i * 3];
      const wy = envWorldCoords[i * 3 + 1];
      const wz = envWorldCoords[i * 3 + 2];
      let bestP = 0;
      let bestD2 = Infinity;
      for (let p = 0; p < resolvedParcels; p += 1) {
        const dx = wx - centerline[p * 3];
        const dy = wy - centerline[p * 3 + 1];
        const dz = wz - centerline[p * 3 + 2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestP = p;
        }
      }
      parcellation[envIndices[i]] = bestP + 1;
    }
  }

  const finalMap = postprocess ? postprocessParcellation(parcellation, dims) : parcellation;
  const occupied = new Set();
  for (let i = 0; i < envIndices.length; i += 1) {
    if (finalMap[envIndices[i]] > 0) occupied.add(finalMap[envIndices[i]]);
  }
  const labels = Array.from(occupied).sort((a, b) => a - b);
  onProgress?.(1.0, "Parcellation complete");
  return {
    parcellation: finalMap,
    labels,
    numParcels: labels.length,
    requestedParcels: resolvedParcels,
    parcellationType,
    envelopeVoxels: envIndices.length,
    reducedFibers,
    removedSameEnd,
    svmConvergence,
  };
}

// 26-connected offsets and physical distances for mask-only geodesic along-tract parcellation
function make26Offsets(voxelSize) {
  const offsets = [];
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        offsets.push([dx, dy, dz, Math.hypot(dx * voxelSize[0], dy * voxelSize[1], dz * voxelSize[2])]);
      }
    }
  }
  return offsets;
}

/**
 * Min-heap priority queue for Dijkstra geodesic distance inside a binary tract mask.
 */
class MinHeap {
  constructor() {
    this.keys = [];
    this.vals = [];
  }
  push(key, val) {
    this.keys.push(key);
    this.vals.push(val);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= this.keys[i]) break;
      const tk = this.keys[p]; this.keys[p] = this.keys[i]; this.keys[i] = tk;
      const tv = this.vals[p]; this.vals[p] = this.vals[i]; this.vals[i] = tv;
      i = p;
    }
  }
  pop() {
    const topKey = this.keys[0];
    const topVal = this.vals[0];
    const lastK = this.keys.pop();
    const lastV = this.vals.pop();
    if (this.keys.length > 0) {
      this.keys[0] = lastK;
      this.vals[0] = lastV;
      let i = 0;
      const n = this.keys.length;
      while (true) {
        let s = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && this.keys[l] < this.keys[s]) s = l;
        if (r < n && this.keys[r] < this.keys[s]) s = r;
        if (s === i) break;
        const tk = this.keys[i]; this.keys[i] = this.keys[s]; this.keys[s] = tk;
        const tv = this.vals[i]; this.vals[i] = this.vals[s]; this.vals[s] = tv;
        i = s;
      }
    }
    return [topKey, topVal];
  }
  get size() {
    return this.keys.length;
  }
}

/**
 * Partition a binary white-matter tract mask into N along-tract parcels via 3D geodesic
 * distance from the start region (or from the principal-axis endpoint when no start mask is given).
 */
export function parcellateBinaryMask({
  maskData,
  dims,
  affine,
  voxelSize,
  numParcels = 10,
  startRegion = null,
}) {
  const [nx, ny, nz] = dims;
  const xy = nx * ny;
  const total = nx * ny * nz;
  const mask = Uint8Array.from(maskData, (v) => (v > 0 ? 1 : 0));

  const voxels = [];
  for (let i = 0; i < total; i += 1) {
    if (mask[i]) voxels.push(i);
  }
  if (voxels.length === 0) throw new Error("Tract mask is empty.");

  // Validate 26-connectivity of the entire binary mask from a single voxel before any early return
  const offsets = make26Offsets(voxelSize);
  {
    const visited = new Uint8Array(total);
    const queue = new Int32Array(voxels.length);
    let head = 0;
    let tail = 0;
    visited[voxels[0]] = 1;
    queue[tail++] = voxels[0];
    while (head < tail) {
      const cur = queue[head++];
      const cz = Math.floor(cur / xy);
      const rem = cur - cz * xy;
      const cy = Math.floor(rem / nx);
      const cx = rem - cy * nx;
      for (let o = 0; o < offsets.length; o += 1) {
        const xx = cx + offsets[o][0];
        const yy = cy + offsets[o][1];
        const zz = cz + offsets[o][2];
        if (xx < 0 || xx >= nx || yy < 0 || yy >= ny || zz < 0 || zz >= nz) continue;
        const nIdx = xx + yy * nx + zz * xy;
        if (!mask[nIdx] || visited[nIdx]) continue;
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
    if (tail !== voxels.length) {
      throw new Error(
        `Tract mask is disconnected (${voxels.length - tail} voxel(s) outside the primary 26-connected component). Keep a single connected component or supply a tractogram.`,
      );
    }
  }

  const explicitParcels = numParcels && numParcels >= 1 ? Math.min(255, Math.round(numParcels)) : 0;
  const parcellation = new Uint8Array(total);
  if (explicitParcels === 1) {
    for (const idx of voxels) parcellation[idx] = 1;
    return {
      parcellation,
      labels: [1],
      numParcels: 1,
      requestedParcels: 1,
      parcellationType: "geodesic",
      envelopeVoxels: voxels.length,
      reducedFibers: 0,
      removedSameEnd: 0,
      svmConvergence: null,
    };
  }

  // Determine seed voxels
  const seeds = [];
  if (startRegion) {
    for (const idx of voxels) {
      if (startRegion.data[idx] > 0) seeds.push(idx);
    }
    if (seeds.length === 0) {
      // Find tract voxel closest to start region
      const nearestDist = buildVoxelDistanceLookup(startRegion.data, startRegion.dims);
      let bestIdx = voxels[0];
      let bestD = Infinity;
      for (const idx of voxels) {
        const z = Math.floor(idx / xy);
        const rem = idx - z * xy;
        const y = Math.floor(rem / nx);
        const x = rem - y * nx;
        const d = nearestDist(x, y, z);
        if (d < bestD) { bestD = d; bestIdx = idx; }
      }
      seeds.push(bestIdx);
    }
  } else {
    // Principal axis tip via power iteration on centered world coordinates
    let mx = 0, my = 0, mz = 0;
    const world = new Float64Array(voxels.length * 3);
    for (let i = 0; i < voxels.length; i += 1) {
      const idx = voxels[i];
      const z = Math.floor(idx / xy);
      const rem = idx - z * xy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      const w = applyAffinePoint(affine, x, y, z);
      world[i * 3] = w[0]; world[i * 3 + 1] = w[1]; world[i * 3 + 2] = w[2];
      mx += w[0]; my += w[1]; mz += w[2];
    }
    mx /= voxels.length; my /= voxels.length; mz /= voxels.length;
    let c00 = 0, c01 = 0, c02 = 0, c11 = 0, c12 = 0, c22 = 0;
    for (let i = 0; i < voxels.length; i += 1) {
      const dx = world[i * 3] - mx;
      const dy = world[i * 3 + 1] - my;
      const dz = world[i * 3 + 2] - mz;
      c00 += dx * dx; c01 += dx * dy; c02 += dx * dz;
      c11 += dy * dy; c12 += dy * dz; c22 += dz * dz;
    }
    let vx = 1, vy = 0.5, vz = 0.25;
    for (let it = 0; it < 30; it += 1) {
      const nxv = c00 * vx + c01 * vy + c02 * vz;
      const nyv = c01 * vx + c11 * vy + c12 * vz;
      const nzv = c02 * vx + c12 * vy + c22 * vz;
      const norm = Math.hypot(nxv, nyv, nzv) || 1;
      vx = nxv / norm; vy = nyv / norm; vz = nzv / norm;
    }
    let minProj = Infinity;
    let minIdx = voxels[0];
    for (let i = 0; i < voxels.length; i += 1) {
      const p = (world[i * 3] - mx) * vx + (world[i * 3 + 1] - my) * vy + (world[i * 3 + 2] - mz) * vz;
      if (p < minProj) { minProj = p; minIdx = voxels[i]; }
    }
    seeds.push(minIdx);
  }

  // Dijkstra 26-connected geodesic distance
  const dist = new Float64Array(total);
  dist.fill(Infinity);
  const heap = new MinHeap();
  for (const s of seeds) {
    dist[s] = 0;
    heap.push(0, s);
  }
  while (heap.size > 0) {
    const [d, idx] = heap.pop();
    if (d > dist[idx]) continue;
    const z = Math.floor(idx / xy);
    const rem = idx - z * xy;
    const y = Math.floor(rem / nx);
    const x = rem - y * nx;
    for (let o = 0; o < offsets.length; o += 1) {
      const [dx, dy, dz, step] = offsets[o];
      const xx = x + dx;
      const yy = y + dy;
      const zz = z + dz;
      if (xx < 0 || xx >= nx || yy < 0 || yy >= ny || zz < 0 || zz >= nz) continue;
      const nIdx = xx + yy * nx + zz * xy;
      if (!mask[nIdx]) continue;
      const nd = d + step;
      if (nd < dist[nIdx]) {
        dist[nIdx] = nd;
        heap.push(nd, nIdx);
      }
    }
  }

  // Reject disconnected tract masks and zero geodesic extent explicitly
  let maxDist = 0;
  let unreachable = 0;
  for (const idx of voxels) {
    if (!Number.isFinite(dist[idx])) {
      unreachable += 1;
    } else if (dist[idx] > maxDist) {
      maxDist = dist[idx];
    }
  }
  if (unreachable > 0) {
    throw new Error(
      `Tract mask has ${unreachable} disconnected voxel(s) unreachable from the start seed. Keep a single 26-connected component or supply a tractogram.`,
    );
  }
  if (maxDist <= 0) {
    throw new Error(
      "Tract mask has zero geodesic extent from the start region (the start region covers the entire tract). Provide a smaller start ROI or use 1 parcel.",
    );
  }

  const avgSpacing = (voxelSize[0] + voxelSize[1] + voxelSize[2]) / 3;
  const resolvedParcels = explicitParcels > 0
    ? explicitParcels
    : Math.max(1, Math.min(MAX_AUTO_PARCELS, Math.ceil(maxDist / (5 * avgSpacing))));

  const occupied = new Set();
  for (const idx of voxels) {
    const p = Math.min(resolvedParcels, Math.floor((dist[idx] / maxDist) * resolvedParcels) + 1);
    parcellation[idx] = p;
    occupied.add(p);
  }
  const labels = Array.from(occupied).sort((a, b) => a - b);

  return {
    parcellation,
    labels,
    numParcels: labels.length,
    requestedParcels: resolvedParcels,
    parcellationType: "geodesic",
    envelopeVoxels: voxels.length,
    reducedFibers: 0,
    removedSameEnd: 0,
    svmConvergence: null,
  };
}
