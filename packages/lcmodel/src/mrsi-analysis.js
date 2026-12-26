// Pure MRSI analysis helpers: multi-nucleus metadata, affine & oblique MRSI-frame
// reslicing, multi-criterion QC thresholding, NIfTI ROI coverage & stats,
// spectral-point and ppm-band integral maps, 1D spatial profiles, side-by-side
// map comparison, time-domain B0 display shift, and 2H DMI time courses.
// Runs identically in Node, browser, and workers; delegates 1D FFT to
// @neurodesk/webapp-components/fft (cached radix-2 + Bluestein plans).

import { fft1d } from "@neurodesk/webapp-components/fft";

// ---------------------------------------------------------------------------
// Multi-nucleus definitions (1H, 31P, 2H DMI)
// ---------------------------------------------------------------------------

export const GYROMAGNETIC_MHZ_PER_T = Object.freeze({
  "1H": 42.577478518,
  "2H": 6.535901319,
  "31P": 17.235,
});

export const CARRIER_REFERENCE = Object.freeze({
  "1H": Object.freeze({ ppm: 4.65, label: "water" }),
  "2H": Object.freeze({ ppm: 4.7, label: "HDO" }),
  "31P": Object.freeze({ ppm: 0.0, label: "PCr" }),
});

export const PEAK_MARKERS = Object.freeze({
  "1H": Object.freeze([
    { ppm: 3.56, label: "Ins" },
    { ppm: 3.22, label: "Cho" },
    { ppm: 3.03, label: "Cr" },
    { ppm: 2.35, label: "Glx" },
    { ppm: 2.01, label: "NAA" },
    { ppm: 1.33, label: "Lac" },
  ]),
  "2H": Object.freeze([
    { ppm: 4.7, label: "HDO" },
    { ppm: 3.8, label: "Glc" },
    { ppm: 2.4, label: "Glx" },
    { ppm: 1.3, label: "Lac" },
  ]),
  "31P": Object.freeze([
    { ppm: 6.8, label: "PE" },
    { ppm: 6.2, label: "PC" },
    { ppm: 4.9, label: "Pi" },
    { ppm: 3.5, label: "GPE" },
    { ppm: 2.9, label: "GPC" },
    { ppm: 0.0, label: "PCr" },
    { ppm: -2.5, label: "γ-ATP" },
    { ppm: -7.6, label: "α-ATP" },
    { ppm: -16.2, label: "β-ATP" },
  ]),
});

export const DEFAULT_DISPLAY_PPM = Object.freeze({
  "1H": Object.freeze([4.2, 0.2]),
  "2H": Object.freeze([7.0, 0.0]),
  "31P": Object.freeze([10.0, -20.0]),
});

/**
 * Normalize a nucleus string or NIfTI-MRS array ("1H", "2H", "31P").
 * Missing/empty values default to "1H"; explicit unsupported nuclei (e.g. "13C")
 * are preserved as cleaned uppercase tokens rather than misclassified as "1H".
 */
export function parseNucleus(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return "1H";
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned || cleaned === "1H" || cleaned === "H1" || cleaned === "PROTON") return "1H";
  if (cleaned === "2H" || cleaned === "H2" || cleaned === "DEUTERIUM") return "2H";
  if (cleaned === "31P" || cleaned === "P31" || cleaned === "PHOSPHORUS") return "31P";
  return cleaned;
}

export function defaultRefPpm(nucleus) {
  const n = parseNucleus(nucleus);
  return CARRIER_REFERENCE[n] ? CARRIER_REFERENCE[n].ppm : 0.0;
}

export function defaultPpmRange(nucleus) {
  const r = DEFAULT_DISPLAY_PPM[parseNucleus(nucleus)] ?? DEFAULT_DISPLAY_PPM["1H"];
  return [r[0], r[1]];
}

export function peakMarkersFor(nucleus) {
  return PEAK_MARKERS[parseNucleus(nucleus)] ?? [];
}

export function fieldStrengthT(frequencyMhz, nucleus = "1H") {
  const gamma = GYROMAGNETIC_MHZ_PER_T[parseNucleus(nucleus)];
  if (!gamma) return null;
  return Number.isFinite(frequencyMhz) && frequencyMhz > 0 ? frequencyMhz / gamma : null;
}

// ---------------------------------------------------------------------------
// 4x4 Affine math & oblique MRSI-frame alignment
// ---------------------------------------------------------------------------

/** Normalize either a nested 4x4 array or flat 16-element array to Float64Array(16). */
export function normalizeAffine4(affine) {
  if (!affine) return null;
  if (affine.length === 16 && typeof affine[0] === "number") {
    return Float64Array.from(affine);
  }
  if (affine.length >= 3 && Array.isArray(affine[0])) {
    const out = new Float64Array(16);
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) out[r * 4 + c] = Number(affine[r][c]) || 0;
    }
    out[15] = 1;
    return out;
  }
  return null;
}

/** Convert flat Float64Array(16) affine to nested 4x4 array. */
export function affine4ToNested(a) {
  const m = normalizeAffine4(a);
  if (!m) return null;
  return [
    [m[0], m[1], m[2], m[3]],
    [m[4], m[5], m[6], m[7]],
    [m[8], m[9], m[10], m[11]],
    [0, 0, 0, 1],
  ];
}

export function applyAffine(a, p) {
  const m = normalizeAffine4(a);
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
    m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
    m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
  ];
}

export function multiplyAffine(aIn, bIn) {
  const a = normalizeAffine4(aIn);
  const b = normalizeAffine4(bIn);
  const out = new Float64Array(16);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      out[r * 4 + c] =
        a[r * 4 + 0] * b[0 + c] +
        a[r * 4 + 1] * b[4 + c] +
        a[r * 4 + 2] * b[8 + c] +
        a[r * 4 + 3] * b[12 + c];
    }
  }
  return out;
}

/** Invert a 4x4 affine matrix (last row [0,0,0,1]); returns null if singular. */
export function invertAffine4(aIn) {
  const a = normalizeAffine4(aIn);
  if (!a) return null;
  const m00 = a[0], m01 = a[1], m02 = a[2];
  const m10 = a[4], m11 = a[5], m12 = a[6];
  const m20 = a[8], m21 = a[9], m22 = a[10];
  const c00 = m11 * m22 - m12 * m21;
  const c01 = -(m10 * m22 - m12 * m20);
  const c02 = m10 * m21 - m11 * m20;
  const det = m00 * c00 + m01 * c01 + m02 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-18) return null;
  const invDet = 1 / det;
  const r00 = c00 * invDet;
  const r01 = -(m01 * m22 - m02 * m21) * invDet;
  const r02 = (m01 * m12 - m02 * m11) * invDet;
  const r10 = c01 * invDet;
  const r11 = (m00 * m22 - m02 * m20) * invDet;
  const r12 = -(m00 * m12 - m02 * m10) * invDet;
  const r20 = c02 * invDet;
  const r21 = -(m00 * m21 - m01 * m20) * invDet;
  const r22 = (m00 * m11 - m01 * m10) * invDet;
  const tx = a[3], ty = a[7], tz = a[11];
  const out = new Float64Array(16);
  out[0] = r00; out[1] = r01; out[2] = r02; out[3] = -(r00 * tx + r01 * ty + r02 * tz);
  out[4] = r10; out[5] = r11; out[6] = r12; out[7] = -(r10 * tx + r11 * ty + r12 * tz);
  out[8] = r20; out[9] = r21; out[10] = r22; out[11] = -(r20 * tx + r21 * ty + r22 * tz);
  out[15] = 1;
  return out;
}

function colVec(a, c) {
  return [a[c], a[4 + c], a[8 + c]];
}
const vecNorm = (v) => Math.hypot(v[0], v[1], v[2]);
const vecDot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
const vecCross = (u, v) => [
  u[1] * v[2] - u[2] * v[1],
  u[2] * v[0] - u[0] * v[2],
  u[0] * v[1] - u[1] * v[0],
];

/** True when every spatial axis of `a` aligns with one of `b`'s axes (either sign). */
export function sameAxes(aIn, bIn, tol = 1e-4) {
  const a = normalizeAffine4(aIn);
  const b = normalizeAffine4(bIn);
  if (!a || !b) return false;
  for (let c = 0; c < 3; c += 1) {
    const u = colVec(a, c);
    const nu = vecNorm(u);
    if (!(nu > 1e-12)) return false;
    let matched = false;
    for (let d = 0; d < 3 && !matched; d += 1) {
      const v = colVec(b, d);
      const nv = vecNorm(v);
      if (!(nv > 1e-12)) continue;
      if (Math.abs(Math.abs(vecDot(u, v) / (nu * nv)) - 1) <= tol) matched = true;
    }
    if (!matched) return false;
  }
  return true;
}

/**
 * World-space rigid rotation about the MRSI grid center that rotates the MRSI
 * grid's axes onto the nearest world RAS axes without mirroring.
 */
