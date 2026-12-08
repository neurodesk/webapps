// Pure intensity normalization, percentile landmark matching, and separable 3D Gaussian
// smoothing for longitudinal FLAIR ARIA-E comparison and susceptibility preprocessing.
//
// All 3D volumes use NIfTI Fortran linear order: x + nx * (y + ny * z).

export function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const clamped = Math.min(1, Math.max(0, q));
  const pos = clamped * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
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
 * onto `reference` intensities over their joint brain mask. Uses conservative interior
 * landmarks [10, 25, 50, 75, 90] so focal bright follow-up pathology (top 1-5%) does not
 * distort the intensity mapping.
 */
export function matchIntensityLandmarks(source, reference, jointMask, percentiles = [0.1, 0.25, 0.5, 0.75, 0.9]) {
  const srcVals = maskedPositiveValues(source, jointMask);
  const refVals = maskedPositiveValues(reference, jointMask);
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

function gaussianKernel1d(sigmaVoxels) {
  if (!Number.isFinite(sigmaVoxels) || sigmaVoxels <= 0.05) return Float32Array.of(1);
  const radius = Math.max(1, Math.ceil(sigmaVoxels * 3));
  const k = new Float32Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const w = Math.exp(-0.5 * (i / sigmaVoxels) ** 2);
    k[i + radius] = w;
    sum += w;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
}

/**
 * Separable 3D Gaussian blur in physical mm (clamped boundary).
 */
export function gaussianSmooth3d(data, dims, spacingMm, sigmaMm) {
  if (!Number.isFinite(sigmaMm) || sigmaMm <= 0) return Float32Array.from(data);
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const kx = gaussianKernel1d(sigmaMm / spacingMm[0]);
  const ky = gaussianKernel1d(sigmaMm / spacingMm[1]);
  const kz = gaussianKernel1d(sigmaMm / spacingMm[2]);

  const tmp1 = new Float32Array(data.length);
  const rx = (kx.length - 1) >> 1;
  for (let z = 0; z < nz; z++) {
    const zBase = z * slice;
    for (let y = 0; y < ny; y++) {
      const rowBase = zBase + y * nx;
      for (let x = 0; x < nx; x++) {
        let acc = 0;
        for (let d = -rx; d <= rx; d++) {
          const xx = Math.min(nx - 1, Math.max(0, x + d));
          acc += data[rowBase + xx] * kx[d + rx];
        }
        tmp1[rowBase + x] = acc;
      }
    }
  }

  const tmp2 = new Float32Array(data.length);
  const ry = (ky.length - 1) >> 1;
  for (let z = 0; z < nz; z++) {
    const zBase = z * slice;
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        let acc = 0;
        for (let d = -ry; d <= ry; d++) {
          const yy = Math.min(ny - 1, Math.max(0, y + d));
          acc += tmp1[zBase + yy * nx + x] * ky[d + ry];
        }
        tmp2[zBase + y * nx + x] = acc;
      }
    }
  }

  const out = new Float32Array(data.length);
  const rz = (kz.length - 1) >> 1;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      const yOff = y * nx;
      for (let x = 0; x < nx; x++) {
        let acc = 0;
        for (let d = -rz; d <= rz; d++) {
          const zz = Math.min(nz - 1, Math.max(0, z + d));
          acc += tmp2[zz * slice + yOff + x] * kz[d + rz];
        }
        out[z * slice + yOff + x] = acc;
      }
    }
  }
  return out;
}

/**
 * Binary 3D dilation with a 6-connected or 26-connected structuring element.
 */
export function dilateMask3d(mask, dims, iterations = 1) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  let cur = Uint8Array.from(mask, (v) => (v ? 1 : 0));
  for (let it = 0; it < iterations; it++) {
    const next = Uint8Array.from(cur);
    for (let z = 0; z < nz; z++) {
      const zBase = z * slice;
      for (let y = 0; y < ny; y++) {
        const yBase = zBase + y * nx;
        for (let x = 0; x < nx; x++) {
          const idx = yBase + x;
          if (!cur[idx]) continue;
          if (x > 0) next[idx - 1] = 1;
          if (x + 1 < nx) next[idx + 1] = 1;
          if (y > 0) next[idx - nx] = 1;
          if (y + 1 < ny) next[idx + nx] = 1;
          if (z > 0) next[idx - slice] = 1;
          if (z + 1 < nz) next[idx + slice] = 1;
        }
      }
    }
    cur = next;
  }
  return cur;
}

/**
 * Exact 3D Euclidean distance transform inside a binary mask (distance to nearest
 * outside voxel, in mm), using Felzenszwalb & Huttenlocher's O(N) 1D parabolic envelope.
 */
function edt1dSquared(f, n, spacing, out) {
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  const s2 = spacing * spacing;
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q * s2) - (f[v[k]] + v[k] * v[k] * s2)) / (2 * s2 * (q - v[k]));
    while (k > 0 && s <= z[k]) {
      k--;
      s = ((f[q] + q * q * s2) - (f[v[k]] + v[k] * v[k] * s2)) / (2 * s2 * (q - v[k]));
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const diff = q - v[k];
    out[q] = s2 * diff * diff + f[v[k]];
  }
}

export function interiorDistanceTransformMm(mask, dims, spacingMm) {
  const [nx, ny, nz] = dims;
  const slice = nx * ny;
  const INF = 1e12;
  const dist2 = new Float32Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    dist2[i] = mask[i] ? INF : 0;
  }

  const maxDim = Math.max(nx, ny, nz);
  const lineIn = new Float64Array(maxDim);
  const lineOut = new Float64Array(maxDim);

  // X pass
  for (let z = 0; z < nz; z++) {
    const zBase = z * slice;
    for (let y = 0; y < ny; y++) {
      const rowBase = zBase + y * nx;
      for (let x = 0; x < nx; x++) lineIn[x] = dist2[rowBase + x];
      edt1dSquared(lineIn, nx, spacingMm[0], lineOut);
      for (let x = 0; x < nx; x++) dist2[rowBase + x] = lineOut[x];
    }
  }
  // Y pass
  for (let z = 0; z < nz; z++) {
    const zBase = z * slice;
    for (let x = 0; x < nx; x++) {
      for (let y = 0; y < ny; y++) lineIn[y] = dist2[zBase + y * nx + x];
      edt1dSquared(lineIn, ny, spacingMm[1], lineOut);
      for (let y = 0; y < ny; y++) dist2[zBase + y * nx + x] = lineOut[y];
    }
  }
  // Z pass
  for (let y = 0; y < ny; y++) {
    const yOff = y * nx;
    for (let x = 0; x < nx; x++) {
      for (let z = 0; z < nz; z++) lineIn[z] = dist2[z * slice + yOff + x];
      edt1dSquared(lineIn, nz, spacingMm[2], lineOut);
      for (let z = 0; z < nz; z++) dist2[z * slice + yOff + x] = Math.sqrt(Math.max(0, lineOut[z]));
    }
  }
  return dist2;
}
