// Physical spacing extraction (mm-scaled NIfTI affines), 8-corner alignment,
// robust Otsu (1979) thresholding, and boundary-preserving floating-island removal.

export const THRESHOLD_MODES = Object.freeze(['auto', 'otsu', 'manual']);

/**
 * Extract physical voxel spacing (dx, dy, dz) in millimeters from an already-mm-scaled
 * NIfTI 4x4 affine (as produced by @neurodesk/webapp-components/file-io/nifti-volume).
 * Enforces strict axis orthogonality (|cos theta| < 1e-4) required for separable anisotropic EDT.
 */
export function extractSpacingMm(affine) {
  if (!Array.isArray(affine) || affine.length < 3) {
    throw new Error('A valid 4x4 NIfTI affine in millimeters is required.');
  }
  const cols = [0, 1, 2].map((c) => [affine[0][c], affine[1][c], affine[2][c]]);
  const norms = cols.map((v) => Math.hypot(v[0], v[1], v[2]));
  for (let c = 0; c < 3; c++) {
    if (!Number.isFinite(norms[c]) || norms[c] <= 1e-9) {
      throw new Error(`Degenerate voxel spacing along axis ${c} (${norms[c]} mm).`);
    }
  }
  // Check pairwise orthogonality
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const dot = cols[a][0] * cols[b][0] + cols[a][1] * cols[b][1] + cols[a][2] * cols[b][2];
      const cosTheta = Math.abs(dot / (norms[a] * norms[b]));
      if (cosTheta > 1e-4) {
        throw new Error(
          `Sheared/non-orthogonal affine detected (|cos θ| = ${cosTheta.toExponential(2)} > 1e-4). Separable 3D Euclidean distance transform requires orthogonal voxel axes.`,
        );
      }
    }
  }
  const [dx, dy, dz] = norms;
  const voxelVolMm3 = dx * dy * dz;
  const minSpacing = Math.min(dx, dy, dz);
  const maxSpacing = Math.max(dx, dy, dz);
  const isIsotropic = (maxSpacing - minSpacing) / maxSpacing <= 1e-3;
  return { dx, dy, dz, voxelVolMm3, minSpacing, maxSpacing, isIsotropic };
}

/**
 * Verify two 3D volumes share identical dimensions and 8-corner physical mm coordinates
 * within half the minimum voxel spacing (`0.5 * minSpacing`).
 */
export function checkGridAlignment(gridA, gridB, name = 'VOI mask') {
  for (let d = 0; d < 3; d++) {
    if (gridA.dims[d] !== gridB.dims[d]) {
      throw new Error(
        `${name} dimensions (${gridB.dims.slice(0, 3).join('×')}) do not match image dimensions (${gridA.dims.slice(0, 3).join('×')}).`,
      );
    }
  }
  const spacing = extractSpacingMm(gridA.affine);
  const tolMm = 0.5 * spacing.minSpacing;
  const affA = gridA.affine;
  const affB = gridB.affine;
  const [nx, ny, nz] = gridA.dims;
  const xs = [0, Math.max(0, nx - 1)];
  const ys = [0, Math.max(0, ny - 1)];
  const zs = [0, Math.max(0, nz - 1)];
  let maxCornerMm = 0;
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const ax = affA[0][0] * x + affA[0][1] * y + affA[0][2] * z + affA[0][3];
        const ay = affA[1][0] * x + affA[1][1] * y + affA[1][2] * z + affA[1][3];
        const az = affA[2][0] * x + affA[2][1] * y + affA[2][2] * z + affA[2][3];
        const bx = affB[0][0] * x + affB[0][1] * y + affB[0][2] * z + affB[0][3];
        const by = affB[1][0] * x + affB[1][1] * y + affB[1][2] * z + affB[1][3];
        const bz = affB[2][0] * x + affB[2][1] * y + affB[2][2] * z + affB[2][3];
        const dist = Math.hypot(ax - bx, ay - by, az - bz);
        if (!Number.isFinite(dist)) {
          throw new Error(`${name} has a non-finite spatial transform at corner (${x}, ${y}, ${z}).`);
        }
        if (dist > maxCornerMm) maxCornerMm = dist;
      }
    }
  }
  if (!Number.isFinite(maxCornerMm) || maxCornerMm >= tolMm) {
    throw new Error(
      `${name} is not spatially aligned with the micro-CT volume (max 8-corner displacement = ${maxCornerMm.toExponential(3)} mm >= ${tolMm.toExponential(3)} mm).`,
    );
  }
  return { maxCornerMm, tolMm };
}

/**
 * Compute Otsu (1979) optimal 256-bin global threshold over robust [p0.5, p99.5] in-VOI intensities.
 */
