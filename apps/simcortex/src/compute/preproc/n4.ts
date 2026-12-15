/**
 * N4 bias-field correction as run by the reference
 * (`ants.n4_bias_field_correction(img, mask, shrink_factor=4, spline_param=200)`,
 * i.e. ANTs' N4BiasFieldCorrection CLI with -s 4 -b [200] -c [50x50x50x50,1e-7]
 * -r 0 around ITK's N4BiasFieldCorrectionImageFilter, ITK 5.4):
 *   1. pad so the B-spline domain spans whole 200 mm spans;
 *   2. shrink ×4 (ITK ShrinkImageFilter subsampling);
 *   3. per fitting level: iterate {histogram sharpening of the log image,
 *      single-level B-spline approximation of the residual, add to the
 *      control lattice} until the field's coefficient of variation change
 *      < 1e-7 or 50 iterations; refine the lattice ×2 between levels;
 *   4. evaluate the log field on the padded full-resolution grid, divide the
 *      masked voxels, crop.
 * Volumes are C-ordered (i, j, k) with ITK axis d ↔ index d.
 */
import type { Dims3 } from "../geometry/volume";

export interface N4Options {
  shrinkFactor: number;
  splineDistance: number;
  iterations: number[];
  convergenceThreshold: number;
  splineOrder: 3;
  histogramBins: number;
  fwhm: number;
  wienerNoise: number;
}

export const N4_REFERENCE: N4Options = {
  shrinkFactor: 4,
  splineDistance: 200,
  iterations: [50, 50, 50, 50],
  convergenceThreshold: 1e-7,
  splineOrder: 3,
  histogramBins: 200,
  fwhm: 0.15,
  wienerNoise: 0.01,
};

const f32 = Math.fround;

// ------------------------------------------------------------------ B-splines

function bspline3(u: number): number {
  const a = Math.abs(u);
  if (a < 1) return (4 - 6 * a * a + 3 * a * a * a) / 6;
  if (a < 2) return ((2 - a) * (2 - a) * (2 - a)) / 6;
  return 0;
}

interface Lattice {
  n: Dims3;
  data: Float64Array;
}

/** Parametric coordinate of grid index t (0..size-1) on a lattice with `spans` spans (ITK epsilon handling). */
function paramCoord(t: number, size: number, spans: number, spacing: number): number {
  const eps = (spans / ((size - 1) * spacing)) * spacing * 1e-3;
  let u = (spans * t) / (size - 1);
  if (Math.abs(u - spans) <= eps) u = spans - eps;
  if (u < 0 && Math.abs(u) <= eps) u = 0;
  return u;
}

/** Per-axis start control point and 4 cubic weights for a contiguous slice [startIdx, startIdx + count) of a grid of length `totalSize`. */
function axisWeightsRange(
  startIdx: number,
  count: number,
  totalSize: number,
  spans: number,
  spacing: number,
): { start: Int32Array; w: Float64Array } {
  const start = new Int32Array(count);
  const w = new Float64Array(count * 4);
  for (let i = 0; i < count; i++) {
    const u = paramCoord(startIdx + i, totalSize, spans, spacing);
    const s = Math.floor(u);
    start[i] = s;
    for (let q = 0; q < 4; q++) w[4 * i + q] = bspline3(u - (s + q) + 1);
  }
  return { start, w };
}

/** Per-axis start control point and 4 cubic weights for every grid index. */
function axisWeights(size: number, spans: number, spacing: number): { start: Int32Array; w: Float64Array } {
  return axisWeightsRange(0, size, size, spans, spacing);
}

/**
 * Separable evaluation of a cubic B-spline lattice over the sub-box
 * `[origin[d], origin[d] + count[d])` of `fullGrid` (same axis order 2 → 1 → 0
 * and float32 rounding as full-grid evaluation, using only O(n0·n1·count[2]) scratch).
 */
