// 3D & 2D MRI phase unwrapping algorithms:
//
// 1. Discrete Laplacian phase unwrapping (`unwrapLaplacian3D`):
//    Ported from Job G. Bouwman / qMRLab `laplacianUnwrap.m` (BSD-2-Clause; see NOTICE),
//    implementing the discrete Laplacian modification of Schofield & Zhu (2003, Opt. Lett. 28:1194-1196)
//    and Bakker (2012, Magn. Reson. Imaging 30:601-609).
//    Copyright (c) 2016, Job (BSD-2-Clause).
//
// 2. Circular-DC-aligned 2*pi-congruent Laplacian unwrapping (`unwrapLaplacianCongruent3D`):
//    Aligns the Laplacian solution's DC offset using a circular-mean-anchored median residual before
//    snapping to integer 2*pi multiples of the wrapped phase, preserving global DC offsets and
//    exact 2*pi congruence (though voxels where the underlying Laplacian bias exceeds pi can still
//    receive a wrong 2*pi turn; use `sunwrap` with a magnitude reference for steep multi-wrap fields).
//
// 3. Magnitude-sorted list, multi-clustering phase unwrapping (`unwrapSunwrap`):
//    Ported from Florian Maier et al. (2015, Magn. Reson. Med. 73:1662-1668) / qMRLab `sunwrap.m` (MIT).
//    Copyright (c) 2014, The University of Texas M. D. Anderson Cancer Center (MIT License).
//    Uses 8-connectivity in 2D and 26-connectivity in 3D, magnitude-descending / phase-ascending sort
//    with stable index tie-breaking, and magnitude-weighted cluster merges.

import { fft3d } from "./fft.js";

const TWO_PI = 2 * Math.PI;
const PI = Math.PI;

/**
 * Deterministic wrapped phase difference (a - b) mapped onto (-pi, pi].
 * Explicit tie policy: exact odd multiples of pi (|d - pi| <= 1e-12 or |d + pi| <= 1e-12)
 * map deterministically to +pi so results never depend on platform libm sin/cos rounding.
 */
export function wrapPhaseDiff(a, b) {
  let d = (a - b) % TWO_PI;
  if (d > PI) d -= TWO_PI;
  else if (d <= -PI) d += TWO_PI;
  if (Math.abs(Math.abs(d) - PI) <= 1e-12) return PI;
  return d;
}

export function wrapPhaseRad(phi) {
  let w = phi % TWO_PI;
  if (w > PI) w -= TWO_PI;
  else if (w <= -PI) w += TWO_PI;
  if (Math.abs(Math.abs(w) - PI) <= 1e-12) return PI;
  return w;
}

