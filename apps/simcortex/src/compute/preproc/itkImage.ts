/**
 * Minimal ITK-style image model for the registration port: physical LPS
 * geometry, ITK linear interpolation and buffer tests, central differences in
 * physical space, SmoothingRecursiveGaussian (Deriche IIR), ShrinkImageFilter
 * geometry and ImageMomentsCalculator's centre of gravity.
 * Data are C-ordered (i, j, k), ITK axis d ↔ index d.
 */
import type { ItkGeometry } from "../io/volume";

export type Vec3 = [number, number, number];

export interface ItkImage extends ItkGeometry {
  data: Float32Array;
}

export function voxelCount(g: ItkGeometry): number {
  return g.size[0] * g.size[1] * g.size[2];
}

/** Physical point of a (continuous) index. */
export function indexToPoint(g: ItkGeometry, i: number, j: number, k: number, out: Vec3 = [0, 0, 0]): Vec3 {
  const D = g.direction;
  const a = i * g.spacing[0], b = j * g.spacing[1], c = k * g.spacing[2];
  out[0] = g.origin[0] + D[0] * a + D[1] * b + D[2] * c;
  out[1] = g.origin[1] + D[3] * a + D[4] * b + D[5] * c;
  out[2] = g.origin[2] + D[6] * a + D[7] * b + D[8] * c;
  return out;
}

/** Continuous index of a physical point (directions are orthonormal: D⁻¹ = Dᵀ). */
export function pointToIndex(g: ItkGeometry, x: number, y: number, z: number, out: Vec3 = [0, 0, 0]): Vec3 {
  const D = g.direction;
  const dx = x - g.origin[0], dy = y - g.origin[1], dz = z - g.origin[2];
  out[0] = (D[0] * dx + D[3] * dy + D[6] * dz) / g.spacing[0];
  out[1] = (D[1] * dx + D[4] * dy + D[7] * dz) / g.spacing[1];
  out[2] = (D[2] * dx + D[5] * dy + D[8] * dz) / g.spacing[2];
  return out;
}

/** ImageFunction::IsInsideBuffer(continuous index): start − ½ ≤ c < end + ½. */
export function insideBuffer(g: ItkGeometry, c: Vec3): boolean {
  return c[0] >= -0.5 && c[0] < g.size[0] - 0.5 && c[1] >= -0.5 && c[1] < g.size[1] - 0.5 && c[2] >= -0.5 && c[2] < g.size[2] - 0.5;
}

/** LinearInterpolateImageFunction at a continuous index (edges clamp, as ITK's optimised 3-D path). */
export function linearAt(img: ItkImage, c: Vec3): number {
  const [n0, n1, n2] = img.size;
  const x = Math.min(Math.max(c[0], 0), n0 - 1), y = Math.min(Math.max(c[1], 0), n1 - 1), z = Math.min(Math.max(c[2], 0), n2 - 1);
  const i0 = Math.floor(x), j0 = Math.floor(y), k0 = Math.floor(z);
  const i1 = Math.min(i0 + 1, n0 - 1), j1 = Math.min(j0 + 1, n1 - 1), k1 = Math.min(k0 + 1, n2 - 1);
  const a = x - i0, b = y - j0, t = z - k0;
  const d = img.data;
  const s1 = n2, s0 = n1 * n2;
  const v000 = d[i0 * s0 + j0 * s1 + k0], v001 = d[i0 * s0 + j0 * s1 + k1];
  const v010 = d[i0 * s0 + j1 * s1 + k0], v011 = d[i0 * s0 + j1 * s1 + k1];
  const v100 = d[i1 * s0 + j0 * s1 + k0], v101 = d[i1 * s0 + j0 * s1 + k1];
  const v110 = d[i1 * s0 + j1 * s1 + k0], v111 = d[i1 * s0 + j1 * s1 + k1];
  return (
    (1 - a) * ((1 - b) * ((1 - t) * v000 + t * v001) + b * ((1 - t) * v010 + t * v011)) +
    a * ((1 - b) * ((1 - t) * v100 + t * v101) + b * ((1 - t) * v110 + t * v111))
  );
}

