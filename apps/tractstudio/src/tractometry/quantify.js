// Quantitative bundle statistics, MRI scalar sampling (trilinear & nearest-neighbour
// with explicit out-of-bounds tracking), occupied bundle volume, and flip-aligned
// along-tract tractometry profiles (Original vs Refined comparisons).
//
// Scientific safeguards:
// - Streamline count is reported explicitly as a geometric count, NOT axon count.
// - Weighting mode (equal-streamline vs equal-node vs imported weights) is always reported.
// - Out-of-bounds samples are tracked explicitly and excluded from means (never silently 0).

import { invert4, transformPoint } from "../coordinates/affine.js";
import { computeBundleCentroidAndMedoid, mdfDistance, resampleStreamline, streamlineLength } from "../geometry/metrics.js";

function summarizeDistribution(values, weights = null) {
  const valid = [];
  let wSum = 0;
  let wValSum = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const w = weights ? weights[i] : 1;
    if (!Number.isFinite(w) || w <= 0) continue;
    valid.push(v);
    wSum += w;
    wValSum += v * w;
  }
  if (!valid.length || wSum <= 0) {
    return { count: 0, mean: Number.NaN, sd: Number.NaN, median: Number.NaN, iqr: Number.NaN, min: Number.NaN, max: Number.NaN };
  }
  const mean = wValSum / wSum;
  let varNum = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const w = weights ? weights[i] : 1;
    if (!Number.isFinite(w) || w <= 0) continue;
    const d = v - mean;
    varNum += w * d * d;
  }
  const sd = Math.sqrt(varNum / wSum);
  valid.sort((a, b) => a - b);
  const quantile = (q) => {
    const pos = q * (valid.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return valid[lo] + (pos - lo) * (valid[hi] - valid[lo]);
  };
  const q25 = quantile(0.25);
  const median = quantile(0.5);
  const q75 = quantile(0.75);
  return {
    count: valid.length,
    mean,
    sd,
    median,
    q25,
    q75,
    iqr: q75 - q25,
    min: valid[0],
    max: valid[valid.length - 1],
  };
}

/**
 * Sample a 3D NIfTI volume at one RAS-mm world coordinate using either:
 *   - 'trilinear': continuous scalar interpolation (out-of-bounds if outside [0, dim-1])
 *   - 'nearest': nearest-neighbour interpolation for label maps (out-of-bounds if rounded outside [0, dim-1])
 */
export function sampleVolumeAtWorldMM(volume, rasToVox, x, y, z, interpolation = "trilinear") {
  const [vx, vy, vz] = transformPoint(rasToVox, x, y, z);
  const [nx, ny, nz] = volume.dims;
  const data = volume.data;

  if (interpolation === "nearest") {
    const i = Math.round(vx);
    const j = Math.round(vy);
    const k = Math.round(vz);
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) {
      return { value: Number.NaN, inBounds: false };
    }
    return { value: data[i + nx * (j + ny * k)], inBounds: true };
  }

  // Trilinear interpolation within [0, dim - 1].
  if (vx < 0 || vy < 0 || vz < 0 || vx > nx - 1 || vy > ny - 1 || vz > nz - 1) {
    return { value: Number.NaN, inBounds: false };
  }
  const x0 = Math.floor(vx);
  const y0 = Math.floor(vy);
  const z0 = Math.floor(vz);
  const x1 = Math.min(nx - 1, x0 + 1);
  const y1 = Math.min(ny - 1, y0 + 1);
  const z1 = Math.min(nz - 1, z0 + 1);
  const fx = vx - x0;
  const fy = vy - y0;
  const fz = vz - z0;

  const at = (i, j, k) => data[i + nx * (j + ny * k)];
  const c000 = at(x0, y0, z0);
  const c100 = at(x1, y0, z0);
  const c010 = at(x0, y1, z0);
  const c110 = at(x1, y1, z0);
  const c001 = at(x0, y0, z1);
  const c101 = at(x1, y0, z1);
  const c011 = at(x0, y1, z1);
  const c111 = at(x1, y1, z1);

  const c00 = c000 + fx * (c100 - c000);
  const c10 = c010 + fx * (c110 - c010);
  const c01 = c001 + fx * (c101 - c001);
  const c11 = c011 + fx * (c111 - c011);
  const c0 = c00 + fy * (c10 - c00);
  const c1 = c01 + fy * (c11 - c01);
  return { value: c0 + fz * (c1 - c0), inBounds: true };
}