export function mrsiUnrotation(mrsiGrid) {
  const a = normalizeAffine4(mrsiGrid?.affine);
  if (!a || !invertAffine4(a)) return null;
  const c0 = colVec(a, 0);
  const c1 = colVec(a, 1);
  const c2 = colVec(a, 2);
  const det = c0[0] * (c1[1] * c2[2] - c1[2] * c2[1])
    - c0[1] * (c1[0] * c2[2] - c1[2] * c2[0])
    + c0[2] * (c1[0] * c2[1] - c1[1] * c2[0]);
  const handed = det < 0 ? -1 : 1;
  const n0 = vecNorm(c0);
  const u0 = [c0[0] / n0, c0[1] / n0, c0[2] / n0];
  const d10 = vecDot(c1, u0);
  const r1 = [c1[0] - d10 * u0[0], c1[1] - d10 * u0[1], c1[2] - d10 * u0[2]];
  const n1 = vecNorm(r1);
  if (!(n1 > 1e-12)) return null;
  const u1 = [r1[0] / n1, r1[1] / n1, r1[2] / n1];
  const u2raw = vecCross(u0, u1);
  const u2 = [u2raw[0] * handed, u2raw[1] * handed, u2raw[2] * handed];
  const unit = [u0, u1, u2];

  const perms = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2],
    [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ];
  let best = null;
  for (const perm of perms) {
    for (const s0 of [-1, 1]) {
      for (const s1 of [-1, 1]) {
        for (const s2 of [-1, 1]) {
          const signs = [s0, s1, s2];
          // Build target basis columns t[k] = signs[k] * e_{perm[k]}
          const t = [0, 1, 2].map((k) => {
            const v = [0, 0, 0];
            v[perm[k]] = signs[k];
            return v;
          });
          const tDet = t[0][0] * (t[1][1] * t[2][2] - t[1][2] * t[2][1])
            - t[0][1] * (t[1][0] * t[2][2] - t[1][2] * t[2][0])
            + t[0][2] * (t[1][0] * t[2][1] - t[1][1] * t[2][0]);
          if (Math.sign(tDet) !== handed) continue;
          const score = vecDot(unit[0], t[0]) + vecDot(unit[1], t[1]) + vecDot(unit[2], t[2]);
          if (!best || score > best.score) best = { t, score };
        }
      }
    }
  }
  if (!best) return null;
  // R maps unit[k] -> t[k], so R = sum_k t[k] * unit[k]^T
  const R = new Float64Array(16);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      R[r * 4 + c] =
        best.t[0][r] * unit[0][c] +
        best.t[1][r] * unit[1][c] +
        best.t[2][r] * unit[2][c];
    }
  }
  const [nx, ny, nz] = mrsiGrid.dims;
  const center = applyAffine(a, [(nx - 1) / 2, (ny - 1) / 2, (nz - 1) / 2]);
  R[3] = center[0] - (R[0] * center[0] + R[1] * center[1] + R[2] * center[2]);
  R[7] = center[1] - (R[4] * center[0] + R[5] * center[1] + R[6] * center[2]);
  R[11] = center[2] - (R[8] * center[0] + R[9] * center[1] + R[10] * center[2]);
  R[15] = 1;
  return R;
}

/**
 * Reslice an anatomical volume onto a fine grid whose axes match the MRSI grid's
 * orientation, so NiiVue slices cleanly along MRSI planes with crisp voxel blocks.
 */
export function resliceVolumeToMrsiFrame(anat, mrsiGrid, { maxDim = 256 } = {}) {
  const anatA = normalizeAffine4(anat?.affine);
  const mrsiA = normalizeAffine4(mrsiGrid?.affine);
  if (!anatA || !mrsiA || !anat?.data || !anat?.dims) {
    throw new Error("Both anatomical volume and MRSI grid geometry are required.");
  }
  if (sameAxes(anatA, mrsiA)) {
    return {
      data: anat.data instanceof Float32Array ? anat.data : Float32Array.from(anat.data),
      dims: [...anat.dims],
      affine: affine4ToNested(anatA),
      resliced: false,
    };
  }
  const invAnat = invertAffine4(anatA);
  if (!invAnat) throw new Error("Anatomical affine is singular.");

  // Orthonormal frame along the MRSI grid's voxel axes.
  const axes = [0, 1, 2].map((c) => {
    const v = colVec(mrsiA, c);
    const n = vecNorm(v) || 1;
    return [v[0] / n, v[1] / n, v[2] / n];
  });
  const anatVox = [0, 1, 2].map((c) => vecNorm(colVec(anatA, c)) || 1);
  const baseStep = Math.max(0.5, Math.min(...anatVox));

  // Project the 8 corners of the anatomical bounding box onto the MRSI frame.
  const [ax, ay, az] = anat.dims;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const ix of [0, ax - 1]) {
    for (const iy of [0, ay - 1]) {
      for (const iz of [0, az - 1]) {
        const mm = applyAffine(anatA, [ix, iy, iz]);
        for (let k = 0; k < 3; k += 1) {
          const p = vecDot(mm, axes[k]);
          if (p < lo[k]) lo[k] = p;
          if (p > hi[k]) hi[k] = p;
        }
      }
    }
  }

  const outDims = [0, 1, 2].map((k) => {
    const span = Math.max(baseStep, hi[k] - lo[k]);
    return Math.max(2, Math.min(maxDim, Math.ceil(span / baseStep) + 1));
  });
  const steps = [0, 1, 2].map((k) => (hi[k] - lo[k]) / Math.max(1, outDims[k] - 1) || baseStep);

  // Build output affine: origin = sum_k lo[k] * axes[k], columns = steps[k] * axes[k]
  const outA = new Float64Array(16);
  for (let r = 0; r < 3; r += 1) {
    outA[r * 4 + 0] = axes[0][r] * steps[0];
    outA[r * 4 + 1] = axes[1][r] * steps[1];
    outA[r * 4 + 2] = axes[2][r] * steps[2];
    outA[r * 4 + 3] = axes[0][r] * lo[0] + axes[1][r] * lo[1] + axes[2][r] * lo[2];
  }
  outA[15] = 1;

  // Map output voxel -> input anatomical voxel directly.
  const outToIn = multiplyAffine(invAnat, outA);
  const [nx, ny, nz] = outDims;
  const out = new Float32Array(nx * ny * nz);
  const src = anat.data;
  const m00 = outToIn[0], m01 = outToIn[1], m02 = outToIn[2], m03 = outToIn[3];
  const m10 = outToIn[4], m11 = outToIn[5], m12 = outToIn[6], m13 = outToIn[7];
  const m20 = outToIn[8], m21 = outToIn[9], m22 = outToIn[10], m23 = outToIn[11];

  for (let z = 0; z < nz; z += 1) {
    const bx = m02 * z + m03;
    const by = m12 * z + m13;
    const bz = m22 * z + m23;
    const zOff = z * ny * nx;
    for (let y = 0; y < ny; y += 1) {
      const yx = m01 * y + bx;
      const yy = m11 * y + by;
      const yz = m21 * y + bz;
      const yOff = zOff + y * nx;
      for (let x = 0; x < nx; x += 1) {
        const sx = m00 * x + yx;
        const sy = m10 * x + yy;
        const sz = m20 * x + yz;
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const z0 = Math.floor(sz);
        if (x0 < 0 || y0 < 0 || z0 < 0 || x0 >= ax - 1 || y0 >= ay - 1 || z0 >= az - 1) {
          if (x0 >= 0 && y0 >= 0 && z0 >= 0 && x0 < ax && y0 < ay && z0 < az) {
            out[yOff + x] = src[x0 + ax * (y0 + ay * z0)];
          }
          continue;
        }
        const fx = sx - x0;
        const fy = sy - y0;
        const fz = sz - z0;
        const i000 = x0 + ax * (y0 + ay * z0);
        const i100 = i000 + 1;
        const i010 = i000 + ax;
        const i110 = i010 + 1;
        const i001 = i000 + ax * ay;
        const i101 = i001 + 1;
        const i011 = i001 + ax;
        const i111 = i011 + 1;
        const c00 = src[i000] * (1 - fx) + src[i100] * fx;
        const c10 = src[i010] * (1 - fx) + src[i110] * fx;
        const c01 = src[i001] * (1 - fx) + src[i101] * fx;
        const c11 = src[i011] * (1 - fx) + src[i111] * fx;
        const c0 = c00 * (1 - fy) + c10 * fy;
        const c1 = c01 * (1 - fy) + c11 * fy;
        out[yOff + x] = c0 * (1 - fz) + c1 * fz;
      }
    }
  }
  return { data: out, dims: outDims, affine: affine4ToNested(outA), resliced: true };
}

// ---------------------------------------------------------------------------
// Multi-criterion QC map filtering (CRLB / %SD, SNR, Linewidth FWHM)
// ---------------------------------------------------------------------------

/**
 * Filter a flat 3D map by active QC limits:
 *   - maxSdPercent: reject voxels with sdPercent > limit (or non-finite when enabled)
 *   - minSnr: reject voxels with snr < limit (or non-finite when enabled)
 *   - maxFwhmPpm: reject voxels with fwhmPpm > limit (or non-finite when enabled)
 */
