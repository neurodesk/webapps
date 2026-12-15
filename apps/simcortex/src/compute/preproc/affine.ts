/**
 * Affine registration as run by the reference
 * (`ants.registration(fixed, moving, "Affine")`):
 *
 *   antsRegistration -r [fixed,moving,1]
 *     --metric mattes[fixed,moving,1,32,regular,0.2] --transform Affine[0.25]
 *     --convergence 2100x1200x1200x10 (threshold 1e-6, window 10)
 *     --shrink-factors 6x4x2x1 --smoothing-sigmas 3x2x1x0 (voxels) -z 1 --float 1
 *
 * i.e. ITK ImageRegistrationMethodv4 with a moments-centred initial
 * translation, Mattes mutual information (32 bins, B-spline Parzen windows,
 * regular sampling of 1 in 5 virtual voxels with Gaussian jitter of σ =
 * spacing/3), ConjugateGradientLineSearchOptimizerv4 (golden-section search
 * on [0, 2]·rate, ε 0.2), physical-shift parameter scales and a 0.25 mm
 * maximum step, window convergence monitoring, per-level recursive Gaussian
 * smoothing and a shrunk virtual domain.
 *
 * Deliberate differences, recorded in the validation docs:
 *   - ANTs rescales both images to [0, 1] first; Mattes MI (bins from the
 *     sample min/max, derivative scaled by the bin size) is invariant to that
 *     linear map, so it is omitted;
 *   - the reference is unseeded; this port uses a fixed seed (reproducible),
 *     so results are compared within the reference's own run-to-run spread.
 */
import {
  centralDifference,
  centreOfGravity,
  indexToPoint,
  insideBuffer,
  linearAt,
  nearestIndex,
  pointToIndex,
  shrinkGeometry,
  smoothRecursiveGaussian,
  type ItkImage,
  type Vec3,
} from "./itkImage";
import type { ItkGeometry } from "../io/volume";

/** ITK MatrixOffsetTransformBase parameters: y = A(x − c) + c + t (fixed → moving points, LPS). */
export interface AffineTransform {
  matrix: Float64Array; // row-major 3×3
  translation: Vec3;
  center: Vec3;
}

export interface AffineOptions {
  shrinkFactors: number[];
  smoothingSigmas: number[];
  iterations: number[];
  convergenceThreshold: number;
  convergenceWindow: number;
  bins: number;
  samplingRate: number;
  learningRate: number;
  seed: number;
}

export const ANTS_AFFINE: AffineOptions = {
  shrinkFactors: [6, 4, 2, 1],
  smoothingSigmas: [3, 2, 1, 0],
  iterations: [2100, 1200, 1200, 10],
  convergenceThreshold: 1e-6,
  convergenceWindow: 10,
  bins: 32,
  samplingRate: 0.2,
  learningRate: 0.25,
  seed: 1,
};

export function applyAffine(T: AffineTransform, x: number, y: number, z: number, out: Vec3 = [0, 0, 0]): Vec3 {
  const A = T.matrix, c = T.center, t = T.translation;
  const a = x - c[0], b = y - c[1], d = z - c[2];
  out[0] = A[0] * a + A[1] * b + A[2] * d + c[0] + t[0];
  out[1] = A[3] * a + A[4] * b + A[5] * d + c[1] + t[1];
  out[2] = A[6] * a + A[7] * b + A[8] * d + c[2] + t[2];
  return out;
}

/** As a 4×4 row-major matrix (LPS, fixed → moving points). */
export function affineToMatrix(T: AffineTransform): Float64Array {
  const A = T.matrix, c = T.center, t = T.translation;
  const m = new Float64Array(16);
  for (let r = 0; r < 3; r++) {
    for (let k = 0; k < 3; k++) m[4 * r + k] = A[3 * r + k];
    m[4 * r + 3] = t[r] + c[r] - (A[3 * r] * c[0] + A[3 * r + 1] * c[1] + A[3 * r + 2] * c[2]);
  }
  m[15] = 1;
  return m;
}

// ---------------------------------------------------------------- random numbers

