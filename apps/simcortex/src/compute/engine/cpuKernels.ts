/**
 * Pure CPU kernels on channels-last float arrays. They are written so that a
 * worker can run any output-plane range independently (used by the CPU pool).
 *
 * Index conventions follow PyTorch: IJK = (D, H, W); trilinear resampling as
 * `F.interpolate(mode="trilinear")`; `grid_sample(bilinear, border,
 * align_corners=True)` for the deformation fields.
 */

/** Source index and weight pairs for one axis of a trilinear resize (PyTorch rules). */
export interface AxisMap {
  i0: Int32Array;
  i1: Int32Array;
  l1: Float64Array;
}

export function axisMap(inN: number, outN: number, alignCorners: boolean): AxisMap {
  const i0 = new Int32Array(outN);
  const i1 = new Int32Array(outN);
  const l1 = new Float64Array(outN);
  // area_pixel_compute_scale / area_pixel_compute_source_index (non-cubic).
  // PyTorch computes these in float32; Math.fround reproduces that rounding.
  const f = Math.fround;
  const scale = alignCorners ? (outN > 1 ? f((inN - 1) / (outN - 1)) : 0) : f(inN / outN);
  for (let o = 0; o < outN; o++) {
    let src = alignCorners ? f(scale * o) : f(f(scale * f(o + 0.5)) - 0.5);
    if (!alignCorners && src < 0) src = 0;
    const a = Math.min(Math.floor(src), inN - 1);
    i0[o] = a;
    i1[o] = a < inN - 1 ? a + 1 : a;
    l1[o] = f(src - a);
  }
  return { i0, i1, l1 };
}

/**
 * Trilinear resize of planes of a channels-last region.
 * `src` holds planes [sz0, sz0 + srcPlanes) of an (inD, inH, inW, C) volume;
 * writes output planes [oz0, oz1) of the (outD, outH, outW, C) result into `dst`
 * (plane oz0 at offset 0).
 */
export function resizeRegion(
  src: Float32Array,
  sz0: number,
  inH: number,
  inW: number,
  C: number,
  mz: AxisMap,
  my: AxisMap,
  mx: AxisMap,
  oz0: number,
  oz1: number,
  dst: Float32Array,
): void {
  const outH = my.i0.length;
  const outW = mx.i0.length;
  const plane = inH * inW * C;
  let o = 0;
  for (let oz = oz0; oz < oz1; oz++) {
    const z0 = (mz.i0[oz] - sz0) * plane;
    const z1 = (mz.i1[oz] - sz0) * plane;
    const tz = mz.l1[oz];
    const sz = 1 - tz;
    for (let oy = 0; oy < outH; oy++) {
      const y0 = my.i0[oy] * inW * C;
      const y1 = my.i1[oy] * inW * C;
      const ty = my.l1[oy];
      const sy = 1 - ty;
      for (let ox = 0; ox < outW; ox++) {
        const x0 = mx.i0[ox] * C;
        const x1 = mx.i1[ox] * C;
        const tx = mx.l1[ox];
        const sx = 1 - tx;
        for (let c = 0; c < C; c++) {
          const v =
            sz * (sy * (sx * src[z0 + y0 + x0 + c] + tx * src[z0 + y0 + x1 + c]) + ty * (sx * src[z0 + y1 + x0 + c] + tx * src[z0 + y1 + x1 + c])) +
            tz * (sy * (sx * src[z1 + y0 + x0 + c] + tx * src[z1 + y0 + x1 + c]) + ty * (sx * src[z1 + y1 + x0 + c] + tx * src[z1 + y1 + x1 + c]));
          dst[o++] = v;
        }
      }
    }
  }
}

/** Planes of input a resize output range [oz0, oz1) depends on: [lo, hi). */
export function resizeInputRange(mz: AxisMap, oz0: number, oz1: number): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (let z = oz0; z < oz1; z++) {
    lo = Math.min(lo, mz.i0[z]);
    hi = Math.max(hi, mz.i1[z]);
  }
  return [lo, hi + 1];
}

/**
 * 3-D convolution (zero padding k//2) of a channels-last window.
 * The window holds input planes starting at `wz0 = oz0 * stride - pad`
 * (planes outside the volume are zeros), all H×W, `cin` channels.
 * `wt` is [tap][cin][cout]. Writes planes [oz0, oz1) (local offset 0) of the
 * raw output (no bias) into `out`.
 */
export function convWindow(
  win: Float32Array,
  H: number,
  W: number,
  cin: number,
  wt: Float32Array,
  cout: number,
  k: number,
  stride: number,
  oz0: number,
  oz1: number,
  OH: number,
  OW: number,
  out: Float32Array,
): void {
  const pad = k === 3 ? 1 : 0;
  const acc = new Float64Array(cout);
  const tapStride = cin * cout;
  let o = 0;
  for (let oz = oz0; oz < oz1; oz++) {
    const lz = (oz - oz0) * stride;
    for (let oy = 0; oy < OH; oy++) {
      for (let ox = 0; ox < OW; ox++) {
        acc.fill(0);
        for (let kz = 0; kz < k; kz++) {
          const iz = lz + kz;
          for (let ky = 0; ky < k; ky++) {
            const iy = oy * stride + ky - pad;
            if (iy < 0 || iy >= H) continue;
            for (let kx = 0; kx < k; kx++) {
              const ix = ox * stride + kx - pad;
              if (ix < 0 || ix >= W) continue;
              const base = ((iz * H + iy) * W + ix) * cin;
              let wr = ((kz * k + ky) * k + kx) * tapStride;
              for (let ci = 0; ci < cin; ci++, wr += cout) {
                const v = win[base + ci];
                if (v === 0) continue;
                for (let co = 0; co < cout; co++) acc[co] += v * wt[wr + co];
              }
            }
          }
        }
        for (let co = 0; co < cout; co++) out[o++] = acc[co];
      }
    }
  }
}