function forEachLatticeRow(
  lat: Lattice,
  fullGrid: Dims3,
  spacing: [number, number, number],
  origin: Dims3,
  count: Dims3,
  onRow: (i: number, j: number, row: Float32Array) => void,
): void {
  const [n0, n1, n2] = lat.n;
  const [G0, G1, G2] = fullGrid;
  const [C0, C1, C2] = count;
  const a0 = axisWeightsRange(origin[0], C0, G0, n0 - 3, spacing[0]);
  const a1 = axisWeightsRange(origin[1], C1, G1, n1 - 3, spacing[1]);
  const a2 = axisWeightsRange(origin[2], C2, G2, n2 - 3, spacing[2]);
  // contract axis 2: [n0][n1][C2]
  const t2 = new Float64Array(n0 * n1 * C2);
  const ld = lat.data;
  for (let c0 = 0; c0 < n0; c0++) {
    for (let c1 = 0; c1 < n1; c1++) {
      const base = (c0 * n1 + c1) * n2;
      const dst = (c0 * n1 + c1) * C2;
      for (let k = 0; k < C2; k++) {
        const s = base + a2.start[k];
        const w = 4 * k;
        t2[dst + k] = 0 + ld[s] * a2.w[w] + ld[s + 1] * a2.w[w + 1] + ld[s + 2] * a2.w[w + 2] + ld[s + 3] * a2.w[w + 3];
      }
    }
  }
  // contract axis 1 for one j slice at a time: [n0][C2], then axis 0 per i into float32 row[C2]
  const t1j = new Float64Array(n0 * C2);
  const row = new Float32Array(C2);
  for (let j = 0; j < C1; j++) {
    const s1 = a1.start[j];
    const w1 = 4 * j;
    const w10 = a1.w[w1], w11 = a1.w[w1 + 1], w12 = a1.w[w1 + 2], w13 = a1.w[w1 + 3];
    for (let c0 = 0; c0 < n0; c0++) {
      const r0 = (c0 * n1 + s1) * C2;
      const r1 = r0 + C2;
      const r2 = r1 + C2;
      const r3 = r2 + C2;
      const dst = c0 * C2;
      for (let k = 0; k < C2; k++) {
        t1j[dst + k] = 0 + t2[r0 + k] * w10 + t2[r1 + k] * w11 + t2[r2 + k] * w12 + t2[r3 + k] * w13;
      }
    }
    for (let i = 0; i < C0; i++) {
      const s0 = a0.start[i];
      const w0 = 4 * i;
      const w00 = a0.w[w0], w01 = a0.w[w0 + 1], w02 = a0.w[w0 + 2], w03 = a0.w[w0 + 3];
      const r0 = s0 * C2;
      const r1 = r0 + C2;
      const r2 = r1 + C2;
      const r3 = r2 + C2;
      for (let k = 0; k < C2; k++) {
        row[k] = 0 + t1j[r0 + k] * w00 + t1j[r1 + k] * w01 + t1j[r2 + k] * w02 + t1j[r3 + k] * w03;
      }
      onRow(i, j, row);
    }
  }
}

/** Evaluate a scalar cubic B-spline lattice over a full grid into `out` (separable). */
function evaluateLatticeInto(lat: Lattice, grid: Dims3, spacing: [number, number, number], out: Float32Array): Float32Array {
  const [, G1, G2] = grid;
  forEachLatticeRow(lat, grid, spacing, [0, 0, 0], grid, (i, j, row) => {
    out.set(row, (i * G1 + j) * G2);
  });
  return out;
}

/** Evaluate a scalar cubic B-spline lattice over a full grid (separable). */
export function evaluateLattice(lat: Lattice, grid: Dims3, spacing: [number, number, number]): Float32Array {
  return evaluateLatticeInto(lat, grid, spacing, new Float32Array(grid[0] * grid[1] * grid[2]));
}