/** Mersenne-Twister-free deterministic normal variates (xorshift128+ and Box–Muller). */
export class Normal {
  private s0: bigint;
  private s1: bigint;
  private spare: number | null = null;
  constructor(seed: number) {
    this.s0 = BigInt(seed) ^ 0x9e3779b97f4a7c15n;
    this.s1 = (BigInt(seed) * 0xbf58476d1ce4e5b9n) ^ 0x94d049bb133111ebn;
    for (let i = 0; i < 16; i++) this.uniform();
  }
  private uniform(): number {
    let x = this.s0;
    const y = this.s1;
    this.s0 = y;
    x ^= (x << 23n) & 0xffffffffffffffffn;
    this.s1 = x ^ y ^ (x >> 17n) ^ (y >> 26n);
    const r = (this.s1 + y) & 0xffffffffffffffffn;
    return (Number(r >> 11n) + 0.5) / 9007199254740992;
  }
  next(): number {
    if (this.spare !== null) {
      const s = this.spare;
      this.spare = null;
      return s;
    }
    const u = this.uniform(), v = this.uniform();
    const r = Math.sqrt(-2 * Math.log(u));
    this.spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }
}

// ---------------------------------------------------------------- Mattes mutual information

function bspline3(u: number): number {
  const a = Math.abs(u);
  if (a < 1) return (4 - 6 * a * a + 3 * a * a * a) / 6;
  if (a < 2) return ((2 - a) * (2 - a) * (2 - a)) / 6;
  return 0;
}
function bspline3Deriv(u: number): number {
  const a = Math.abs(u);
  const s = u < 0 ? -1 : 1;
  if (a < 1) return s * (-2 * a + 1.5 * a * a);
  if (a < 2) return s * (-0.5 * (2 - a) * (2 - a));
  return 0;
}

interface Samples {
  pts: Float64Array; // N×3 virtual (= fixed) physical points
  fixedValues: Float64Array; // fixed image value at each point (NaN if outside)
  n: number;
}

export class Mattes {
  readonly bins: number;
  private fixedMin = Infinity;
  private fixedMax = -Infinity;
  private movingMin = Infinity;
  private movingMax = -Infinity;
  private fixedBin = 0;
  private movingBin = 0;
  private fixedNormMin = 0;
  private movingNormMin = 0;
  private fixedIndex: Int32Array;

  constructor(
    private readonly fixed: ItkImage,
    private readonly moving: ItkImage,
    private readonly samples: Samples,
    bins: number,
  ) {
    this.bins = bins;
    // fixed range at the samples (nearest voxel), moving range over the whole moving image
    const c: Vec3 = [0, 0, 0];
    for (let s = 0; s < samples.n; s++) {
      pointToIndex(fixed, samples.pts[3 * s], samples.pts[3 * s + 1], samples.pts[3 * s + 2], c);
      const idx = nearestIndex(fixed, c);
      if (!idx) continue;
      const v = fixed.data[(idx[0] * fixed.size[1] + idx[1]) * fixed.size[2] + idx[2]];
      if (v < this.fixedMin) this.fixedMin = v;
      if (v > this.fixedMax) this.fixedMax = v;
    }
    for (const v of moving.data) {
      if (v < this.movingMin) this.movingMin = v;
      if (v > this.movingMax) this.movingMax = v;
    }
    const pad = 2;
    this.fixedBin = (this.fixedMax - this.fixedMin) / (bins - 2 * pad);
    this.fixedNormMin = this.fixedMin / this.fixedBin - pad;
    this.movingBin = (this.movingMax - this.movingMin) / (bins - 2 * pad);
    this.movingNormMin = this.movingMin / this.movingBin - pad;
    this.fixedIndex = new Int32Array(samples.n);
    for (let s = 0; s < samples.n; s++) {
      const v = samples.fixedValues[s];
      if (Number.isNaN(v)) {
        this.fixedIndex[s] = -1;
        continue;
      }
      let p = Math.trunc(v / this.fixedBin - this.fixedNormMin);
      if (p < 2) p = 2;
      else if (p > bins - 3) p = bins - 3;
      this.fixedIndex[s] = p;
    }
  }

