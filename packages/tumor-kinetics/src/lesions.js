/**
 * 3D connected-component extraction and voxel-center outer-envelope 2D axial
 * lesion morphometry (1D longest diameter + 2D perpendicular outer-envelope
 * span on the same axial slice, plus 3D orthogonal physical extents).
 *
 * Indexing convention: Fortran / NIfTI linear order idx = i + nx * (j + ny * k).
 */

import { voxelToWorld } from './geometry.js';

const TIE_REL_TOL = 1e-12;

/**
 * Extract 3D 26-connected components of a binary Uint8Array mask.
 * Returns an array of component descriptors carrying voxel indices and per-voxel
 * coordinates (Int32Array packed triples) plus 3D bounding box and centroid.
 */
export function extractComponents3D(binaryMask, geom) {
  const [nx, ny, nz] = geom.shape;
  const nxy = nx * ny;
  const total = nxy * nz;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(Math.min(total, 65536));
  const components = [];

  for (let k = 0; k < nz; k += 1) {
    const kOff = k * nxy;
    for (let j = 0; j < ny; j += 1) {
      const jkOff = kOff + j * nx;
      for (let i = 0; i < nx; i += 1) {
        const startIdx = jkOff + i;
        if (!binaryMask[startIdx] || visited[startIdx]) continue;

        visited[startIdx] = 1;
        let qBuf = queue;
        let head = 0;
        let tail = 0;
        qBuf[tail++] = startIdx;

        const voxelIndices = [];
        let sumI = 0;
        let sumJ = 0;
        let sumK = 0;
        let minI = i;
        let maxI = i;
        let minJ = j;
        let maxJ = j;
        let minK = k;
        let maxK = k;

        while (head < tail) {
          const cur = qBuf[head++];
          voxelIndices.push(cur);

          const ck = Math.floor(cur / nxy);
          const rem = cur - ck * nxy;
          const cj = Math.floor(rem / nx);
          const ci = rem - cj * nx;

          sumI += ci;
          sumJ += cj;
          sumK += ck;
          if (ci < minI) minI = ci;
          if (ci > maxI) maxI = ci;
          if (cj < minJ) minJ = cj;
          if (cj > maxJ) maxJ = cj;
          if (ck < minK) minK = ck;
          if (ck > maxK) maxK = ck;

          const kLo = ck > 0 ? ck - 1 : 0;
          const kHi = ck + 1 < nz ? ck + 1 : nz - 1;
          const jLo = cj > 0 ? cj - 1 : 0;
          const jHi = cj + 1 < ny ? cj + 1 : ny - 1;
          const iLo = ci > 0 ? ci - 1 : 0;
          const iHi = ci + 1 < nx ? ci + 1 : nx - 1;

          for (let nk = kLo; nk <= kHi; nk += 1) {
            const nkOff = nk * nxy;
            for (let nj = jLo; nj <= jHi; nj += 1) {
              const njOff = nkOff + nj * nx;
              for (let ni = iLo; ni <= iHi; ni += 1) {
                const nIdx = njOff + ni;
                if (binaryMask[nIdx] && !visited[nIdx]) {
                  visited[nIdx] = 1;
                  if (tail >= qBuf.length) {
                    const grown = new Int32Array(qBuf.length * 2);
                    grown.set(qBuf);
                    qBuf = grown;
                  }
                  qBuf[tail++] = nIdx;
                }
              }
            }
          }
        }

        const count = voxelIndices.length;
        const meanI = sumI / count;
        const meanJ = sumJ / count;
        const meanK = sumK / count;
        const centroidMm = voxelToWorld(geom.affine, meanI, meanJ, meanK);

        components.push({
          voxelIndices: Int32Array.from(voxelIndices),
          voxelCount: count,
          volumeMl: count * geom.voxelVolumeMl,
          bbox: [minI, maxI, minJ, maxJ, minK, maxK],
          centroidVoxel: [meanI, meanJ, meanK],
          centroidMm,
        });
      }
    }
  }

  return components;
}

/**
 * Binary search lower bound in sorted Float64Array.
 */
function lowerBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Binary search upper bound in sorted Float64Array.
 */
function upperBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Compute perpendicular outer-envelope span W_perp orthogonal to unit vector
 * (ux, uy) across all pixels of a slice cross-section.
 */