/** Single-level B-spline approximation (Lee et al.; ITK BSplineScatteredDataPointSetToImageFilter). */
function fitLattice(values: Float32Array, mask: Uint8Array, grid: Dims3, n: Dims3, spacing: [number, number, number]): Lattice {
  const [G0, G1, G2] = grid;
  const a0 = axisWeights(G0, n[0] - 3, spacing[0]);
  const a1 = axisWeights(G1, n[1] - 3, spacing[1]);
  const a2 = axisWeights(G2, n[2] - 3, spacing[2]);
  const size = n[0] * n[1] * n[2];
  const omega = new Float64Array(size);
  const delta = new Float64Array(size);
  const B = new Float64Array(64);
  // ITK raster order (axis 0 fastest) for the point list
  for (let g2 = 0; g2 < G2; g2++)
    for (let g1 = 0; g1 < G1; g1++)
      for (let g0 = 0; g0 < G0; g0++) {
        const p = (g0 * G1 + g1) * G2 + g2;
        if (!mask[p]) continue;
        let w2 = 0;
        let m = 0;
        for (let q0 = 0; q0 < 4; q0++)
          for (let q1 = 0; q1 < 4; q1++)
            for (let q2 = 0; q2 < 4; q2++) {
              const b = a0.w[4 * g0 + q0] * a1.w[4 * g1 + q1] * a2.w[4 * g2 + q2];
              B[m++] = b;
              w2 += b * b;
            }
        const z = values[p];
        m = 0;
        for (let q0 = 0; q0 < 4; q0++)
          for (let q1 = 0; q1 < 4; q1++)
            for (let q2 = 0; q2 < 4; q2++) {
              const t = B[m++];
              const c = ((a0.start[g0] + q0) * n[1] + a1.start[g1] + q1) * n[2] + a2.start[g2] + q2;
              omega[c] += t * t;
              delta[c] += (z * t * t * t) / w2;
            }
      }
  const data = new Float64Array(size);
  for (let c = 0; c < size; c++) {
    if (omega[c] !== 0) {
      const v = delta[c] / omega[c];
      data[c] = Number.isFinite(v) ? v : 0;
    }
  }
  return { n, data };
}

/**
 * Cubic lattice refinement ×2 in every axis (ITK RefineControlPointLattice).
 * Control point c is centred at parametric position c − 1, so refined point
 * 2i averages ψ_i, ψ_{i+1} and 2i + 1 is (ψ_i + 6ψ_{i+1} + ψ_{i+2}) / 8.
 */
function refineLattice(lat: Lattice): Lattice {
  const C = [
    [1 / 2, 1 / 2, 0, 0],
    [1 / 8, 6 / 8, 1 / 8, 0],
  ];
  const n = lat.n.map((v) => 2 * v - 3) as Dims3;
  const out = new Float64Array(n[0] * n[1] * n[2]);
  for (let i0 = 0; i0 < n[0]; i0++)
    for (let i1 = 0; i1 < n[1]; i1++)
      for (let i2 = 0; i2 < n[2]; i2++) {
        const idx = [i0, i1, i2];
        const off = idx.map((v) => v & 1);
        const psi = idx.map((v) => v >> 1);
        let sum = 0;
        for (let j0 = 0; j0 < 4; j0++) {
          const p0 = psi[0] + j0;
          if (p0 >= lat.n[0]) continue;
          const c0 = C[off[0]][j0];
          if (!c0) continue;
          for (let j1 = 0; j1 < 4; j1++) {
            const p1 = psi[1] + j1;
            if (p1 >= lat.n[1]) continue;
            const c1 = C[off[1]][j1];
            if (!c1) continue;
            for (let j2 = 0; j2 < 4; j2++) {
              const p2 = psi[2] + j2;
              if (p2 >= lat.n[2]) continue;
              const c2 = C[off[2]][j2];
              if (!c2) continue;
              sum += c0 * c1 * c2 * lat.data[(p0 * lat.n[1] + p1) * lat.n[2] + p2];
            }
          }
        }
        out[(i0 * n[1] + i1) * n[2] + i2] = sum;
      }
  return { n, data: out };
}

// ------------------------------------------------------------------ FFT (vnl conventions)

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k], ai = im[i + k];
        const br = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const bi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ar + br;
        im[i + k] = ai + bi;
        re[i + k + len / 2] = ar - br;
        im[i + k + len / 2] = ai - bi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** ITK N4 SharpenImage: deconvolve the log-intensity histogram and map voxels to the expected values. */
