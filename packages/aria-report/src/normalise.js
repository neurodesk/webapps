// Pure intensity normalization, percentile landmark matching, and separable 3D Gaussian
// smoothing for longitudinal FLAIR ARIA-E comparison and susceptibility preprocessing.
//
// All 3D volumes use NIfTI Fortran linear order: x + nx * (y + ny * z).
import { gaussianSmooth3d } from '@neurodesk/image-ops/gaussian';
import { dilateMask3D, erodeMask3D } from '@neurodesk/image-ops/morphology';
import { interiorDistanceTransformMm } from '@neurodesk/image-ops/edt';
import { quantileSorted as quantileSortedCore } from '@neurodesk/math-fit/stats';

export { gaussianSmooth3d, interiorDistanceTransformMm };

export function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  return quantileSortedCore(sorted, q);
}

export function maskedPositiveValues(data, mask) {
  const values = [];
  for (let i = 0; i < data.length; i++) {
    if (mask && !mask[i]) continue;
    const v = data[i];
    if (Number.isFinite(v) && v > 0) values.push(v);
  }
  values.sort((a, b) => a - b);
  return values;
}

/**
 * Compute robust median and MAD-derived SD (1.4826 * MAD) inside `mask` over positive voxels.
 */
export function robustMaskStats(data, mask) {
  const sorted = maskedPositiveValues(data, mask);
  if (!sorted.length) {
    return { count: 0, median: 0, mad: 0, robustSd: 1, p10: 0, p25: 0, p50: 0, p75: 0, p90: 0, p99: 0 };
  }
  const median = quantileSorted(sorted, 0.5);
  const absDev = new Float32Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) {
    absDev[i] = Math.abs(sorted[i] - median);
  }
  absDev.sort();
  const mad = quantileSorted(absDev, 0.5);
  const p10 = quantileSorted(sorted, 0.1);
  const p25 = quantileSorted(sorted, 0.25);
  const p75 = quantileSorted(sorted, 0.75);
  const p90 = quantileSorted(sorted, 0.9);
  const p99 = quantileSorted(sorted, 0.99);
  const iqrSd = (p75 - p25) / 1.3489795;
  const robustSd = Math.max(1.4826 * mad, iqrSd * 0.25, 1e-6);
  return {
    count: sorted.length,
    median,
    mad,
    robustSd,
    p10,
    p25,
    p50: median,
    p75,
    p90,
    p99,
  };
}

/**
 * Robust z-score normalization inside `mask`, leaving outside voxels at 0.
 */
export function robustZScore(data, mask) {
  const stats = robustMaskStats(data, mask);
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    if (mask && !mask[i]) continue;
    const v = data[i];
    out[i] = Number.isFinite(v) ? (v - stats.median) / stats.robustSd : 0;
  }
  return { data: out, stats };
}

/**
 * Piecewise-linear Nyul-style percentile landmark matching mapping `source` intensities
 * onto `reference` intensities over `jointMask`, optionally fitting landmarks on `fitMask`
 * so large focal pathology does not pull up upper quantiles.
 */