export function computeOtsuThreshold(data, voiMask = null) {
  const N = data.length;
  let voiTotal = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < N; i++) {
    if (voiMask && !voiMask[i]) continue;
    const v = data[i];
    if (!Number.isFinite(v)) {
      throw new Error(`Volume contains non-finite intensity at voxel ${i}.`);
    }
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
    voiTotal++;
  }
  if (voiTotal === 0 || !Number.isFinite(minVal)) {
    throw new Error('No finite voxels found inside the VOI.');
  }
  if (minVal === maxVal) {
    return { threshold: minVal, eta: 0, lo: minVal, hi: maxVal, isConstant: true };
  }

  const stride = Math.max(1, Math.floor(voiTotal / 65536));
  const sample = [];
  let voiOrdinal = 0;
  for (let i = 0; i < N; i++) {
    if (voiMask && !voiMask[i]) continue;
    if (voiOrdinal % stride === 0) sample.push(data[i]);
    voiOrdinal++;
  }

  sample.sort((a, b) => a - b);
  let lo = sample[Math.floor(sample.length * 0.005)];
  let hi = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.995))];
  if (!(hi > lo)) {
    lo = minVal;
    hi = maxVal;
  }

  const BINS = 256;
  const hist = new Float64Array(BINS);
  const scale = (BINS - 1) / (hi - lo);
  let total = 0;
  for (let i = 0; i < N; i++) {
    if (voiMask && !voiMask[i]) continue;
    const v = data[i];
    let b = Math.round((v - lo) * scale);
    if (b < 0) b = 0;
    else if (b >= BINS) b = BINS - 1;
    hist[b]++;
    total++;
  }

  let totalMean = 0;
  for (let b = 0; b < BINS; b++) totalMean += b * hist[b];
  totalMean /= total;

  let totalVar = 0;
  for (let b = 0; b < BINS; b++) {
    const d = b - totalMean;
    totalVar += d * d * hist[b];
  }
  totalVar /= total;

  let w0 = 0;
  let sum0 = 0;
  let bestBinSum = 0;
  let bestBinCount = 0;
  let bestBetween = -1;
  for (let b = 0; b < BINS - 1; b++) {
    w0 += hist[b];
    if (w0 === 0) continue;
    const w1 = total - w0;
    if (w1 === 0) break;
    sum0 += b * hist[b];
    const m0 = sum0 / w0;
    const m1 = (totalMean * total - sum0) / w1;
    const between = (w0 / total) * (w1 / total) * (m0 - m1) * (m0 - m1);
    const tol = Math.max(1e-12, Math.abs(bestBetween) * 1e-12);
    if (between > bestBetween + tol) {
      bestBetween = between;
      bestBinSum = b;
      bestBinCount = 1;
    } else if (Math.abs(between - bestBetween) <= tol) {
      bestBinSum += b;
      bestBinCount++;
    }
  }

  const bestBin = bestBinCount > 0 ? bestBinSum / bestBinCount : 0;
  const threshold = lo + ((bestBin + 0.5) / (BINS - 1)) * (hi - lo);
  const eta = totalVar > 1e-30 ? bestBetween / totalVar : 0;
  return { threshold, eta, lo, hi, isConstant: false };
}

/**
 * Remove only interior floating 26-connected foreground islands that touch NO volume/VOI boundary
 * (preserving trabeculae entering through cropped ROI faces while removing floating speckles).
 * Keeps the single largest component even if no component touches a boundary.
 */
export function removeFloatingIslands26(seg, dims, voiMask = null) {
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  const xy = nx * ny;
  const labels = new Int32Array(N);
  const queue = new Int32Array(N);
  const compSizes = [0];
  const compTouchesBound = [false];
  let compId = 0;

  for (let i = 0; i < N; i++) {
    if (!seg[i] || labels[i] !== 0) continue;
    if (voiMask && !voiMask[i]) continue;
    compId++;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    labels[i] = compId;
    let touches = false;

    while (head < tail) {
      const idx = queue[head++];
      const z = Math.floor(idx / xy);
      const rem = idx - z * xy;
      const y = Math.floor(rem / nx);
      const x = rem - y * nx;
      if (x === 0 || x === nx - 1 || y === 0 || y === ny - 1 || z === 0 || z === nz - 1) {
        touches = true;
      }
      for (let dz = -1; dz <= 1; dz++) {
        const zz = z + dz;
        if (zz < 0 || zz >= nz) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= ny) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const xx = x + dx;
            if (xx < 0 || xx >= nx) continue;
            const nIdx = zz * xy + yy * nx + xx;
            if (voiMask && !voiMask[nIdx]) {
              touches = true;
              continue;
            }
            if (seg[nIdx] && labels[nIdx] === 0) {
              labels[nIdx] = compId;
              queue[tail++] = nIdx;
            }
          }
        }
      }
    }
    compSizes.push(tail);
    compTouchesBound.push(touches);
  }

  let largestId = 0;
  let largestSize = 0;
  for (let id = 1; id <= compId; id++) {
    if (compSizes[id] > largestSize) {
      largestSize = compSizes[id];
      largestId = id;
    }
  }

  const out = new Uint8Array(N);
  let removedVoxels = 0;
  let removedComponents = 0;
  for (let id = 1; id <= compId; id++) {
    if (id !== largestId && !compTouchesBound[id]) {
      removedComponents++;
    }
  }
  for (let i = 0; i < N; i++) {
    if (voiMask && !voiMask[i]) {
      out[i] = seg[i] ? 1 : 0;
      continue;
    }
    const id = labels[i];
    if (id === 0) continue;
    if (id === largestId || compTouchesBound[id]) {
      out[i] = 1;
    } else {
      removedVoxels++;
    }
  }

  return { seg: out, totalComponents: compId, removedComponents, removedVoxels };
}