function sharpen(unsharpened: Float32Array, mask: Uint8Array, o: N4Options, out: Float32Array): void {
  let binMax = -Number.MAX_VALUE;
  let binMin = Number.MAX_VALUE;
  for (let p = 0; p < unsharpened.length; p++) {
    if (!mask[p]) continue;
    const v = unsharpened[p];
    if (v > binMax) binMax = v;
    else if (v < binMin) binMin = v; // ITK's else-if (kept)
  }
  binMax = f32(binMax);
  binMin = f32(binMin);
  const bins = o.histogramBins;
  const slope = f32((binMax - binMin) / (bins - 1));
  const H = new Float32Array(bins);
  for (let p = 0; p < unsharpened.length; p++) {
    if (!mask[p]) continue;
    const cidx = f32((unsharpened[p] - binMin) / slope);
    const idx = Math.floor(cidx);
    const offset = f32(cidx - idx);
    if (offset === 0) H[idx] += 1;
    else if (idx < bins - 1) {
      H[idx] = f32(H[idx] + f32(1 - offset));
      H[idx + 1] = f32(H[idx + 1] + offset);
    }
  }
  const exponent = Math.ceil(Math.log(bins) / Math.log(2)) + 1;
  const N = Math.trunc(Math.pow(2, exponent) + 0.5);
  const hoff = Math.trunc(0.5 * (N - bins));
  const Vr = new Float64Array(N), Vi = new Float64Array(N);
  for (let k = 0; k < bins; k++) Vr[k + hoff] = H[k];
  fft(Vr, Vi, false);
  const scaledFWHM = f32(o.fwhm / slope);
  const expFactor = f32((4 * Math.log(2)) / (scaledFWHM * scaledFWHM));
  const scaleFactor = f32((2 * Math.sqrt(Math.log(2) / Math.PI)) / scaledFWHM);
  const Fr = new Float64Array(N), Fi = new Float64Array(N);
  Fr[0] = scaleFactor;
  const half = Math.trunc(0.5 * N);
  for (let k = 1; k <= half; k++) Fr[k] = Fr[N - k] = scaleFactor * Math.exp(-(k * k) * expFactor);
  if (N % 2 === 0) Fr[half] = scaleFactor * Math.exp(0.25 * -(N * N) * expFactor);
  fft(Fr, Fi, false);
  const wiener = f32(o.wienerNoise);
  // Gf = conj(Ff) / (conj(Ff)·Ff + noise); Uf = Vf · Re(Gf)
  const Ur = new Float64Array(N), Ui = new Float64Array(N);
  for (let k = 0; k < N; k++) {
    const cr = Fr[k], ci = -Fi[k];
    const dr = cr * Fr[k] - ci * Fi[k] + wiener, di = cr * Fi[k] + ci * Fr[k];
    const den = dr * dr + di * di;
    const g = (cr * dr + ci * di) / den; // real part of c / d
    Ur[k] = Vr[k] * g;
    Ui[k] = Vi[k] * g;
  }
  fft(Ur, Ui, true);
  for (let k = 0; k < N; k++) {
    Ur[k] = Math.max(Ur[k], 0);
    Ui[k] = 0;
  }
  const nr = new Float64Array(N), ni = new Float64Array(N);
  for (let k = 0; k < N; k++) nr[k] = (binMin + (k - hoff) * slope) * Ur[k];
  fft(nr, ni, false);
  for (let k = 0; k < N; k++) {
    const r = nr[k] * Fr[k] - ni[k] * Fi[k];
    ni[k] = nr[k] * Fi[k] + ni[k] * Fr[k];
    nr[k] = r;
  }
  fft(nr, ni, true);
  const dr = Ur.slice(), di = new Float64Array(N);
  fft(dr, di, false);
  for (let k = 0; k < N; k++) {
    const r = dr[k] * Fr[k] - di[k] * Fi[k];
    di[k] = dr[k] * Fi[k] + di[k] * Fr[k];
    dr[k] = r;
  }
  fft(dr, di, true);
  const E = new Float32Array(bins);
  for (let k = 0; k < bins; k++) E[k] = dr[k + hoff] !== 0 ? nr[k + hoff] / dr[k + hoff] : 0;
  out.fill(0);
  for (let p = 0; p < unsharpened.length; p++) {
    if (!mask[p]) continue;
    const cidx = f32((unsharpened[p] - binMin) / slope);
    const idx = Math.floor(cidx);
    out[p] = idx < bins - 1 ? f32(E[idx] + f32(E[idx + 1] - E[idx]) * f32(cidx - idx)) : E[bins - 1];
  }
}

