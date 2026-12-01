/**
 * Building blocks shared by the SimCortex networks, expressed on the engine
 * contract with deferred normalisation (every block returns a lazy `Src`).
 */
import { normAffine, simcortexGroups } from "../engine/norm";
import type { Backend, Dims, Src, Weight } from "../engine/types";

export interface NamedTensor {
  data: Float32Array;
  shape: number[];
}

/** A PyTorch state dict (names without a `module.` prefix). */
export interface WeightSource {
  get(name: string): NamedTensor;
  has(name: string): boolean;
}

export const LEAKY = 0.2;
export const NORM_EPS = 1e-5;

/** Release every base tensor a lazy value references. */
export function releaseSrc(be: Backend, s: Src | undefined): void {
  while (s) {
    be.release(s.t);
    s = s.plus;
  }
}

export function upsampled(s: Src, out: Dims, alignCorners: boolean): Src {
  if (s.up) throw new Error("value is already upsampled");
  return { ...s, up: { out, alignCorners } };
}

export function dimsOf(s: Src): Dims {
  return s.up ? s.up.out : [s.t.shape.d, s.t.shape.h, s.t.shape.w];
}

/** Uploads conv weights once and keeps them for repeated runs. */
export class WeightCache {
  private cache = new Map<string, Weight>();
  constructor(
    private readonly be: Backend,
    private readonly ws: WeightSource,
  ) {}

  async conv(name: string): Promise<{ w: Weight; cout: number; cin: number; k: 1 | 3 }> {
    const t = this.ws.get(name);
    const [cout, cin, k] = t.shape as [number, number, number];
    if (k !== 1 && k !== 3) throw new Error(`${name}: unsupported kernel ${k}`);
    let w = this.cache.get(name);
    if (!w) {
      w = await this.be.weight(t.data, cout, cin, k);
      this.cache.set(name, w);
    }
    return { w, cout, cin, k };
  }

  vec(name: string): Float32Array {
    return this.ws.get(name).data;
  }

  scalar(name: string): number {
    return this.ws.get(name).data[0]!;
  }

  dispose(): void {
    for (const w of this.cache.values()) this.be.release(w);
    this.cache.clear();
  }
}

/** conv (no bias) → norm (instance or group) → LeakyReLU, as a lazy value. */
export async function convNormAct(
  be: Backend,
  wc: WeightCache,
  srcs: Src[],
  convKey: string,
  normKey: string,
  stride: 1 | 2,
  norm: "instance" | { groups: number },
  plus?: Src,
): Promise<Src> {
  const { w, cout, k } = await wc.conv(convKey);
  const { out, stats } = await be.conv({ srcs, weight: w, cout, k, stride, stats: true });
  const groups = norm === "instance" ? cout : simcortexGroups(cout, norm.groups);
  const { scale, shift } = normAffine(stats!, wc.vec(`${normKey}.weight`), wc.vec(`${normKey}.bias`), groups, NORM_EPS);
  return { t: out, scale, shift, slope: LEAKY, plus };
}

/** Plain conv with bias (flow heads, 1×1 heads) → raw tensor as a value. */
export async function convBias(be: Backend, wc: WeightCache, srcs: Src[], key: string, opts: { alpha?: number; plus?: Src } = {}): Promise<Src> {
  const { w, cout, k } = await wc.conv(`${key}.weight`);
  const { out } = await be.conv({ srcs, weight: w, cout, k, stride: 1, bias: wc.vec(`${key}.bias`), alpha: opts.alpha, plus: opts.plus });
  return { t: out };
}