export function applyQcThresholds(values, qc = {}, limits = {}) {
  const n = values.length;
  const out = new Float32Array(n).fill(NaN);
  const mask = new Uint8Array(n); // 0=no value, 1=kept, 2=rejected by QC
  const useSd = Number.isFinite(limits.maxSdPercent) && limits.maxSdPercent > 0 && Boolean(qc.sdPercent);
  const useSnr = Number.isFinite(limits.minSnr) && limits.minSnr > 0 && Boolean(qc.snr);
  const useFwhm = Number.isFinite(limits.maxFwhmPpm) && limits.maxFwhmPpm > 0 && Boolean(qc.fwhmPpm);

  let evaluated = 0;
  let kept = 0;
  for (let i = 0; i < n; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    evaluated += 1;
    let ok = true;
    if (useSd) {
      const sd = qc.sdPercent[i];
      if (!Number.isFinite(sd) || sd > limits.maxSdPercent) ok = false;
    }
    if (ok && useSnr) {
      const s = qc.snr[i];
      if (!Number.isFinite(s) || s < limits.minSnr) ok = false;
    }
    if (ok && useFwhm) {
      const f = qc.fwhmPpm[i];
      if (!Number.isFinite(f) || f > limits.maxFwhmPpm) ok = false;
    }
    if (ok) {
      out[i] = v;
      mask[i] = 1;
      kept += 1;
    } else {
      mask[i] = 2;
    }
  }
  return {
    values: out,
    mask,
    kept,
    evaluated,
    total: n,
    coverageFraction: evaluated > 0 ? kept / evaluated : 0,
  };
}

// ---------------------------------------------------------------------------
// ROI mask analysis (labels, coverage, QC-filtered stats, mean spectrum, outline)
// ---------------------------------------------------------------------------

/** Distinct positive integer labels present in an integer ROI mask volume. */
export function roiMaskLabels(maskVol) {
  const seen = new Set();
  const data = maskVol?.data ?? [];
  let isBinaryOrProb = true;
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    if (!Number.isFinite(v) || v <= 0) continue;
    const r = Math.round(v);
    if (Math.abs(v - r) < 1e-4 && r >= 1) {
      seen.add(r);
      if (r > 1) isBinaryOrProb = false;
    } else if (v > 0 && v <= 1) {
      // Probability mask
      seen.add(1);
    }
    if (seen.size > 256) break;
  }
  if (isBinaryOrProb && seen.size <= 1) return [1];
  return [...seen].sort((a, b) => a - b);
}

/**
 * Compute fractional ROI coverage [0..1] for each voxel on `mrsiGrid` by
 * supersampling `subSamples^3` sub-points inside each MRSI voxel box.
 */
export function computeRoiCoverage(maskVol, mrsiGrid, { label = null, probThreshold = 0.5, subSamples = 4 } = {}) {
  const [mx, my, mz] = maskVol.dims;
  const [nx, ny, nz] = mrsiGrid.dims;
  const invMask = invertAffine4(maskVol.affine);
  const mrsiA = normalizeAffine4(mrsiGrid.affine);
  if (!invMask || !mrsiA) throw new Error("Invalid ROI or MRSI geometry.");
  const mrsiToMask = multiplyAffine(invMask, mrsiA);
  const cov = new Float32Array(nx * ny * nz);
  const src = maskVol.data;
  const S = Math.max(1, Math.min(8, Math.round(subSamples)));
  const offsets = Array.from({ length: S }, (_, k) => (k + 0.5) / S - 0.5);
  const invN = 1 / (S * S * S);
  const match = (v) => {
    if (!Number.isFinite(v)) return false;
    if (label != null) return Math.abs(v - label) < 0.25;
    return v >= probThreshold;
  };

  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        let hits = 0;
        for (let oz = 0; oz < S; oz += 1) {
          const pz = z + offsets[oz];
          for (let oy = 0; oy < S; oy += 1) {
            const py = y + offsets[oy];
            for (let ox = 0; ox < S; ox += 1) {
              const px = x + offsets[ox];
              const rx = Math.round(mrsiToMask[0] * px + mrsiToMask[1] * py + mrsiToMask[2] * pz + mrsiToMask[3]);
              const ry = Math.round(mrsiToMask[4] * px + mrsiToMask[5] * py + mrsiToMask[6] * pz + mrsiToMask[7]);
              const rz = Math.round(mrsiToMask[8] * px + mrsiToMask[9] * py + mrsiToMask[10] * pz + mrsiToMask[11]);
              if (rx < 0 || ry < 0 || rz < 0 || rx >= mx || ry >= my || rz >= mz) continue;
              if (match(src[rx + mx * (ry + my * rz)])) hits += 1;
            }
          }
        }
        cov[x + nx * (y + ny * z)] = hits * invN;
      }
    }
  }
  return cov;
}

/** Return MRSI voxel members whose ROI coverage meets `minCoverage` (0..1). */
export function selectRoiMembers(coverage, dims, minCoverage = 0.5) {
  const [nx, ny, nz] = dims;
  const thr = Math.max(1e-6, Math.min(1, minCoverage));
  const members = [];
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const index = x + nx * (y + ny * z);
        if (coverage[index] >= thr) {
          members.push({ index, coords: [x, y, z], coverage: coverage[index] });
        }
      }
    }
  }
  return members;
}

function meanStdMedianIqr(vals) {
  const n = vals.length;
  if (!n) return { n: 0, mean: null, sd: null, median: null, iqr: null };
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += vals[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i += 1) {
    const d = vals[i] - mean;
    sq += d * d;
  }
  const sd = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
  const s = [...vals].sort((a, b) => a - b);
  const q = (p) => {
    const pos = p * (s.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  };
  return { n, mean, sd, median: q(0.5), iqr: q(0.75) - q(0.25) };
}

/**
 * Compute QC-filtered ROI summary table across `members`:
 * each metabolite row excludes member voxels failing its own CRLB/%SD limit
 * or the shared SNR / FWHM limits.
 */
export function computeRoiMetaboliteStats(mrsiResult, members, qcLimits = {}) {
  const useSd = Number.isFinite(qcLimits.maxSdPercent) && qcLimits.maxSdPercent > 0;
  const useSnr = Number.isFinite(qcLimits.minSnr) && qcLimits.minSnr > 0;
  const useFwhm = Number.isFinite(qcLimits.maxFwhmPpm) && qcLimits.maxFwhmPpm > 0;

  const snrArr = mrsiResult?.qcMaps?.snr;
  const fwhmArr = mrsiResult?.qcMaps?.fwhmPpm;
  const sharedOk = [];
  const snrVals = [];
  const fwhmVals = [];

  for (const m of members) {
    const i = m.index;
    const s = snrArr?.[i];
    const f = fwhmArr?.[i];
    let ok = true;
    if (useSnr && (!Number.isFinite(s) || s < qcLimits.minSnr)) ok = false;
    if (ok && useFwhm && (!Number.isFinite(f) || f > qcLimits.maxFwhmPpm)) ok = false;
    if (ok) {
      sharedOk.push(m);
      if (Number.isFinite(s)) snrVals.push(s);
      if (Number.isFinite(f)) fwhmVals.push(f);
    }
  }

  const rows = [];
  for (const name of mrsiResult?.metabolites ?? []) {
    const entry = mrsiResult.maps?.[name];
    if (!entry) continue;
    const concs = [];
    const ratios = [];
    const sds = [];
    for (const m of sharedOk) {
      const i = m.index;
      const c = entry.concentration?.[i];
      const sd = entry.sdPercent?.[i];
      const r = entry.ratio?.[i];
      if (!Number.isFinite(c)) continue;
      if (useSd && (!Number.isFinite(sd) || sd > qcLimits.maxSdPercent)) continue;
      concs.push(c);
      if (Number.isFinite(r)) ratios.push(r);
      if (Number.isFinite(sd)) sds.push(sd);
    }
    if (!concs.length) continue;
    const cs = meanStdMedianIqr(concs);
    const rs = meanStdMedianIqr(ratios);
    const ss = meanStdMedianIqr(sds);
    rows.push({
      name,
      n: cs.n,
      totalMembers: members.length,
      mean: cs.mean,
      sd: cs.sd,
      median: cs.median,
      iqr: cs.iqr,
      ratioMean: rs.mean,
      ratioSd: rs.sd,
      sdPercentMean: ss.mean,
    });
  }

  return {
    memberCount: members.length,
    sharedKeptCount: sharedOk.length,
    snr: meanStdMedianIqr(snrVals),
    fwhmPpm: meanStdMedianIqr(fwhmVals),
    rows,
  };
}

function ppmAxesMatch(a, b, tol = 1e-4) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i] - b[i]) > tol) return false;
  }
  return true;
}