  /** Metric value (−MI) and, when `deriv` is given, the ITK derivative (ascent of MI) for the 12 affine parameters. */
  evaluate(T: AffineTransform, deriv: Float64Array | null): number {
    const B = this.bins;
    const joint = new Float64Array(B * B);
    const fixedMarginal = new Float64Array(B);
    const jointDeriv = deriv ? new Float64Array(B * B * 12) : null;
    const m: Vec3 = [0, 0, 0], c: Vec3 = [0, 0, 0], g: Vec3 = [0, 0, 0];
    let valid = 0;
    for (let s = 0; s < this.samples.n; s++) {
      const fi = this.fixedIndex[s];
      if (fi < 0) continue;
      const x = this.samples.pts[3 * s], y = this.samples.pts[3 * s + 1], z = this.samples.pts[3 * s + 2];
      applyAffine(T, x, y, z, m);
      pointToIndex(this.moving, m[0], m[1], m[2], c);
      if (!insideBuffer(this.moving, c)) continue;
      const mv = linearAt(this.moving, c);
      if (mv < this.movingMin || mv > this.movingMax) continue;
      const term = mv / this.movingBin - this.movingNormMin;
      let mi = Math.trunc(term);
      if (mi < 2) mi = 2;
      else if (mi > B - 3) mi = B - 3;
      fixedMarginal[fi] += 1;
      let arg = mi - 1 - term;
      if (jointDeriv) centralDifference(this.moving, m, g);
      // J^T ∇M for y = A(x − c) + c + t: ∂y_r/∂A_rj = (x_j − c_j), ∂y_r/∂t_r = 1
      const dx = x - T.center[0], dy = y - T.center[1], dz = z - T.center[2];
      for (let bin = mi - 1; bin <= mi + 2; bin++, arg += 1) {
        joint[fi * B + bin] += bspline3(arg);
        if (jointDeriv) {
          const db = bspline3Deriv(arg);
          const o = (fi * B + bin) * 12;
          for (let r = 0; r < 3; r++) {
            const gr = g[r] * db;
            jointDeriv[o + 3 * r] += gr * dx;
            jointDeriv[o + 3 * r + 1] += gr * dy;
            jointDeriv[o + 3 * r + 2] += gr * dz;
            jointDeriv[o + 9 + r] += gr;
          }
        }
      }
      valid++;
    }
    if (valid === 0) throw new Error("registration failed: the images do not overlap");
    let sum = 0;
    for (let i = 0; i < joint.length; i++) sum += joint[i];
    if (!(sum > 0)) throw new Error("registration failed: empty joint histogram");
    for (let i = 0; i < joint.length; i++) joint[i] /= sum;
    for (let i = 0; i < B; i++) fixedMarginal[i] /= sum;
    const movingMarginal = new Float64Array(B);
    for (let f = 0; f < B; f++) for (let mm = 0; mm < B; mm++) movingMarginal[mm] += joint[f * B + mm];
    const tiny = 2.220446049250313e-16;
    const nFactor = -1 / (this.movingBin * valid);
    let value = 0;
    if (deriv) deriv.fill(0);
    for (let f = 0; f < B; f++) {
      const fm = fixedMarginal[f];
      if (!(fm > tiny)) continue;
      const lf = Math.log(fm);
      for (let mm = 0; mm < B; mm++) {
        const pj = joint[f * B + mm], pm = movingMarginal[mm];
        if (pm > tiny && pj > tiny) {
          const ratio = Math.log(pj / pm);
          value += pj * (ratio - lf);
          if (deriv && jointDeriv) {
            const o = (f * B + mm) * 12;
            for (let p = 0; p < 12; p++) deriv[p] += jointDeriv[o + p] * nFactor * ratio;
          }
        }
      }
    }
    return -value;
  }
}

// ---------------------------------------------------------------- scales and steps

function corners(g: ItkGeometry): Float64Array {
  const out = new Float64Array(24);
  let n = 0;
  for (const i of [0, g.size[0] - 1]) for (const j of [0, g.size[1] - 1]) for (const k of [0, g.size[2] - 1]) out.set(indexToPoint(g, i, j, k), 3 * n++);
  return out;
}

function withDelta(T: AffineTransform, delta: ArrayLike<number>, factor = 1): AffineTransform {
  const matrix = T.matrix.slice();
  for (let p = 0; p < 9; p++) matrix[p] += delta[p] * factor;
  return { matrix, center: T.center, translation: [T.translation[0] + delta[9] * factor, T.translation[1] + delta[10] * factor, T.translation[2] + delta[11] * factor] };
}

