import { makeBodyMask, resampleVolumeToGrid } from "./geometry.js";

/**
 * Dual-echo Ultrashort Echo Time (UTE) divided echo subtraction (dES):
 *   dES = (S_e1 - S_e2) / (S_e1 + S_e2)
 *
 * Highlights short-T2 tissues (tendon, aponeurosis, cortical bone) where signal
 * decays rapidly between the ultrashort echo e1 (~0.028 ms) and the second echo e2 (~2.2 ms).
 *
 * Uses world-space affine resampling for both echo alignment and body mask alignment,
 * replacing the brittle axis flips in MATLAB's calculate_des.m and preventing NaN-border
 * interpolation artefacts when forwardTransform is supplied.
 */
export function computeDes({
  e1,
  e2,
  bodyMask = null,
  targetGrid = null,
  forwardTransform = null,
  minDenominator = 1e-3,
} = {}) {
  if (!e1 || !e2) {
    throw new Error("computeDes requires both dual-echo UTE volumes (e1 and e2).");
  }

  const grid = targetGrid ?? { dims: e1.dims.slice(0, 3), affine: new Float64Array(e1.affine) };

  // Resample e1 and e2 onto the target grid first (before computing the ratio!).
  // Use NaN outside the source FOV so missing echo-2 coverage never becomes dES = 1.0.
  const e1Aligned = (targetGrid || forwardTransform)
    ? resampleVolumeToGrid(e1, grid, { interpolation: "linear", forwardTransform, outsideValue: Number.NaN })
    : e1;

  const sameE2Grid = !targetGrid && !forwardTransform &&
    e2.dims[0] === e1.dims[0] && e2.dims[1] === e1.dims[1] && e2.dims[2] === e1.dims[2] &&
    e2.affine.every((v, i) => Math.abs(v - e1.affine[i]) < 1e-3);

  const e2Aligned = sameE2Grid
    ? e2
    : resampleVolumeToGrid(e2, grid, { interpolation: "linear", forwardTransform, outsideValue: Number.NaN });

  // Align body mask in world space (nearest neighbor) or auto-mask from e1
  let maskAligned;
  let maskSource = "supplied";
  if (bodyMask) {
    maskAligned = resampleVolumeToGrid(bodyMask, grid, { interpolation: "nearest" });
  } else {
    maskAligned = makeBodyMask(e1Aligned);
    maskSource = "auto-otsu";
  }

  const [nx, ny, nz] = grid.dims;
  const n = nx * ny * nz;
  const desData = new Float32Array(n);
  const validMask = new Uint8Array(n);

  const s1 = e1Aligned.data;
  const s2 = e2Aligned.data;
  const m = maskAligned.data;

  let validVoxels = 0;
  let sum = 0;
  const sampleValues = [];
  const stride = Math.max(1, Math.floor(n / 50000));

  for (let i = 0; i < n; i++) {
    if (m[i] <= 0.5) {
      desData[i] = 0;
      continue;
    }
    const v1 = s1[i];
    const v2 = s2[i];
    const denom = v1 + v2;
    if (!Number.isFinite(v1) || !Number.isFinite(v2) || denom <= minDenominator) {
      desData[i] = 0;
      continue;
    }
    const ratio = (v1 - v2) / denom;
    // Clamp strictly to physical [-1, 1] range for nonnegative signals
    const clamped = Math.max(-1, Math.min(1, ratio));
    desData[i] = clamped;
    validMask[i] = 1;
    validVoxels++;
    sum += clamped;
    if (validVoxels % stride === 0) sampleValues.push(clamped);
  }

  sampleValues.sort((a, b) => a - b);
  const median = sampleValues.length ? sampleValues[Math.floor(sampleValues.length / 2)] : 0;
  const p95 = sampleValues.length ? sampleValues[Math.min(sampleValues.length - 1, Math.floor(sampleValues.length * 0.95))] : 0;

  return {
    desVolume: {
      dims: [nx, ny, nz],
      affine: new Float64Array(grid.affine),
      data: desData,
    },
    validMask,
    maskSource,
    stats: {
      validVoxels,
      mean: validVoxels > 0 ? sum / validVoxels : 0,
      median,
      p95,
    },
  };
}