/** Linearly resample a monotonic (ascending or descending) spectrum array onto `targetPpm`, without interpolating across PPMGAP windows. */
function resampleToPpm(srcPpm, srcVals, targetPpm, gaps = null) {
  const m = srcPpm.length;
  const n = targetPpm.length;
  const out = new Float32Array(n);
  if (m === 0) return { values: out, covered: new Uint8Array(n) };
  const desc = m > 1 && srcPpm[0] > srcPpm[m - 1];
  const covered = new Uint8Array(n);
  const pMin = desc ? srcPpm[m - 1] : srcPpm[0];
  const pMax = desc ? srcPpm[0] : srcPpm[m - 1];
  const explicitGaps = Array.isArray(gaps)
    ? gaps.map((g) => {
        const a = Array.isArray(g) ? Number(g[0]) : Number(g?.from ?? g?.hi ?? g?.start);
        const b = Array.isArray(g) ? Number(g[1]) : Number(g?.to ?? g?.lo ?? g?.end);
        return Number.isFinite(a) && Number.isFinite(b) ? [Math.min(a, b), Math.max(a, b)] : null;
      }).filter(Boolean)
    : [];
  let gapThresh = Infinity;
  if (m >= 3) {
    const steps = [];
    for (let k = 1; k < m; k += 1) steps.push(Math.abs(srcPpm[k] - srcPpm[k - 1]));
    steps.sort((a, b) => a - b);
    const med = steps[Math.floor(steps.length / 2)] || 0;
    if (med > 0) gapThresh = med * 5;
  }
  for (let k = 0; k < n; k += 1) {
    const p = targetPpm[k];
    if (p < pMin - 1e-6 || p > pMax + 1e-6) continue;
    if (explicitGaps.some(([lo, hi]) => p > lo + 1e-6 && p < hi - 1e-6)) continue;
    let lo = 0;
    let hi = m - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (desc ? srcPpm[mid] >= p : srcPpm[mid] <= p) lo = mid;
      else hi = mid;
    }
    const p0 = srcPpm[lo];
    const p1 = srcPpm[hi];
    const absSpan = Math.abs(p1 - p0);
    if (absSpan > gapThresh && Math.abs(p - p0) > gapThresh * 0.1 && Math.abs(p - p1) > gapThresh * 0.1) {
      continue;
    }
    const span = p1 - p0;
    const t = absSpan > 1e-12 ? Math.max(0, Math.min(1, (p - p0) / span)) : 0;
    const v0 = srcVals[lo];
    const v1 = srcVals[hi];
    if (Number.isFinite(v0) && Number.isFinite(v1)) {
      out[k] = v0 + t * (v1 - v0);
      covered[k] = 1;
    }
  }
  return { values: out, covered };
}

function roiAlignBand(nucleus) {
  const n = parseNucleus(nucleus);
  if (n === "2H") return [0.5, 5.5];
  if (n === "31P") return [-5.0, 8.0];
  return [1.8, 3.4];
}

function bandEnvelope(spec, loPpm, hiPpm) {
  const ppm = spec.ppm;
  const src = spec.real ?? spec.data;
  const im = spec.imag?.length === ppm.length ? spec.imag : null;
  const idx = [];
  for (let k = 0; k < ppm.length; k += 1) {
    if (ppm[k] >= loPpm && ppm[k] <= hiPpm) idx.push(k);
  }
  const env = new Float64Array(idx.length);
  let energy = 0;
  let sum = 0;
  let maxVal = -Infinity;
  for (let i = 0; i < idx.length; i += 1) {
    const k = idx[i];
    const r = src[k];
    const v = im ? (Number.isFinite(r) && Number.isFinite(im[k]) ? Math.hypot(r, im[k]) : NaN) : r;
    const finiteV = Number.isFinite(v) ? v : 0;
    env[i] = finiteV;
    energy += finiteV * finiteV;
    sum += finiteV;
    if (finiteV > maxVal) maxVal = finiteV;
  }
  const mean = idx.length > 0 ? sum / idx.length : 0;
  let varSum = 0;
  for (let i = 0; i < idx.length; i += 1) {
    const d = env[i] - mean;
    varSum += d * d;
  }
  // Robust peak SNR: estimate noise median + MAD from the outer 10% at each
  // end of the full spectrum (falling back to the band itself for very short
  // spectra) so broad metabolite lines (10-16 Hz) never inflate the noise floor.
  let snr = 0;
  if (idx.length >= 6) {
    const edgeCount = Math.floor(ppm.length * 0.1);
    let noiseSamples;
    if (edgeCount >= 4 && ppm.length >= 40) {
      noiseSamples = [];
      for (let k = 0; k < edgeCount; k += 1) {
        const r = src[k];
        const v = im ? (Number.isFinite(r) && Number.isFinite(im[k]) ? Math.hypot(r, im[k]) : NaN) : r;
        if (Number.isFinite(v)) noiseSamples.push(v);
      }
      for (let k = ppm.length - edgeCount; k < ppm.length; k += 1) {
        const r = src[k];
        const v = im ? (Number.isFinite(r) && Number.isFinite(im[k]) ? Math.hypot(r, im[k]) : NaN) : r;
        if (Number.isFinite(v)) noiseSamples.push(v);
      }
    }
    if (!noiseSamples || noiseSamples.length < 6) {
      noiseSamples = Array.from(env);
    }
    noiseSamples.sort((a, b) => a - b);
    const med = noiseSamples[Math.floor(noiseSamples.length / 2)];
    const devs = noiseSamples.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
    const mad = devs[Math.floor(devs.length / 2)];
    const sigma = mad * 1.4826;
    if (sigma > 1e-18) {
      snr = (maxVal - med) / sigma;
    } else if (maxVal - med > 1e-18) {
      snr = Infinity;
    }
  }
  return { idx, env, energy, mean, centeredEnergy: varSum, snr };
}

const MIN_ALIGN_BAND_SNR = 4.5;

/**
 * Estimate bounded sub-bin frequency shift (in ppm, positive = spectrum shifted
 * downfield to higher ppm relative to reference) via zero-mean normalized
 * cross-correlation in the nucleus metabolite band. Returns `{ shiftPpm, corr }`
 * or null if SNR is too low, correlation is weak, or the peak hits ±maxLag.
 */
function estimateXcorrShiftPpm(refSpec, curSpec, { nucleus = "1H", maxShiftHz = 20 } = {}) {
  const [loPpm, hiPpm] = roiAlignBand(nucleus);
  const refB = bandEnvelope(refSpec, loPpm, hiPpm);
  if (refB.idx.length < 8 || !(refB.centeredEnergy > 1e-24) || refB.snr < MIN_ALIGN_BAND_SNR) return null;
  const curB = bandEnvelope(curSpec, loPpm, hiPpm);
  if (curB.idx.length < 8 || !(curB.centeredEnergy > 1e-24) || curB.snr < MIN_ALIGN_BAND_SNR) return null;
  const stepPpm = refSpec.ppm.length > 1 ? Math.abs(refSpec.ppm[1] - refSpec.ppm[0]) : 0;
  if (!(stepPpm > 1e-9)) return null;
  const f0 = curSpec.frequencyMhz ?? refSpec.frequencyMhz ?? 123.25;
  const maxAllowedLag = Math.max(1, Math.ceil((maxShiftHz / Math.max(1, f0)) / stepPpm));
  // Search one guard bin past maxAllowedLag so true shifts near ±maxShiftHz
  // stay strictly interior for parabolic refinement while larger shifts are rejected.
  const maxLag = Math.max(2, Math.min(Math.floor(refB.idx.length / 2), maxAllowedLag + 1));
  const src = curSpec.real ?? curSpec.data;
  const curIm = curSpec.imag?.length === curSpec.ppm.length ? curSpec.imag : null;
  const sameAxis = ppmAxesMatch(curSpec.ppm, refSpec.ppm);
  let curEnvFull;
  if (sameAxis) {
    curEnvFull = new Float64Array(refSpec.ppm.length);
    for (let k = 0; k < curEnvFull.length; k += 1) {
      const r = src[k];
      const v = curIm ? (Number.isFinite(r) && Number.isFinite(curIm[k]) ? Math.hypot(r, curIm[k]) : 0) : (Number.isFinite(r) ? r : 0);
      curEnvFull[k] = v;
    }
  } else {
    const rr = resampleToPpm(curSpec.ppm, src, refSpec.ppm, curSpec.gaps);
    const ri = curIm ? resampleToPpm(curSpec.ppm, curIm, refSpec.ppm, curSpec.gaps) : null;
    curEnvFull = new Float64Array(refSpec.ppm.length);
    for (let k = 0; k < curEnvFull.length; k += 1) {
      curEnvFull[k] = ri ? Math.hypot(rr.values[k], ri.values[k]) : rr.values[k];
    }
  }

  const desc = refSpec.ppm.length > 1 && refSpec.ppm[0] > refSpec.ppm[refSpec.ppm.length - 1];
  const corrs = new Float64Array(2 * maxLag + 1);
  let bestLag = 0;
  let bestCorr = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let meanA = 0;
    let meanB = 0;
    let count = 0;
    for (let i = 0; i < refB.idx.length; i += 1) {
      const ck = refB.idx[i] + lag;
      if (ck < 0 || ck >= curEnvFull.length) continue;
      meanA += refB.env[i];
      meanB += curEnvFull[ck];
      count += 1;
    }
    if (count < 6) {
      corrs[lag + maxLag] = 0;
      continue;
    }
    meanA /= count;
    meanB /= count;
    let dot = 0;
    let nr = 0;
    let nc = 0;
    for (let i = 0; i < refB.idx.length; i += 1) {
      const ck = refB.idx[i] + lag;
      if (ck < 0 || ck >= curEnvFull.length) continue;
      const a = refB.env[i] - meanA;
      const b = curEnvFull[ck] - meanB;
      dot += a * b;
      nr += a * a;
      nc += b * b;
    }
    const denom = Math.sqrt(nr * nc);
    const c = denom > 1e-24 ? dot / denom : 0;
    corrs[lag + maxLag] = c;
    if (c > bestCorr) {
      bestCorr = c;
      bestLag = lag;
    }
  }
  // Reject weak matches AND peaks pinned at the ±maxLag search boundary
  // (e.g. a shift exceeding ±maxShiftHz that would otherwise be silently truncated).
  if (!(bestCorr >= 0.6) || bestLag === -maxLag || bestLag === maxLag) return null;

  // Parabolic sub-bin interpolation around interior bestLag.
  let fracLag = bestLag;
  const cL = corrs[bestLag - 1 + maxLag];
  const c0 = corrs[bestLag + maxLag];
  const cR = corrs[bestLag + 1 + maxLag];
  const d = cL - 2 * c0 + cR;
  if (d < -1e-12) {
    const delta = 0.5 * (cL - cR) / d;
    if (Number.isFinite(delta) && Math.abs(delta) <= 0.5) fracLag += delta;
  }
  const shiftPpm = (desc ? -fracLag : fracLag) * stepPpm;
  if (Math.abs(shiftPpm * f0) > maxShiftHz + 0.5 * stepPpm * f0) return null;
  return { shiftPpm, corr: bestCorr };
}