/** PyTorch conv weight [cout, cin, k, k, k] → [tap][cin][cout]. */
export function packConvWeight(w: Float32Array, cout: number, cin: number, k: number): Float32Array {
  const taps = k * k * k;
  if (w.length !== cout * cin * taps) throw new Error(`weight size ${w.length} != ${cout}×${cin}×${taps}`);
  const out = new Float32Array(w.length);
  for (let co = 0; co < cout; co++)
    for (let ci = 0; ci < cin; ci++)
      for (let t = 0; t < taps; t++) out[(t * cin + ci) * cout + co] = w[(co * cin + ci) * taps + t];
  return out;
}

/** 1-D normalised Gaussian taps of SimCortex's GaussianFilter (radius = max(1, ceil(truncate·σ))). */
export function gaussianTaps(sigma: number, truncate: number): Float64Array {
  const r = Math.max(1, Math.ceil(truncate * sigma));
  const t = new Float64Array(2 * r + 1);
  let s = 0;
  for (let i = -r; i <= r; i++) s += t[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < t.length; i++) t[i] /= s;
  return t;
}

/** Separable replicate-padded filtering along one axis of a channels-last volume. */
export function filterAxis(src: Float32Array, dst: Float32Array, D: number, H: number, W: number, C: number, axis: 0 | 1 | 2, taps: Float64Array): void {
  const r = (taps.length - 1) >> 1;
  const n = axis === 0 ? D : axis === 1 ? H : W;
  const stride = axis === 0 ? H * W * C : axis === 1 ? W * C : C;
  for (let z = 0; z < D; z++)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const p = axis === 0 ? z : axis === 1 ? y : x;
        const base = ((z * H + y) * W + x) * C - p * stride;
        for (let c = 0; c < C; c++) {
          let acc = 0;
          for (let i = -r; i <= r; i++) {
            const q = Math.min(n - 1, Math.max(0, p + i));
            acc += taps[i + r] * src[base + q * stride + c];
          }
          dst[base + p * stride + c] = acc;
        }
      }
}

/**
 * Trilinear sample of a 3-channel channels-last field at IJK (d, h, w),
 * clamped to the volume (grid_sample border, align_corners=True).
 */
export function sample3(f: Float32Array, D: number, H: number, W: number, d: number, h: number, w: number, out: Float64Array): void {
  d = Math.min(D - 1, Math.max(0, d));
  h = Math.min(H - 1, Math.max(0, h));
  w = Math.min(W - 1, Math.max(0, w));
  const z0 = Math.floor(d);
  const y0 = Math.floor(h);
  const x0 = Math.floor(w);
  const z1 = Math.min(z0 + 1, D - 1);
  const y1 = Math.min(y0 + 1, H - 1);
  const x1 = Math.min(x0 + 1, W - 1);
  const tz = d - z0;
  const ty = h - y0;
  const tx = w - x0;
  const i000 = ((z0 * H + y0) * W + x0) * 3;
  const i001 = ((z0 * H + y0) * W + x1) * 3;
  const i010 = ((z0 * H + y1) * W + x0) * 3;
  const i011 = ((z0 * H + y1) * W + x1) * 3;
  const i100 = ((z1 * H + y0) * W + x0) * 3;
  const i101 = ((z1 * H + y0) * W + x1) * 3;
  const i110 = ((z1 * H + y1) * W + x0) * 3;
  const i111 = ((z1 * H + y1) * W + x1) * 3;
  const w000 = (1 - tz) * (1 - ty) * (1 - tx);
  const w001 = (1 - tz) * (1 - ty) * tx;
  const w010 = (1 - tz) * ty * (1 - tx);
  const w011 = (1 - tz) * ty * tx;
  const w100 = tz * (1 - ty) * (1 - tx);
  const w101 = tz * (1 - ty) * tx;
  const w110 = tz * ty * (1 - tx);
  const w111 = tz * ty * tx;
  for (let c = 0; c < 3; c++)
    out[c] =
      w000 * f[i000 + c] + w001 * f[i001 + c] + w010 * f[i010 + c] + w011 * f[i011 + c] +
      w100 * f[i100 + c] + w101 * f[i101 + c] + w110 * f[i110 + c] + w111 * f[i111 + c];
}

/** One scaling-and-squaring step over planes [z0, z1): out = flow + flow∘(id + flow). */
export function composeStep(flow: Float32Array, out: Float32Array, D: number, H: number, W: number, z0: number, z1: number): void {
  const v = new Float64Array(3);
  for (let z = z0; z < z1; z++)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = ((z * H + y) * W + x) * 3;
        sample3(flow, D, H, W, z + flow[i], y + flow[i + 1], x + flow[i + 2], v);
        out[i] = flow[i] + v[0];
        out[i + 1] = flow[i + 1] + v[1];
        out[i + 2] = flow[i + 2] + v[2];
      }
}

/** Channels-last ↔ PyTorch CDHW conversions. */
export function toChannelsLast(cdhw: Float32Array, C: number, N: number, out: Float32Array = new Float32Array(C * N)): Float32Array {
  for (let c = 0; c < C; c++) {
    const b = c * N;
    for (let i = 0; i < N; i++) out[i * C + c] = cdhw[b + i];
  }
  return out;
}

export function toCDHW(cl: Float32Array, C: number, N: number, out: Float32Array = new Float32Array(C * N)): Float32Array {
  for (let c = 0; c < C; c++) {
    const b = c * N;
    for (let i = 0; i < N; i++) out[b + i] = cl[i * C + c];
  }
  return out;
}
