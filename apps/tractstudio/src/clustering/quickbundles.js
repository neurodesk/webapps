// QuickBundles-style Minimum average Direct-Flip (MDF) streamline clustering
// (Garyfallidis et al., Frontiers in Neuroscience, 2012).
//
// Operates on a non-destructive arc-length resampled representation (`numPoints`,
// default 12) so the original streamline geometry is never modified.

import { mdfDistance, resampleStreamline } from "../geometry/metrics.js";

/**
 * Cluster streamlines in `indices` using single-pass QuickBundles MDF thresholding.
 * Returns clusters sorted largest-first, each with:
 *   - `id`: 0-based cluster rank
 *   - `indices`: Uint32Array of original streamline IDs
 *   - `centroid`: Float32Array(numPoints * 3) representative curve
 *   - `representativeId`: streamline ID closest to cluster centroid
 *   - `meanDistanceMm`: mean MDF distance to cluster centroid
 */
export function runQuickBundles(
  tractogram,
  indices,
  { thresholdMm = 15, numPoints = 12, maxClusters = 256 } = {},
) {
  if (!indices || indices.length === 0) return [];
  const thresh = Math.max(0.1, Number(thresholdMm) || 15);
  const kPts = Math.max(4, Math.min(64, Math.round(numPoints)));
  const coordsLen = kPts * 3;

  const resampled = new Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    const s = indices[i];
    resampled[i] = resampleStreamline(
      tractogram.vertices,
      tractogram.offsets[s],
      tractogram.offsets[s + 1],
      kPts,
    );
  }

  // Each internal cluster keeps a running vertex sum `vSum` and `count`.
  const rawClusters = [];
  for (let i = 0; i < indices.length; i += 1) {
    const s = indices[i];
    const pts = resampled[i];

    let bestIdx = -1;
    let bestDist = Infinity;
    let bestFlipped = false;

    for (let c = 0; c < rawClusters.length; c += 1) {
      const cluster = rawClusters[c];
      const { mdf, flipped } = mdfDistance(cluster.centroid, pts, kPts);
      if (mdf < bestDist) {
        bestDist = mdf;
        bestIdx = c;
        bestFlipped = flipped;
      }
    }

    if (bestIdx !== -1 && (bestDist <= thresh || rawClusters.length >= maxClusters)) {
      const cluster = rawClusters[bestIdx];
      cluster.members.push(s);
      cluster.memberResampledIdx.push(i);
      const n = cluster.members.length;
      const invN = 1 / n;
      for (let p = 0; p < kPts; p += 1) {
        const src = (bestFlipped ? kPts - 1 - p : p) * 3;
        const dst = p * 3;
        cluster.vSum[dst] += pts[src];
        cluster.vSum[dst + 1] += pts[src + 1];
        cluster.vSum[dst + 2] += pts[src + 2];
        cluster.centroid[dst] = cluster.vSum[dst] * invN;
        cluster.centroid[dst + 1] = cluster.vSum[dst + 1] * invN;
        cluster.centroid[dst + 2] = cluster.vSum[dst + 2] * invN;
      }
    } else {
      rawClusters.push({
        members: [s],
        memberResampledIdx: [i],
        vSum: new Float32Array(pts),
        centroid: new Float32Array(pts),
      });
    }
  }

  rawClusters.sort((a, b) => b.members.length - a.members.length);

  return rawClusters.map((cluster, rank) => {
    let bestRep = cluster.members[0];
    let bestRepDist = Infinity;
    let distSum = 0;
    for (let j = 0; j < cluster.members.length; j += 1) {
      const { mdf } = mdfDistance(cluster.centroid, resampled[cluster.memberResampledIdx[j]], kPts);
      distSum += mdf;
      if (mdf < bestRepDist) {
        bestRepDist = mdf;
        bestRep = cluster.members[j];
      }
    }
    return {
      id: rank,
      indices: Uint32Array.from(cluster.members),
      size: cluster.members.length,
      centroid: cluster.centroid,
      representativeId: bestRep,
      meanDistanceMm: distSum / cluster.members.length,
    };
  });
}