/**
 * Align a complex spectrum's zero-order phase to `refSpec` in the nucleus
 * metabolite band via normalized complex inner product, only when both have
 * sufficient band SNR (so pure noise is never coherently phase-stacked).
 */
function alignComplexPhaseToRef(spec, refSpec, nucleus) {
  if (!refSpec || spec === refSpec) return spec;
  if (!(spec.imag?.length === spec.ppm.length && refSpec.imag?.length === refSpec.ppm.length)) return spec;
  if (!ppmAxesMatch(spec.ppm, refSpec.ppm)) return spec;
  const [loPpm, hiPpm] = roiAlignBand(nucleus);
  if (bandEnvelope(spec, loPpm, hiPpm).snr < MIN_ALIGN_BAND_SNR) return spec;
  const refR = refSpec.real ?? refSpec.data;
  const refI = refSpec.imag;
  const curR = spec.real ?? spec.data;
  const curI = spec.imag;
  let qRe = 0;
  let qIm = 0;
  for (let k = 0; k < refSpec.ppm.length; k += 1) {
    const p = refSpec.ppm[k];
    if (p < loPpm || p > hiPpm) continue;
    const rr = refR[k];
    const ri = refI[k];
    const cr = curR[k];
    const ci = curI[k];
    if (!(Number.isFinite(rr) && Number.isFinite(ri) && Number.isFinite(cr) && Number.isFinite(ci))) continue;
    qRe += rr * cr + ri * ci;
    qIm += ri * cr - rr * ci;
  }
  const qn = Math.sqrt(qRe * qRe + qIm * qIm);
  if (!(qn > 1e-24)) return spec;
  const ur = qRe / qn;
  const ui = qIm / qn;
  const rotR = new Float32Array(curR.length);
  const rotI = new Float32Array(curI.length);
  for (let k = 0; k < curR.length; k += 1) {
    rotR[k] = curR[k] * ur - curI[k] * ui;
    rotI[k] = curR[k] * ui + curI[k] * ur;
  }
  return { ...spec, real: rotR, data: rotR, imag: rotI };
}

/**
 * Average an array of spectrum objects (`{ ppm, real, imag?, fit?, background?, b0Hz?, shiftPpm?, alreadyAligned?, dwellS?, frequencyMhz? }`).
 * - Applies explicit `b0Hz` (time-domain shift for complex spectra with `dwellS`, or ppm shift for real-only)
 *   and QUEST `shiftPpm` unless `alreadyAligned` is true (e.g. LCModel `.coord` spectra).
 * - Aligns complex zero-order phase across frequency-corrected complex spectra (both B0 and xcorr paths)
 *   only for voxels exceeding the band SNR gate so noise is never coherently stacked.
 * - When `align === "xcorr"`, estimates bounded frequency shifts (±maxShiftHz) against the highest-SNR
 *   reference spectrum for raw unaligned spectra before averaging.
 */
export function computeRoiMeanSpectrum(spectra, { align = "metadata", nucleus = "1H", maxShiftHz = 20 } = {}) {
  const valid = (spectra ?? []).filter((s) => s?.ppm?.length && (s.real?.length || s.data?.length));
  if (!valid.length) return null;

  let b0Aligned = 0;
  let shiftAligned = 0;
  let xcorrAligned = 0;
  let unaligned = 0;
  const [loPpm, hiPpm] = roiAlignBand(nucleus);

  let xcorrRef = null;
  let xcorrRefIdx = -1;
  if (align === "xcorr") {
    let bestScore = -1;
    for (let i = 0; i < valid.length; i += 1) {
      const s = valid[i];
      if (s.alreadyAligned || Number.isFinite(s.b0Hz) || Number.isFinite(s.shiftPpm)) continue;
      const b = bandEnvelope(s, loPpm, hiPpm);
      if (b.snr >= MIN_ALIGN_BAND_SNR && b.centeredEnergy > bestScore) {
        bestScore = b.centeredEnergy;
        xcorrRef = s;
        xcorrRefIdx = i;
      }
    }
  }

  const b0ComplexIndices = [];
  const prepared = valid.map((s, idx) => {
    const src = s.real ?? s.data;
    const hasIm = s.imag?.length === s.ppm.length;
    if (s.alreadyAligned) {
      return s;
    }
    if (Number.isFinite(s.shiftPpm) && Math.abs(s.shiftPpm) > 1e-9) {
      shiftAligned += 1;
      const ppmShifted = Float32Array.from(s.ppm, (p) => p + s.shiftPpm);
      return { ...s, ppm: ppmShifted };
    }
    if (Number.isFinite(s.b0Hz)) {
      b0Aligned += 1;
      let outSpec = s;
      if (Math.abs(s.b0Hz) > 1e-9) {
        if (hasIm && s.dwellS > 0) {
          const sh = applyB0DisplayShift(src, s.imag, { b0Hz: s.b0Hz, dwellS: s.dwellS, sign: -1 });
          outSpec = { ...s, real: sh.real, data: sh.real, imag: sh.imag };
        } else if (s.frequencyMhz > 0) {
          const dPpm = s.b0Hz / s.frequencyMhz;
          outSpec = { ...s, ppm: Float32Array.from(s.ppm, (p) => p - dPpm) };
        }
      }
      if (outSpec.imag?.length === outSpec.ppm.length) b0ComplexIndices.push(idx);
      return outSpec;
    }
    if (align === "xcorr" && xcorrRef && idx !== xcorrRefIdx) {
      const est = estimateXcorrShiftPpm(xcorrRef, s, { nucleus, maxShiftHz });
      if (est) {
        xcorrAligned += 1;
        let outSpec = s;
        if (Math.abs(est.shiftPpm) > 1e-9) {
          const f0 = s.frequencyMhz ?? xcorrRef.frequencyMhz ?? 123.25;
          if (hasIm && s.dwellS > 0) {
            const sh = applyB0DisplayShift(src, s.imag, { b0Hz: est.shiftPpm * f0, dwellS: s.dwellS, sign: -1 });
            outSpec = { ...s, real: sh.real, data: sh.real, imag: sh.imag };
          } else {
            outSpec = { ...s, ppm: Float32Array.from(s.ppm, (p) => p - est.shiftPpm) };
          }
        }
        return alignComplexPhaseToRef(outSpec, xcorrRef, nucleus);
      }
      unaligned += 1;
      return s;
    }
    if (align === "xcorr" && idx === xcorrRefIdx) {
      xcorrAligned += 1;
      return s;
    }
    unaligned += 1;
    return s;
  });

  if (b0ComplexIndices.length > 1) {
    let b0PhaseRef = null;
    let bestScore = -1;
    for (const idx of b0ComplexIndices) {
      const b = bandEnvelope(prepared[idx], loPpm, hiPpm);
      if (b.snr >= MIN_ALIGN_BAND_SNR && b.centeredEnergy > bestScore) {
        bestScore = b.centeredEnergy;
        b0PhaseRef = prepared[idx];
      }
    }
    if (b0PhaseRef) {
      for (const idx of b0ComplexIndices) {
        prepared[idx] = alignComplexPhaseToRef(prepared[idx], b0PhaseRef, nucleus);
      }
    }
  }

  const ref = prepared[0];
  const n = ref.ppm.length;
  const real = new Float32Array(n);
  const binCounts = new Uint32Array(n);
  const hasImag = prepared.every((s) => s.imag?.length === s.ppm.length);
  const imag = hasImag ? new Float32Array(n) : null;
  const imagCounts = hasImag ? new Uint32Array(n) : null;
  const hasFit = prepared.every((s) => s.fit?.length === s.ppm.length);
  const fit = hasFit ? new Float32Array(n) : null;
  const fitCounts = hasFit ? new Uint32Array(n) : null;
  const hasBg = prepared.every((s) => s.background?.length === s.ppm.length);
  const background = hasBg ? new Float32Array(n) : null;
  const bgCounts = hasBg ? new Uint32Array(n) : null;

  let count = 0;
  for (const s of prepared) {
    const src = s.real ?? s.data;
    if (src.length !== s.ppm.length) continue;
    if (ppmAxesMatch(s.ppm, ref.ppm)) {
      let contributed = false;
      for (let k = 0; k < n; k += 1) {
        if (Number.isFinite(src[k])) {
          real[k] += src[k];
          binCounts[k] += 1;
          contributed = true;
        }
        if (imag && Number.isFinite(s.imag[k])) {
          imag[k] += s.imag[k];
          imagCounts[k] += 1;
        }
        if (fit && Number.isFinite(s.fit[k])) {
          fit[k] += s.fit[k];
          fitCounts[k] += 1;
        }
        if (background && Number.isFinite(s.background[k])) {
          background[k] += s.background[k];
          bgCounts[k] += 1;
        }
      }
      if (contributed) count += 1;
    } else {
      const rReal = resampleToPpm(s.ppm, src, ref.ppm, s.gaps);
      const rImag = imag ? resampleToPpm(s.ppm, s.imag, ref.ppm, s.gaps) : null;
      const rFit = fit ? resampleToPpm(s.ppm, s.fit, ref.ppm, s.gaps) : null;
      const rBg = background ? resampleToPpm(s.ppm, s.background, ref.ppm, s.gaps) : null;
      let contributed = false;
      for (let k = 0; k < n; k += 1) {
        if (rReal.covered[k]) {
          contributed = true;
          real[k] += rReal.values[k];
          binCounts[k] += 1;
        }
        if (imag && rImag?.covered[k]) {
          imag[k] += rImag.values[k];
          imagCounts[k] += 1;
        }
        if (fit && rFit?.covered[k]) {
          fit[k] += rFit.values[k];
          fitCounts[k] += 1;
        }
        if (background && rBg?.covered[k]) {
          background[k] += rBg.values[k];
          bgCounts[k] += 1;
        }
      }
      if (contributed) count += 1;
    }
  }
  if (!count) return null;
  for (let k = 0; k < n; k += 1) {
    real[k] = binCounts[k] > 0 ? real[k] / binCounts[k] : NaN;
    if (imag) imag[k] = imagCounts[k] > 0 ? imag[k] / imagCounts[k] : NaN;
    if (fit) fit[k] = fitCounts[k] > 0 ? fit[k] / fitCounts[k] : NaN;
    if (background) background[k] = bgCounts[k] > 0 ? background[k] / bgCounts[k] : NaN;
  }
  return {
    count,
    ppm: Float32Array.from(ref.ppm),
    real,
    data: real,
    alignment: { b0Aligned, shiftAligned, xcorrAligned, unaligned },
    ...(imag ? { imag } : {}),
    ...(fit ? { fit } : {}),
    ...(background ? { background } : {}),
  };
}

