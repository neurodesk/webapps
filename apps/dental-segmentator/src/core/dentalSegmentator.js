import { spacingFromAffine, voxelToWorld } from '@neurodesk/dental-core';
import { APP, DENTAL_CLASSES, MODEL, validateDentalSegOptions } from '../config.js';

export const MAX_RESAMPLED_VOXELS = 32_000_000;
const ANISOTROPY_THRESHOLD = 3.0;
const SPLINE_NPAD = 12;

function round(v, dp = 2) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

// IEEE round-half-to-even, matching NumPy np.round.
export function roundHalfEven(value) {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

// IEEE-754 float16 <-> float32 LUT for compact 6-class 3D logit accumulation in browser RAM
const f32Buf = new Float32Array(1);
const u32Buf = new Uint32Array(f32Buf.buffer);
const F16_TO_F32 = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const m = h & 0x03ff;
  let val;
  if (e === 0) val = (s ? -1 : 1) * (m / 1024) * 2 ** -14;
  else if (e === 31) val = m ? NaN : (s ? -Infinity : Infinity);
  else val = (s ? -1 : 1) * (1 + m / 1024) * 2 ** (e - 15);
  F16_TO_F32[h] = val;
}

export function f32ToF16(value) {
  f32Buf[0] = value;
  const bits = u32Buf[0];
  const sign = (bits >>> 16) & 0x8000;
  const exp = (bits >>> 23) & 0xff;
  const frac = bits & 0x007fffff;
  if (exp === 0xff) return sign | 0x7c00 | (frac ? ((frac >>> 13) | 1) : 0);
  let hExp = exp - 127 + 15;
  if (hExp >= 31) return sign | 0x7c00;
  if (hExp <= 0) {
    if (hExp < -10) return sign;
    const mant = 0x00800000 | frac;
    const shift = 14 - hExp;
    const half = 1 << (shift - 1);
    const mask = (1 << shift) - 1;
    let q = mant >>> shift;
    const rem = mant & mask;
    if (rem > half || (rem === half && (q & 1))) q += 1;
    return sign | q;
  }
  let q = frac >>> 13;
  const rem = frac & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (q & 1))) q += 1;
  if (q === 0x0400) {
    q = 0;
    hExp += 1;
    if (hExp >= 31) return sign | 0x7c00;
  }
  return sign | (hExp << 10) | q;
}

export function f16ToF32(bits) {
  return F16_TO_F32[bits];
}

// Symmetric 3x3 Jacobi eigendecomposition: A = V * diag(d) * V^T.
function jacobiEigen3x3(sym) {
  const A = sym.map((row) => [...row]);
  const V = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let iter = 0; iter < 50; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = Math.abs(A[0][1]);
    if (Math.abs(A[0][2]) > maxOff) {
      p = 0;
      q = 2;
      maxOff = Math.abs(A[0][2]);
    }
    if (Math.abs(A[1][2]) > maxOff) {
      p = 1;
      q = 2;
      maxOff = Math.abs(A[1][2]);
    }
    if (maxOff <= 1e-15) break;
    const app = A[p][p];
    const aqq = A[q][q];
    const apq = A[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;
    A[p][p] = app - t * apq;
    A[q][q] = aqq + t * apq;
    A[p][q] = 0;
    A[q][p] = 0;
    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = A[r][p];
        const arq = A[r][q];
        A[r][p] = c * arp - s * arq;
        A[p][r] = A[r][p];
        A[r][q] = s * arp + c * arq;
        A[q][r] = A[r][q];
      }
      const vrp = V[r][p];
      const vrq = V[r][q];
      V[r][p] = c * vrp - s * vrq;
      V[r][q] = s * vrp + c * vrq;
    }
  }
  return { values: [A[0][0], A[1][1], A[2][2]], vectors: V };
}

/**
 * Compute closest canonical RAS orientation mapping from flat 16-element row-major affine.
 * Exact port of nibabel.orientations.io_orientation (NiBabel >= 5.4): polar decomposition via SVD
 * followed by greedy axis assignment ordered strongest to weakest (stable on ties).
 * Returns { invPerm, flip, identity } where outAxis r (0=R, 1=A, 2=S) reads from input axis invPerm[r].
 */