/** Nearest voxel of a physical point (TransformPhysicalPointToIndex, round half up); null outside. */
export function nearestIndex(g: ItkGeometry, c: Vec3): Vec3 | null {
  const i = Math.floor(c[0] + 0.5), j = Math.floor(c[1] + 0.5), k = Math.floor(c[2] + 0.5);
  if (i < 0 || j < 0 || k < 0 || i >= g.size[0] || j >= g.size[1] || k >= g.size[2]) return null;
  return [i, j, k];
}

/** CentralDifferenceImageFunction::Evaluate(point), physical axes, ±½ spacing, zero at the buffer edge. */
export function centralDifference(img: ItkImage, p: Vec3, out: Vec3): Vec3 {
  const c: Vec3 = [0, 0, 0];
  const q: Vec3 = [p[0], p[1], p[2]];
  for (let d = 0; d < 3; d++) {
    const off = 0.5 * img.spacing[d];
    q[d] = p[d] - off;
    pointToIndex(img, q[0], q[1], q[2], c);
    if (!insideBuffer(img, c)) {
      out[d] = 0;
      q[d] = p[d];
      continue;
    }
    const lo = linearAt(img, c);
    q[d] = p[d] + off;
    pointToIndex(img, q[0], q[1], q[2], c);
    if (!insideBuffer(img, c)) {
      out[d] = 0;
      q[d] = p[d];
      continue;
    }
    const hi = linearAt(img, c);
    out[d] = (hi - lo) / (2 * off);
    q[d] = p[d];
  }
  return out;
}

/** ShrinkImageFilter output geometry (size ⌊n/f⌋, spacing·f, centre preserved). */
export function shrinkGeometry(g: ItkGeometry, f: number): ItkGeometry {
  const size = g.size.map((n) => Math.max(1, Math.floor(n / f))) as Vec3;
  const spacing = g.spacing.map((s) => s * f) as Vec3;
  const inC = indexToPoint(g, (g.size[0] - 1) / 2, (g.size[1] - 1) / 2, (g.size[2] - 1) / 2);
  const tmp: ItkGeometry = { size, spacing, origin: [0, 0, 0], direction: g.direction };
  const outC = indexToPoint(tmp, (size[0] - 1) / 2, (size[1] - 1) / 2, (size[2] - 1) / 2);
  // outC is relative to a zero origin, so the new origin puts the output centre on the input centre
  return { size, spacing, direction: g.direction, origin: [inC[0] - outC[0], inC[1] - outC[1], inC[2] - outC[2]] };
}

/** ImageMomentsCalculator centre of gravity (physical, intensity-weighted). */
export function centreOfGravity(img: ItkImage): Vec3 {
  const [n0, n1, n2] = img.size;
  let m = 0, x = 0, y = 0, z = 0;
  const p: Vec3 = [0, 0, 0];
  for (let i = 0; i < n0; i++)
    for (let j = 0; j < n1; j++)
      for (let k = 0; k < n2; k++) {
        const v = img.data[(i * n1 + j) * n2 + k];
        if (v === 0) continue;
        indexToPoint(img, i, j, k, p);
        m += v;
        x += v * p[0];
        y += v * p[1];
        z += v * p[2];
      }
  if (m === 0) throw new Error("image has zero total intensity");
  return [x / m, y / m, z / m];
}

// ---------------------------------------------------------------- recursive Gaussian (ITK, Deriche)

interface IIR {
  N0: number; N1: number; N2: number; N3: number;
  D1: number; D2: number; D3: number; D4: number;
  M1: number; M2: number; M3: number; M4: number;
  BN1: number; BN2: number; BN3: number; BN4: number;
  BM1: number; BM2: number; BM3: number; BM4: number;
}

