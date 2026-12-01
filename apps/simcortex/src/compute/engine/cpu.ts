/**
 * Single-threaded CPU back end: the reference implementation of the engine
 * contract. It runs everywhere (workers, Node tests) and is the base of the
 * multi-worker CPU tier.
 */
import { StatsAccumulator } from "./norm";
import {
  axisMap,
  composeStep,
  convWindow,
  filterAxis,
  gaussianTaps,
  packConvWeight,
  resizeInputRange,
  resizeRegion,
  sample3,
  toCDHW,
  toChannelsLast,
  type AxisMap,
} from "./cpuKernels";
import {
  checkSrc,
  convOutDims,
  sameDims,
  srcChannels,
  srcDims,
  type Backend,
  type BackendInfo,
  type ConvParams,
  type ConvResult,
  type Shape,
  type Src,
  type Tensor,
  type Weight,
} from "./types";

/** Target size of one evaluated region of a lazy value (materialise, pooling). */
const REGION_BYTES = 64 * 2 ** 20;

interface CpuTensor extends Tensor {
  data: Float32Array;
}

interface CpuWeight extends Weight {
  data: Float32Array;
  cout: number;
  cin: number;
  k: number;
}

/** Target size of a convolution's input window, in floats (bounds temporary memory). */
const WINDOW_FLOATS = 16 * 1024 * 1024;

export class CpuBackend implements Backend {
  readonly info: BackendInfo = { name: "cpu", detail: "single thread", storage: "f32", threads: 1 };
  /** Emulate float16 activation storage (every stored tensor rounded to half precision). */
  protected readonly half: boolean;

  /** Target size of one evaluated region; small values exercise the chunked paths in tests. */
  private readonly regionBytes: number;

  constructor(opts: { f16Storage?: boolean; regionBytes?: number } = {}) {
    this.half = !!opts.f16Storage;
    this.regionBytes = opts.regionBytes ?? REGION_BYTES;
    if (this.half) this.info = { name: "cpu", detail: "single thread, float16 storage (emulated)", storage: "f16", threads: 1 };
  }

  protected quantise(a: Float32Array): Float32Array {
    if (this.half) for (let i = 0; i < a.length; i++) a[i] = Math.f16round(a[i]);
    return a;
  }
  private nextId = 1;
  private live = new Map<number, Float32Array>();
  private liveWeights = new Map<number, Float32Array>();
  private current = 0;
  private peak = 0;

  /** Float storage for tensors and windows (the worker pool uses shared memory). */
  protected floats(n: number): Float32Array {
    return new Float32Array(n);
  }

  /** Called when a buffer from floats() is no longer used (the worker pool reuses shared buffers). */
  protected recycle(_a: Float32Array): void {}

  /** One chunk of a convolution (the worker pool splits it across threads). */
  protected async convChunk(win: Float32Array, H: number, W: number, cin: number, wt: Float32Array, cout: number, k: number, stride: number, oz0: number, oz1: number, OH: number, OW: number, out: Float32Array): Promise<void> {
    convWindow(win, H, W, cin, wt, cout, k, stride, oz0, oz1, OH, OW, out);
  }

  protected alloc(shape: Shape, data?: Float32Array): CpuTensor {
    const n = shape.c * shape.d * shape.h * shape.w;
    const arr = data ?? this.floats(n);
    if (arr.length !== n) throw new Error("tensor data length mismatch");
    const t: CpuTensor = { id: this.nextId++, shape: { ...shape }, data: arr };
    this.live.set(t.id, arr);
    this.current += arr.byteLength;
    this.peak = Math.max(this.peak, this.current);
    return t;
  }

  private tensor(t: Tensor): CpuTensor {
    const c = t as CpuTensor;
    if (!this.live.has(c.id)) throw new Error(`tensor ${c.id} was released or is foreign`);
    return c;
  }

  async upload(data: Float32Array, shape: Shape): Promise<Tensor> {
    const N = shape.d * shape.h * shape.w;
    return this.alloc(shape, this.quantise(toChannelsLast(data, shape.c, N, this.floats(data.length))));
  }

  async download(t: Tensor): Promise<Float32Array> {
    const c = this.tensor(t);
    return toCDHW(c.data, c.shape.c, c.shape.d * c.shape.h * c.shape.w);
  }

  async weight(data: Float32Array, cout: number, cin: number, k: 1 | 3): Promise<Weight> {
    const packed = packConvWeight(data, cout, cin, k);
    const shared = this.floats(packed.length);
    shared.set(packed);
    const w: CpuWeight = { id: this.nextId++, data: shared, cout, cin, k };
    this.liveWeights.set(w.id, shared);
    this.current += shared.byteLength;
    this.peak = Math.max(this.peak, this.current);
    return w;
  }