function medianFloat64(arr) {
  if (arr.length === 0) return 0;
  const sorted = Float64Array.from(arr).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Exact bounding-box-verbatim 3D (or 2D) Discrete Laplacian phase unwrapping.
 * Mirrors qMRLab `laplacianUnwrap.m`: copies the full occupied axis-index Cartesian box
 * (including unmasked voxels inside the crop) into a 4-voxel-padded multiple-of-4 grid,
 * solves the discrete periodic Poisson equation via 3D FFT, and masks upon re-embedding.
 */
export function unwrapLaplacian3D(phaseRad, mask, dims) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const plane = nx * ny;

  // Find occupied indices along each axis (exact match to MATLAB find(sum(...)))
  const occX = [];
  const occY = [];
  const occZ = [];
  const hasX = new Uint8Array(nx);
  const hasY = new Uint8Array(ny);
  const hasZ = new Uint8Array(nz);
  for (let z = 0; z < nz; z += 1) {
    const zOff = z * plane;
    for (let y = 0; y < ny; y += 1) {
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        if (mask[yOff + x]) {
          hasX[x] = 1;
          hasY[y] = 1;
          hasZ[z] = 1;
        }
      }
    }
  }
  for (let x = 0; x < nx; x += 1) if (hasX[x]) occX.push(x);
  for (let y = 0; y < ny; y += 1) if (hasY[y]) occY.push(y);
  for (let z = 0; z < nz; z += 1) if (hasZ[z]) occZ.push(z);

  const out = new Float64Array(total);
  if (occX.length === 0 || occY.length === 0 || occZ.length === 0) {
    return out;
  }

  const minimalBorder = 4;
  const padSize = (len, dim) => (dim === 1 ? 1 : 4 * Math.ceil(len / 4) + 2 * minimalBorder);
  const pnx = padSize(occX.length, nx);
  const pny = padSize(occY.length, ny);
  const pnz = padSize(occZ.length, nz);

  // Match MATLAB placement: x2 = (0..len-1) + round((Nnew - len)/2)
  const offX = nx === 1 ? 0 : Math.round((pnx - occX.length) / 2);
  const offY = ny === 1 ? 0 : Math.round((pny - occY.length) / 2);
  const offZ = nz === 1 ? 0 : Math.round((pnz - occZ.length) / 2);

  const pTotal = pnx * pny * pnz;
  const pPlane = pnx * pny;
  const box = new Float64Array(pTotal);

  for (let iz = 0; iz < occZ.length; iz += 1) {
    const srcZ = occZ[iz] * plane;
    const dstZ = (offZ + iz) * pPlane;
    for (let iy = 0; iy < occY.length; iy += 1) {
      const srcY = srcZ + occY[iy] * nx;
      const dstY = dstZ + (offY + iy) * pnx;
      for (let ix = 0; ix < occX.length; ix += 1) {
        const v = phaseRad[srcY + occX[ix]];
        box[dstY + offX + ix] = Number.isFinite(v) ? v : 0;
      }
    }
  }

  // Forward discrete Laplacian: sum_d [wrap(box[r] - box[r - e_d]) - wrap(box[r + e_d] - box[r])]
  // Note: the /7 factor in Bouwman's forward and inverse operators cancels identically.
  const lapRe = new Float64Array(pTotal);
  const lapIm = new Float64Array(pTotal);

  if (pnx > 1) {
    const gx = new Float64Array(pTotal);
    for (let z = 0; z < pnz; z += 1) {
      const zOff = z * pPlane;
      for (let y = 0; y < pny; y += 1) {
        const yOff = zOff + y * pnx;
        for (let x = 0; x < pnx; x += 1) {
          const prev = x === 0 ? pnx - 1 : x - 1;
          gx[yOff + x] = wrapPhaseDiff(box[yOff + x], box[yOff + prev]);
        }
        for (let x = 0; x < pnx; x += 1) {
          const next = x === pnx - 1 ? 0 : x + 1;
          lapRe[yOff + x] += gx[yOff + x] - gx[yOff + next];
        }
      }
    }
  }

  if (pny > 1) {
    const gy = new Float64Array(pTotal);
    for (let z = 0; z < pnz; z += 1) {
      const zOff = z * pPlane;
      for (let y = 0; y < pny; y += 1) {
        const prevY = y === 0 ? pny - 1 : y - 1;
        const yOff = zOff + y * pnx;
        const pOff = zOff + prevY * pnx;
        for (let x = 0; x < pnx; x += 1) {
          gy[yOff + x] = wrapPhaseDiff(box[yOff + x], box[pOff + x]);
        }
      }
      for (let y = 0; y < pny; y += 1) {
        const nextY = y === pny - 1 ? 0 : y + 1;
        const yOff = zOff + y * pnx;
        const nOff = zOff + nextY * pnx;
        for (let x = 0; x < pnx; x += 1) {
          lapRe[yOff + x] += gy[yOff + x] - gy[nOff + x];
        }
      }
    }
  }

  if (pnz > 1) {
    const gz = new Float64Array(pTotal);
    for (let z = 0; z < pnz; z += 1) {
      const prevZ = z === 0 ? pnz - 1 : z - 1;
      const zOff = z * pPlane;
      const pOff = prevZ * pPlane;
      for (let p = 0; p < pPlane; p += 1) {
        gz[zOff + p] = wrapPhaseDiff(box[zOff + p], box[pOff + p]);
      }
    }
    for (let z = 0; z < pnz; z += 1) {
      const nextZ = z === pnz - 1 ? 0 : z + 1;
      const zOff = z * pPlane;
      const nOff = nextZ * pPlane;
      for (let p = 0; p < pPlane; p += 1) {
        lapRe[zOff + p] += gz[zOff + p] - gz[nOff + p];
      }
    }
  }

  // Forward 3D FFT
  fft3d(lapRe, lapIm, pnx, pny, pnz, false);

  // Inverse discrete Laplacian multiplier in frequency domain
  const kxTable = new Float64Array(pnx);
  const kyTable = new Float64Array(pny);
  const kzTable = new Float64Array(pnz);
  for (let kx = 0; kx < pnx; kx += 1) kxTable[kx] = 2 - 2 * Math.cos((TWO_PI * kx) / pnx);
  for (let ky = 0; ky < pny; ky += 1) kyTable[ky] = 2 - 2 * Math.cos((TWO_PI * ky) / pny);
  for (let kz = 0; kz < pnz; kz += 1) kzTable[kz] = 2 - 2 * Math.cos((TWO_PI * kz) / pnz);

  for (let kz = 0; kz < pnz; kz += 1) {
    const zOff = kz * pPlane;
    const dz = kzTable[kz];
    for (let ky = 0; ky < pny; ky += 1) {
      const yOff = zOff + ky * pnx;
      const dyz = dz + kyTable[ky];
      for (let kx = 0; kx < pnx; kx += 1) {
        const denom = dyz + kxTable[kx];
        const idx = yOff + kx;
        if (denom > 0) {
          const inv = 1 / denom;
          lapRe[idx] *= inv;
          lapIm[idx] *= inv;
        } else {
          lapRe[idx] = 0;
          lapIm[idx] = 0;
        }
      }
    }
  }

  // Inverse 3D FFT
  fft3d(lapRe, lapIm, pnx, pny, pnz, true);

  // Re-embed into original volume and apply mask
  for (let iz = 0; iz < occZ.length; iz += 1) {
    const dstZ = occZ[iz] * plane;
    const srcZ = (offZ + iz) * pPlane;
    for (let iy = 0; iy < occY.length; iy += 1) {
      const dstY = dstZ + occY[iy] * nx;
      const srcY = srcZ + (offY + iy) * pnx;
      for (let ix = 0; ix < occX.length; ix += 1) {
        const dstIdx = dstY + occX[ix];
        if (mask[dstIdx]) {
          out[dstIdx] = lapRe[srcY + offX + ix];
        }
      }
    }
  }

  return out;
}