function recursiveGaussianCoefficients(sigmad: number): IIR {
  const W1 = 0.6681, L1 = -1.3932, W2 = 2.0787, L2 = -1.3732;
  const A1 = 1.353, B1 = 1.8151, A2 = -0.3531, B2 = 0.0902;
  const Cos1 = Math.cos(W1 / sigmad), Cos2 = Math.cos(W2 / sigmad);
  const Sin1 = Math.sin(W1 / sigmad), Sin2 = Math.sin(W2 / sigmad);
  const Exp1 = Math.exp(L1 / sigmad), Exp2 = Math.exp(L2 / sigmad);
  const D4 = Exp1 * Exp1 * Exp2 * Exp2;
  let D3 = -2 * Cos1 * Exp1 * Exp2 * Exp2;
  D3 += -2 * Cos2 * Exp2 * Exp1 * Exp1;
  let D2 = 4 * Cos2 * Cos1 * Exp1 * Exp2;
  D2 += Exp1 * Exp1 + Exp2 * Exp2;
  const D1 = -2 * (Exp2 * Cos2 + Exp1 * Cos1);
  const SD = 1.0 + D1 + D2 + D3 + D4;
  let N0 = A1 + A2;
  let N1 = Exp2 * (B2 * Sin2 - (A2 + 2 * A1) * Cos2);
  N1 += Exp1 * (B1 * Sin1 - (A1 + 2 * A2) * Cos1);
  let N2 = (A1 + A2) * Cos2 * Cos1;
  N2 -= B1 * Cos2 * Sin1 + B2 * Cos1 * Sin2;
  N2 *= 2 * Exp1 * Exp2;
  N2 += A2 * Exp1 * Exp1 + A1 * Exp2 * Exp2;
  let N3 = Exp2 * Exp1 * Exp1 * (B2 * Sin2 - A2 * Cos2);
  N3 += Exp1 * Exp2 * Exp2 * (B1 * Sin1 - A1 * Cos1);
  const SN0 = N0 + N1 + N2 + N3;
  const alpha0 = (2 * SN0) / SD - N0;
  N0 /= alpha0;
  N1 /= alpha0;
  N2 /= alpha0;
  N3 /= alpha0;
  const M1 = N1 - D1 * N0, M2 = N2 - D2 * N0, M3 = N3 - D3 * N0, M4 = -D4 * N0;
  const SN = N0 + N1 + N2 + N3, SM = M1 + M2 + M3 + M4;
  return {
    N0, N1, N2, N3, D1, D2, D3, D4, M1, M2, M3, M4,
    BN1: (D1 * SN) / SD, BN2: (D2 * SN) / SD, BN3: (D3 * SN) / SD, BN4: (D4 * SN) / SD,
    BM1: (D1 * SM) / SD, BM2: (D2 * SM) / SD, BM3: (D3 * SM) / SD, BM4: (D4 * SM) / SD,
  };
}

/** RecursiveSeparableImageFilter::FilterDataArray (causal + anti-causal, constant-extension borders). */
function filterLine(c: IIR, data: Float64Array, out: Float64Array, scratch: Float64Array, ln: number): void {
  const s1 = out, s2 = scratch;
  const v1 = data[0];
  s1[0] = v1 * c.N0 + v1 * c.N1 + v1 * c.N2 + v1 * c.N3;
  s1[1] = data[1] * c.N0 + v1 * c.N1 + v1 * c.N2 + v1 * c.N3;
  s1[2] = data[2] * c.N0 + data[1] * c.N1 + v1 * c.N2 + v1 * c.N3;
  s1[3] = data[3] * c.N0 + data[2] * c.N1 + data[1] * c.N2 + v1 * c.N3;
  s1[0] -= v1 * c.BN1 + v1 * c.BN2 + v1 * c.BN3 + v1 * c.BN4;
  s1[1] -= s1[0] * c.D1 + v1 * c.BN2 + v1 * c.BN3 + v1 * c.BN4;
  s1[2] -= s1[1] * c.D1 + s1[0] * c.D2 + v1 * c.BN3 + v1 * c.BN4;
  s1[3] -= s1[2] * c.D1 + s1[1] * c.D2 + s1[0] * c.D3 + v1 * c.BN4;
  for (let i = 4; i < ln; i++) {
    s1[i] = data[i] * c.N0 + data[i - 1] * c.N1 + data[i - 2] * c.N2 + data[i - 3] * c.N3;
    s1[i] -= s1[i - 1] * c.D1 + s1[i - 2] * c.D2 + s1[i - 3] * c.D3 + s1[i - 4] * c.D4;
  }
  const v2 = data[ln - 1];
  s2[ln - 1] = v2 * c.M1 + v2 * c.M2 + v2 * c.M3 + v2 * c.M4;
  s2[ln - 2] = data[ln - 1] * c.M1 + v2 * c.M2 + v2 * c.M3 + v2 * c.M4;
  s2[ln - 3] = data[ln - 2] * c.M1 + data[ln - 1] * c.M2 + v2 * c.M3 + v2 * c.M4;
  s2[ln - 4] = data[ln - 3] * c.M1 + data[ln - 2] * c.M2 + data[ln - 1] * c.M3 + v2 * c.M4;
  s2[ln - 1] -= v2 * c.BM1 + v2 * c.BM2 + v2 * c.BM3 + v2 * c.BM4;
  s2[ln - 2] -= s2[ln - 1] * c.D1 + v2 * c.BM2 + v2 * c.BM3 + v2 * c.BM4;
  s2[ln - 3] -= s2[ln - 2] * c.D1 + s2[ln - 1] * c.D2 + v2 * c.BM3 + v2 * c.BM4;
  s2[ln - 4] -= s2[ln - 3] * c.D1 + s2[ln - 2] * c.D2 + s2[ln - 1] * c.D3 + v2 * c.BM4;
  for (let i = ln - 4; i > 0; i--) {
    s2[i - 1] = data[i] * c.M1 + data[i + 1] * c.M2 + data[i + 2] * c.M3 + data[i + 3] * c.M4;
    s2[i - 1] -= s2[i] * c.D1 + s2[i + 1] * c.D2 + s2[i + 2] * c.D3 + s2[i + 3] * c.D4;
  }
  for (let i = 0; i < ln; i++) out[i] += s2[i];
}