/**
 * Segment bone foreground across the full 3D grid using auto (binary/Otsu), Otsu, or manual threshold.
 */
export function segmentBone({
  data,
  dims,
  voiMask = null,
  thresholdMode = 'auto',
  thresholdValue = 0,
  removeFloatingIslands = 'off',
}) {
  if (!THRESHOLD_MODES.includes(thresholdMode)) {
    throw new Error(`Unsupported thresholdMode "${thresholdMode}". Choose: ${THRESHOLD_MODES.join(', ')}.`);
  }
  const [nx, ny, nz] = dims;
  const N = nx * ny * nz;
  if (data.length !== N) {
    throw new Error(`Image sample count (${data.length}) does not match dims (${dims.join('×')}).`);
  }

  // Inspect in-VOI intensities & check finite values across the full volume
  const uniqueVoi = new Set();
  let voiCount = 0;
  let minVoi = Infinity;
  let maxVoi = -Infinity;
  for (let i = 0; i < N; i++) {
    const v = data[i];
    if (!Number.isFinite(v)) {
      throw new Error(`Micro-CT volume contains non-finite (NaN/Inf) intensity at voxel ${i}.`);
    }
    if (voiMask && !voiMask[i]) continue;
    voiCount++;
    if (v < minVoi) minVoi = v;
    if (v > maxVoi) maxVoi = v;
    if (uniqueVoi.size <= 3) uniqueVoi.add(v);
  }
  if (voiCount === 0) {
    throw new Error('VOI mask contains no non-zero voxels.');
  }

  let resolvedMethod = thresholdMode;
  let appliedThreshold;
  let otsuEta = null;
  let seg = new Uint8Array(N);

  if (thresholdMode === 'manual') {
    const tv = Number(thresholdValue);
    if (!Number.isFinite(tv)) {
      throw new Error(`Manual thresholdValue must be a finite number (got ${thresholdValue}).`);
    }
    appliedThreshold = tv;
    for (let i = 0; i < N; i++) {
      if (data[i] >= tv) seg[i] = 1;
    }
  } else if (thresholdMode === 'auto' && uniqueVoi.size <= 2) {
    resolvedMethod = 'binary';
    if (uniqueVoi.size === 1) {
      // Constant-valued in-VOI image: all-zero = 0% bone, all-positive = 100% bone
      if (minVoi <= 0) {
        appliedThreshold = 0;
      } else {
        appliedThreshold = 0;
        for (let i = 0; i < N; i++) {
          if (data[i] > 0) seg[i] = 1;
        }
      }
    } else {
      appliedThreshold = minVoi;
      for (let i = 0; i < N; i++) {
        if (data[i] > minVoi) seg[i] = 1;
      }
    }
  } else {
    resolvedMethod = 'otsu';
    const otsu = computeOtsuThreshold(data, voiMask);
    appliedThreshold = otsu.threshold;
    otsuEta = otsu.eta;
    if (otsu.isConstant) {
      throw new Error(
        `Cannot compute Otsu threshold on a constant-intensity VOI (all voxels equal ${minVoi}). Use auto or manual thresholding instead.`,
      );
    }
    for (let i = 0; i < N; i++) {
      if (data[i] >= appliedThreshold) seg[i] = 1;
    }
  }

  let purification = { totalComponents: null, removedComponents: 0, removedVoxels: 0 };
  if (removeFloatingIslands === 'on') {
    const pur = removeFloatingIslands26(seg, dims, voiMask);
    seg = pur.seg;
    purification = {
      totalComponents: pur.totalComponents,
      removedComponents: pur.removedComponents,
      removedVoxels: pur.removedVoxels,
    };
  }

  // Count in-VOI bone and outside-VOI bone (for pre-masked VOI detection!)
  let boneInVoi = 0;
  let boneOutsideVoi = 0;
  for (let i = 0; i < N; i++) {
    if (!seg[i]) continue;
    if (!voiMask || voiMask[i]) boneInVoi++;
    else boneOutsideVoi++;
  }

  return {
    seg,
    resolvedMethod,
    appliedThreshold,
    otsuEta,
    voiVoxels: voiCount,
    boneInVoi,
    boneOutsideVoi,
    marrowInVoi: voiCount - boneInVoi,
    isPreMaskedVoi: Boolean(voiMask && boneOutsideVoi === 0),
    purification,
  };
}
