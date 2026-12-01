/**
 * WebGPU back end (ADR 0012). Tensors are channels-last f32 and split along D
 * into slabs no larger than `maxSlabBytes`, so default device limits suffice.
 * Lazy values are evaluated into per-chunk windows by generated kernels,
 * convolutions run chunk by chunk, and normalisation statistics are reduced
 * per block on the GPU and combined exactly (f64) on the host.
 */
import { deviceDescriptor, requestBestAdapter, statsWorkgroupSize, unmetNeeds, type FeatureLevel } from "./adapter";
import { StatsAccumulator } from "./norm";
import { axisMap, gaussianTaps, resizeInputRange, toCDHW, toChannelsLast } from "./cpuKernels";
import {
  ARGMAX_PARAMS,
  ARGMAX_SHADER,
  COMPOSE_SHADER,
  CONV_PARAMS,
  convShader,
  EVAL_PARAMS,
  evalShader,
  FIELD_PARAMS,
  FILTER_SHADER,
  POOL_PARAMS,
  POOL_SHADER,
  SAMPLE_SHADER,
  STATS_PARAMS,
  statsShader,
  WG,
} from "./wgsl";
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
  type Dims,
  type Shape,
  type Src,
  type Tensor,
  type Weight,
} from "./types";

// GPUBufferUsage / GPUMapMode values (WebGPU spec).
const MAP_READ = 0x1;
const COPY_SRC = 0x4;
const COPY_DST = 0x8;
const UNIFORM = 0x40;
const STORAGE = 0x80;
const READ = 0x1;

interface Slab {
  buf: GPUBuffer;
  z0: number;
  z1: number;
}

interface GpuTensor extends Tensor {
  slabs: Slab[];
  bytes: number;
}

interface GpuWeight extends Weight {
  buf: GPUBuffer;
  cout: number;
  cin: number;
  k: number;
  bytes: number;
}

/** A contiguous view of planes [lo, hi) of a tensor: `buf` holds plane lo at plane offset `off`. */
interface View {
  buf: GPUBuffer;
  off: number;
}

export interface WebGpuOptions {
  /** Upper bound for one tensor buffer (defaults to the device binding limit, capped at 1 GiB). */
  maxSlabBytes?: number;
  /** Upper bound for a convolution input window (default 64 MiB; tune per GPU with the benchmark's `window` option). */
  windowBytes?: number;
  adapter?: GPUAdapter;
  /** Feature level of `adapter` (default: core). */
  featureLevel?: FeatureLevel;
  /** Development test flag: ignore core adapters (simulates a compatibility-only GPU). */
  skipCore?: boolean;
}

const STATS_BLOCK = 4096;

export class GpuFailureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GpuFailureError";
  }
}

export class WebGpuBackend implements Backend {
  readonly info: BackendInfo;
  private nextId = 1;
  private live = new Map<number, number>();
  private current = 0;
  private peak = 0;
  private pipelines = new Map<string, GPUComputePipeline>();
  private readonly maxSlab: number;
  private readonly windowBytes: number;
  /** Workgroup size of the statistics reduction (256 unless the device allows less). */
  private readonly statsWg: number;
  private encoder: GPUCommandEncoder | null = null;
  private temps: GPUBuffer[] = [];
  private lostReason: string | null = null;
  private gpuError: string | null = null;

  private constructor(
    readonly device: GPUDevice,
    adapterInfo: string,
    opts: WebGpuOptions,
  ) {
    const lim = device.limits;
    const bind = Math.min(lim.maxStorageBufferBindingSize, lim.maxBufferSize);
    this.maxSlab = Math.min(opts.maxSlabBytes ?? bind, bind, 1 << 30);
    // 64 MiB measured faster than 256 MiB on the only WebGPU device available to the tests
    // (full-size U-Net, 177 s vs 222 s); results do not depend on it.
    this.windowBytes = Math.min(opts.windowBytes ?? 64 << 20, this.maxSlab);
    this.statsWg = statsWorkgroupSize(lim);
    this.info = { name: "webgpu", detail: adapterInfo, storage: "f32" };
    void device.lost.then((l) => (this.lostReason = l.message || l.reason || "device lost"));
    // Validation and out-of-memory errors are sticky: every later call fails with the first one.
    device.addEventListener("uncapturederror", (e) => (this.gpuError ??= (e as GPUUncapturedErrorEvent).error.message));
  }