export function computeCanonicalRasOrientation(affine) {
  const zooms = spacingFromAffine(affine).map((s) => (s === 0 ? 1 : s));
  const RS = [0, 1, 2].map((row) => [0, 1, 2].map((col) => affine[row * 4 + col] / zooms[col]));
  // Gram matrix G = RS^T * RS
  const G = [0, 1, 2].map((i) => [0, 1, 2].map((j) => RS[0][i] * RS[0][j] + RS[1][i] * RS[1][j] + RS[2][i] * RS[2][j]));
  const { values, vectors } = jacobiEigen3x3(G);
  const singular = values.map((v) => Math.sqrt(Math.max(0, v)));
  const maxS = Math.max(...singular);
  const tol = maxS * 3 * Number.EPSILON;

  // R = P[:, keep] * Qs[keep] = sum_{k: s_k > tol} ((RS * v_k) / s_k) * v_k^T
  const R = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let k = 0; k < 3; k++) {
    if (singular[k] <= tol) continue;
    const invS = 1 / singular[k];
    const v0 = vectors[0][k];
    const v1 = vectors[1][k];
    const v2 = vectors[2][k];
    const p = [
      (RS[0][0] * v0 + RS[0][1] * v1 + RS[0][2] * v2) * invS,
      (RS[1][0] * v0 + RS[1][1] * v1 + RS[1][2] * v2) * invS,
      (RS[2][0] * v0 + RS[2][1] * v1 + RS[2][2] * v2) * invS,
    ];
    for (let r = 0; r < 3; r++) {
      R[r][0] += p[r] * v0;
      R[r][1] += p[r] * v1;
      R[r][2] += p[r] * v2;
    }
  }

  // Process input axes from strongest to weakest (stable on ties), matching NiBabel >= 5.4
  const colKey = [0, 1, 2].map((c) => Math.min(-(R[0][c] ** 2), -(R[1][c] ** 2), -(R[2][c] ** 2)));
  const inAxes = [0, 1, 2].sort((a, b) => (colKey[a] !== colKey[b] ? colKey[a] - colKey[b] : a - b));

  const invPerm = [0, 1, 2];
  const flip = [false, false, false];
  for (const inAx of inAxes) {
    let outAx = 0;
    let bestAbs = -1;
    for (let r = 0; r < 3; r++) {
      const a = Math.abs(R[r][inAx]);
      if (a > bestAbs) {
        bestAbs = a;
        outAx = r;
      }
    }
    if (bestAbs > 1e-8) {
      invPerm[outAx] = inAx;
      flip[outAx] = R[outAx][inAx] < 0;
      R[outAx][0] = 0;
      R[outAx][1] = 0;
      R[outAx][2] = 0;
    }
  }
  const identity = invPerm[0] === 0 && invPerm[1] === 1 && invPerm[2] === 2 && !flip[0] && !flip[1] && !flip[2];
  return { invPerm, flip, identity };
}

/**
 * Reorient NIfTI x-fastest buffer [nx, ny, nz] to canonical RAS [nR, nA, nS] (x=R fastest)
 * and return reoriented Float32Array + dims + spacing.
 */
export function reorientToCanonicalRas(vol) {
  const { invPerm, flip, identity } = computeCanonicalRasOrientation(vol.affine);
  const inSp = spacingFromAffine(vol.affine);
  const inDims = vol.dims;
  const rasDims = [inDims[invPerm[0]], inDims[invPerm[1]], inDims[invPerm[2]]];
  const rasSpacing = [inSp[invPerm[0]], inSp[invPerm[1]], inSp[invPerm[2]]];

  if (identity) {
    return {
      data: Float32Array.from(vol.data),
      dims: rasDims,
      spacing: rasSpacing,
      orient: { invPerm, flip, identity },
    };
  }

  const [nx, ny] = inDims;
  const inXy = nx * ny;
  const [nR, nA, nS] = rasDims;
  const out = new Float32Array(nR * nA * nS);
  const idxIn = [0, 0, 0];

  let dst = 0;
  for (let s = 0; s < nS; s++) {
    idxIn[invPerm[2]] = flip[2] ? (nS - 1 - s) : s;
    for (let a = 0; a < nA; a++) {
      idxIn[invPerm[1]] = flip[1] ? (nA - 1 - a) : a;
      for (let r = 0; r < nR; r++) {
        idxIn[invPerm[0]] = flip[0] ? (nR - 1 - r) : r;
        out[dst++] = vol.data[idxIn[0] + idxIn[1] * nx + idxIn[2] * inXy];
      }
    }
  }
  return { data: out, dims: rasDims, spacing: rasSpacing, orient: { invPerm, flip, identity } };
}

/**
 * Restore canonical RAS Uint8Array [nR, nA, nS] back to original NIfTI x-fastest layout [nx, ny, nz].
 */
export function restoreFromCanonicalRas(rasLabels, rasDims, origDims, orient) {
  if (orient.identity) return rasLabels;
  const { invPerm, flip } = orient;
  const [nx, ny, nz] = origDims;
  const inXy = nx * ny;
  const [nR, nA, nS] = rasDims;
  const out = new Uint8Array(nx * ny * nz);
  const idxIn = [0, 0, 0];

  let src = 0;
  for (let s = 0; s < nS; s++) {
    idxIn[invPerm[2]] = flip[2] ? (nS - 1 - s) : s;
    for (let a = 0; a < nA; a++) {
      idxIn[invPerm[1]] = flip[1] ? (nA - 1 - a) : a;
      for (let r = 0; r < nR; r++) {
        idxIn[invPerm[0]] = flip[0] ? (nR - 1 - r) : r;
        out[idxIn[0] + idxIn[1] * nx + idxIn[2] * inXy] = rasLabels[src++];
      }
    }
  }
  return out;
}

/**
 * Convert canonical RAS (x=R fastest: index = r + a*nR + s*nR*nA) into DentalSegmentator
 * nnU-Net transpose_forward [1, 0, 2] C-order [A, S, R] (R fastest: index = r + s*nR + a*nS*nR).
 */
export function rasToModelOrder(rasData, rasDims) {
  const [nR, nA, nS] = rasDims;
  const out = new Float32Array(nA * nS * nR);
  const rasXy = nR * nA;
  const modSr = nS * nR;
  for (let a = 0; a < nA; a++) {
    const modAOff = a * modSr;
    const rasAOff = a * nR;
    for (let s = 0; s < nS; s++) {
      const dstOff = modAOff + s * nR;
      const srcOff = s * rasXy + rasAOff;
      out.set(rasData.subarray(srcOff, srcOff + nR), dstOff);
    }
  }
  return { data: out, shape: [nA, nS, nR] };
}

/**
 * Inverse of rasToModelOrder: C-order [A, S, R] -> canonical RAS [nR, nA, nS] (R fastest).
 */
