// Spatial grid validation (8-corner physical displacement) and polarity-insensitive foreground masking.

function affinePoint(affine, i, j, k) {
  return [
    affine[0][0] * i + affine[0][1] * j + affine[0][2] * k + affine[0][3],
    affine[1][0] * i + affine[1][1] * j + affine[1][2] * k + affine[1][3],
    affine[2][0] * i + affine[2][1] * j + affine[2][2] * k + affine[2][3],
  ];
}

function minVoxelSpacing(affine) {
  let minSp = Infinity;
  for (let col = 0; col < 3; col++) {
    const sp = Math.hypot(affine[0][col], affine[1][col], affine[2][col]);
    if (sp < minSp) minSp = sp;
  }
  return minSp;
}

/**
 * Verify that two 3D/4D volumes share identical spatial dimensions and aligned physical grids
 * by checking world-coordinate displacement at all 8 volume corners (< 0.5 * minSpacing).
 */
export function checkGridAlignment(refVol, otherVol, label = 'companion volume') {
  if (
    !refVol?.dims ||
    !otherVol?.dims ||
    refVol.dims[0] !== otherVol.dims[0] ||
    refVol.dims[1] !== otherVol.dims[1] ||
    refVol.dims[2] !== otherVol.dims[2]
  ) {
    throw new Error(
      `${label} dimensions (${otherVol?.dims?.join('×') ?? 'unknown'}) do not match the primary image (${refVol?.dims?.join('×') ?? 'unknown'}).`,
    );
  }
  const a1 = refVol.affine;
  const a2 = otherVol.affine;
  if (!a1 || !a2) return;
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      if (!Number.isFinite(a1[r]?.[c]) || !Number.isFinite(a2[r]?.[c])) {
        throw new Error(`${label} has a non-finite affine transform.`);
      }
    }
  }
  const minSp = minVoxelSpacing(a1);
  if (!(minSp > 0) || !Number.isFinite(minSp)) {
    throw new Error('Primary image has degenerate voxel spacing.');
  }
  const tolMm = 0.5 * minSp;
  const [nx, ny, nz] = refVol.dims;
  let maxDisp = 0;
  for (const i of [0, Math.max(0, nx - 1)]) {
    for (const j of [0, Math.max(0, ny - 1)]) {
      for (const k of [0, Math.max(0, nz - 1)]) {
        const p1 = affinePoint(a1, i, j, k);
        const p2 = affinePoint(a2, i, j, k);
        const d = Math.hypot(p1[0] - p2[0], p1[1] - p2[1], p1[2] - p2[2]);
        if (!Number.isFinite(d)) {
          throw new Error(`${label} produced non-finite world coordinates.`);
        }
        if (d > maxDisp) maxDisp = d;
      }
    }
  }
  if (maxDisp >= tolMm) {
    throw new Error(
      `${label} is not spatially aligned with the primary image (max corner displacement ${maxDisp.toFixed(2)} mm >= tolerance ${tolMm.toFixed(2)} mm).`,
    );
  }
}

/**
 * Polarity-insensitive auto-mask using mean absolute signal across all frames so signed IR/MOLLI
 * voxels whose samples are predominantly or entirely negative are never discarded.
 */
export function buildAbsSignalMask(data, nVoxels, frames, thresholdPct = 10) {
  const meanAbs = new Float64Array(nVoxels);
  const positives = [];
  for (let v = 0; v < nVoxels; v++) {
    let sum = 0;
    let valid = true;
    for (let f = 0; f < frames; f++) {
      const s = data[f * nVoxels + v];
      if (!Number.isFinite(s)) {
        valid = false;
        break;
      }
      sum += Math.abs(s);
    }
    if (!valid) continue;
    const m = sum / frames;
    meanAbs[v] = m;
    if (m > 0) positives.push(m);
  }
  if (positives.length === 0) {
    throw new Error('Image contains no finite non-zero signal.');
  }
  positives.sort((a, b) => a - b);
  const p99 = positives[Math.min(positives.length - 1, Math.floor(0.99 * positives.length))];
  const threshold = thresholdPct > 0 ? (thresholdPct / 100) * p99 : 0;
  const mask = new Uint8Array(nVoxels);
  for (let v = 0; v < nVoxels; v++) {
    if (threshold > 0 ? meanAbs[v] >= threshold : meanAbs[v] > 0) mask[v] = 1;
  }
  return { mask, threshold, p99 };
}
