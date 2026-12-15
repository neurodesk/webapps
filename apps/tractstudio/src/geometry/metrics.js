// Exact streamline geometric metrics, non-destructive arc-length resampling,
// Minimum average Direct-Flip (MDF) distance, and bundle centroid/medoid computation.
//
// Note on sampling-density sensitivity: discrete curvature and turning angles depend on
// vertex spacing. `computeStreamlineMetrics` optionally computes curvature on a uniformly
// arc-length resampled copy without ever modifying the original tractogram geometry.

export function streamlineLength(vertices, start, end) {
  let len = 0;
  for (let v = start + 1; v < end; v += 1) {
    const a = (v - 1) * 3;
    const b = v * 3;
    len += Math.hypot(
      vertices[b] - vertices[a],
      vertices[b + 1] - vertices[a + 1],
      vertices[b + 2] - vertices[a + 2],
    );
  }
  return len;
}

/**
 * Uniformly resample one streamline to `numPoints` vertices along arc length.
 * Returns a fresh `Float32Array(numPoints * 3)` without modifying source vertices.
 */
export function resampleStreamline(vertices, start, end, numPoints) {
  const nSrc = end - start;
  const out = new Float32Array(numPoints * 3);
  if (nSrc <= 0 || numPoints <= 0) return out;
  if (nSrc === 1 || numPoints === 1) {
    const x = vertices[start * 3];
    const y = vertices[start * 3 + 1];
    const z = vertices[start * 3 + 2];
    for (let i = 0; i < numPoints; i += 1) {
      out[i * 3] = x;
      out[i * 3 + 1] = y;
      out[i * 3 + 2] = z;
    }
    return out;
  }

  const cumLen = new Float64Array(nSrc);
  cumLen[0] = 0;
  for (let i = 1; i < nSrc; i += 1) {
    const a = (start + i - 1) * 3;
    const b = (start + i) * 3;
    cumLen[i] =
      cumLen[i - 1] +
      Math.hypot(vertices[b] - vertices[a], vertices[b + 1] - vertices[a + 1], vertices[b + 2] - vertices[a + 2]);
  }
  const totalLen = cumLen[nSrc - 1];
  if (totalLen <= 1e-12) {
    const x = vertices[start * 3];
    const y = vertices[start * 3 + 1];
    const z = vertices[start * 3 + 2];
    for (let i = 0; i < numPoints; i += 1) {
      out[i * 3] = x;
      out[i * 3 + 1] = y;
      out[i * 3 + 2] = z;
    }
    return out;
  }

  let seg = 0;
  for (let k = 0; k < numPoints; k += 1) {
    const target = (k / (numPoints - 1)) * totalLen;
    while (seg < nSrc - 2 && cumLen[seg + 1] < target) seg += 1;
    const segStart = cumLen[seg];
    const segLen = cumLen[seg + 1] - segStart;
    const t = segLen > 1e-12 ? Math.min(1, Math.max(0, (target - segStart) / segLen)) : 0;
    const a = (start + seg) * 3;
    const b = a + 3;
    out[k * 3] = vertices[a] + t * (vertices[b] - vertices[a]);
    out[k * 3 + 1] = vertices[a + 1] + t * (vertices[b + 1] - vertices[a + 1]);
    out[k * 3 + 2] = vertices[a + 2] + t * (vertices[b + 2] - vertices[a + 2]);
  }
  return out;
}

/**
 * Compute detailed geometric quality metrics for a single streamline.
 * - lengthMm: arc length (mm)
 * - endpointDistanceMm: Euclidean distance between first and last vertex (mm)
 * - tortuosity: lengthMm / endpointDistanceMm (Infinity if closed loop)
 * - meanCurvature: mean discrete curvature 2 * sin(theta/2) / ds (1/mm)
 * - maxCurvature: maximum discrete curvature (1/mm)
 * - maxTurningAngleDeg: maximum local segment-to-segment turning angle (degrees)
 * - totalTurningDeg: cumulative turning angle along trajectory (degrees)
 * - isLoop: heuristic flag (totalTurningDeg >= 270 && endpointDistanceMm < 0.35 * lengthMm)
 */