/**
 * Estimate occupied voxel count and bundle volume (mm^3) by rasterizing every streamline
 * segment onto either the loaded MRI voxel grid or an explicit isotropic `voxelSizeMm` grid.
 */
export function computeOccupiedVolume(tractogram, indices, { volume = null, voxelSizeMm = 2.0 } = {}) {
  const occupied = new Set();
  const { vertices, offsets } = tractogram;

  if (volume?.affine && volume?.dims) {
    const rasToVox = invert4(volume.affine);
    const a = volume.affine;
    const vx = Math.hypot(a[0][0], a[1][0], a[2][0]);
    const vy = Math.hypot(a[0][1], a[1][1], a[2][1]);
    const vz = Math.hypot(a[0][2], a[1][2], a[2][2]);
    // Exact voxel volume = |det(linear3x3)|
    const det = Math.abs(
      a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
        a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
        a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]),
    );
    const stepMm = Math.max(Math.min(vx, vy, vz) * 0.5, 0.25);
    const [nx, ny, nz] = volume.dims;

    for (let idx = 0; idx < indices.length; idx += 1) {
      const s = indices[idx];
      const start = offsets[s];
      const end = offsets[s + 1];
      for (let v = start; v < end - 1; v += 1) {
        const p = v * 3;
        const q = p + 3;
        const dist = Math.hypot(vertices[q] - vertices[p], vertices[q + 1] - vertices[p + 1], vertices[q + 2] - vertices[p + 2]);
        const steps = Math.max(1, Math.min(256, Math.ceil(dist / stepMm)));
        for (let k = 0; k <= steps; k += 1) {
          const t = k / steps;
          const [ix, iy, iz] = transformPoint(
            rasToVox,
            vertices[p] + t * (vertices[q] - vertices[p]),
            vertices[p + 1] + t * (vertices[q + 1] - vertices[p + 1]),
            vertices[p + 2] + t * (vertices[q + 2] - vertices[p + 2]),
          );
          const ri = Math.round(ix);
          const rj = Math.round(iy);
          const rk = Math.round(iz);
          if (ri >= 0 && rj >= 0 && rk >= 0 && ri < nx && rj < ny && rk < nz) {
            occupied.add(ri + nx * (rj + ny * rk));
          }
        }
      }
    }
    return {
      voxelCount: occupied.size,
      volumeMm3: occupied.size * det,
      volumeMl: (occupied.size * det) / 1000,
      gridDescription: `MRI grid (${vx.toFixed(2)}×${vy.toFixed(2)}×${vz.toFixed(2)} mm)`,
    };
  }

  const res = Math.max(0.1, Number(voxelSizeMm) || 2.0);
  const invRes = 1 / res;
  const stepMm = res * 0.5;
  for (let idx = 0; idx < indices.length; idx += 1) {
    const s = indices[idx];
    const start = offsets[s];
    const end = offsets[s + 1];
    for (let v = start; v < end - 1; v += 1) {
      const p = v * 3;
      const q = p + 3;
      const dist = Math.hypot(vertices[q] - vertices[p], vertices[q + 1] - vertices[p + 1], vertices[q + 2] - vertices[p + 2]);
      const steps = Math.max(1, Math.min(256, Math.ceil(dist / stepMm)));
      for (let k = 0; k <= steps; k += 1) {
        const t = k / steps;
        const gx = Math.floor((vertices[p] + t * (vertices[q] - vertices[p])) * invRes);
        const gy = Math.floor((vertices[p + 1] + t * (vertices[q + 1] - vertices[p + 1])) * invRes);
        const gz = Math.floor((vertices[p + 2] + t * (vertices[q + 2] - vertices[p + 2])) * invRes);
        occupied.add(`${gx},${gy},${gz}`);
      }
    }
  }
  const volumeMm3 = occupied.size * res * res * res;
  return {
    voxelCount: occupied.size,
    volumeMm3,
    volumeMl: volumeMm3 / 1000,
    gridDescription: `isotropic ${res.toFixed(2)} mm`,
  };
}