function convergence(oldF: Float32Array, newF: Float32Array, mask: Uint8Array): number {
  let mu = 0, sigma = 0, N = 0;
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    const px = f32(Math.exp(f32(oldF[p] - newF[p])));
    N += 1;
    if (N > 1) sigma = f32(sigma + f32(f32((px - mu) * (px - mu)) * f32((N - 1) / N)));
    mu = f32(f32(mu * f32(1 - 1 / N)) + f32(px / N));
  }
  return f32(Math.sqrt(sigma / (N - 1)) / mu);
}

// ------------------------------------------------------------------ driver

export interface N4Result {
  corrected: Float32Array;
  /** exp(log bias field) at the input resolution (empty when `computeBias` is false). */
  bias: Float32Array;
  iterations: number[];
}

export type N4Progress = (level: number, iteration: number, convergence: number) => void;

export interface N4ExecutionOptions {
  /** Overwrite `img` with the bias-corrected intensities instead of allocating a second full volume. */
  inPlace?: boolean;
  /** Compute and return the full-resolution `bias` volume (default true). */
  computeBias?: boolean;
}

export interface N4Plan {
  lower: Dims3;
  upper: Dims3;
  ncp: Dims3;
  padded: Dims3;
  shrunk: Dims3;
  finalNcp: Dims3;
  shrunkSpacing: [number, number, number];
}

const MAX_N4_SHRUNK_VOXELS = 16 * 1024 * 1024;
const MAX_N4_LATTICE_POINTS = 4_000_000;
const MAX_N4_SCRATCH_DOUBLES = 16 * 1024 * 1024;

/**
 * Compute and validate the virtual N4 padded grid, shrunk fitting grid and
 * B-spline control lattice without allocating any voxel buffers.
 */