export function computeStreamlineMetrics(vertices, start, end, { resampleStepMm = 0 } = {}) {
  const nPts = end - start;
  if (nPts < 2) {
    return {
      vertexCount: nPts,
      lengthMm: 0,
      endpointDistanceMm: 0,
      tortuosity: 1,
      meanCurvature: 0,
      maxCurvature: 0,
      maxTurningAngleDeg: 0,
      totalTurningDeg: 0,
      isLoop: false,
    };
  }

  const lengthMm = streamlineLength(vertices, start, end);
  const first = start * 3;
  const last = (end - 1) * 3;
  const endpointDistanceMm = Math.hypot(
    vertices[last] - vertices[first],
    vertices[last + 1] - vertices[first + 1],
    vertices[last + 2] - vertices[first + 2],
  );
  const tortuosity = endpointDistanceMm > 1e-6 ? lengthMm / endpointDistanceMm : Infinity;

  let pts = vertices;
  let pStart = start;
  let pEnd = end;
  if (resampleStepMm > 0 && lengthMm > resampleStepMm * 2) {
    const targetN = Math.max(3, Math.min(512, Math.round(lengthMm / resampleStepMm) + 1));
    pts = resampleStreamline(vertices, start, end, targetN);
    pStart = 0;
    pEnd = targetN;
  }

  let curvSum = 0;
  let curvCount = 0;
  let maxCurvature = 0;
  let maxTurnRad = 0;
  let totalTurnRad = 0;

  for (let v = pStart + 1; v < pEnd - 1; v += 1) {
    const a = (v - 1) * 3;
    const b = v * 3;
    const c = (v + 1) * 3;
    const d1x = pts[b] - pts[a], d1y = pts[b + 1] - pts[a + 1], d1z = pts[b + 2] - pts[a + 2];
    const d2x = pts[c] - pts[b], d2y = pts[c + 1] - pts[b + 1], d2z = pts[c + 2] - pts[b + 2];
    const l1 = Math.hypot(d1x, d1y, d1z);
    const l2 = Math.hypot(d2x, d2y, d2z);
    if (l1 < 1e-9 || l2 < 1e-9) continue;
    const cosTheta = Math.max(-1, Math.min(1, (d1x * d2x + d1y * d2y + d1z * d2z) / (l1 * l2)));
    const theta = Math.acos(cosTheta);
    if (theta > maxTurnRad) maxTurnRad = theta;
    totalTurnRad += theta;
    const ds = 0.5 * (l1 + l2);
    const kappa = (2 * Math.sin(theta * 0.5)) / ds;
    curvSum += kappa;
    curvCount += 1;
    if (kappa > maxCurvature) maxCurvature = kappa;
  }

  const radToDeg = 180 / Math.PI;
  const maxTurningAngleDeg = maxTurnRad * radToDeg;
  const totalTurningDeg = totalTurnRad * radToDeg;
  const isLoop =
    lengthMm > 1e-3 &&
    ((totalTurningDeg >= 270 && endpointDistanceMm < 0.35 * lengthMm) ||
      (endpointDistanceMm < 0.15 * lengthMm && totalTurningDeg >= 180));

  return {
    vertexCount: nPts,
    lengthMm,
    endpointDistanceMm,
    tortuosity,
    meanCurvature: curvCount > 0 ? curvSum / curvCount : 0,
    maxCurvature,
    maxTurningAngleDeg,
    totalTurningDeg,
    isLoop,
  };
}

/**
 * Compute per-streamline geometric summary arrays for an entire tractogram.
 */