/** SmoothingRecursiveGaussianImageFilter with σ in voxels per axis (axis order 2, 0, 1; float32 between passes). */
export function smoothRecursiveGaussian(img: ItkImage, sigmaVox: number, dest?: Float32Array): ItkImage {
  const [n0, n1, n2] = img.size;
  if (n0 < 4 || n1 < 4 || n2 < 4) throw new Error("recursive Gaussian needs at least 4 voxels per axis");
  const out = dest ?? new Float32Array(img.data.length);
  if (out.length !== img.data.length) throw new Error("recursive Gaussian destination length mismatch");
  if (
    out.buffer === img.data.buffer
    && out.byteOffset !== img.data.byteOffset
    && out.byteOffset < img.data.byteOffset + img.data.byteLength
    && img.data.byteOffset < out.byteOffset + out.byteLength
  ) {
    throw new Error("recursive Gaussian destination overlaps input buffer");
  }
  let cur = img.data;
  for (const axis of [2, 0, 1]) {
    const n = img.size[axis];
    const coef = recursiveGaussianCoefficients(sigmaVox);
    const stride = axis === 0 ? n1 * n2 : axis === 1 ? n2 : 1;
    const line = new Float64Array(n), res = new Float64Array(n), scr = new Float64Array(n);
    const lines = cur.length / n;
    for (let l = 0; l < lines; l++) {
      const base = axis === 0 ? l : axis === 1 ? Math.floor(l / n2) * n1 * n2 + (l % n2) : l * n2;
      for (let q = 0; q < n; q++) line[q] = cur[base + q * stride];
      filterLine(coef, line, res, scr, n);
      for (let q = 0; q < n; q++) out[base + q * stride] = res[q];
    }
    cur = out;
  }
  return { ...img, data: out };
}

/**
 * ResampleImageFilter onto `target` geometry through a fixed → moving point map
 * (ANTs apply_transforms / warpedmovout): linear interpolation, 0 outside.
 */
export function resampleLinear(moving: ItkImage, target: ItkGeometry, map: (p: Vec3, out: Vec3) => Vec3): Float32Array {
  const [n0, n1, n2] = target.size;
  const out = new Float32Array(n0 * n1 * n2);
  const p: Vec3 = [0, 0, 0], q: Vec3 = [0, 0, 0], c: Vec3 = [0, 0, 0];
  for (let i = 0; i < n0; i++)
    for (let j = 0; j < n1; j++)
      for (let k = 0; k < n2; k++) {
        indexToPoint(target, i, j, k, p);
        map(p, q);
        pointToIndex(moving, q[0], q[1], q[2], c);
        out[(i * n1 + j) * n2 + k] = insideBuffer(moving, c) ? linearAt(moving, c) : 0;
      }
  return out;
}