export function modelOrderToRas(modelLabels, modelShape) {
  const [nA, nS, nR] = modelShape;
  const out = new Uint8Array(nR * nA * nS);
  const rasXy = nR * nA;
  const modSr = nS * nR;
  for (let a = 0; a < nA; a++) {
    const modAOff = a * modSr;
    const rasAOff = a * nR;
    for (let s = 0; s < nS; s++) {
      const srcOff = modAOff + s * nR;
      const dstOff = s * rasXy + rasAOff;
      out.set(modelLabels.subarray(srcOff, srcOff + nR), dstOff);
    }
  }
  return out;
}

/**
 * Check nnU-Net anisotropy criterion (`max(spacing) / min(spacing) > anisotropyThreshold` with
 * a unique lowest-resolution axis). Returns axis index (0..2) or -1 if isotropic.
 */
export function detectAnisotropicAxis(spacing, anisotropyThreshold = ANISOTROPY_THRESHOLD) {
  if (!spacing || spacing.length !== 3) return -1;
  const minSp = Math.min(spacing[0], spacing[1], spacing[2]);
  const maxSp = Math.max(spacing[0], spacing[1], spacing[2]);
  if (minSp <= 0 || maxSp / minSp <= anisotropyThreshold) return -1;
  let axis = -1;
  for (let i = 0; i < 3; i++) {
    if (spacing[i] === maxSp) {
      if (axis !== -1) return -1;
      axis = i;
    }
  }
  return axis;
}

// Separable 1D resampling matching skimage.transform.resize(..., order=0|1|3, mode='edge', anti_aliasing=False)
// using voxel-center coordinates `(o + 0.5) * (oldSize / newSize) - 0.5` clamped to `[0, oldSize - 1]`.
function resampleAxis1d(src, shape, axis, newSize, order) {
  const oldSize = shape[axis];
  if (oldSize === newSize) return { data: src, shape };
  const next = [...shape];
  next[axis] = newSize;
  const OutType = order === 0 && src instanceof Uint8Array ? Uint8Array : Float32Array;
  const out = new OutType(next[0] * next[1] * next[2]);

  const inStrides = [shape[1] * shape[2], shape[2], 1];
  const outStrides = [next[1] * next[2], next[2], 1];
  const inStride = inStrides[axis];
  const outStride = outStrides[axis];
  const [p, q] = [0, 1, 2].filter((a) => a !== axis);
  const scale = oldSize / newSize;

  if (oldSize === 1 || order === 0) {
    const idx0 = new Int32Array(newSize);
    for (let o = 0; o < newSize; o++) {
      const t = Math.max(0, Math.min(oldSize - 1, (o + 0.5) * scale - 0.5));
      idx0[o] = Math.min(oldSize - 1, Math.max(0, Math.floor(t + 0.5)));
    }
    for (let i = 0; i < shape[p]; i++) {
      const inP = i * inStrides[p];
      const outP = i * outStrides[p];
      for (let j = 0; j < shape[q]; j++) {
        const inBase = inP + j * inStrides[q];
        const outBase = outP + j * outStrides[q];
        for (let k = 0; k < newSize; k++) {
          out[outBase + k * outStride] = src[inBase + idx0[k] * inStride];
        }
      }
    }
    return { data: out, shape: next };
  }

  if (order === 1) {
    const idx0 = new Int32Array(newSize);
    const idx1 = new Int32Array(newSize);
    const frac = new Float32Array(newSize);
    for (let o = 0; o < newSize; o++) {
      const t = Math.max(0, Math.min(oldSize - 1, (o + 0.5) * scale - 0.5));
      const f = Math.min(oldSize - 1, Math.max(0, Math.floor(t)));
      idx0[o] = f;
      idx1[o] = Math.min(oldSize - 1, f + 1);
      frac[o] = t - f;
    }
    for (let i = 0; i < shape[p]; i++) {
      const inP = i * inStrides[p];
      const outP = i * outStrides[p];
      for (let j = 0; j < shape[q]; j++) {
        const inBase = inP + j * inStrides[q];
        const outBase = outP + j * outStrides[q];
        for (let k = 0; k < newSize; k++) {
          const v0 = src[inBase + idx0[k] * inStride];
          const v1 = src[inBase + idx1[k] * inStride];
          out[outBase + k * outStride] = v0 + (v1 - v0) * frac[k];
        }
      }
    }
    return { data: out, shape: next };
  }

  // Exact scipy.ndimage.map_coordinates(order=3, mode='nearest') via prepadded Thomas cubic B-spline solve
  const m = oldSize + 2 * SPLINE_NPAD;
  const cPrime = new Float64Array(m);
  cPrime[0] = 1.0 / 5.0;
  for (let i = 1; i < m; i++) {
    const b = i === m - 1 ? 5.0 : 4.0;
    cPrime[i] = 1.0 / (b - cPrime[i - 1]);
  }
  const evalK = new Int32Array(newSize);
  const evalW0 = new Float64Array(newSize);
  const evalW1 = new Float64Array(newSize);
  const evalW2 = new Float64Array(newSize);
  const evalW3 = new Float64Array(newSize);
  for (let o = 0; o < newSize; o++) {
    // Preserve nearest-edge spline extension (no pre-clamp of coordinate t), matching
    // scipy.ndimage.zoom(order=3, mode='nearest', grid_mode=True) / skimage.transform.resize.
    const t = Math.max(1, Math.min(m - 3, (o + 0.5) * scale - 0.5 + SPLINE_NPAD));
    const k = Math.floor(t);
    const f = t - k;
    const omf = 1.0 - f;
    const f2 = f * f;
    const f3 = f2 * f;
    evalK[o] = k;
    evalW0[o] = (omf * omf * omf) / 6.0;
    evalW1[o] = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
    evalW2[o] = (-3.0 * f3 + 3.0 * f2 + 3.0 * f + 1.0) / 6.0;
    evalW3[o] = f3 / 6.0;
  }

  const dPrime = new Float64Array(m);
  const coeff = new Float64Array(m);
  const line = new Float64Array(m);

  for (let i = 0; i < shape[p]; i++) {
    const inP = i * inStrides[p];
    const outP = i * outStrides[p];
    for (let j = 0; j < shape[q]; j++) {
      const inBase = inP + j * inStrides[q];
      const outBase = outP + j * outStrides[q];
      const firstVal = src[inBase];
      const lastVal = src[inBase + (oldSize - 1) * inStride];
      for (let t = 0; t < SPLINE_NPAD; t++) line[t] = firstVal;
      for (let t = 0; t < oldSize; t++) line[SPLINE_NPAD + t] = src[inBase + t * inStride];
      for (let t = 0; t < SPLINE_NPAD; t++) line[SPLINE_NPAD + oldSize + t] = lastVal;

      dPrime[0] = (6.0 * line[0]) / 5.0;
      for (let t = 1; t < m; t++) {
        const b = t === m - 1 ? 5.0 : 4.0;
        dPrime[t] = (6.0 * line[t] - dPrime[t - 1]) / (b - cPrime[t - 1]);
      }
      coeff[m - 1] = dPrime[m - 1];
      for (let t = m - 2; t >= 0; t--) {
        coeff[t] = dPrime[t] - cPrime[t] * coeff[t + 1];
      }
      for (let o = 0; o < newSize; o++) {
        const k = evalK[o];
        out[outBase + o * outStride] = (
          evalW0[o] * coeff[k - 1]
          + evalW1[o] * coeff[k]
          + evalW2[o] * coeff[k + 1]
          + evalW3[o] * coeff[k + 2]
        );
      }
    }
  }
  return { data: out, shape: next };
}