  /** Evaluate planes [z0, z1) of a lazy value (in its output dims) → channels-last region. */
  region(s: Src, z0: number, z1: number): Float32Array {
    checkSrc(s);
    const [D, H, W] = srcDims(s);
    if (z0 < 0 || z1 > D || z0 > z1) throw new Error("region out of range");
    const C = srcChannels(s);
    if (!s.up) return this.pointRegion(s, z0, z1);
    const t = s.t.shape;
    const mz = axisMap(t.d, D, s.up.alignCorners);
    const my = axisMap(t.h, H, s.up.alignCorners);
    const mx = axisMap(t.w, W, s.up.alignCorners);
    const [lo, hi] = z1 > z0 ? resizeInputRange(mz, z0, z1) : [0, 0];
    const inner = this.pointRegion({ ...s, up: undefined }, lo, hi);
    const out = new Float32Array((z1 - z0) * H * W * C);
    resizeRegion(inner, lo, t.h, t.w, C, mz, my, mx, z0, z1, out);
    return out;
  }

  private pointRegion(s: Src, z0: number, z1: number): Float32Array {
    const t = this.tensor(s.t);
    const { c: C, h: H, w: W } = t.shape;
    const plane = H * W * C;
    const src = t.data.subarray(z0 * plane, z1 * plane);
    if (!s.scale && !s.shift && s.slope === undefined && !s.plus) return src.slice();
    const out = new Float32Array(src.length);
    const plus = s.plus ? this.pointRegion(s.plus, z0, z1) : null;
    const slope = s.slope;
    for (let i = 0, c = 0; i < src.length; i++) {
      let v = src[i];
      if (s.scale) v *= s.scale[c];
      if (s.shift) v += s.shift[c];
      if (slope !== undefined && v < 0) v *= slope;
      if (plus) v += plus[i];
      out[i] = v;
      if (++c === C) c = 0;
    }
    return out;
  }

  /** Planes per evaluated region, so temporaries stay near REGION_BYTES instead of whole tensors. */
  private planesPerRegion(H: number, W: number, C: number): number {
    return Math.max(1, Math.floor(this.regionBytes / (H * W * C * 4)));
  }

  async materialise(s: Src): Promise<Tensor> {
    const [D, H, W] = srcDims(s);
    const C = srcChannels(s);
    const out = this.alloc({ c: C, d: D, h: H, w: W });
    const plane = H * W * C;
    const step = this.planesPerRegion(H, W, C);
    for (let z = 0; z < D; z += step) {
      const z1 = Math.min(D, z + step);
      out.data.set(this.quantise(this.region(s, z, z1)), z * plane);
    }
    return out;
  }

  async conv(p: ConvParams): Promise<ConvResult> {
    const w = p.weight as CpuWeight;
    const dims = srcDims(p.srcs[0]);
    for (const s of p.srcs) if (!sameDims(srcDims(s), dims)) throw new Error("conv inputs differ in size");
    const cin = p.srcs.reduce((a, s) => a + srcChannels(s), 0);
    if (cin !== w.cin || p.cout !== w.cout || p.k !== w.k) throw new Error(`conv weight mismatch: have ${w.cout}×${w.cin}×k${w.k}, need ${p.cout}×${cin}×k${p.k}`);
    const [D, H, W] = dims;
    const [OD, OH, OW] = convOutDims(dims, p.k, p.stride);
    if (p.plus && !sameDims(srcDims(p.plus), [OD, OH, OW])) throw new Error("conv plus shape mismatch");
    const out = this.alloc({ c: p.cout, d: OD, h: OH, w: OW });
    const pad = p.k === 3 ? 1 : 0;
    const planeIn = H * W * cin;
    const chunk = Math.max(1, Math.floor(WINDOW_FLOATS / (planeIn * p.stride)));
    const acc = p.stats ? new StatsAccumulator(p.cout) : null;
    const alpha = p.alpha ?? 1;
    const oplane = OH * OW * p.cout;
    for (let oz0 = 0; oz0 < OD; oz0 += chunk) {
      const oz1 = Math.min(OD, oz0 + chunk);
      const wz0 = oz0 * p.stride - pad;
      const wz1 = (oz1 - 1) * p.stride - pad + p.k;
      const win = this.floats((wz1 - wz0) * planeIn);
      const lo = Math.max(0, wz0);
      const hi = Math.min(D, wz1);
      let cOff = 0;
      for (const s of p.srcs) {
        const C = srcChannels(s);
        const r = this.region(s, lo, hi);
        for (let z = lo; z < hi; z++)
          for (let v = 0; v < H * W; v++) {
            const dst = ((z - wz0) * H * W + v) * cin + cOff;
            const src = ((z - lo) * H * W + v) * C;
            for (let c = 0; c < C; c++) win[dst + c] = r[src + c];
          }
        cOff += C;
      }
      const o = out.data.subarray(oz0 * oplane, oz1 * oplane);
      await this.convChunk(win, H, W, cin, w.data, p.cout, p.k, p.stride, oz0, oz1, OH, OW, o);
      this.recycle(win);
      const plus = p.plus ? this.region(p.plus, oz0, oz1) : null;
      if (p.bias || alpha !== 1 || plus) {
        for (let i = 0, c = 0; i < o.length; i++) {
          let v = o[i];
          if (p.bias) v += p.bias[c];
          v *= alpha;
          if (plus) v += plus[i];
          o[i] = v;
          if (++c === p.cout) c = 0;
        }
      }
      this.quantise(o);
      if (acc) {
        const n = o.length / p.cout;
        const mean = new Float64Array(p.cout);
        const m2 = new Float64Array(p.cout);
        for (let i = 0, c = 0; i < o.length; i++) {
          mean[c] += o[i];
          if (++c === p.cout) c = 0;
        }
        for (let c = 0; c < p.cout; c++) mean[c] /= n;
        for (let i = 0, c = 0; i < o.length; i++) {
          const d = o[i] - mean[c];
          m2[c] += d * d;
          if (++c === p.cout) c = 0;
        }
        acc.addChunk(n, mean, m2);
      }
    }
    return { out, stats: acc?.result() };
  }