/**
 * Compute bundle summary statistics over `indices`.
 */
export function computeBundleStatistics(
  tractogram,
  indices,
  { metrics = null, volume = null, voxelSizeMm = 2.0, useWeights = false, histogramRange = null } = {},
) {
  const n = indices.length;
  const lengths = new Float32Array(n);
  const curvatures = new Float32Array(n);
  const subsetWeights = useWeights && tractogram.weights ? new Float32Array(n) : null;

  for (let i = 0; i < n; i += 1) {
    const s = indices[i];
    lengths[i] = metrics ? metrics.lengthMm[s] : streamlineLength(tractogram.vertices, tractogram.offsets[s], tractogram.offsets[s + 1]);
    curvatures[i] = metrics ? metrics.meanCurvature[s] : Number.NaN;
    if (subsetWeights) subsetWeights[i] = tractogram.weights[s];
  }

  const lengthStats = summarizeDistribution(lengths, subsetWeights);
  const curvatureStats = metrics ? summarizeDistribution(curvatures, subsetWeights) : null;
  const vol = computeOccupiedVolume(tractogram, indices, { volume, voxelSizeMm });

  // Build 16-bin length histogram (using explicit shared range when comparing subsets).
  const bins = 16;
  const histogram = [];
  const hasExplicitRange =
    Array.isArray(histogramRange) &&
    Number.isFinite(histogramRange[0]) &&
    Number.isFinite(histogramRange[1]);
  if (lengthStats.count > 0 || hasExplicitRange) {
    const lo = hasExplicitRange ? histogramRange[0] : lengthStats.min;
    const rawHi = hasExplicitRange ? histogramRange[1] : lengthStats.max;
    const hi = Math.max(rawHi, lo + 1e-3);
    const width = (hi - lo) / bins;
    const counts = new Uint32Array(bins);
    for (let i = 0; i < lengths.length; i += 1) {
      if (!Number.isFinite(lengths[i])) continue;
      const b = Math.min(bins - 1, Math.max(0, Math.floor((lengths[i] - lo) / width)));
      counts[b] += 1;
    }
    for (let b = 0; b < bins; b += 1) {
      histogram.push({
        startMm: lo + b * width,
        endMm: lo + (b + 1) * width,
        count: counts[b],
      });
    }
  }

  return {
    streamlineCount: n,
    weighting: subsetWeights ? "imported-weights" : "equal-streamline",
    length: lengthStats,
    curvature: curvatureStats,
    occupiedVolume: vol,
    lengthHistogram: histogram,
  };
}

/**
 * Sample a scalar MRI volume along streamlines in `indices`, producing:
 * - Per-streamline mean scalar values + explicit out-of-bounds sample counts
 * - Flip-aligned along-tract profile across `numNodes` nodes (mean, sd, median, iqr, nValid)
 */