function computePerpendicularSpan(allX, allY, bdyX, bdyY, ux, uy, m00, m01, m10, m11) {
  const nAll = allX.length;
  const du0 = Math.abs(m00 * ux + m10 * uy);
  const du1 = Math.abs(m01 * ux + m11 * uy);
  const deltaU = 0.5 * (du0 + du1) + 1e-9;

  // Project all pixels onto u (along L) and v (perpendicular to L)
  const uAll = new Float64Array(nAll);
  const vAll = new Float64Array(nAll);
  const order = new Int32Array(nAll);
  for (let a = 0; a < nAll; a += 1) {
    uAll[a] = allX[a] * ux + allY[a] * uy;
    vAll[a] = -allX[a] * uy + allY[a] * ux;
    order[a] = a;
  }
  order.sort((a, b) => uAll[a] - uAll[b]);
  const uSorted = new Float64Array(nAll);
  const vSorted = new Float64Array(nAll);
  for (let a = 0; a < nAll; a += 1) {
    const idx = order[a];
    uSorted[a] = uAll[idx];
    vSorted[a] = vAll[idx];
  }

  let bestW = 0;
  const nBdy = bdyX.length;
  for (let b = 0; b < nBdy; b += 1) {
    const uk = bdyX[b] * ux + bdyY[b] * uy;
    const lo = lowerBound(uSorted, uk - deltaU);
    const hi = upperBound(uSorted, uk + deltaU);
    if (hi > lo) {
      let vmin = vSorted[lo];
      let vmax = vmin;
      for (let t = lo + 1; t < hi; t += 1) {
        const vt = vSorted[t];
        if (vt < vmin) vmin = vt;
        if (vt > vmax) vmax = vt;
      }
      const span = vmax - vmin;
      if (span > bestW) bestW = span;
    }
  }
  return bestW;
}

/**
 * Measure a single 3D component's voxel-center outer-envelope 2D axial
 * morphometry and 3D physical orthogonal extents.
 *
 * Measurements operate on the full cross-section of the 3D component on each
 * axial slice so a ring-shaped lesion split into arcs on one slice is measured
 * by its outer envelope rather than broken into disconnected arcs.
 */