/** Build a binary 0/1 outline volume (surface boundary voxels) on `maskVol`'s grid. */
export function buildRoiOutlineVolume(maskVol, { label = null, probThreshold = 0.5 } = {}) {
  const [nx, ny, nz] = maskVol.dims;
  const src = maskVol.data;
  const inside = new Uint8Array(nx * ny * nz);
  for (let i = 0; i < src.length; i += 1) {
    const v = src[i];
    if (!Number.isFinite(v)) continue;
    inside[i] = (label != null ? Math.abs(v - label) < 0.25 : v >= probThreshold) ? 1 : 0;
  }
  const outline = new Float32Array(nx * ny * nz);
  for (let z = 0; z < nz; z += 1) {
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const i = x + nx * (y + ny * z);
        if (!inside[i]) continue;
        const onBorder =
          x === 0 || x === nx - 1 || y === 0 || y === ny - 1 ||
          !inside[i - 1] || !inside[i + 1] || !inside[i - nx] || !inside[i + nx] ||
          (nz > 1 && (z === 0 || z === nz - 1 || !inside[i - nx * ny] || !inside[i + nx * ny]));
        if (onBorder) outline[i] = 1;
      }
    }
  }
  return { data: outline, dims: [...maskVol.dims], affine: maskVol.affine };
}

// ---------------------------------------------------------------------------
// Spectral-point & ppm-band integral maps ("From spectra")
// ---------------------------------------------------------------------------

export function complexComponent(re, im, mode = "real", phaseRad = 0) {
  if (mode === "abs") return Math.hypot(re, im || 0);
  const c = Math.cos(phaseRad);
  const s = Math.sin(phaseRad);
  if (mode === "imag") return re * s + (im || 0) * c;
  return re * c - (im || 0) * s;
}

/**
 * Return `[first, end)` slice indices covering `[lo, hi]` ppm (ascending or
 * descending axis). Returns null if the band lies outside the axis or entirely
 * inside an excised PPMGAP window.
 */
export function ppmBandIndices(ppm, ppmA, ppmB) {
  const n = ppm?.length ?? 0;
  if (!n) return null;
  const lo = Math.min(ppmA, ppmB);
  const hi = Math.max(ppmA, ppmB);
  let first = -1;
  let last = -1;
  for (let k = 0; k < n; k += 1) {
    if (ppm[k] >= lo && ppm[k] <= hi) {
      if (first < 0) first = k;
      last = k;
    }
  }
  if (first >= 0) return [first, last + 1];
  // No bin fell inside [lo, hi]: only snap to the nearest bin when [lo, hi] sits
  // between two adjacent ordinary bins, never across an excised PPMGAP window.
  const mid = 0.5 * (lo + hi);
  const minPpm = Math.min(ppm[0], ppm[n - 1]);
  const maxPpm = Math.max(ppm[0], ppm[n - 1]);
  if (mid < minPpm || mid > maxPpm) return null;
  let best = 0;
  let bestD = Math.abs(ppm[0] - mid);
  for (let k = 1; k < n; k += 1) {
    const d = Math.abs(ppm[k] - mid);
    if (d < bestD) { bestD = d; best = k; }
  }
  if (n >= 2) {
    const steps = [];
    for (let k = 1; k < n; k += 1) steps.push(Math.abs(ppm[k] - ppm[k - 1]));
    steps.sort((a, b) => a - b);
    const typical = steps[Math.floor(steps.length / 2)] || 0;
    if (typical > 0 && bestD > typical * 1.5) return null;
  }
  return [best, best + 1];
}

/**
 * Integrate a voxel spectrum over `[ppmHi, ppmLo]` with optional linear baseline
 * subtraction connecting band endpoints and optional B0 shift offset.
 */
export function computeBandIntegral(ppm, re, im, {
  ppmHi,
  ppmLo,
  mode = "abs",
  phaseRad = 0,
  subtractBaseline = false,
  b0OffsetPpm = 0,
} = {}) {
  const span = ppmBandIndices(ppm, ppmHi + b0OffsetPpm, ppmLo + b0OffsetPpm);
  if (!span) return NaN;
  const [first, end] = span;
  const count = end - first;
  if (count <= 0) return NaN;
  const step = ppm.length > 1 ? Math.abs(ppm[1] - ppm[0]) : 1;
  const valAt = (k) => complexComponent(re[k], im ? im[k] : 0, mode, phaseRad);
  let sum = 0;
  for (let k = first; k < end; k += 1) sum += valAt(k);
  if (subtractBaseline && count >= 2) {
    sum -= (count * (valAt(first) + valAt(end - 1))) / 2;
  }
  return sum * step;
}

/**
 * Build a 3D Float32Array spectral-point or ppm-band integral map across an MRSI grid.
 * `getVoxel(x, y, z, idx)` may return `{ ppm, real, imag? }` synchronously or as a Promise.
 */