/**
 * nnU-Net v2 3D resampling (`default_resampling.py` / `skimage.transform.resize` with `mode='edge'`,
 * `anti_aliasing=False`): applies `order` (default 3 = cubic B-spline) along isotropic axes and
 * `orderZ` (default 0 = nearest) along a unique low-resolution axis if anisotropy exceeds 3.0.
 */
export function resampleVolumeNnUnet(src, inShape, outShape, {
  order = 3,
  orderZ = 0,
  inSpacing = null,
  outSpacing = null,
  anisotropyThreshold = ANISOTROPY_THRESHOLD,
} = {}) {
  if (inShape[0] === outShape[0] && inShape[1] === outShape[1] && inShape[2] === outShape[2]) {
    return src instanceof Uint8Array ? new Uint8Array(src) : new Float32Array(src);
  }
  let lowResAxis = detectAnisotropicAxis(inSpacing, anisotropyThreshold);
  if (lowResAxis < 0) lowResAxis = detectAnisotropicAxis(outSpacing, anisotropyThreshold);

  if (lowResAxis >= 0 && order > 1 && orderZ === 0) {
    // Separate-Z path: resize in-plane axes with order=3 and clip per slice to that slice's input [min, max],
    // then resample along the anisotropic axis with orderZ=0 (matching nnU-Net default_resampling.py + skimage clip=True).
    const sliceMins = new Float32Array(inShape[lowResAxis]);
    const sliceMaxs = new Float32Array(inShape[lowResAxis]);
    sliceMins.fill(Infinity);
    sliceMaxs.fill(-Infinity);
    const inStrides = [inShape[1] * inShape[2], inShape[2], 1];
    const [p, q] = [0, 1, 2].filter((a) => a !== lowResAxis);
    for (let s = 0; s < inShape[lowResAxis]; s++) {
      let mn = Infinity;
      let mx = -Infinity;
      const sOff = s * inStrides[lowResAxis];
      for (let i = 0; i < inShape[p]; i++) {
        const ip = sOff + i * inStrides[p];
        for (let j = 0; j < inShape[q]; j++) {
          const v = src[ip + j * inStrides[q]];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
      sliceMins[s] = mn;
      sliceMaxs[s] = mx;
    }

    let current = { data: src, shape: [...inShape] };
    for (const axis of [p, q]) {
      current = resampleAxis1d(current.data, current.shape, axis, outShape[axis], order);
    }
    const midStrides = [current.shape[1] * current.shape[2], current.shape[2], 1];
    for (let s = 0; s < current.shape[lowResAxis]; s++) {
      const mn = sliceMins[s];
      const mx = sliceMaxs[s];
      const sOff = s * midStrides[lowResAxis];
      for (let i = 0; i < current.shape[p]; i++) {
        const ip = sOff + i * midStrides[p];
        for (let j = 0; j < current.shape[q]; j++) {
          const idx = ip + j * midStrides[q];
          const v = current.data[idx];
          if (v < mn) current.data[idx] = mn;
          else if (v > mx) current.data[idx] = mx;
        }
      }
    }
    current = resampleAxis1d(current.data, current.shape, lowResAxis, outShape[lowResAxis], orderZ);
    return current.data;
  }

  let inMin = Infinity;
  let inMax = -Infinity;
  if (order > 1) {
    for (let i = 0; i < src.length; i++) {
      const v = src[i];
      if (v < inMin) inMin = v;
      if (v > inMax) inMax = v;
    }
  }

  let current = { data: src, shape: [...inShape] };
  for (let axis = 0; axis < 3; axis++) {
    const axisOrder = axis === lowResAxis ? orderZ : order;
    current = resampleAxis1d(current.data, current.shape, axis, outShape[axis], axisOrder);
  }
  if (order > 1 && Number.isFinite(inMin) && Number.isFinite(inMax)) {
    const data = current.data;
    for (let i = 0; i < data.length; i++) {
      if (data[i] < inMin) data[i] = inMin;
      else if (data[i] > inMax) data[i] = inMax;
    }
  }
  return current.data;
}

/**
 * Linear (order=1) resampling with voxel-center coordinates matching skimage.transform.resize(order=1, mode='edge').
 */
export function resampleTrilinear3d(src, inShape, outShape) {
  return resampleVolumeNnUnet(src, inShape, outShape, { order: 1, orderZ: 1 });
}

/**
 * Nearest-neighbor (order=0) resampling with voxel-center coordinates matching skimage.transform.resize(order=0, mode='edge').
 */
export function resampleNearestLabels3d(src, inShape, outShape) {
  return resampleVolumeNnUnet(src, inShape, outShape, { order: 0, orderZ: 0 });
}

/**
 * Restore normalized continuous class logits (packed as Float16 in [numClasses, padD, padH, padW]
 * with valid unpadded subregion [padOff .. padOff + resShape]) to `outShape` using nnU-Net's
 * continuous linear resampling (`order=1`, voxel-center coordinates, `orderZ=0` on anisotropic axis),
 * taking argmax per output voxel without allocating an intermediate multi-class output volume.
 */
export function restoreLogitsToLabels3d({
  accumF16,
  padShape,
  padOff,
  resShape,
  outShape,
  numClasses,
  inSpacing = null,
  outSpacing = null,
  anisotropyThreshold = ANISOTROPY_THRESHOLD,
}) {
  const [rd, rh, rw] = resShape;
  const [od, oh, ow] = outShape;
  const [offD, offH, offW] = padOff;
  const pHW = padShape[1] * padShape[2];
  const padVoxels = padShape[0] * pHW;
  const outLabels = new Uint8Array(od * oh * ow);

  let lowResAxis = detectAnisotropicAxis(inSpacing, anisotropyThreshold);
  if (lowResAxis < 0) lowResAxis = detectAnisotropicAxis(outSpacing, anisotropyThreshold);

  const buildMap = (inLen, outLen, offset, useNearest) => {
    const i0 = new Int32Array(outLen);
    const i1 = new Int32Array(outLen);
    const w1 = new Float32Array(outLen);
    const scale = inLen / outLen;
    for (let o = 0; o < outLen; o++) {
      const t = Math.max(0, Math.min(inLen - 1, (o + 0.5) * scale - 0.5));
      if (useNearest || inLen === 1) {
        const k = Math.min(inLen - 1, Math.max(0, Math.floor(t + 0.5))) + offset;
        i0[o] = k;
        i1[o] = k;
        w1[o] = 0;
      } else {
        const f = Math.min(inLen - 1, Math.max(0, Math.floor(t)));
        i0[o] = f + offset;
        i1[o] = Math.min(inLen - 1, f + 1) + offset;
        w1[o] = t - f;
      }
    }
    return { i0, i1, w1 };
  };

  const mapD = buildMap(rd, od, offD, lowResAxis === 0);
  const mapH = buildMap(rh, oh, offH, lowResAxis === 1);
  const mapW = buildMap(rw, ow, offW, lowResAxis === 2);

  let dst = 0;
  for (let z = 0; z < od; z++) {
    const z0 = mapD.i0[z] * pHW;
    const z1 = mapD.i1[z] * pHW;
    const wz1 = mapD.w1[z];
    const wz0 = 1 - wz1;
    for (let y = 0; y < oh; y++) {
      const y0 = mapH.i0[y] * padShape[2];
      const y1 = mapH.i1[y] * padShape[2];
      const wy1 = mapH.w1[y];
      const wy0 = 1 - wy1;
      const r00 = z0 + y0;
      const r01 = z0 + y1;
      const r10 = z1 + y0;
      const r11 = z1 + y1;
      for (let x = 0; x < ow; x++) {
        const x0 = mapW.i0[x];
        const x1 = mapW.i1[x];
        const wx1 = mapW.w1[x];
        const wx0 = 1 - wx1;
        const w000 = wz0 * wy0 * wx0;
        const w001 = wz0 * wy0 * wx1;
        const w010 = wz0 * wy1 * wx0;
        const w011 = wz0 * wy1 * wx1;
        const w100 = wz1 * wy0 * wx0;
        const w101 = wz1 * wy0 * wx1;
        const w110 = wz1 * wy1 * wx0;
        const w111 = wz1 * wy1 * wx1;

        const p000 = r00 + x0;
        const p001 = r00 + x1;
        const p010 = r01 + x0;
        const p011 = r01 + x1;
        const p100 = r10 + x0;
        const p101 = r10 + x1;
        const p110 = r11 + x0;
        const p111 = r11 + x1;

        let bestCls = 0;
        let bestVal = -Infinity;
        for (let c = 0; c < numClasses; c++) {
          const cOff = c * padVoxels;
          const val = (
            F16_TO_F32[accumF16[cOff + p000]] * w000
            + F16_TO_F32[accumF16[cOff + p001]] * w001
            + F16_TO_F32[accumF16[cOff + p010]] * w010
            + F16_TO_F32[accumF16[cOff + p011]] * w011
            + F16_TO_F32[accumF16[cOff + p100]] * w100
            + F16_TO_F32[accumF16[cOff + p101]] * w101
            + F16_TO_F32[accumF16[cOff + p110]] * w110
            + F16_TO_F32[accumF16[cOff + p111]] * w111
          );
          if (val > bestVal) {
            bestVal = val;
            bestCls = c;
          }
        }
        outLabels[dst++] = bestCls;
      }
    }
  }
  return outLabels;
}

export function normalizeCtVolumeInPlace(data, ctIntensity = MODEL.ctIntensity) {
  const lo = ctIntensity.percentile_00_5;
  const hi = ctIntensity.percentile_99_5;
  const mean = ctIntensity.mean;
  const invStd = 1.0 / Math.max(1e-8, ctIntensity.std);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const clipped = v < lo ? lo : v > hi ? hi : v;
    data[i] = (clipped - mean) * invStd;
  }
  return data;
}

// Exact nnU-Net v2 compute_steps_for_sliding_window
export function computeSlidingSteps(volLen, patchLen, stepSize) {
  if (volLen <= patchLen) return [0];
  const numSteps = Math.ceil((volLen - patchLen) / (patchLen * stepSize)) + 1;
  const actualStep = (volLen - patchLen) / (numSteps - 1);
  const starts = [];
  for (let i = 0; i < numSteps; i++) {
    starts.push(Math.min(volLen - patchLen, roundHalfEven(i * actualStep)));
  }
  return starts;
}

// Centered Gaussian importance map (center = Math.floor(n / 2), sigma = n / 8), matching nnU-Net compute_gaussian,
// with a safe positive floor for Float16 weighted logit accumulation.
export function buildGaussianImportance3d(patchShape) {
  const [pd, ph, pw] = patchShape;
  const axis = (n) => {
    const center = Math.floor(n / 2);
    const sigma = n / 8;
    const arr = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      arr[i] = Math.exp(-0.5 * ((i - center) / sigma) ** 2);
    }
    return arr;
  };
  const gd = axis(pd);
  const gh = axis(ph);
  const gw = axis(pw);

  const kernel = new Float32Array(pd * ph * pw);
  let smallest = Infinity;
  let idx = 0;
  for (let z = 0; z < pd; z++) {
    const vz = gd[z];
    for (let y = 0; y < ph; y++) {
      const vzy = vz * gh[y];
      for (let x = 0; x < pw; x++) {
        const w = vzy * gw[x] * 10;
        kernel[idx++] = w;
        if (w > 0 && w < smallest) smallest = w;
      }
    }
  }
  const floorVal = Math.max(Number.isFinite(smallest) ? smallest : 1e-4, 1e-4);
  for (let i = 0; i < kernel.length; i++) {
    if (kernel[i] < floorVal) kernel[i] = floorVal;
  }
  return kernel;
}