export function measureComponentMorphometry(comp, geom) {
  const [nx, ny] = geom.shape;
  const nxy = nx * ny;
  const ax = geom.axialAxis;
  const [uAx, vAx] = geom.inPlaneAxes;
  const { m00, m01, m10, m11 } = geom.planeBasis;

  // Group component voxels by axial slice index and compute 3D RAS extents
  const bySlice = new Map();
  let minWX = Infinity;
  let maxWX = -Infinity;
  let minWY = Infinity;
  let maxWY = -Infinity;
  let minWZ = Infinity;
  let maxWZ = -Infinity;

  const vox = comp.voxelIndices;
  for (let t = 0; t < vox.length; t += 1) {
    const idx = vox[t];
    const k = Math.floor(idx / nxy);
    const rem = idx - k * nxy;
    const j = Math.floor(rem / nx);
    const i = rem - j * nx;

    const coords = [i, j, k];
    const s = coords[ax];
    const pu = coords[uAx];
    const pv = coords[vAx];

    let list = bySlice.get(s);
    if (!list) {
      list = [];
      bySlice.set(s, list);
    }
    list.push(pu, pv);

    const w = voxelToWorld(geom.affine, i, j, k);
    if (w[0] < minWX) minWX = w[0];
    if (w[0] > maxWX) maxWX = w[0];
    if (w[1] < minWY) minWY = w[1];
    if (w[1] > maxWY) maxWY = w[1];
    if (w[2] < minWZ) minWZ = w[2];
    if (w[2] > maxWZ) maxWZ = w[2];
  }

  const slicesSorted = [...bySlice.keys()].sort((a, b) => a - b);
  const nSlices = slicesSorted.length;

  let recistL = 0;
  let recistW = 0;
  let recistSlice = slicesSorted[0] ?? -1;
  let recistHollowCenter = false;

  let ranoProduct = 0;
  let ranoL = 0;
  let ranoW = 0;
  let ranoSlice = slicesSorted[0] ?? -1;
  let ranoHollowCenter = false;

  for (let si = 0; si < slicesSorted.length; si += 1) {
    const s = slicesSorted[si];
    const pts = bySlice.get(s);
    const nPts = pts.length >>> 1;

    if (nPts < 2) {
      continue;
    }

    // Build compact local bounding box for fast 4-connected boundary extraction
    let minU = pts[0];
    let maxU = pts[0];
    let minV = pts[1];
    let maxV = pts[1];
    for (let p = 0; p < nPts; p += 1) {
      const pu = pts[2 * p];
      const pv = pts[2 * p + 1];
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
    const bw = maxU - minU + 1;
    const bh = maxV - minV + 1;
    const grid = new Uint8Array(bw * bh);
    for (let p = 0; p < nPts; p += 1) {
      const lu = pts[2 * p] - minU;
      const lv = pts[2 * p + 1] - minV;
      grid[lv * bw + lu] = 1;
    }

    const bdyU = [];
    const bdyV = [];
    for (let p = 0; p < nPts; p += 1) {
      const pu = pts[2 * p];
      const pv = pts[2 * p + 1];
      const lu = pu - minU;
      const lv = pv - minV;
      const isInterior =
        lu > 0 &&
        lu + 1 < bw &&
        lv > 0 &&
        lv + 1 < bh &&
        grid[lv * bw + (lu - 1)] &&
        grid[lv * bw + (lu + 1)] &&
        grid[(lv - 1) * bw + lu] &&
        grid[(lv + 1) * bw + lu];
      if (!isInterior) {
        bdyU.push(pu);
        bdyV.push(pv);
      }
    }

    const nBdy = bdyU.length;
    const bdyX = new Float64Array(nBdy);
    const bdyY = new Float64Array(nBdy);
    for (let b = 0; b < nBdy; b += 1) {
      bdyX[b] = bdyU[b] * m00 + bdyV[b] * m01;
      bdyY[b] = bdyU[b] * m10 + bdyV[b] * m11;
    }

    const allX = new Float64Array(nPts);
    const allY = new Float64Array(nPts);
    for (let p = 0; p < nPts; p += 1) {
      const pu = pts[2 * p];
      const pv = pts[2 * p + 1];
      allX[p] = pu * m00 + pv * m01;
      allY[p] = pu * m10 + pv * m11;
    }

    // Find max squared Euclidean distance and collect tied maximal pairs
    let maxD2 = 0;
    for (let a = 0; a < nBdy; a += 1) {
      const xa = bdyX[a];
      const ya = bdyY[a];
      for (let b = a + 1; b < nBdy; b += 1) {
        const dx = bdyX[b] - xa;
        const dy = bdyY[b] - ya;
        const d2 = dx * dx + dy * dy;
        if (d2 > maxD2) maxD2 = d2;
      }
    }

    if (!(maxD2 > 0)) continue;
    const threshD2 = maxD2 * (1 - TIE_REL_TOL);

    const tiedPairs = [];
    for (let a = 0; a < nBdy; a += 1) {
      const xa = bdyX[a];
      const ya = bdyY[a];
      for (let b = a + 1; b < nBdy; b += 1) {
        const dx = bdyX[b] - xa;
        const dy = bdyY[b] - ya;
        const d2 = dx * dx + dy * dy;
        if (d2 >= threshD2) {
          tiedPairs.push([a, b, d2]);
        }
      }
    }

    // Evaluate perpendicular span for each tied maximal pair; pick max W_perp
    let sliceL = Math.sqrt(maxD2);
    let sliceW = -1;
    let chosenA = tiedPairs[0][0];
    let chosenB = tiedPairs[0][1];

    for (let t = 0; t < tiedPairs.length; t += 1) {
      const [a, b, d2] = tiedPairs[t];
      const dist = Math.sqrt(d2);
      const ux = (bdyX[b] - bdyX[a]) / dist;
      const uy = (bdyY[b] - bdyY[a]) / dist;
      const wSpan = computePerpendicularSpan(
        allX,
        allY,
        bdyX,
        bdyY,
        ux,
        uy,
        m00,
        m01,
        m10,
        m11,
      );
      if (wSpan > sliceW + 1e-12) {
        sliceW = wSpan;
        sliceL = dist;
        chosenA = a;
        chosenB = b;
      }
    }

    // Check whether the midpoint of the longest diameter lies outside the mask
    const midU = Math.round(0.5 * (bdyU[chosenA] + bdyU[chosenB])) - minU;
    const midV = Math.round(0.5 * (bdyV[chosenA] + bdyV[chosenB])) - minV;
    const hollow =
      midU < 0 ||
      midU >= bw ||
      midV < 0 ||
      midV >= bh ||
      grid[midV * bw + midU] === 0;

    if (sliceL > recistL + 1e-12) {
      recistL = sliceL;
      recistW = sliceW;
      recistSlice = s;
      recistHollowCenter = hollow;
    }

    const prod = sliceL * sliceW;
    if (prod > ranoProduct + 1e-12) {
      ranoProduct = prod;
      ranoL = sliceL;
      ranoW = sliceW;
      ranoSlice = s;
      ranoHollowCenter = hollow;
    }
  }

  const extents3dMm = [
    Number.isFinite(minWX) ? maxWX - minWX : 0,
    Number.isFinite(minWY) ? maxWY - minWY : 0,
    Number.isFinite(minWZ) ? maxWZ - minWZ : 0,
  ];

  return {
    voxelCount: comp.voxelCount,
    volumeMl: comp.volumeMl,
    centroidMm: comp.centroidMm,
    centroidVoxel: comp.centroidVoxel,
    nSlices,
    recistL,
    recistW,
    recistSlice,
    recistHollowCenter,
    ranoL,
    ranoW,
    ranoProduct,
    ranoSlice,
    ranoHollowCenter,
    extents3dMm,
    isSingleSlice: nSlices <= 1,
  };
}