export function sampleScalarAlongTract(
  tractogram,
  indices,
  volume,
  {
    numNodes = 50,
    interpolation = "trilinear",
    useWeights = false,
    referenceCentroid = null,
  } = {},
) {
  const kNodes = Math.max(4, Math.min(200, Math.round(numNodes)));
  const rasToVox = invert4(volume.affine);
  const n = indices.length;

  // Establish a consistent orientation reference using the bundle centroid.
  let centroid = referenceCentroid;
  if (!centroid && n > 0) {
    centroid = computeBundleCentroidAndMedoid(tractogram, indices, kNodes).centroid;
  }

  const perStreamlineMean = new Float32Array(n);
  const perStreamlineValid = new Uint32Array(n);
  const perStreamlineOob = new Uint32Array(n);
  const nodeMatrix = new Float32Array(n * kNodes);
  const weights = useWeights && tractogram.weights ? new Float32Array(n) : null;

  let totalSamples = 0;
  let totalOob = 0;

  for (let i = 0; i < n; i += 1) {
    const s = indices[i];
    if (weights) weights[i] = tractogram.weights[s];
    const resampled = resampleStreamline(
      tractogram.vertices,
      tractogram.offsets[s],
      tractogram.offsets[s + 1],
      kNodes,
    );
    let flipped = false;
    if (centroid && centroid.length === kNodes * 3) {
      flipped = mdfDistance(centroid, resampled, kNodes).flipped;
    }

    let sum = 0;
    let validCount = 0;
    let oobCount = 0;
    for (let node = 0; node < kNodes; node += 1) {
      const srcIdx = (flipped ? kNodes - 1 - node : node) * 3;
      const sample = sampleVolumeAtWorldMM(
        volume,
        rasToVox,
        resampled[srcIdx],
        resampled[srcIdx + 1],
        resampled[srcIdx + 2],
        interpolation,
      );
      totalSamples += 1;
      if (sample.inBounds && Number.isFinite(sample.value)) {
        nodeMatrix[i * kNodes + node] = sample.value;
        sum += sample.value;
        validCount += 1;
      } else {
        nodeMatrix[i * kNodes + node] = Number.NaN;
        oobCount += 1;
        totalOob += 1;
      }
    }
    perStreamlineMean[i] = validCount > 0 ? sum / validCount : Number.NaN;
    perStreamlineValid[i] = validCount;
    perStreamlineOob[i] = oobCount;
  }

  const profile = [];
  const colValues = new Float32Array(n);
  for (let node = 0; node < kNodes; node += 1) {
    for (let i = 0; i < n; i += 1) colValues[i] = nodeMatrix[i * kNodes + node];
    const stats = summarizeDistribution(colValues, weights);
    profile.push({
      node,
      positionFraction: kNodes > 1 ? node / (kNodes - 1) : 0,
      ...stats,
    });
  }

  const aggregate = summarizeDistribution(perStreamlineMean, weights);

  return {
    volumeName: volume.name || "scalar",
    interpolation,
    numNodes: kNodes,
    weighting: weights ? "imported-weights" : "equal-streamline",
    totalSamples,
    outOfBoundsSamples: totalOob,
    outOfBoundsFraction: totalSamples > 0 ? totalOob / totalSamples : 0,
    aggregate,
    perStreamlineMean,
    perStreamlineValid,
    perStreamlineOob,
    profile,
    centroid,
  };
}

/** Format along-tract comparison profile as CSV for reproducible export. */
export function formatAlongTractCsv(originalProfile, refinedProfile = null) {
  const header = refinedProfile
    ? "node,position_fraction,orig_mean,orig_sd,orig_median,orig_iqr,orig_n,refined_mean,refined_sd,refined_median,refined_iqr,refined_n"
    : "node,position_fraction,mean,sd,median,iqr,n";
  const fmt = (v) => (Number.isFinite(v) ? v.toFixed(6) : "");
  const rows = [header];
  for (let i = 0; i < originalProfile.length; i += 1) {
    const a = originalProfile[i];
    if (refinedProfile) {
      const b = refinedProfile[i] ?? {};
      rows.push(
        [
          a.node,
          a.positionFraction.toFixed(4),
          fmt(a.mean),
          fmt(a.sd),
          fmt(a.median),
          fmt(a.iqr),
          a.count,
          fmt(b.mean),
          fmt(b.sd),
          fmt(b.median),
          fmt(b.iqr),
          b.count ?? 0,
        ].join(","),
      );
    } else {
      rows.push(
        [a.node, a.positionFraction.toFixed(4), fmt(a.mean), fmt(a.sd), fmt(a.median), fmt(a.iqr), a.count].join(","),
      );
    }
  }
  return `${rows.join("\n")}\n`;
}