/**
 * Full nnU-Net v2 DentalSegmentator 3D pipeline (pure JS, patchRunner injected).
 */
export async function runDentalSegmentatorPipeline(vol, patchRunner, options = {}) {
  const opts = validateDentalSegOptions(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const patchShape = options.patchShape || MODEL.patch;
  const targetSpacing = options.targetSpacing || MODEL.spacing;
  const numClasses = options.numClasses || MODEL.numClasses;
  const ctIntensity = options.ctIntensity || MODEL.ctIntensity;

  // Check resampled memory budget BEFORE allocating or copying voxel arrays
  const preOrient = computeCanonicalRasOrientation(vol.affine);
  const inSp = spacingFromAffine(vol.affine);
  const preRasDims = [
    vol.dims[preOrient.invPerm[0]],
    vol.dims[preOrient.invPerm[1]],
    vol.dims[preOrient.invPerm[2]],
  ];
  const preRasSpacing = [
    inSp[preOrient.invPerm[0]],
    inSp[preOrient.invPerm[1]],
    inSp[preOrient.invPerm[2]],
  ];
  const preModShape = [preRasDims[1], preRasDims[2], preRasDims[0]];
  const modSpacing = [preRasSpacing[1], preRasSpacing[2], preRasSpacing[0]];
  const resShape = [
    Math.max(1, roundHalfEven((preModShape[0] * modSpacing[0]) / targetSpacing[0])),
    Math.max(1, roundHalfEven((preModShape[1] * modSpacing[1]) / targetSpacing[1])),
    Math.max(1, roundHalfEven((preModShape[2] * modSpacing[2]) / targetSpacing[2])),
  ];
  const resVoxels = resShape[0] * resShape[1] * resShape[2];
  if (resVoxels > MAX_RESAMPLED_VOXELS) {
    throw new Error(
      `Resampled volume (${resShape.join('×')} = ${(resVoxels / 1e6).toFixed(1)}M voxels) exceeds the browser memory cap (${MAX_RESAMPLED_VOXELS / 1e6}M voxels). Crop the CBCT externally around the jaws before loading.`,
    );
  }

  if (onProgress) onProgress(5, 'Reorienting CBCT volume to canonical RAS...');
  const ras = reorientToCanonicalRas(vol);
  const mod = rasToModelOrder(ras.data, ras.dims);

  if (onProgress) onProgress(9, 'Applying nnU-Net CT intensity clipping and z-scoring...');
  // nnU-Net DefaultPreprocessor normalizes CT intensities BEFORE spatial resampling
  normalizeCtVolumeInPlace(mod.data, ctIntensity);

  if (onProgress) onProgress(12, `Resampling (cubic B-spline) to model spacing (${resShape.join('×')} vox)...`);
  const resampled = resampleVolumeNnUnet(mod.data, mod.shape, resShape, {
    order: 3,
    orderZ: 0,
    inSpacing: modSpacing,
    outSpacing: targetSpacing,
  });

  // Symmetric constant-zero pad if any axis is smaller than patch size (matching nnU-Net pad_nd_image)
  const [pd, ph, pw] = patchShape;
  const padShape = [Math.max(resShape[0], pd), Math.max(resShape[1], ph), Math.max(resShape[2], pw)];
  const padOff = [
    Math.floor((padShape[0] - resShape[0]) / 2),
    Math.floor((padShape[1] - resShape[1]) / 2),
    Math.floor((padShape[2] - resShape[2]) / 2),
  ];
  let workVol = resampled;
  if (padShape[0] !== resShape[0] || padShape[1] !== resShape[1] || padShape[2] !== resShape[2]) {
    workVol = new Float32Array(padShape[0] * padShape[1] * padShape[2]);
    const rHW = resShape[1] * resShape[2];
    const pHW = padShape[1] * padShape[2];
    for (let z = 0; z < resShape[0]; z++) {
      for (let y = 0; y < resShape[1]; y++) {
        const srcOff = z * rHW + y * resShape[2];
        const dstOff = (z + padOff[0]) * pHW + (y + padOff[1]) * padShape[2] + padOff[2];
        workVol.set(resampled.subarray(srcOff, srcOff + resShape[2]), dstOff);
      }
    }
  }

  const startsD = computeSlidingSteps(padShape[0], pd, opts.stepSize);
  const startsH = computeSlidingSteps(padShape[1], ph, opts.stepSize);
  const startsW = computeSlidingSteps(padShape[2], pw, opts.stepSize);
  const totalPatches = startsD.length * startsH.length * startsW.length;

  const gaussian = buildGaussianImportance3d(patchShape);
  const padVoxels = padShape[0] * padShape[1] * padShape[2];
  const accumF16 = new Uint16Array(numClasses * padVoxels);
  const weightMap = new Float32Array(padVoxels);
  const patchBuf = new Float32Array(pd * ph * pw);
  const pHW = padShape[1] * padShape[2];
  const patchPlane = ph * pw;
  const patchVox = pd * ph * pw;

  let patchIdx = 0;
  for (const sz of startsD) {
    for (const sy of startsH) {
      for (const sx of startsW) {
        patchIdx += 1;
        const pct = 18 + Math.round((72 * (patchIdx - 1)) / totalPatches);
        if (onProgress) onProgress(pct, `Running DentalSegmentator patch ${patchIdx} / ${totalPatches}...`);

        for (let z = 0; z < pd; z++) {
          const srcZ = (sz + z) * pHW;
          const dstZ = z * patchPlane;
          for (let y = 0; y < ph; y++) {
            const srcOff = srcZ + (sy + y) * padShape[2] + sx;
            patchBuf.set(workVol.subarray(srcOff, srcOff + pw), dstZ + y * pw);
          }
        }

        const logits = await patchRunner(patchBuf, patchShape);
        if (!logits || logits.length < numClasses * patchVox) {
          throw new Error(`Patch runner returned invalid logits length (${logits?.length ?? 0}).`);
        }

        for (let z = 0; z < pd; z++) {
          const dstZ = (sz + z) * pHW;
          const pZ = z * patchPlane;
          for (let y = 0; y < ph; y++) {
            const dstRow = dstZ + (sy + y) * padShape[2] + sx;
            const pRow = pZ + y * pw;
            for (let x = 0; x < pw; x++) {
              const pOff = pRow + x;
              const dOff = dstRow + x;
              const gw = gaussian[pOff];
              weightMap[dOff] += gw;
              for (let c = 0; c < numClasses; c++) {
                const aIdx = c * padVoxels + dOff;
                const prev = F16_TO_F32[accumF16[aIdx]];
                accumF16[aIdx] = f32ToF16(prev + logits[c * patchVox + pOff] * gw);
              }
            }
          }
        }
      }
    }
  }

  if (onProgress) onProgress(92, 'Normalizing logits and restoring 5-class mask to original CBCT grid...');
  // Divide weighted logits by per-voxel Gaussian weight sum BEFORE spatial interpolation
  for (let z = 0; z < resShape[0]; z++) {
    const pz = (z + padOff[0]) * pHW;
    for (let y = 0; y < resShape[1]; y++) {
      const pRow = pz + (y + padOff[1]) * padShape[2] + padOff[2];
      for (let x = 0; x < resShape[2]; x++) {
        const dOff = pRow + x;
        const w = weightMap[dOff];
        if (w > 0) {
          const invW = 1 / w;
          for (let c = 0; c < numClasses; c++) {
            const aIdx = c * padVoxels + dOff;
            accumF16[aIdx] = f32ToF16(F16_TO_F32[accumF16[aIdx]] * invW);
          }
        }
      }
    }
  }

  // Linearly resample continuous normalized class logits back to original resolution, then argmax
  const modLabels = restoreLogitsToLabels3d({
    accumF16,
    padShape,
    padOff,
    resShape,
    outShape: mod.shape,
    numClasses,
    inSpacing: targetSpacing,
    outSpacing: modSpacing,
  });

  const rasLabels = modelOrderToRas(modLabels, mod.shape);
  const origLabels = restoreFromCanonicalRas(rasLabels, ras.dims, vol.dims, ras.orient);

  const summary = summarizeDentalSegmentation(origLabels, vol);
  if (onProgress) onProgress(100, 'DentalSegmentator 3D segmentation complete.');

  return {
    app: APP,
    model: {
      id: MODEL.id,
      filename: MODEL.filename,
      sha256: MODEL.sha256,
      license: MODEL.license,
      patch: [...patchShape],
      spacing: [...targetSpacing],
    },
    options: opts,
    patchCount: totalPatches,
    resampledShape: resShape,
    labels: origLabels,
    ...summary,
  };
}

export function summarizeDentalSegmentation(labels, vol) {
  const [nx, ny, nz] = vol.dims;
  const xy = nx * ny;
  const stats = DENTAL_CLASSES.map((cls) => ({
    id: cls.id,
    key: cls.key,
    name: cls.name,
    hex: cls.hex,
    voxelCount: 0,
    sx: 0,
    sy: 0,
    sz: 0,
    minX: Infinity,
    maxX: -Infinity,
    minY: Infinity,
    maxY: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
  }));

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      const row = k * xy + j * nx;
      for (let i = 0; i < nx; i++) {
        const lbl = labels[row + i];
        if (lbl < 1 || lbl > stats.length) continue;
        const st = stats[lbl - 1];
        const w = voxelToWorld(vol.affine, i, j, k);
        st.voxelCount += 1;
        st.sx += w[0];
        st.sy += w[1];
        st.sz += w[2];
        if (w[0] < st.minX) st.minX = w[0];
        if (w[0] > st.maxX) st.maxX = w[0];
        if (w[1] < st.minY) st.minY = w[1];
        if (w[1] > st.maxY) st.maxY = w[1];
        if (w[2] < st.minZ) st.minZ = w[2];
        if (w[2] > st.maxZ) st.maxZ = w[2];
      }
    }
  }

  const warnings = [...(vol?.warnings || [])];
  const structures = stats.map((st) => {
    const volMm3 = st.voxelCount * vol.voxelVolumeMm3;
    const present = st.voxelCount > 0;
    return {
      id: st.id,
      key: st.key,
      name: st.name,
      hex: st.hex,
      present,
      voxelCount: st.voxelCount,
      volumeMm3: round(volMm3, 1),
      volumeCm3: round(volMm3 / 1000, 2),
      centroidRasMm: present
        ? [round(st.sx / st.voxelCount, 1), round(st.sy / st.voxelCount, 1), round(st.sz / st.voxelCount, 1)]
        : null,
      extentsMm: present
        ? [round(st.maxX - st.minX, 1), round(st.maxY - st.minY, 1), round(st.maxZ - st.minZ, 1)]
        : null,
    };
  });

  const detectedClasses = structures.filter((s) => s.present).length;
  if (detectedClasses === 0) {
    warnings.push('No dento-maxillo-facial structures were detected. Confirm the input is a CT/CBCT calibrated near Hounsfield Units (HU).');
  }
  const upperTeeth = structures.find((s) => s.id === 3);
  const lowerTeeth = structures.find((s) => s.id === 4);
  if (upperTeeth?.present && lowerTeeth?.present && upperTeeth.centroidRasMm[2] < lowerTeeth.centroidRasMm[2]) {
    warnings.push('Upper Teeth centroid lies inferior to Lower Teeth in RAS Z — verify the input NIfTI affine orientation.');
  }

  return {
    detectedClasses,
    structures,
    warnings,
  };
}