export function n4Plan(dims: Dims3, spacing: [number, number, number], o: N4Options = N4_REFERENCE): N4Plan {
  if (!Number.isInteger(o.shrinkFactor) || o.shrinkFactor < 1) {
    throw new Error(`Invalid shrink factor for N4 bias-field correction: ${o.shrinkFactor}`);
  }
  if (!Number.isFinite(o.splineDistance) || !(o.splineDistance > 0)) {
    throw new Error(`Invalid spline distance for N4 bias-field correction: ${o.splineDistance}`);
  }
  if (!o.iterations.length || !o.iterations.every((n) => Number.isInteger(n) && n >= 0) || o.iterations[0] < 1) {
    throw new Error(`Invalid iteration schedule for N4 bias-field correction: ${o.iterations.join(",")}`);
  }
  const lower: number[] = [];
  const upper: number[] = [];
  const ncp: number[] = [];
  for (let d = 0; d < 3; d++) {
    if (!Number.isInteger(dims[d]) || dims[d] < 2) {
      throw new Error(`Invalid volume dimensions for N4 bias-field correction: ${dims.join("×")}`);
    }
    if (!Number.isFinite(spacing[d]) || !(spacing[d] > 0) || !(f32(spacing[d]) > 0)) {
      throw new Error(`Invalid voxel spacing for N4 bias-field correction: ${spacing.join(", ")}`);
    }
    const domain = f32(f32(dims[d] - 1) * f32(spacing[d]));
    const spans = Math.ceil(f32(domain / f32(o.splineDistance)));
    const extra = Math.trunc(f32(f32(f32(f32(spans * f32(o.splineDistance)) - domain) / f32(spacing[d])) + 0.5));
    if (!Number.isSafeInteger(spans) || spans < 1 || !Number.isSafeInteger(extra) || extra < 0) {
      throw new Error(`N4 padded grid exceeds the maximum supported size; check voxel spacing units`);
    }
    lower.push(Math.trunc(0.5 * extra));
    upper.push(extra - lower[d]);
    ncp.push(spans + o.splineOrder);
  }
  const padded = dims.map((n, d) => n + lower[d] + upper[d]) as Dims3;
  if (padded.some((n) => !Number.isSafeInteger(n) || n < 2)) {
    throw new Error(`N4 padded grid (${padded.join("×")}) exceeds the maximum supported size; check voxel spacing units`);
  }
  const f = o.shrinkFactor;
  const shrunk = padded.map((n) => Math.max(1, Math.floor(n / f))) as Dims3;
  if (shrunk.some((n) => n < 2)) {
    throw new Error(`N4 shrunk grid (${shrunk.join("×")}) is too small to fit a B-spline field; check volume dimensions or shrink factor`);
  }
  const shrunkVoxels = shrunk[0] * shrunk[1] * shrunk[2];
  if (!Number.isSafeInteger(shrunkVoxels) || shrunkVoxels <= 0 || shrunkVoxels > MAX_N4_SHRUNK_VOXELS) {
    throw new Error(`N4 shrunk grid (${shrunk.join("×")}) from padded grid (${padded.join("×")}) exceeds the maximum supported size; check voxel spacing units`);
  }
  const refineScale = 2 ** Math.max(0, o.iterations.length - 1);
  const finalNcp = ncp.map((n) => (n - o.splineOrder) * refineScale + o.splineOrder) as Dims3;
  const finalLatticePoints = finalNcp[0] * finalNcp[1] * finalNcp[2];
  const scratchDoubles = finalNcp[0] * finalNcp[1] * Math.max(dims[2], shrunk[2]);
  if (
    !Number.isSafeInteger(finalLatticePoints)
    || finalLatticePoints <= 0
    || finalLatticePoints > MAX_N4_LATTICE_POINTS
    || !Number.isSafeInteger(scratchDoubles)
    || scratchDoubles <= 0
    || scratchDoubles > MAX_N4_SCRATCH_DOUBLES
  ) {
    throw new Error(`N4 B-spline lattice (${finalNcp.join("×")}) exceeds the maximum supported size; check voxel spacing units`);
  }
  const shrunkSpacing = spacing.map((s) => s * f) as [number, number, number];
  return {
    lower: lower as Dims3,
    upper: upper as Dims3,
    ncp: ncp as Dims3,
    padded,
    shrunk,
    finalNcp,
    shrunkSpacing,
  };
}