  async avgPool2(s: Src): Promise<Tensor> {
    const [D, H, W] = srcDims(s);
    const C = srcChannels(s);
    const OD = D >> 1, OH = H >> 1, OW = W >> 1;
    const out = this.alloc({ c: C, d: OD, h: OH, w: OW });
    const step = Math.max(1, this.planesPerRegion(H, W, C) >> 1);
    let o = 0;
    for (let zb = 0; zb < OD; zb += step) {
      const ze = Math.min(OD, zb + step);
      const r = this.region(s, 2 * zb, 2 * ze);
      for (let z = 0; z < ze - zb; z++)
        for (let y = 0; y < OH; y++)
          for (let x = 0; x < OW; x++)
            for (let c = 0; c < C; c++) {
              let a = 0;
              for (let dz = 0; dz < 2; dz++)
                for (let dy = 0; dy < 2; dy++)
                  for (let dx = 0; dx < 2; dx++) a += r[(((2 * z + dz) * H + 2 * y + dy) * W + 2 * x + dx) * C + c];
              out.data[o++] = a / 8;
            }
    }
    this.quantise(out.data);
    return out;
  }

  async gaussian(t: Tensor, sigma: number, truncate: number): Promise<Tensor> {
    const src = this.tensor(t);
    const { c: C, d: D, h: H, w: W } = src.shape;
    const taps = gaussianTaps(sigma, truncate);
    const a = new Float32Array(src.data.length);
    const out = this.alloc(src.shape);
    filterAxis(src.data, a, D, H, W, C, 0, taps);
    filterAxis(a, out.data, D, H, W, C, 1, taps);
    filterAxis(out.data, a, D, H, W, C, 2, taps);
    out.data.set(a);
    this.quantise(out.data);
    return out;
  }

  async integrate(svf: Tensor, nSteps: number): Promise<Tensor> {
    const s = this.tensor(svf);
    if (s.shape.c !== 3) throw new Error("integrate needs a 3-channel field");
    const { d: D, h: H, w: W } = s.shape;
    let flow = this.alloc(s.shape);
    const k = 1 / 2 ** nSteps;
    for (let i = 0; i < flow.data.length; i++) flow.data[i] = s.data[i] * k;
    let next = this.alloc(s.shape);
    for (let n = 0; n < nSteps; n++) {
      composeStep(flow.data, next.data, D, H, W, 0, D);
      this.quantise(next.data);
      [flow, next] = [next, flow];
    }
    this.release(next);
    return flow;
  }

  async sampleAt(field: Tensor, pts: Float32Array): Promise<Float32Array> {
    const f = this.tensor(field);
    const { d: D, h: H, w: W } = f.shape;
    const out = new Float32Array(pts.length);
    const v = new Float64Array(3);
    for (let i = 0; i < pts.length; i += 3) {
      sample3(f.data, D, H, W, pts[i], pts[i + 1], pts[i + 2], v);
      out[i] = v[0];
      out[i + 1] = v[1];
      out[i + 2] = v[2];
    }
    return out;
  }

  async argmax(s: Src): Promise<Uint8Array> {
    const [D, H, W] = srcDims(s);
    const C = srcChannels(s);
    const N = H * W;
    const out = new Uint8Array(D * N);
    for (let z = 0; z < D; z++) {
      const r = this.region(s, z, z + 1);
      for (let v = 0; v < N; v++) {
        let best = 0;
        let bv = r[v * C];
        for (let c = 1; c < C; c++) {
          const x = r[v * C + c];
          if (x > bv) {
            bv = x;
            best = c;
          }
        }
        out[z * N + v] = best;
      }
    }
    return out;
  }

  release(x: Tensor | Weight): void {
    const arr = this.live.get(x.id) ?? this.liveWeights.get(x.id);
    if (arr === undefined) return;
    if (!this.live.delete(x.id)) this.liveWeights.delete(x.id);
    this.current -= arr.byteLength;
    this.recycle(arr);
  }

  memory(): { current: number; peak: number } {
    return { current: this.current, peak: this.peak };
  }

  resetPeak(): void {
    this.peak = this.current;
  }

  dispose(): void {
    this.live.clear();
    this.liveWeights.clear();
    this.current = 0;
  }
}

export type { AxisMap };