export async function computeSpectralMap(dims, getVoxel, {
  kind = "band",
  ppmPoint = 2.01,
  ppmHi = 2.2,
  ppmLo = 1.8,
  mode = "abs",
  phaseRad = 0,
  subtractBaseline = false,
  logScale = false,
  mask = null,
  b0OffsetPpm = null,
  streamVoxels = null,
  onProgress = null,
  signal = null,
} = {}) {
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const values = new Float32Array(total).fill(NaN);
  let min = Infinity;
  let max = -Infinity;
  let finiteCount = 0;

  const evalSpec = (idx, spec) => {
    if (mask && !mask[idx]) return;
    if (!spec?.ppm?.length || !spec?.real?.length) return;
    const off = b0OffsetPpm ? (b0OffsetPpm[idx] || 0) : 0;
    let v;
    if (kind === "point") {
      const span = ppmBandIndices(spec.ppm, ppmPoint + off, ppmPoint + off);
      v = span ? complexComponent(spec.real[span[0]], spec.imag ? spec.imag[span[0]] : 0, mode, phaseRad) : NaN;
    } else {
      v = computeBandIntegral(spec.ppm, spec.real, spec.imag, {
        ppmHi, ppmLo, mode, phaseRad, subtractBaseline, b0OffsetPpm: off,
      });
    }
    if (logScale) v = v > 0 ? Math.log10(v) : NaN;
    if (Number.isFinite(v)) {
      values[idx] = v;
      if (v < min) min = v;
      if (v > max) max = v;
      finiteCount += 1;
    }
  };

  if (typeof streamVoxels === "function") {
    let seen = 0;
    await streamVoxels((idx, spec) => {
      evalSpec(idx, spec);
      seen += 1;
      if ((seen & 255) === 0) onProgress?.(seen / Math.max(1, total));
    }, { signal });
    onProgress?.(1);
  } else {
    for (let z = 0; z < nz; z += 1) {
      signal?.throwIfAborted();
      for (let y = 0; y < ny; y += 1) {
        signal?.throwIfAborted();
        for (let x = 0; x < nx; x += 1) {
          const idx = x + nx * (y + ny * z);
          if (mask && !mask[idx]) continue;
          const spec = await getVoxel(x, y, z, idx);
          evalSpec(idx, spec);
        }
      }
      onProgress?.((z + 1) / nz);
    }
  }
  const hi = Math.max(ppmHi, ppmLo);
  const lo = Math.min(ppmHi, ppmLo);
  const descrip = kind === "point"
    ? `Spectral point ${ppmPoint.toFixed(2)} ppm (${mode}${logScale ? ", log10" : ""})`
    : `Band integral ${hi.toFixed(2)}-${lo.toFixed(2)} ppm (${mode}${subtractBaseline ? ", -base" : ""}${logScale ? ", log10" : ""})`;
  return {
    values,
    min: finiteCount ? min : 0,
    max: finiteCount ? max : 1,
    finiteCount,
    descrip,
  };
}

// ---------------------------------------------------------------------------
// 1D Spatial Line & ROI Slice Profiles along X / Y / Z
// ---------------------------------------------------------------------------

const AXIS_LETTERS = ["x", "y", "z"];
const DIR_POS = ["R", "A", "S"];
const DIR_NEG = ["L", "P", "I"];

export function axisDirection(affineIn, axis) {
  const a = normalizeAffine4(affineIn);
  if (!a) return { unit: [axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0], label: AXIS_LETTERS[axis] };
  const v = colVec(a, axis);
  const n = vecNorm(v) || 1;
  const unit = [v[0] / n, v[1] / n, v[2] / n];
  let dom = 0;
  for (let k = 1; k < 3; k += 1) if (Math.abs(unit[k]) > Math.abs(unit[dom])) dom = k;
  const pos = unit[dom] >= 0;
  const from = pos ? DIR_NEG[dom] : DIR_POS[dom];
  const to = pos ? DIR_POS[dom] : DIR_NEG[dom];
  return { unit, label: `${AXIS_LETTERS[axis]} (${from}-${to})` };
}

export function computeLineProfile(values, dims, affine, coords, axis) {
  const [nx, ny, nz] = dims;
  const len = dims[axis];
  const { unit, label } = axisDirection(affine, axis);
  const pts = [];
  for (let i = 0; i < len; i += 1) {
    const c = [coords[0], coords[1], coords[2]];
    c[axis] = i;
    const idx = c[0] + nx * (c[1] + ny * c[2]);
    const mm = affine ? applyAffine(affine, c) : c;
    const posMm = mm[0] * unit[0] + mm[1] * unit[1] + mm[2] * unit[2];
    pts.push({ index: i, posMm, value: values[idx], current: i === coords[axis] });
  }
  pts.sort((a, b) => a.posMm - b.posMm);
  return {
    kind: "line",
    axis,
    axisLabel: label,
    coords: [...coords],
    positions: pts.map((p) => p.posMm),
    values: pts.map((p) => p.value),
    sds: null,
    counts: null,
    markerPos: pts.find((p) => p.current)?.posMm ?? null,
  };
}

export function computeRoiSliceProfile(values, dims, affine, members, axis) {
  const len = dims[axis];
  const { unit, label } = axisDirection(affine, axis);
  const buckets = Array.from({ length: len }, () => []);
  const posSum = new Float64Array(len);
  const posCount = new Uint32Array(len);
  for (const m of members) {
    const s = m.coords[axis];
    if (s < 0 || s >= len) continue;
    const mm = affine ? applyAffine(affine, m.coords) : m.coords;
    posSum[s] += mm[0] * unit[0] + mm[1] * unit[1] + mm[2] * unit[2];
    posCount[s] += 1;
    const v = values[m.index];
    if (Number.isFinite(v)) buckets[s].push(v);
  }
  const mid = dims.map((d) => Math.floor(d / 2));
  const pts = [];
  for (let i = 0; i < len; i += 1) {
    const c = [...mid];
    c[axis] = i;
    const fallbackMm = affine ? applyAffine(affine, c) : c;
    const posMm = posCount[i] > 0
      ? posSum[i] / posCount[i]
      : fallbackMm[0] * unit[0] + fallbackMm[1] * unit[1] + fallbackMm[2] * unit[2];
    const st = meanStdMedianIqr(buckets[i]);
    pts.push({ posMm, value: st.n > 0 ? st.mean : NaN, sd: st.n > 0 ? st.sd : NaN, count: st.n });
  }
  pts.sort((a, b) => a.posMm - b.posMm);
  return {
    kind: "roi",
    axis,
    axisLabel: label,
    coords: null,
    positions: pts.map((p) => p.posMm),
    values: pts.map((p) => p.value),
    sds: pts.map((p) => p.sd),
    counts: pts.map((p) => p.count),
    markerPos: null,
  };
}

