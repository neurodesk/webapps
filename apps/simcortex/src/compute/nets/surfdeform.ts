/**
 * SimCortex deformation network (reference: simcortex/deform/models/surfdeform.py):
 * DualMUNetV2 (MRI and geometry encoders, GroupNorm, residual blocks,
 * sigmoid-gated geometry injection, trilinear ×2 align_corners=True decoder,
 * four SVF heads) followed by, per SVF: Gaussian smoothing (σ, truncate 2,
 * replicate), scaling-and-squaring integration and vertex sampling.
 */
import type { Backend, Dims, Src, Tensor } from "../engine/types";
import { convBias, convNormAct, dimsOf, releaseSrc, upsampled, WeightCache, type WeightSource } from "./layers";
import type { Progress } from "./unet";

export interface SurfDeformConfig {
  /** GroupNorm group cap (gn_groups). */
  gnGroups: number;
  /** Learned geometry depth (geom_depth), 1..6. */
  geomDepth: number;
  sigma: number;
  nSteps: number;
}

export const SIMCORTEX_DEFORM: SurfDeformConfig = { gnGroups: 8, geomDepth: 6, sigma: 1, nSteps: 8 };

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const STRIDES = [1, 1, 2, 2, 2, 1] as const;

export class SurfDeformNet {
  private readonly wc: WeightCache;

  constructor(
    private readonly be: Backend,
    private readonly ws: WeightSource,
    readonly cfg: SurfDeformConfig = SIMCORTEX_DEFORM,
  ) {
    for (const k of ["munet.m1.0.conv.weight", "munet.g1.0.conv.weight", "munet.f6.gate_logit", "munet.flow4.bias"])
      if (!ws.has(k)) throw new Error(`deformation weights are missing ${k}`);
    if (cfg.geomDepth < 1 || cfg.geomDepth > 6) throw new Error("geomDepth must be 1..6");
    this.wc = new WeightCache(be, ws);
  }

  private gn(): { groups: number } {
    return { groups: this.cfg.gnGroups };
  }

  /**
   * ConvGNAct + ResBlock3D (one encoder/decoder stage), materialised so that a
   * stage output holds one tensor instead of the residual pair. `release` is
   * called once the stage input is no longer needed (after the first conv).
   */
  private async stage(key: string, srcs: Src[], stride: 1 | 2, release: () => void = () => {}): Promise<Src> {
    const a = await convNormAct(this.be, this.wc, srcs, `${key}.0.conv.weight`, `${key}.0.gn`, stride, this.gn());
    release();
    const h = await convNormAct(this.be, this.wc, [a], `${key}.1.b1.conv.weight`, `${key}.1.b1.gn`, 1, this.gn());
    const r = await convNormAct(this.be, this.wc, [h], `${key}.1.b2.conv.weight`, `${key}.1.b2.gn`, 1, this.gn(), a);
    releaseSrc(this.be, h);
    const out = await this.be.materialise(r);
    releaseSrc(this.be, r); // the b2 output and the residual a
    return { t: out };
  }

  /** f = m + sigmoid(gate) · proj(g), materialised. */
  private async inject(key: string, m: Src, g: Src): Promise<Src> {
    return convBias(this.be, this.wc, [g], `${key}.proj`, { alpha: sigmoid(this.wc.scalar(`${key}.gate_logit`)), plus: m });
  }

  /** ×2 trilinear (align_corners=True) as a lazy value, fused into its consumer. */
  private up(s: Src): Src {
    return upsampled(s, dimsOf(s).map((v) => 2 * v) as Dims, true);
  }

  /** Progress steps of svfs(): encoders, fusion, decoder and the four flows. */
  networkSteps(): number {
    return 6 + this.cfg.geomDepth + 6 + 5 + 4;
  }

