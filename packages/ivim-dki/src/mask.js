// Physical 8-corner NIfTI grid alignment and baseline tissue masking for IVIM & DKI.

/**
 * Verify two 3D grids share dimensions and all 8 physical corner coordinates within < 0.5 * minSpacing mm.
 */
export function checkGridAlignment(gridA, gridB, name = 'ROI mask') {
  for (let d = 0; d < 3; d++) {
    if (gridA.dims[d] !== gridB.dims[d]) {
      throw new Error(
        `${name} dimensions (${gridB.dims.slice(0, 3).join('×')}) do not match image dimensions (${gridA.dims.slice(0, 3).join('×')}).`,
      );
    }
  }
  const affA = gridA.affine;
  const affB = gridB.affine;
  const spacings = [0, 1, 2].map((c) => Math.hypot(affA[0][c], affA[1][c], affA[2][c]));
  const minSpacing = Math.min(...spacings);
  if (!Number.isFinite(minSpacing) || !(minSpacing > 0)) {
    throw new Error('Image affine has degenerate voxel spacing.');
  }
  const tolMm = 0.5 * minSpacing;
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
      `${name} is not spatially aligned with the DWI volume (max 8-corner displacement = ${maxCornerMm.toExponential(3)} mm >= ${tolMm.toExponential(3)} mm).`,
    );
  }
  return { maxCornerMm, tolMm };
}

/**
 * Build an automatic tissue mask from mean baseline (b0) intensity:
 * includes voxels with mean_b0 >= (maskThresholdPct / 100) * p99(positive mean_b0).
 */
export function buildBaselineMask(data, nVoxels, baselineIndices, maskThresholdPct = 5) {
  const meanB0 = new Float64Array(nVoxels);
  const pos = [];
  const nb = baselineIndices.length;

  for (let v = 0; v < nVoxels; v++) {
    let sum = 0;
    let valid = true;
    for (let j = 0; j < nb; j++) {
      const val = data[baselineIndices[j] * nVoxels + v];
      if (!Number.isFinite(val)) {
        valid = false;
        break;
      }
      sum += val;
    }
    if (!valid) continue;
    const m = sum / nb;
    meanB0[v] = m;
    if (m > 0) pos.push(m);
  }

  if (!pos.length) {
    throw new Error('No positive baseline (b0) voxels found in the 4D DWI volume.');
  }
  pos.sort((a, b) => a - b);
  const p99 = pos[Math.min(pos.length - 1, Math.floor(0.99 * pos.length))];
  const threshold = (maskThresholdPct / 100) * p99;

  const mask = new Uint8Array(nVoxels);
  let count = 0;
  for (let v = 0; v < nVoxels; v++) {
    if (meanB0[v] >= threshold && meanB0[v] > 0) {
      mask[v] = 1;
      count++;
    }
  }
  return { mask, meanB0, p99, threshold, count };
}