export function matchIntensityLandmarks(
  source,
  reference,
  jointMask,
  percentiles = [0.1, 0.25, 0.5, 0.75, 0.9],
  fitMask = jointMask,
) {
  const srcVals = maskedPositiveValues(source, fitMask);
  const refVals = maskedPositiveValues(reference, fitMask);
  if (srcVals.length < 32 || refVals.length < 32) {
    return { data: Float32Array.from(source), srcLandmarks: [], refLandmarks: [] };
  }

  const rawSrc = percentiles.map((p) => quantileSorted(srcVals, p));
  const rawRef = percentiles.map((p) => quantileSorted(refVals, p));
  // Deduplicate any flat landmark plateaus so slopes remain strictly finite
  const srcLandmarks = [0];
  const refLandmarks = [0];
  for (let i = 0; i < rawSrc.length; i++) {
    if (rawSrc[i] > srcLandmarks[srcLandmarks.length - 1] + 1e-6) {
      srcLandmarks.push(rawSrc[i]);
      refLandmarks.push(rawRef[i]);
    }
  }
  if (srcLandmarks.length < 2) {
    return { data: Float32Array.from(source), srcLandmarks, refLandmarks };
  }

  const last = srcLandmarks.length - 1;
  const topSlope = (refLandmarks[last] - refLandmarks[last - 1]) / (srcLandmarks[last] - srcLandmarks[last - 1]);
  const out = new Float32Array(source.length);

  for (let i = 0; i < source.length; i++) {
    if (jointMask && !jointMask[i]) continue;
    const v = source[i];
    if (!Number.isFinite(v) || v <= 0) continue;
    if (v >= srcLandmarks[last]) {
      out[i] = refLandmarks[last] + (v - srcLandmarks[last]) * topSlope;
      continue;
    }
    let seg = 0;
    while (seg < last - 1 && v > srcLandmarks[seg + 1]) seg++;
    const x0 = srcLandmarks[seg];
    const x1 = srcLandmarks[seg + 1];
    const y0 = refLandmarks[seg];
    const y1 = refLandmarks[seg + 1];
    const t = (v - x0) / (x1 - x0);
    out[i] = y0 + t * (y1 - y0);
  }
  return { data: out, srcLandmarks, refLandmarks };
}

/**
 * Two-pass symmetric outlier-trimmed landmark matching: excludes |reference - g0 * source| > trimZ * sd0
 * symmetrically from landmark fitting so unchanged pairs remain unbiased while large focal follow-up
 * hyperintensities (e.g. 35-50 mm ARIA-E) do not pull up p75/p90 and suppress their own difference signal.
 */
export function matchIntensityLandmarksRobust(
  source,
  reference,
  jointMask,
  { percentiles = [0.1, 0.25, 0.5, 0.75, 0.9], trimZ = 3.0 } = {},
) {
  const srcPos = maskedPositiveValues(source, jointMask);
  if (srcPos.length < 64) {
    return matchIntensityLandmarks(source, reference, jointMask, percentiles);
  }
  const srcFloor = quantileSorted(srcPos, 0.2);
  const ratios = [];
  for (let i = 0; i < source.length; i++) {
    if (jointMask && !jointMask[i]) continue;
    if (source[i] >= srcFloor && reference[i] > 0) {
      ratios.push(reference[i] / source[i]);
    }
  }
  ratios.sort((a, b) => a - b);
  const g0 = ratios.length ? quantileSorted(ratios, 0.5) : 1;

  const absRes = [];
  for (let i = 0; i < source.length; i++) {
    if (jointMask && !jointMask[i]) continue;
    absRes.push(Math.abs(reference[i] - g0 * source[i]));
  }
  absRes.sort((a, b) => a - b);
  const sd0 = Math.max(1.4826 * quantileSorted(absRes, 0.5), 1e-5);

  const fitMask = new Uint8Array(source.length);
  let inliers = 0;
  for (let i = 0; i < source.length; i++) {
    if (jointMask && !jointMask[i]) continue;
    if (Math.abs(reference[i] - g0 * source[i]) <= trimZ * sd0) {
      fitMask[i] = 1;
      inliers++;
    }
  }
  return matchIntensityLandmarks(
    source,
    reference,
    jointMask,
    percentiles,
    inliers >= 100 ? fitMask : jointMask,
  );
}

/**
 * Binary 3D dilation with a 6-connected structuring element.
 */
export function dilateMask3d(mask, dims, iterations = 1) {
  return dilateMask3D(mask, dims, iterations, Uint8Array);
}

/**
 * Binary 3D erosion with a 6-connected structuring element (volume borders treated as outside).
 */
export function erodeMask3d(mask, dims, iterations = 1) {
  let cur = Uint8Array.from(mask, (v) => (v ? 1 : 0));
  for (let it = 0; it < iterations; it += 1) {
    cur = erodeMask3D(cur, dims, Uint8Array, { borderOutside: true });
  }
  return cur;
}