export function profileToCsv(profile, mapLabel = "value") {
  const header = profile.kind === "roi"
    ? ["position_mm", `${mapLabel}_mean`, `${mapLabel}_sd`, "n_voxels"]
    : ["position_mm", mapLabel];
  const lines = [header.join(",")];
  for (let i = 0; i < profile.positions.length; i += 1) {
    const pos = profile.positions[i].toFixed(3);
    const val = Number.isFinite(profile.values[i]) ? profile.values[i].toPrecision(6) : "";
    if (profile.kind === "roi") {
      const sd = Number.isFinite(profile.sds?.[i]) ? profile.sds[i].toPrecision(6) : "";
      lines.push([pos, val, sd, profile.counts?.[i] ?? 0].join(","));
    } else {
      lines.push([pos, val].join(","));
    }
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Side-by-side map comparison (shared window, grid match, delta statistics)
// ---------------------------------------------------------------------------

export function gridsMatch(gridA, gridB, tol = 0.05) {
  if (!gridA?.dims || !gridB?.dims) return false;
  if (gridA.dims[0] !== gridB.dims[0] || gridA.dims[1] !== gridB.dims[1] || gridA.dims[2] !== gridB.dims[2]) {
    return false;
  }
  const a = normalizeAffine4(gridA.affine);
  const b = normalizeAffine4(gridB.affine);
  if (!a || !b) return true; // index-space fallback
  const invA = invertAffine4(a);
  if (!invA) return false;
  const m = multiplyAffine(invA, b);
  const seen = new Set();
  for (let c = 0; c < 3; c += 1) {
    const col = [m[c], m[4 + c], m[8 + c]];
    const r = col.findIndex((v) => Math.abs(Math.abs(v) - 1) <= tol);
    if (r < 0 || seen.has(r) || col.some((v, i) => i !== r && Math.abs(v) > tol)) return false;
    seen.add(r);
  }
  return true;
}

export function computeSharedWindow(valsA, valsB, { loPct = 0.02, hiPct = 0.98 } = {}) {
  const all = [];
  for (const arr of [valsA, valsB]) {
    if (!arr) continue;
    for (let i = 0; i < arr.length; i += 1) {
      if (Number.isFinite(arr[i])) all.push(arr[i]);
    }
  }
  if (!all.length) return { vmin: 0, vmax: 1 };
  all.sort((a, b) => a - b);
  const loIdx = Math.max(0, Math.min(all.length - 1, Math.floor((all.length - 1) * loPct)));
  const hiIdx = Math.max(loIdx, Math.min(all.length - 1, Math.floor((all.length - 1) * hiPct)));
  const vmin = all[loIdx];
  const vmax = all[hiIdx] > vmin ? all[hiIdx] : all[all.length - 1] > vmin ? all[all.length - 1] : vmin + 1;
  return { vmin, vmax };
}

export function computeMapDelta(valsA, valsB) {
  const n = Math.min(valsA?.length ?? 0, valsB?.length ?? 0);
  const diff = new Float32Array(n).fill(NaN);
  const xs = [];
  const ys = [];
  const absDiffs = [];
  for (let i = 0; i < n; i += 1) {
    const a = valsA[i];
    const b = valsB[i];
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const d = b - a;
    diff[i] = d;
    xs.push(a);
    ys.push(b);
    absDiffs.push(Math.abs(d));
  }
  const m = xs.length;
  let pearsonR = null;
  if (m >= 2) {
    let sx = 0, sy = 0;
    for (let i = 0; i < m; i += 1) { sx += xs[i]; sy += ys[i]; }
    const mx = sx / m;
    const my = sy / m;
    let maxDx = 0, maxDy = 0;
    for (let i = 0; i < m; i += 1) {
      const adx = Math.abs(xs[i] - mx);
      const ady = Math.abs(ys[i] - my);
      if (adx > maxDx) maxDx = adx;
      if (ady > maxDy) maxDy = ady;
    }
    if (maxDx > 0 && maxDy > 0) {
      let num = 0, dx2 = 0, dy2 = 0;
      for (let i = 0; i < m; i += 1) {
        const dx = (xs[i] - mx) / maxDx;
        const dy = (ys[i] - my) / maxDy;
        num += dx * dy;
        dx2 += dx * dx;
        dy2 += dy * dy;
      }
      const den = Math.sqrt(dx2 * dy2);
      pearsonR = den > 0 ? Math.max(-1, Math.min(1, num / den)) : null;
    }
  }
  const absStats = meanStdMedianIqr(absDiffs);
  return {
    diff,
    overlapCount: m,
    medianAbsDiff: absStats.median,
    meanAbsDiff: absStats.mean,
    pearsonR,
  };
}

// ---------------------------------------------------------------------------
// Complex FFT & Display-Only B0 Field-Map Shift
// ---------------------------------------------------------------------------

/**
 * Complex 1D FFT backed by `@neurodesk/webapp-components/fft` (`fft1d`, which
 * caches radix-2 and Bluestein chirp-Z plans for arbitrary lengths).
 * Forward uses e^{-2πikn/N}; inverse uses (1/N)·e^{+2πikn/N}.
 */
export function fftComplex(reIn, imIn, inverse = false) {
  const n = reIn.length;
  const re = Float64Array.from(reIn);
  const im = Float64Array.from(imIn);
  if (n > 1) {
    fft1d(re, im, inverse);
    if (inverse) {
      const invN = 1 / n;
      for (let i = 0; i < n; i += 1) {
        re[i] *= invN;
        im[i] *= invN;
      }
    }
  }
  return { real: Float32Array.from(re), imag: Float32Array.from(im) };
}

export function fftShift(arr) {
  const n = arr.length;
  const out = new Float32Array(n);
  const mid = Math.floor(n / 2);
  for (let i = 0; i < n; i += 1) out[(i + mid) % n] = arr[i];
  return out;
}

export function ifftShift(arr) {
  const n = arr.length;
  const out = new Float32Array(n);
  const mid = Math.ceil(n / 2);
  for (let i = 0; i < n; i += 1) out[(i + mid) % n] = arr[i];
  return out;
}

/**
 * Exact display-only B0 frequency correction in the time domain for a FID-A
 * spectrum (`spec = fftshift(ifft(fid))`, ppm descending):
 *   1. Recover time-domain FID: `fid = fft(ifftShift(spec))`
 *   2. Modulate by `exp(sign * i * 2π * b0Hz * t)` (default `sign = -1` removes
 *      a `+b0Hz` shift, moving a peak at `ppm0 + b0Hz/f0` back down to `ppm0`)
 *   3. Transform back: `spec_corr = fftshift(ifft(fid_corr))`
 */
export function applyB0DisplayShift(re, im, { b0Hz, dwellS, sign = -1 } = {}) {
  if (!Number.isFinite(b0Hz) || Math.abs(b0Hz) < 1e-9 || !(dwellS > 0)) {
    return { real: Float32Array.from(re), imag: Float32Array.from(im ?? new Float32Array(re.length)) };
  }
  const imArr = im ?? new Float32Array(re.length);
  const unshiftedRe = ifftShift(re);
  const unshiftedIm = ifftShift(imArr);
  const fid = fftComplex(unshiftedRe, unshiftedIm, false);
  const n = fid.real.length;
  const modRe = new Float64Array(n);
  const modIm = new Float64Array(n);
  const omega = sign * 2 * Math.PI * b0Hz * dwellS;
  for (let k = 0; k < n; k += 1) {
    const ang = omega * k;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    modRe[k] = fid.real[k] * c - fid.imag[k] * s;
    modIm[k] = fid.real[k] * s + fid.imag[k] * c;
  }
  const shifted = fftComplex(modRe, modIm, true);
  return {
    real: fftShift(shifted.real),
    imag: fftShift(shifted.imag),
  };
}

/** Sample a 3D B0 field map (Hz) at world mm coordinate, checking grid alignment. */
export function sampleFieldMapAtMm(fieldMap, mm, maxOffGrid = 0.25) {
  if (!fieldMap?.data || !fieldMap?.dims || !fieldMap?.affine || !mm) {
    return { ok: false, hz: NaN, reason: "Missing B0 map or voxel geometry." };
  }
  const inv = fieldMap._invAffine ?? invertAffine4(fieldMap.affine);
  if (!inv) return { ok: false, hz: NaN, reason: "B0 map affine is singular." };
  const f = applyAffine(inv, mm);
  const ix = Math.round(f[0]);
  const iy = Math.round(f[1]);
  const iz = Math.round(f[2]);
  const off = Math.max(Math.abs(f[0] - ix), Math.abs(f[1] - iy), Math.abs(f[2] - iz));
  if (off > maxOffGrid) {
    return { ok: false, hz: NaN, reason: `B0 map off-grid (${off.toFixed(2)} voxel).` };
  }
  const [nx, ny, nz] = fieldMap.dims;
  if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) {
    return { ok: false, hz: NaN, reason: "Voxel lies outside the B0 map." };
  }
  const hz = fieldMap.data[ix + nx * (iy + ny * iz)];
  if (!Number.isFinite(hz)) return { ok: false, hz: NaN, reason: "No B0 value at this voxel." };
  return { ok: true, hz, coords: [ix, iy, iz] };
}

// ---------------------------------------------------------------------------
// 2H Deuterium Metabolic Imaging (DMI) dynamic peak-integral time courses
// ---------------------------------------------------------------------------

/**
 * Integrate 2H peaks across dynamic repetitions for one voxel.
 * `normalization`: "absolute" | "hdo" | "rep1".
 */
export function computeDmiTimeCourse(repSpectra, timesS = null, {
  peaks = PEAK_MARKERS["2H"],
  halfWidthPpm = 0.35,
  mode = "abs",
  phaseRad = 0,
  subtractBaseline = false,
  normalization = "absolute",
} = {}) {
  const nRep = repSpectra.length;
  const raw = repSpectra.map((spec) =>
    peaks.map((pk) =>
      computeBandIntegral(spec.ppm, spec.real, spec.imag, {
        ppmHi: pk.ppm + halfWidthPpm,
        ppmLo: pk.ppm - halfWidthPpm,
        mode,
        phaseRad,
        subtractBaseline,
      }),
    ),
  );
  const hdoIdx = Math.max(0, peaks.findIndex((p) => p.label.toUpperCase() === "HDO"));
  const values = raw.map((row) =>
    row.map((v, p) => {
      if (!Number.isFinite(v)) return NaN;
      if (normalization === "hdo") {
        const denom = row[hdoIdx];
        return Number.isFinite(denom) && Math.abs(denom) > 1e-12 ? v / denom : NaN;
      }
      if (normalization === "rep1") {
        const denom = raw[0]?.[p];
        return Number.isFinite(denom) && Math.abs(denom) > 1e-12 ? v / denom : NaN;
      }
      return v;
    }),
  );
  const timed = Array.isArray(timesS) && timesS.length === nRep && timesS.every(Number.isFinite);
  const x = timed ? timesS.map((t) => (t - timesS[0]) / 60) : Array.from({ length: nRep }, (_, i) => i + 1);
  return {
    timed,
    xLabel: timed ? "Time (min)" : "Repetition",
    x,
    peaks,
    normalization,
    raw,
    values,
  };
}

export function dmiTimeCourseCsv(tc) {
  const header = [tc.timed ? "time_min" : "repetition", ...tc.peaks.map((p) => p.label)];
  const lines = [header.join(",")];
  for (let r = 0; r < tc.x.length; r += 1) {
    const row = [
      tc.timed ? tc.x[r].toFixed(3) : String(tc.x[r]),
      ...tc.values[r].map((v) => (Number.isFinite(v) ? v.toPrecision(6) : "")),
    ];
    lines.push(row.join(","));
  }
  return `${lines.join("\n")}\n`;
}