  /** The four SVFs (3 channels each, full resolution, IJK voxel units). */
  async svfs(vol: Tensor, progress?: Progress): Promise<Tensor[]> {
    const be = this.be;
    if (vol.shape.c < 2) throw new Error("deformation input needs [MRI, geometry] channels");
    if ([vol.shape.d, vol.shape.h, vol.shape.w].some((v) => v % 8 !== 0)) throw new Error("deformation input dims must be divisible by 8");
    const total = this.networkSteps();
    let n = 0;
    const tick = (s: string) => progress?.(s, ++n, total);

    // MRI = channel 0, geometry = the rest.
    const [mri, geom] = await this.splitChannels(vol);

    // Encoders and fusion, streamed level by level: a level's encoder outputs
    // are released as soon as the next level has consumed them.
    const f: Src[] = [];
    let m: Src = { t: mri };
    let g: Src = { t: geom };
    for (let i = 0; i < 6; i++) {
      const pm = m;
      m = await this.stage(`munet.m${i + 1}`, [pm], STRIDES[i]!, () => releaseSrc(be, pm));
      tick(`m${i + 1}`);
      const pg = g;
      if (i < this.cfg.geomDepth) {
        g = await this.stage(`munet.g${i + 1}`, [pg], STRIDES[i]!, () => releaseSrc(be, pg));
        tick(`g${i + 1}`);
      } else if (STRIDES[i] === 2) {
        g = { t: await be.avgPool2(pg) };
        releaseSrc(be, pg);
      }
      f.push(await this.inject(`munet.f${i + 1}`, m, g));
      tick(`f${i + 1}`);
    }
    releaseSrc(be, m);
    releaseSrc(be, g);

    // Decoder; upsampling and concatenation are fused into the consuming conv.
    const [f1, f2, f3, f4, f5, f6] = f as [Src, Src, Src, Src, Src, Src];
    const both = (a: Src, b: Src) => () => {
      releaseSrc(be, a);
      releaseSrc(be, b);
    };
    const d5 = await this.stage("munet.d5", [f6, f5], 1, both(f6, f5));
    tick("d5");
    const d4 = await this.stage("munet.d4", [this.up(d5), f4], 1, both(d5, f4));
    tick("d4");
    const flow1 = await convBias(be, this.wc, [d4], "munet.flow1");
    const svf1a = await be.materialise(this.up(flow1));
    releaseSrc(be, flow1);
    const svf1 = await be.materialise(this.up({ t: svf1a }));
    be.release(svf1a);
    tick("svf1");

    const d3 = await this.stage("munet.d3", [this.up(d4), f3], 1, both(d4, f3));
    tick("d3");
    const flow2 = await convBias(be, this.wc, [d3], "munet.flow2");
    const svf2 = await be.materialise(this.up(flow2));
    releaseSrc(be, flow2);
    tick("svf2");

    const d2 = await this.stage("munet.d2", [this.up(d3), f2], 1, both(d3, f2));
    tick("d2");
    const svf3 = await convBias(be, this.wc, [d2], "munet.flow3");
    tick("svf3");

    const d1 = await this.stage("munet.d1", [d2, f1], 1, both(d2, f1));
    tick("d1");
    const svf4 = await convBias(be, this.wc, [d1], "munet.flow4");
    releaseSrc(be, d1);
    tick("svf4");
    return [svf1, svf2, svf3.t, svf4.t];
  }

  /**
   * Deform IJK vertices (N×3, flat) through the four SVFs, in order.
   * Progress is one monotonic count over the network steps and then the four
   * smoothing → integration → sampling steps, so the deformation never reports
   * completion before the vertices are final.
   */
  async deform(vol: Tensor, verts: Float32Array, progress?: Progress): Promise<Float32Array> {
    const net = this.networkSteps();
    const total = net + 4;
    const svfs = await this.svfs(vol, progress && ((step, done) => progress(step, done, total)));
    const v = verts.slice();
    for (let i = 0; i < svfs.length; i++) {
      const smooth = await this.be.gaussian(svfs[i]!, this.cfg.sigma, 2);
      this.be.release(svfs[i]!);
      const phi = await this.be.integrate(smooth, this.cfg.nSteps);
      this.be.release(smooth);
      const dv = await this.be.sampleAt(phi, v);
      this.be.release(phi);
      for (let j = 0; j < v.length; j++) v[j] = Math.fround(v[j]! + dv[j]!);
      progress?.(`integrate ${i + 1}`, net + i + 1, total);
    }
    return v;
  }

  private async splitChannels(vol: Tensor): Promise<[Tensor, Tensor]> {
    const C = vol.shape.c;
    const pick = async (from: number, count: number) => {
      const w = new Float32Array(count * C);
      for (let i = 0; i < count; i++) w[i * C + from + i] = 1;
      const wt = await this.be.weight(w, count, C, 1);
      const { out } = await this.be.conv({ srcs: [{ t: vol }], weight: wt, cout: count, k: 1, stride: 1 });
      this.be.release(wt);
      return out;
    };
    return [await pick(0, 1), await pick(1, C - 1)];
  }

  dispose(): void {
    this.wc.dispose();
  }
}