  static async create(opts: WebGpuOptions = {}): Promise<WebGpuBackend> {
    const gpu = (globalThis.navigator as Navigator | undefined)?.gpu;
    if (!gpu) throw new Error("WebGPU is not available in this browser");
    const choice = opts.adapter ? { adapter: opts.adapter, featureLevel: opts.featureLevel ?? "core" } : await requestBestAdapter(gpu, { skipCore: opts.skipCore });
    if (!choice) throw new Error("no WebGPU adapter");
    const { adapter, featureLevel } = choice;
    const unmet = unmetNeeds(adapter.limits);
    if (unmet.length) throw new Error(`the GPU's WebGPU limits are too low for the engine (${unmet.join(", ")})`);
    const device = await adapter.requestDevice(deviceDescriptor(adapter) as GPUDeviceDescriptor);
    const i = adapter.info;
    const name = [i?.vendor, i?.architecture, i?.description].filter(Boolean).join(" ") || "unknown adapter";
    return new WebGpuBackend(device, featureLevel === "compatibility" ? `${name}, compatibility mode` : name, opts);
  }

  // ------------------------------------------------------------ plumbing

  private check(): void {
    if (this.lostReason) throw new GpuFailureError(`GPU device lost: ${this.lostReason}`);
    if (this.gpuError) throw new GpuFailureError(`GPU error: ${this.gpuError}`);
  }

  private enc(): GPUCommandEncoder {
    this.check();
    return (this.encoder ??= this.device.createCommandEncoder());
  }

  /** Submit pending work and free per-submission temporaries. */
  private flush(): void {
    if (!this.encoder) return;
    this.device.queue.submit([this.encoder.finish()]);
    this.encoder = null;
    for (const b of this.temps) b.destroy();
    this.temps = [];
  }

  private buffer(size: number, usage = STORAGE | COPY_SRC | COPY_DST, temp = false): GPUBuffer {
    const b = this.device.createBuffer({ size: Math.max(16, Math.ceil(size / 4) * 4), usage });
    if (temp) this.temps.push(b);
    return b;
  }

  private pipeline(key: string, code: () => string): GPUComputePipeline {
    let p = this.pipelines.get(key);
    if (!p) {
      const module = this.device.createShaderModule({ code: code() });
      p = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
      this.pipelines.set(key, p);
    }
    return p;
  }

  private params(fields: readonly string[], values: Record<string, number>, floats: readonly string[] = []): GPUBuffer {
    const ab = new ArrayBuffer(Math.ceil((fields.length * 4) / 16) * 16);
    const u = new Uint32Array(ab);
    const i = new Int32Array(ab);
    const f = new Float32Array(ab);
    fields.forEach((k, j) => {
      const v = values[k] ?? 0;
      if (floats.includes(k)) f[j] = v;
      else if (v < 0) i[j] = v;
      else u[j] = v;
    });
    const b = this.buffer(ab.byteLength, UNIFORM | COPY_DST, true);
    this.device.queue.writeBuffer(b, 0, ab);
    return b;
  }

  private dispatch(pipe: GPUComputePipeline, buffers: GPUBuffer[], groups: number, z = 1): void {
    if (groups === 0) return;
    const bg = this.device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const pass = this.enc().beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    const max = this.device.limits.maxComputeWorkgroupsPerDimension;
    const x = Math.min(groups, max);
    pass.dispatchWorkgroups(x, Math.ceil(groups / x), z);
    pass.end();
  }

  private alloc(shape: Shape, single = false): GpuTensor {
    const plane = shape.h * shape.w * shape.c * 4;
    const hard = Math.min(this.device.limits.maxStorageBufferBindingSize, this.device.limits.maxBufferSize);
    if (plane > hard) throw new Error(`one plane (${plane} B) exceeds the device buffer limit`);
    // maxSlab is a target: a slab holds at least one plane.
    const per = single ? shape.d : Math.max(1, Math.floor(this.maxSlab / plane));
    if (single && plane * shape.d > hard) throw new Error("tensor too large for a single buffer on this device");
    const slabs: Slab[] = [];
    for (let z0 = 0; z0 < shape.d; z0 += per) {
      const z1 = Math.min(shape.d, z0 + per);
      slabs.push({ buf: this.buffer((z1 - z0) * plane), z0, z1 });
    }
    const t: GpuTensor = { id: this.nextId++, shape: { ...shape }, slabs, bytes: plane * shape.d };
    this.live.set(t.id, t.bytes);
    this.current += t.bytes;
    this.peak = Math.max(this.peak, this.current);
    return t;
  }