/**
 * Circular-DC-aligned 2*pi-congruent Laplacian phase unwrapping.
 * Uses a circular-mean-anchored median residual so phase clusters straddling +/-pi never average
 * across the branch cut, then snaps to integer 2*pi multiples of wrapped phase.
 */
export function unwrapLaplacianCongruent3D(phaseRad, mask, dims) {
  const lap = unwrapLaplacian3D(phaseRad, mask, dims);
  const total = phaseRad.length;
  let count = 0;
  let sumSin = 0;
  let sumCos = 0;
  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) continue;
    count += 1;
    const d = phaseRad[i] - lap[i];
    sumSin += Math.sin(d);
    sumCos += Math.cos(d);
  }
  const circMean = count > 0 ? Math.atan2(Math.abs(sumSin) <= 1e-12 ? 0 : sumSin, sumCos) : 0;
  const centered = new Float64Array(count);
  let k = 0;
  for (let i = 0; i < total; i += 1) {
    if (mask[i]) {
      centered[k++] = wrapPhaseDiff(phaseRad[i] - lap[i], circMean);
    }
  }
  const dcOffset = wrapPhaseRad(circMean + medianFloat64(centered));

  const out = new Float64Array(total);
  let wrappedCount = 0;
  let nearBranchCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) continue;
    const aligned = lap[i] + dcOffset;
    const res = wrapPhaseDiff(aligned, phaseRad[i]);
    if (Math.abs(res) > 0.75 * PI) nearBranchCount += 1;
    const turns = Math.round((aligned - phaseRad[i]) / TWO_PI);
    if (turns !== 0) wrappedCount += 1;
    out[i] = phaseRad[i] + TWO_PI * turns;
  }
  return { unwrapped: out, laplacian: lap, dcShift: -dcOffset, wrappedCount, nearBranchCount, maskedCount: count };
}