function maxShift(T: AffineTransform, delta: ArrayLike<number>, pts: Float64Array, init: Vec3): number {
  const U = withDelta(T, delta);
  const a: Vec3 = [0, 0, 0], b: Vec3 = [0, 0, 0];
  let m = 0;
  for (let s = 0; s < pts.length; s += 3) {
    applyAffine(T, pts[s], pts[s + 1], pts[s + 2], a);
    applyAffine(U, pts[s], pts[s + 1], pts[s + 2], b);
    // the composite adds the initial translation to both; distances are unchanged
    m = Math.max(m, Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
  }
  void init;
  return m;
}

function estimateScales(T: AffineTransform, pts: Float64Array, init: Vec3): Float64Array {
  const small = 0.01;
  const shifts = new Float64Array(12);
  let minNonZero = Number.MAX_VALUE;
  for (let p = 0; p < 12; p++) {
    const d = new Float64Array(12);
    d[p] = small;
    shifts[p] = maxShift(T, d, pts, init);
    if (shifts[p] > 2.220446049250313e-16 && shifts[p] < minNonZero) minNonZero = shifts[p];
  }
  const scales = new Float64Array(12);
  if (minNonZero === Number.MAX_VALUE) return scales.fill(1);
  for (let p = 0; p < 12; p++) scales[p] = (shifts[p] <= 2.220446049250313e-16 ? minNonZero * minNonZero : shifts[p] * shifts[p]) / (small * small);
  return scales;
}

function estimateStepScale(T: AffineTransform, step: Float64Array, pts: Float64Array, init: Vec3): number {
  let mx = 0;
  for (const v of step) mx = Math.max(mx, Math.abs(v));
  if (mx <= 2.220446049250313e-16) return 0;
  const factor = 0.01 / mx;
  const small = step.map((v) => v * factor);
  return maxShift(T, small, pts, init) / factor;
}

// ---------------------------------------------------------------- window convergence (ITK)

/** WindowConvergenceMonitoringFunction: −slope at 1 of a linear B-spline fit to the normalised window. */
class WindowConvergence {
  private values: number[] = [];
  private total = 0;
  constructor(private readonly window: number) {}
  add(v: number): void {
    this.values.push(v);
    if (this.values.length > this.window) this.values.shift();
    this.total += Math.abs(v);
  }
  value(): number {
    const W = this.window;
    if (this.values.length < W) return Number.MAX_VALUE;
    // single-level, order-1 BSplineScatteredDataPointSetToImageFilter with 2 control points on [0, 1]
    let o0 = 0, o1 = 0, d0 = 0, d1 = 0;
    for (let n = 0; n < W; n++) {
      let t = n / (W - 1);
      const eps = 1e-3 * 0.1; // r·spacing·ε with r = 1/(10·0.1) spans per unit, spacing 0.1
      if (Math.abs(t - 1) <= eps) t = 1 - eps;
      const z = this.values[n] / this.total;
      const b0 = 1 - t, b1 = t;
      const w2 = b0 * b0 + b1 * b1;
      o0 += b0 * b0;
      o1 += b1 * b1;
      d0 += (z * b0 * b0 * b0) / w2;
      d1 += (z * b1 * b1 * b1) / w2;
    }
    const c0 = o0 ? d0 / o0 : 0, c1 = o1 ? d1 / o1 : 0;
    return -(c1 - c0);
  }
}

// ---------------------------------------------------------------- driver

export interface AffineProgress {
  level: number;
  iteration: number;
  value: number;
}

export interface AffineResult {
  transform: AffineTransform;
  /** The initial (moments) translation already folded into `transform`. */
  initialTranslation: Vec3;
  levels: { iterations: number; value: number; samples: number }[];
}

export function sampleVirtual(fixed: ItkImage, virt: ItkGeometry, rate: number, rng: Normal): Samples {
  const every = Math.ceil(1 / rate);
  const [n0, n1, n2] = virt.size;
  const third = virt.spacing.map((s) => s / 3);
  const pts: number[] = [];
  let count = every;
  const p: Vec3 = [0, 0, 0];
  for (let k = 0; k < n2; k++)
    for (let j = 0; j < n1; j++)
      for (let i = 0; i < n0; i++) {
        if (count === every) {
          count = 0;
          indexToPoint(virt, i, j, k, p);
          for (let d = 0; d < 3; d++) p[d] += rng.next() * third[d];
          pts.push(p[0], p[1], p[2]);
        }
        count++;
      }
  const n = pts.length / 3;
  const P = Float64Array.from(pts);
  const fv = new Float64Array(n);
  const c: Vec3 = [0, 0, 0];
  for (let s = 0; s < n; s++) {
    pointToIndex(fixed, P[3 * s], P[3 * s + 1], P[3 * s + 2], c);
    fv[s] = insideBuffer(fixed, c) ? linearAt(fixed, c) : NaN;
  }
  return { pts: P, fixedValues: fv, n };
}

export function registerAffine(fixedIn: ItkImage, movingIn: ItkImage, o: AffineOptions = ANTS_AFFINE, progress?: (p: AffineProgress) => void): AffineResult {
  // -r [fixed, moving, 1]: centre = fixed centre of gravity, translation = moving − fixed centre of gravity
  const cf = centreOfGravity(fixedIn);
  const cm = centreOfGravity(movingIn);
  const init: Vec3 = [cm[0] - cf[0], cm[1] - cf[1], cm[2] - cf[2]];
  // The optimised affine keeps the initial transform's centre; the composite is Init ∘ Aff,
  // folded here as one transform whose translation includes the initial offset.
  let T: AffineTransform = { matrix: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), center: cf, translation: [...init] as Vec3 };
  const rng = new Normal(o.seed);
  const levels: AffineResult["levels"] = [];
  let lastSmoothLevel = -1;
  for (let l = 0; l < o.shrinkFactors.length; l++) if (o.smoothingSigmas[l] > 0) lastSmoothLevel = l;
  let fixedSmoothBuf = lastSmoothLevel >= 0 ? new Float32Array(fixedIn.data.length) : undefined;
  let movingSmoothBuf = lastSmoothLevel >= 0 ? new Float32Array(movingIn.data.length) : undefined;
  for (let level = 0; level < o.shrinkFactors.length; level++) {
    if (level > lastSmoothLevel) {
      fixedSmoothBuf = undefined;
      movingSmoothBuf = undefined;
    }
    const sigma = o.smoothingSigmas[level];
    const fixed = sigma > 0 ? smoothRecursiveGaussian(fixedIn, sigma, fixedSmoothBuf) : fixedIn;
    const moving = sigma > 0 ? smoothRecursiveGaussian(movingIn, sigma, movingSmoothBuf) : movingIn;
    const virt = shrinkGeometry(fixedIn, o.shrinkFactors[level]);
    const samples = sampleVirtual(fixed, virt, o.samplingRate, rng);
    const metric = new Mattes(fixed, moving, samples, o.bins);
    const pts = corners(virt);
    const scales = estimateScales(T, pts, init);
    const conv = new WindowConvergence(o.convergenceWindow);
    let learningRate = 1;
    let best: AffineTransform = T;
    let bestValue = Number.MAX_VALUE;
    const grad = new Float64Array(12);
    let conj = new Float64Array(12), last = new Float64Array(12);
    let it = 0;
    let value = 0;
    for (; it < o.iterations[level]; it++) {
      value = metric.evaluate(T, grad);
      conv.add(value);
      if (conv.value() <= o.convergenceThreshold) break;
      // AdvanceOneStep (conjugate gradient with golden-section line search)
      for (let p = 0; p < 12; p++) grad[p] /= scales[p];
      if (it === 0) {
        const stepScale = estimateStepScale(T, grad, pts, init);
        learningRate = stepScale <= 2.220446049250313e-16 ? 1 : o.learningRate / stepScale;
      }
      let gammaDen = 0, gammaNum = 0;
      for (let p = 0; p < 12; p++) {
        gammaDen += last[p] * last[p];
        gammaNum += (grad[p] - last[p]) * grad[p];
      }
      let gamma = gammaDen > 2.220446049250313e-16 ? gammaNum / gammaDen : 0;
      if (gamma < 0 || gamma > 5) gamma = 0;
      last = grad.slice();
      conj = conj.map((v, p) => grad[p] + v * gamma);
      const dir = conj;
      learningRate = goldenSection(metric, T, dir, 0, learningRate, 2 * learningRate, Number.MAX_VALUE, { n: 0 });
      T = withDelta(T, dir, learningRate);
      // ITK records the position after the step with the value measured before it
      if (value < bestValue) {
        bestValue = value;
        best = T;
      }
      progress?.({ level, iteration: it, value });
    }
    // StopOptimization (convergence or iteration limit): ReturnBestParametersAndValue
    if (bestValue < Number.MAX_VALUE) T = best;
    levels.push({ iterations: it, value: bestValue, samples: samples.n });
  }
  return { transform: T, initialTranslation: init, levels };
}

/** GradientDescentLineSearchOptimizerv4::GoldenSectionSearch (ε 0.2, ≤ 20 iterations). */
function goldenSection(metric: Mattes, T: AffineTransform, dir: Float64Array, a: number, b: number, c: number, fb: number, st: { n: number }): number {
  const resphi = 2 - 1.618034;
  const eps = 0.2;
  if (st.n > 20) return (c + a) / 2;
  st.n++;
  const x = c - b > b - a ? b + resphi * (c - b) : b - resphi * (b - a);
  if (Math.abs(c - a) < eps * (Math.abs(b) + Math.abs(x))) return (c + a) / 2;
  const fx = metric.evaluate(withDelta(T, dir, x), null);
  if (fb === Number.MAX_VALUE) fb = metric.evaluate(withDelta(T, dir, b), null);
  if (fx < fb) return c - b > b - a ? goldenSection(metric, T, dir, b, x, c, fx, st) : goldenSection(metric, T, dir, a, x, b, fx, st);
  return c - b > b - a ? goldenSection(metric, T, dir, a, b, x, fb, st) : goldenSection(metric, T, dir, x, b, c, fb, st);
}