export function buildBinaryMaskForStlClass(labels, stlClass) {
  if (!labels || stlClass === 'none') return null;
  const wanted = new Set();
  if (stlClass === 'teeth') {
    wanted.add(3);
    wanted.add(4);
  } else {
    const found = DENTAL_CLASSES.find((c) => c.key === stlClass);
    if (found) wanted.add(found.id);
  }
  if (!wanted.size) return null;
  const mask = new Uint8Array(labels.length);
  let count = 0;
  for (let i = 0; i < labels.length; i++) {
    if (wanted.has(labels[i])) {
      mask[i] = 1;
      count += 1;
    }
  }
  return count > 0 ? mask : null;
}

export function buildDentalSegReportJson(result, provenance = {}) {
  const { labels: _l, ...serializable } = result;
  return JSON.stringify(
    {
      ...serializable,
      generatedAt: new Date().toISOString(),
      researchOnly: true,
      disclaimer: 'Research and educational 3D dental CT/CBCT segmentation only — not a cleared clinical diagnostic device.',
      provenance,
    },
    null,
    2,
  );
}

export function buildDentalSegCsv(result) {
  const rows = [
    ['# Research & educational use only — not a medical device.'],
    ['class_id', 'key', 'structure', 'voxel_count', 'volume_mm3', 'volume_cm3', 'centroid_r_mm', 'centroid_a_mm', 'centroid_s_mm'],
  ];
  for (const s of result.structures) {
    rows.push([
      s.id,
      s.key,
      `"${s.name}"`,
      s.voxelCount,
      s.volumeMm3,
      s.volumeCm3,
      s.centroidRasMm ? s.centroidRasMm[0] : '',
      s.centroidRasMm ? s.centroidRasMm[1] : '',
      s.centroidRasMm ? s.centroidRasMm[2] : '',
    ]);
  }
  return `${rows.map((r) => r.join(',')).join('\n')}\n`;
}