export function n4BiasFieldCorrection(
  img: Float32Array,
  dims: Dims3,
  spacing: [number, number, number],
  mask: Uint8Array,
  o: N4Options = N4_REFERENCE,
  progress?: N4Progress,
  exec?: N4ExecutionOptions,
): N4Result {
  // 1. plan virtual padding to whole spans (ANTs CLI, float arithmetic as written)
  const { lower, ncp, padded: P, shrunk: S, shrunkSpacing: sSpacing } = n4Plan(dims, spacing, o);

  // 2. shrink directly from unpadded `img`/`mask` (ITK ShrinkImageFilter over the virtually zero-padded grid)
  const f = o.shrinkFactor;
  const outStarts = P.map((_, d) => Math.ceil(-lower[d] / f));
  const offs = P.map((n, d) => {
    const inStart = -lower[d];
    const outStart = outStarts[d];
    const pos = inStart + (n - 1) / 2 - ((S[d] - 1) / 2) * f; // continuous input index of the first output voxel
    const idx0 = Math.floor(pos + 0.5);
    return Math.max(0, idx0 - outStart * f) - inStart; // offset in padded-array index units
  });
  const sImg = new Float32Array(S[0] * S[1] * S[2]);
  const sMask = new Uint8Array(sImg.length);
  const [D0, D1, D2] = dims;
  for (let a = 0; a < S[0]; a++) {
    const ii = (a + outStarts[0]) * f + offs[0] - lower[0];
    if (ii < 0 || ii >= D0) continue;
    for (let b = 0; b < S[1]; b++) {
      const jj = (b + outStarts[1]) * f + offs[1] - lower[1];
      if (jj < 0 || jj >= D1) continue;
      const srcRow = (ii * D1 + jj) * D2;
      const dstRow = (a * S[1] + b) * S[2];
      for (let c = 0; c < S[2]; c++) {
        const kk = (c + outStarts[2]) * f + offs[2] - lower[2];
        if (kk < 0 || kk >= D2) continue;
        sImg[dstRow + c] = img[srcRow + kk];
        sMask[dstRow + c] = mask[srcRow + kk];
      }
    }
  }

  // 3. N4 on the shrunk image (reuse buffers across iterations)
  const logInput = sImg;
  for (let p = 0; p < logInput.length; p++) if (sMask[p] && logInput[p] > 0) logInput[p] = Math.log(logInput[p]);
  const logUncorrected = logInput.slice();
  let logBias = new Float32Array(logInput.length);
  let nextBias = new Float32Array(logInput.length);
  const logSharpened = new Float32Array(logInput.length);
  const residual = new Float32Array(logInput.length);
  let lattice: Lattice | null = null;
  const its: number[] = [];
  const levels = o.iterations.length;
  for (let level = 0; level < levels; level++) {
    let it = 0;
    let conv = Number.MAX_VALUE;
    while (it++ < o.iterations[level] && conv > o.convergenceThreshold) {
      sharpen(logUncorrected, sMask, o, logSharpened);
      for (let p = 0; p < residual.length; p++) residual[p] = logUncorrected[p] - logSharpened[p];
      const n: Dims3 = lattice ? lattice.n : ncp;
      const phi = fitLattice(residual, sMask, S, n, sSpacing);
      if (lattice) for (let c = 0; c < phi.data.length; c++) lattice.data[c] = f32(lattice.data[c] + phi.data[c]);
      else lattice = { n, data: phi.data.map(f32) };
      evaluateLatticeInto(lattice, S, sSpacing, nextBias);
      conv = convergence(logBias, nextBias, sMask);
      const prevBias = logBias;
      logBias = nextBias;
      nextBias = prevBias;
      for (let p = 0; p < logInput.length; p++) logUncorrected[p] = logInput[p] - logBias[p];
      progress?.(level, it, conv);
    }
    its.push(it - 1);
    if (level !== levels - 1) lattice = refineLattice(lattice!);
  }

  // 4. evaluate the full-resolution field only on the unpadded crop, divide inside the mask
  const inPlace = !!exec?.inPlace;
  const computeBias = exec?.computeBias ?? true;
  const corrected = inPlace ? img : new Float32Array(img.length);
  const bias = computeBias ? new Float32Array(img.length) : new Float32Array(0);
  forEachLatticeRow(lattice!, P, spacing, lower, dims, (i, j, row) => {
    const base = (i * D1 + j) * D2;
    if (computeBias) {
      for (let k = 0; k < D2; k++) {
        const p = base + k;
        const b = f32(Math.exp(row[k]));
        bias[p] = b;
        corrected[p] = mask[p] ? f32(img[p] / b) : img[p];
      }
    } else if (inPlace) {
      for (let k = 0; k < D2; k++) {
        const p = base + k;
        if (mask[p]) {
          const b = f32(Math.exp(row[k]));
          corrected[p] = f32(img[p] / b);
        }
      }
    } else {
      for (let k = 0; k < D2; k++) {
        const p = base + k;
        if (mask[p]) {
          const b = f32(Math.exp(row[k]));
          corrected[p] = f32(img[p] / b);
        } else {
          corrected[p] = img[p];
        }
      }
    }
  });
  return { corrected, bias, iterations: its };
}
