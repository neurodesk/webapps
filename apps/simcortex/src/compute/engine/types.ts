/**
 * Tensor-engine contract shared by the CPU and WebGPU back ends
 * (ADR 0012, docs/architecture/browser-only-compute.md §3).
 *
 * Tensors are single-batch, channels-last `[D][H][W][C]`. Normalisation is
 * deferred: a convolution stores its raw output and (optionally) exact
 * per-channel statistics; the consumer applies scale/shift + LeakyReLU as a
 * prologue through a lazy `Src` value. Trilinear ×2 upsampling and channel
 * concatenation are fused into consumers the same way.
 */

export interface Shape {
  c: number;
  d: number;
  h: number;
  w: number;
}

export type Dims = [number, number, number];

/** Opaque back-end tensor. */
export interface Tensor {
  readonly shape: Shape;
  readonly id: number;
}

/** Opaque back-end weight (already in the layout its back end wants). */
export interface Weight {
  readonly id: number;
}

/**
 * A lazily evaluated value:
 *   v = act(t · scale[c] + shift[c]) + plus
 * optionally trilinearly resampled to `up.out` (the whole value is evaluated at
 * the source corners first, as PyTorch computes act/norm before upsampling).
 */
export interface Src {
  t: Tensor;
  scale?: Float32Array;
  shift?: Float32Array;
  /** LeakyReLU negative slope, applied after scale/shift. */
  slope?: number;
  plus?: Src;
  up?: { out: Dims; alignCorners: boolean };
}

/** Per-channel statistics of a raw tensor, reduced exactly over all voxels. */
export interface ChannelStats {
  count: number;
  mean: Float64Array;
  /** Sum of squared deviations from the mean. */
  m2: Float64Array;
}

export interface ConvParams {
  /** Inputs concatenated along channels, in order (torch.cat semantics). */
  srcs: Src[];
  weight: Weight;
  cout: number;
  k: 1 | 3;
  stride: 1 | 2;
  bias?: Float32Array;
  /** out = alpha · (conv + bias) + plus */
  alpha?: number;
  plus?: Src;
  stats?: boolean;
}

export interface ConvResult {
  out: Tensor;
  stats?: ChannelStats;
}

export interface BackendInfo {
  name: "cpu" | "webgpu";
  detail: string;
  /** Storage type of activations. */
  storage: "f32" | "f16";
  /** CPU threads that run the convolutions (CPU back ends only). */
  threads?: number;
}

export interface Backend {
  readonly info: BackendInfo;
  /** Upload a CDHW (PyTorch order) float array. */
  upload(data: Float32Array, shape: Shape): Promise<Tensor>;
  /** Download as CDHW (PyTorch order). */
  download(t: Tensor): Promise<Float32Array>;
  /** Conv weight in PyTorch layout [cout, cin, k, k, k]. */
  weight(data: Float32Array, cout: number, cin: number, k: 1 | 3): Promise<Weight>;
  conv(p: ConvParams): Promise<ConvResult>;
  /** Evaluate a lazy value into a new tensor. */
  materialise(src: Src): Promise<Tensor>;
  avgPool2(src: Src): Promise<Tensor>;
  /** Depthwise Gaussian (SimCortex GaussianFilter: truncate, replicate padding). */
  gaussian(t: Tensor, sigma: number, truncate: number): Promise<Tensor>;
  /** Scaling and squaring of a 3-channel SVF in voxel units (IJK). */
  integrate(svf: Tensor, nSteps: number): Promise<Tensor>;
  /** Trilinear (border) sampling of a 3-channel field at IJK points; returns N×3. */
  sampleAt(field: Tensor, pts: Float32Array): Promise<Float32Array>;
  /** Channel argmax of a value (first maximum wins, as torch.argmax). */
  argmax(src: Src): Promise<Uint8Array>;
  release(x: Tensor | Weight): void;
  /** Bytes currently allocated for tensors, and the peak since the last reset. */
  memory(): { current: number; peak: number };
  resetPeak(): void;
  dispose(): void;
}

export function convOutDims(d: Dims, k: 1 | 3, stride: 1 | 2): Dims {
  const p = k === 3 ? 1 : 0;
  return d.map((n) => Math.floor((n + 2 * p - k) / stride) + 1) as Dims;
}

export function srcDims(s: Src): Dims {
  return s.up ? s.up.out : [s.t.shape.d, s.t.shape.h, s.t.shape.w];
}

export function srcChannels(s: Src): number {
  return s.t.shape.c;
}

export function sameDims(a: Dims, b: Dims): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** Validate that a lazy value is well-formed (shapes and chain agree). */
export function checkSrc(s: Src): void {
  const c = s.t.shape.c;
  if (s.scale && s.scale.length !== c) throw new Error("scale length != channels");
  if (s.shift && s.shift.length !== c) throw new Error("shift length != channels");
  if (s.plus) {
    if (s.plus.up) throw new Error("plus may not be upsampled");
    const pd = srcDims(s.plus);
    if (s.plus.t.shape.c !== c || !sameDims(pd, [s.t.shape.d, s.t.shape.h, s.t.shape.w])) throw new Error("plus shape mismatch");
    checkSrc(s.plus);
  }
}