  private tensor(t: Tensor): GpuTensor {
    const g = t as GpuTensor;
    if (!this.live.has(g.id)) throw new Error(`tensor ${g.id} was released or is foreign`);
    return g;
  }

  /** Planes [lo, hi) of `t` as one buffer (a slab, or a temporary gathered copy). */
  private view(t: GpuTensor, lo: number, hi: number): View {
    const s = t.slabs.find((s) => s.z0 <= lo && hi <= s.z1);
    if (s) return { buf: s.buf, off: lo - s.z0 };
    const plane = t.shape.h * t.shape.w * t.shape.c * 4;
    const buf = this.buffer((hi - lo) * plane, STORAGE | COPY_DST, true);
    for (const sl of t.slabs) {
      const a = Math.max(lo, sl.z0);
      const b = Math.min(hi, sl.z1);
      if (a < b) this.enc().copyBufferToBuffer(sl.buf, (a - sl.z0) * plane, buf, (a - lo) * plane, (b - a) * plane);
    }
    return { buf, off: 0 };
  }

  private whole(t: GpuTensor): GPUBuffer {
    return this.view(t, 0, t.shape.d).buf;
  }

  private affineBuffer(s: Src): GPUBuffer {
    const C = s.t.shape.c;
    const a = new Float32Array(2 * C);
    for (let c = 0; c < C; c++) {
      a[c] = s.scale ? s.scale[c]! : 1;
      a[C + c] = s.shift ? s.shift[c]! : 0;
    }
    const b = this.buffer(a.byteLength, STORAGE | COPY_DST, true);
    this.device.queue.writeBuffer(b, 0, a);
    return b;
  }

  /**
   * Evaluate planes [z0, z1) (output dims) of a lazy value into `dst`, whose
   * plane (z + dstShift) receives plane z, channels [cOff, cOff + C) of dstC.
   */
  private evalInto(s: Src, z0: number, z1: number, dst: GPUBuffer, dstC: number, cOff: number, dstShift: number): void {
    if (z1 <= z0) return;
    checkSrc(s);
    const chain: Src[] = [];
    for (let m: Src | undefined = s; m; m = m.plus) chain.push(m);
    if (chain.length > 3) throw new Error("lazy chains longer than 3 are not supported");
    const [D, H, W] = srcDims(s);
    const t = s.t.shape;
    let lo = z0;
    let hi = z1;
    const vals: Record<string, number> = { nVox: (z1 - z0) * H * W, H, W, C: t.c, dstC, cOff, z0, dstShift, iD: t.d, iH: t.h, iW: t.w };
    if (s.up) {
      const ac = s.up.alignCorners;
      const scale = (n: number, o: number) => Math.fround(ac ? (o > 1 ? (n - 1) / (o - 1) : 0) : n / o);
      [lo, hi] = resizeInputRange(axisMap(t.d, D, ac), z0, z1);
      // One plane of margin guards against f32 rounding differences in the shader's index math.
      lo = Math.max(0, lo - 1);
      hi = Math.min(t.d, hi + 1);
      Object.assign(vals, { acf: ac ? 0 : 1, sz: scale(t.d, D), sy: scale(t.h, H), sx: scale(t.w, W) });
    }
    vals.lo = lo;
    const buffers: GPUBuffer[] = [dst];
    const members: GPUBuffer[] = [];
    chain.forEach((m, i) => {
      const v = this.view(this.tensor(m.t), lo, hi);
      vals[`off${i}`] = v.off;
      vals[`slope${i}`] = m.slope ?? 1;
      members.push(v.buf, this.affineBuffer(m));
    });
    const pipe = this.pipeline(`eval:${chain.length}:${!!s.up}`, () => evalShader(chain.length, !!s.up));
    buffers.push(this.params(EVAL_PARAMS, vals, ["sz", "sy", "sx", "slope0", "slope1", "slope2"]), ...members);
    this.dispatch(pipe, buffers, Math.ceil(vals.nVox! / WG));
  }

  // ------------------------------------------------------------ contract

  async upload(data: Float32Array, shape: Shape): Promise<Tensor> {
    const t = this.alloc(shape);
    const cl = toChannelsLast(data, shape.c, shape.d * shape.h * shape.w);
    const plane = shape.h * shape.w * shape.c;
    for (const s of t.slabs) this.device.queue.writeBuffer(s.buf, 0, cl as Float32Array<ArrayBuffer>, s.z0 * plane, (s.z1 - s.z0) * plane);
    return t;
  }