export function computeAllStreamlineMetrics(tractogram, { resampleStepMm = 0 } = {}) {
  const n = tractogram.streamlineCount;
  const lengthMm = new Float32Array(n);
  const endpointDistanceMm = new Float32Array(n);
  const tortuosity = new Float32Array(n);
  const meanCurvature = new Float32Array(n);
  const maxCurvature = new Float32Array(n);
  const maxTurningAngleDeg = new Float32Array(n);
  const isLoop = new Uint8Array(n);

  for (let s = 0; s < n; s += 1) {
    const m = computeStreamlineMetrics(
      tractogram.vertices,
      tractogram.offsets[s],
      tractogram.offsets[s + 1],
      { resampleStepMm },
    );
    lengthMm[s] = m.lengthMm;
    endpointDistanceMm[s] = m.endpointDistanceMm;
    tortuosity[s] = Number.isFinite(m.tortuosity) ? m.tortuosity : 999;
    meanCurvature[s] = m.meanCurvature;
    maxCurvature[s] = m.maxCurvature;
    maxTurningAngleDeg[s] = m.maxTurningAngleDeg;
    isLoop[s] = m.isLoop ? 1 : 0;
  }
  return {
    lengthMm,
    endpointDistanceMm,
    tortuosity,
    meanCurvature,
    maxCurvature,
    maxTurningAngleDeg,
    isLoop,
  };
}

/**
 * Direct and Flipped mean Euclidean point-to-point distance between two equal-length
 * resampled streamlines `a` and `b` (Float32Array of length `numPoints * 3`).
 * Returns `{ mdf, flipped }`.
 */
export function mdfDistance(a, b, numPoints) {
  let directSum = 0;
  let flipSum = 0;
  for (let i = 0; i < numPoints; i += 1) {
    const ai = i * 3;
    const bi = i * 3;
    const fi = (numPoints - 1 - i) * 3;
    directSum += Math.hypot(a[ai] - b[bi], a[ai + 1] - b[bi + 1], a[ai + 2] - b[bi + 2]);
    flipSum += Math.hypot(a[ai] - b[fi], a[ai + 1] - b[fi + 1], a[ai + 2] - b[fi + 2]);
  }
  const direct = directSum / numPoints;
  const flip = flipSum / numPoints;
  if (flip < direct) return { mdf: flip, flipped: true };
  return { mdf: direct, flipped: false };
}

/**
 * Compute flip-aligned bundle centroid and medoid streamline (MDF distance) over `indices`.
 */
export function computeBundleCentroidAndMedoid(tractogram, indices, numPoints = 20) {
  if (!indices.length) {
    return { centroid: new Float32Array(0), medoidId: null, distances: new Float32Array(0) };
  }
  const resampled = indices.map((s) =>
    resampleStreamline(tractogram.vertices, tractogram.offsets[s], tractogram.offsets[s + 1], numPoints),
  );
  const centroid = new Float32Array(resampled[0]);
  // Align each streamline to the running mean orientation (direct vs flipped).
  for (let i = 1; i < resampled.length; i += 1) {
    const cur = resampled[i];
    // Compare against current mean (centroid / i)
    const meanTmp = new Float32Array(numPoints * 3);
    const inv = 1 / i;
    for (let j = 0; j < meanTmp.length; j += 1) meanTmp[j] = centroid[j] * inv;
    const { flipped } = mdfDistance(meanTmp, cur, numPoints);
    for (let k = 0; k < numPoints; k += 1) {
      const src = (flipped ? numPoints - 1 - k : k) * 3;
      const dst = k * 3;
      centroid[dst] += cur[src];
      centroid[dst + 1] += cur[src + 1];
      centroid[dst + 2] += cur[src + 2];
    }
  }
  const invN = 1 / resampled.length;
  for (let j = 0; j < centroid.length; j += 1) centroid[j] *= invN;

  const distances = new Float32Array(indices.length);
  let bestDist = Infinity;
  let medoidId = indices[0];
  for (let i = 0; i < indices.length; i += 1) {
    const { mdf } = mdfDistance(centroid, resampled[i], numPoints);
    distances[i] = mdf;
    if (mdf < bestDist) {
      bestDist = mdf;
      medoidId = indices[i];
    }
  }
  return { centroid, medoidId, distances };
}