function estimatePhaseOffset(phaseToUnwrap, fixedPhase) {
  let offset = 0;
  while (phaseToUnwrap + offset - fixedPhase < -PI) {
    offset += TWO_PI;
  }
  while (phaseToUnwrap + offset - fixedPhase > PI) {
    offset -= TWO_PI;
  }
  return offset;
}

/**
 * Exact Magnitude-Sorted List, Multi-Clustering Phase Unwrapping (Maier et al. 2015, MRM 73:1662-1668).
 * Supports 2D (8-neighborhood) and 3D (26-neighborhood) with exact qMRLab `sunwrap.m` tie-breaking,
 * linked-list cluster merging, and safe zero-magnitude guarding.
 */
export function unwrapSunwrap(phaseRad, magnitude, dims, { mask = null, relativeMagnitudeThreshold = 0 } = {}) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const plane = nx * ny;

  // Match MATLAB's abs/angle round-trip on M*exp(i*phi) for identical sorting keys
  const magArr = new Float64Array(total);
  const phArr = new Float64Array(total);
  let maxMag = 0;
  for (let i = 0; i < total; i += 1) {
    const m = magnitude[i];
    const p = phaseRad[i];
    if (!Number.isFinite(m) || !Number.isFinite(p) || m <= 0 || (mask && !mask[i])) {
      magArr[i] = 0;
      phArr[i] = 0;
      continue;
    }
    const re = m * Math.cos(p);
    const im = m * Math.sin(p);
    const absM = Math.hypot(re, im);
    magArr[i] = absM;
    phArr[i] = Math.atan2(im, re);
    if (absM > maxMag) maxMag = absM;
  }

  const threshold = relativeMagnitudeThreshold * maxMag;
  const activeIndices = [];
  for (let i = 0; i < total; i += 1) {
    if (magArr[i] > threshold && magArr[i] > 0) {
      activeIndices.push(i);
    }
  }

  // Sort descending by magnitude, tie-break ascending by phase, then stable ascending linear index
  // (in x-fastest order matching MATLAB's column-major (x, y, z) linear index!).
  activeIndices.sort((a, b) => {
    const dm = magArr[b] - magArr[a];
    if (dm !== 0) return dm;
    const dp = phArr[a] - phArr[b];
    if (dp !== 0) return dp;
    return a - b;
  });

  const unwrapped = new Float64Array(total).fill(NaN);
  const labels = new Int32Array(total); // 0 = unlabeled
  const nextNode = new Int32Array(total).fill(-1);
  const maxClusters = activeIndices.length + 1;
  const headNode = new Int32Array(maxClusters).fill(-1);
  const tailNode = new Int32Array(maxClusters).fill(-1);
  const clusterWeight = new Float64Array(maxClusters);
  let currentMaxLabel = 0;

  // Reusable neighbor buffers (at most 26 neighbors in 3D, 8 in 2D)
  const nbLabels = new Int32Array(26);
  const nbMaxMag = new Float64Array(26);
  const nbPhSum = new Float64Array(26);
  const nbCount = new Int32Array(26);
  const nbWeights = new Float64Array(26);
  const nbOrder = new Int32Array(26);

  const dzMin = nz > 1 ? -1 : 0;
  const dzMax = nz > 1 ? 1 : 0;
  const dyMin = ny > 1 ? -1 : 0;
  const dyMax = ny > 1 ? 1 : 0;
  const dxMin = nx > 1 ? -1 : 0;
  const dxMax = nx > 1 ? 1 : 0;

  for (let idxPos = 0; idxPos < activeIndices.length; idxPos += 1) {
    const curIdx = activeIndices[idxPos];
    const m = magArr[curIdx];
    const p = phArr[curIdx];
    const z = Math.floor(curIdx / plane);
    const rem = curIdx - z * plane;
    const y = Math.floor(rem / nx);
    const x = rem - y * nx;

    let nUnique = 0;
    for (let dz = dzMin; dz <= dzMax; dz += 1) {
      const nzIdx = z + dz;
      if (nzIdx < 0 || nzIdx >= nz) continue;
      const zOff = nzIdx * plane;
      for (let dy = dyMin; dy <= dyMax; dy += 1) {
        const nyIdx = y + dy;
        if (nyIdx < 0 || nyIdx >= ny) continue;
        const yOff = zOff + nyIdx * nx;
        for (let dx = dxMin; dx <= dxMax; dx += 1) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const nxIdx = x + dx;
          if (nxIdx < 0 || nxIdx >= nx) continue;
          const nIdx = yOff + nxIdx;
          const lbl = labels[nIdx];
          if (lbl === 0) continue;

          const nm = magArr[nIdx];
          const nph = unwrapped[nIdx];
          let slot = -1;
          for (let k = 0; k < nUnique; k += 1) {
            if (nbLabels[k] === lbl) {
              slot = k;
              break;
            }
          }
          if (slot < 0) {
            slot = nUnique++;
            nbLabels[slot] = lbl;
            nbMaxMag[slot] = nm;
            nbPhSum[slot] = nph;
            nbCount[slot] = 1;
          } else if (nbMaxMag[slot] < nm) {
            nbMaxMag[slot] = nm;
            nbPhSum[slot] = nph;
            nbCount[slot] = 1;
          } else if (nbMaxMag[slot] === nm) {
            nbPhSum[slot] += nph;
            nbCount[slot] += 1;
          }
        }
      }
    }

    if (nUnique === 0) {
      currentMaxLabel += 1;
      labels[curIdx] = currentMaxLabel;
      unwrapped[curIdx] = p;
      headNode[currentMaxLabel] = curIdx;
      tailNode[currentMaxLabel] = curIdx;
      clusterWeight[currentMaxLabel] = m;
      continue;
    }

    // Finalize mean phase of max-magnitude neighbors per cluster and fetch cluster weights
    for (let k = 0; k < nUnique; k += 1) {
      if (nbCount[k] > 1) nbPhSum[k] /= nbCount[k];
      nbWeights[k] = clusterWeight[nbLabels[k]];
      nbOrder[k] = k;
    }

    // Sort neighbor clusters descending by cluster weight, tie-break ascending by reference phase
    // (exact match to MATLAB sortrows(pendingMergeLabels, [-2, 3])).
    for (let a = 1; a < nUnique; a += 1) {
      const key = nbOrder[a];
      let b = a - 1;
      while (b >= 0) {
        const prev = nbOrder[b];
        const cmp =
          nbWeights[prev] !== nbWeights[key]
            ? nbWeights[key] - nbWeights[prev]
            : nbPhSum[prev] - nbPhSum[key];
        if (cmp > 0) {
          nbOrder[b + 1] = prev;
          b -= 1;
        } else {
          break;
        }
      }
      nbOrder[b + 1] = key;
    }

    // Attach current voxel to heaviest neighbor cluster
    const topSlot = nbOrder[0];
    const mainLabel = nbLabels[topSlot];
    const curUnwrapped = p + estimatePhaseOffset(p, nbPhSum[topSlot]);
    unwrapped[curIdx] = curUnwrapped;
    labels[curIdx] = mainLabel;
    nextNode[tailNode[mainLabel]] = curIdx;
    tailNode[mainLabel] = curIdx;
    clusterWeight[mainLabel] += m;

    // Merge remaining neighboring clusters into mainLabel
    for (let k = 1; k < nUnique; k += 1) {
      const slot = nbOrder[k];
      const otherLabel = nbLabels[slot];
      const mergeOffset = estimatePhaseOffset(nbPhSum[slot], curUnwrapped);

      let node = headNode[otherLabel];
      while (node !== -1) {
        labels[node] = mainLabel;
        unwrapped[node] += mergeOffset;
        node = nextNode[node];
      }
      nextNode[tailNode[mainLabel]] = headNode[otherLabel];
      tailNode[mainLabel] = tailNode[otherLabel];
      clusterWeight[mainLabel] += clusterWeight[otherLabel];
      headNode[otherLabel] = -1;
      tailNode[otherLabel] = -1;
      clusterWeight[otherLabel] = 0;
    }
  }

  return unwrapped;
}