  private async read(buf: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
    const rb = this.buffer(bytes, MAP_READ | COPY_DST);
    let mapped = false;
    try {
      this.enc().copyBufferToBuffer(buf, 0, rb, 0, Math.ceil(bytes / 4) * 4);
      this.flush();
      await rb.mapAsync(READ);
      mapped = true;
      this.check();
      return rb.getMappedRange().slice(0, bytes);
    } catch (err) {
      this.check();
      if (err instanceof GpuFailureError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new GpuFailureError(`GPU error: readback failed (${detail})`, { cause: err });
    } finally {
      if (mapped) {
        try {
          rb.unmap();
        } catch {
          // Device loss can invalidate an already-mapped buffer before unmap runs.
        }
      }
      rb.destroy();
    }
  }

  async download(t: Tensor): Promise<Float32Array> {
    const g = this.tensor(t);
    const { c, d, h, w } = g.shape;
    const plane = h * w * c;
    const cl = new Float32Array(d * plane);
    for (const s of g.slabs) cl.set(new Float32Array(await this.read(s.buf, (s.z1 - s.z0) * plane * 4)), s.z0 * plane);
    return toCDHW(cl, c, d * h * w);
  }

  async weight(data: Float32Array, cout: number, cin: number, k: 1 | 3): Promise<Weight> {
    const taps = k * k * k;
    const pad = Math.ceil(cout / 4) * 4;
    const packed = new Float32Array(taps * cin * pad);
    for (let co = 0; co < cout; co++)
      for (let ci = 0; ci < cin; ci++)
        for (let t = 0; t < taps; t++) packed[(t * cin + ci) * pad + co] = data[(co * cin + ci) * taps + t]!;
    const buf = this.buffer(packed.byteLength, STORAGE | COPY_DST);
    this.device.queue.writeBuffer(buf, 0, packed);
    const w: GpuWeight = { id: this.nextId++, buf, cout, cin, k, bytes: packed.byteLength };
    return w;
  }

  async materialise(s: Src): Promise<Tensor> {
    const [D, H, W] = srcDims(s);
    const out = this.alloc({ c: srcChannels(s), d: D, h: H, w: W });
    for (const sl of out.slabs) this.evalInto(s, sl.z0, sl.z1, sl.buf, srcChannels(s), 0, -sl.z0);
    this.flush();
    return out;
  }

  async conv(p: ConvParams): Promise<ConvResult> {
    const w = p.weight as GpuWeight;
    const dims = srcDims(p.srcs[0]!);
    for (const s of p.srcs) if (!sameDims(srcDims(s), dims)) throw new Error("conv inputs differ in size");
    const cin = p.srcs.reduce((a, s) => a + srcChannels(s), 0);
    if (cin !== w.cin || p.cout !== w.cout || p.k !== w.k) throw new Error(`conv weight mismatch: have ${w.cout}×${w.cin}×k${w.k}, need ${p.cout}×${cin}×k${p.k}`);
    const [D, H, W] = dims;
    const [OD, OH, OW] = convOutDims(dims, p.k, p.stride);
    if (p.plus && !sameDims(srcDims(p.plus), [OD, OH, OW])) throw new Error("conv plus shape mismatch");
    const out = this.alloc({ c: p.cout, d: OD, h: OH, w: OW });
    const pad = p.k === 3 ? 1 : 0;
    const planeIn = H * W * cin * 4;
    const coutPad = Math.ceil(p.cout / 4) * 4;
    const cob = coutPad <= 16 ? coutPad : 16;
    const blocks = coutPad / cob;
    if (!Number.isInteger(blocks)) throw new Error("output channels must be ≤16 or a multiple of 16");
    const pipe = this.pipeline(`conv:${p.k}:${p.stride}:${cob}`, () => convShader(p.k, p.stride, cob));
    const bias = new Float32Array(coutPad);
    if (p.bias) bias.set(p.bias);
    const biasBuf = this.buffer(bias.byteLength, STORAGE | COPY_DST);
    this.device.queue.writeBuffer(biasBuf, 0, bias);
    const dummy = this.buffer(16, STORAGE); // used by every chunk: freed with the bias at the end
    const chunk = Math.max(1, Math.floor((this.windowBytes / planeIn - p.k) / p.stride) + 1);
    const partials: { buf: GPUBuffer; blocks: number[] }[] = [];
    const statsPipe = p.stats ? this.pipeline(`stats:${this.statsWg}`, () => statsShader(this.statsWg)) : null;
    for (const sl of out.slabs) {
      for (let oz0 = sl.z0; oz0 < sl.z1; oz0 += chunk) {
        const oz1 = Math.min(sl.z1, oz0 + chunk);
        const wz0 = oz0 * p.stride - pad;
        const wz1 = (oz1 - 1) * p.stride - pad + p.k;
        const lo = Math.max(0, wz0);
        const hi = Math.min(D, wz1);
        const win = this.buffer((wz1 - wz0) * planeIn, STORAGE, true);
        let cOff = 0;
        for (const s of p.srcs) {
          this.evalInto(s, lo, hi, win, cin, cOff, -wz0);
          cOff += srcChannels(s);
        }
        let plusBuf = dummy;
        if (p.plus) {
          plusBuf = this.buffer((oz1 - oz0) * OH * OW * p.cout * 4, STORAGE, true);
          this.evalInto(p.plus, oz0, oz1, plusBuf, p.cout, 0, -oz0);
        }
        const nVox = (oz1 - oz0) * OH * OW;
        const prm = this.params(
          CONV_PARAMS,
          { H, W, cin, cout: p.cout, OH, OW, nVox, D, wz0, oz0, outShift: oz0 - sl.z0, hasPlus: p.plus ? 1 : 0, alpha: p.alpha ?? 1 },
          ["alpha"],
        );
        this.dispatch(pipe, [sl.buf, prm, win, w.buf, biasBuf, plusBuf], Math.ceil(nVox / WG), blocks);
        if (statsPipe) {
          const nb = Math.ceil(nVox / STATS_BLOCK);
          const part = this.buffer(nb * p.cout * 8, STORAGE | COPY_SRC, false);
          const sp = this.params(STATS_PARAMS, { nVox, C: p.cout, voxOff: (oz0 - sl.z0) * OH * OW, blk: STATS_BLOCK });
          this.dispatch(statsPipe, [sl.buf, part, sp], nb, p.cout);
          const counts = Array.from({ length: nb }, (_, b) => Math.min(STATS_BLOCK, nVox - b * STATS_BLOCK));
          partials.push({ buf: part, blocks: counts });
        }
        this.flush();
      }
    }
    this.flush();
    biasBuf.destroy();
    dummy.destroy();
    if (!statsPipe) return { out };
    const acc = new StatsAccumulator(p.cout);
    for (const part of partials) {
      const a = new Float32Array(await this.read(part.buf, part.blocks.length * p.cout * 8));
      part.buf.destroy();
      part.blocks.forEach((n, b) => {
        const mean = new Float64Array(p.cout);
        const m2 = new Float64Array(p.cout);
        for (let c = 0; c < p.cout; c++) {
          mean[c] = a[(b * p.cout + c) * 2]!;
          m2[c] = a[(b * p.cout + c) * 2 + 1]!;
        }
        acc.addChunk(n, mean, m2);
      });
    }
    return { out, stats: acc.result() };
  }

  async avgPool2(s: Src): Promise<Tensor> {
    const [D, H, W] = srcDims(s);
    const C = srcChannels(s);
    const OD = D >> 1, OH = H >> 1, OW = W >> 1;
    const out = this.alloc({ c: C, d: OD, h: OH, w: OW });
    const pipe = this.pipeline("pool", () => POOL_SHADER);
    for (const sl of out.slabs) {
      const win = this.buffer(2 * (sl.z1 - sl.z0) * H * W * C * 4, STORAGE, true);
      this.evalInto(s, 2 * sl.z0, 2 * sl.z1, win, C, 0, -2 * sl.z0);
      const n = (sl.z1 - sl.z0) * OH * OW;
      this.dispatch(pipe, [sl.buf, this.params(POOL_PARAMS, { OD: sl.z1 - sl.z0, OH, OW, C, n, IH: H, IW: W }), win], Math.ceil(n / WG));
      this.flush();
    }
    return out;
  }

  private field(t: GpuTensor): { buf: GPUBuffer; D: number; H: number; W: number; n: number } {
    if (t.shape.c !== 3) throw new Error("expected a 3-channel field");
    const { d: D, h: H, w: W } = t.shape;
    return { buf: this.whole(t), D, H, W, n: D * H * W };
  }

  async gaussian(t: Tensor, sigma: number, truncate: number): Promise<Tensor> {
    const f = this.field(this.tensor(t));
    const taps = new Float32Array(gaussianTaps(sigma, truncate));
    const tb = this.buffer(taps.byteLength, STORAGE | COPY_DST, true);
    this.device.queue.writeBuffer(tb, 0, taps);
    const out = this.alloc(t.shape, true);
    const tmp = this.buffer(f.n * 12, STORAGE, true);
    const pipe = this.pipeline("filter", () => FILTER_SHADER);
    const r = (taps.length - 1) / 2;
    const pass = (axis: number, src: GPUBuffer, dst: GPUBuffer) =>
      this.dispatch(pipe, [dst, this.params(FIELD_PARAMS, { D: f.D, H: f.H, W: f.W, n: f.n, axis, r }), src, tb], Math.ceil(f.n / WG));
    const o = out.slabs[0]!.buf;
    pass(0, f.buf, tmp);
    pass(1, tmp, o);
    const tmp2 = this.buffer(f.n * 12, STORAGE | COPY_SRC, true);
    pass(2, o, tmp2);
    this.enc().copyBufferToBuffer(tmp2, 0, o, 0, f.n * 12);
    this.flush();
    return out;
  }

  async integrate(svf: Tensor, nSteps: number): Promise<Tensor> {
    const f = this.field(this.tensor(svf));
    const pipe = this.pipeline("compose", () => COMPOSE_SHADER);
    let a = this.alloc(svf.shape, true);
    let b = this.alloc(svf.shape, true);
    const run = (axis: number, src: GPUBuffer, dst: GPUBuffer, k = 0) =>
      this.dispatch(pipe, [dst, this.params(FIELD_PARAMS, { D: f.D, H: f.H, W: f.W, n: f.n, axis, k }, ["k"]), src], Math.ceil(f.n / WG));
    run(1, f.buf, a.slabs[0]!.buf, 1 / 2 ** nSteps);
    for (let i = 0; i < nSteps; i++) {
      run(0, a.slabs[0]!.buf, b.slabs[0]!.buf);
      [a, b] = [b, a];
    }
    this.flush();
    this.release(b);
    return a;
  }

  async sampleAt(field: Tensor, pts: Float32Array): Promise<Float32Array> {
    const f = this.field(this.tensor(field));
    const n = pts.length / 3;
    const pb = this.buffer(pts.byteLength, STORAGE | COPY_DST, true);
    this.device.queue.writeBuffer(pb, 0, pts as Float32Array<ArrayBuffer>);
    const ob = this.buffer(pts.byteLength, STORAGE | COPY_SRC, true);
    const pipe = this.pipeline("sample", () => SAMPLE_SHADER);
    this.dispatch(pipe, [ob, this.params(FIELD_PARAMS, { D: f.D, H: f.H, W: f.W, n }), f.buf, pb], Math.ceil(n / WG));
    return new Float32Array(await this.read(ob, pts.byteLength));
  }

  async argmax(s: Src): Promise<Uint8Array> {
    const [D, H, W] = srcDims(s);
    const C = srcChannels(s);
    if (C > 255) throw new Error("argmax supports up to 255 channels");
    const plain = !s.up && !s.plus && !s.scale && !s.shift && s.slope === undefined;
    const t = plain ? this.tensor(s.t) : ((await this.materialise(s)) as GpuTensor);
    const out = new Uint8Array(D * H * W);
    const pipe = this.pipeline("argmax", () => ARGMAX_SHADER);
    for (const sl of t.slabs) {
      const nVox = (sl.z1 - sl.z0) * H * W;
      const words = Math.ceil(nVox / 4);
      const ob = this.buffer(words * 4, STORAGE | COPY_SRC, true);
      this.dispatch(pipe, [ob, this.params(ARGMAX_PARAMS, { nVox, C }), sl.buf], Math.ceil(words / WG));
      out.set(new Uint8Array(await this.read(ob, words * 4)).subarray(0, nVox), sl.z0 * H * W);
    }
    if (!plain) this.release(t);
    return out;
  }

  release(x: Tensor | Weight): void {
    const w = x as GpuWeight;
    if (w.buf) {
      w.buf.destroy();
      return;
    }
    const t = x as GpuTensor;
    const bytes = this.live.get(t.id);
    if (bytes === undefined) return;
    this.flush(); // pending commands may still read the tensor
    for (const s of t.slabs) s.buf.destroy();
    this.live.delete(t.id);
    this.current -= bytes;
  }

  memory(): { current: number; peak: number } {
    return { current: this.current, peak: this.peak };
  }

  resetPeak(): void {
    this.peak = this.current;
  }

  dispose(): void {
    this.flush();
    this.device.destroy();
  }
}

export type { Dims };
