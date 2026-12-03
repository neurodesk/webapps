/**
 * SimCortex segmentation U-Net (reference: simcortex/seg/models/unet.py),
 * features (16, 32, 64, 128, 128), InstanceNorm3d(affine), LeakyReLU 0.2,
 * stride-2 learned downsampling, trilinear ×2 (align_corners=False) decoder.
 * Dropout is inactive at inference.
 */
import type { Backend, Dims, Src, Tensor } from "../engine/types";
import { convBias, convNormAct, dimsOf, releaseSrc, upsampled, WeightCache, type WeightSource } from "./layers";

export type Progress = (step: string, done: number, total: number) => void;

const ENCODERS = ["enc1", "enc2", "enc3", "enc4", "enc5"] as const;
const DECODERS = ["dec4", "dec3", "dec2", "dec1"] as const;
/** Convolution count, for progress reporting. */
const STEPS = 2 * (ENCODERS.length + DECODERS.length) + 2;

export class SegUnet {
  private readonly wc: WeightCache;

  constructor(
    private readonly be: Backend,
    ws: WeightSource,
  ) {
    for (const k of ["enc1.block.0.weight", "dec1.block.4.bias", "head.0.weight", "head.4.bias"])
      if (!ws.has(k)) throw new Error(`segmentation weights are missing ${k}`);
    this.wc = new WeightCache(be, ws);
  }

  private async doubleConv(key: string, srcs: Src[], stride: 1 | 2, tick: () => void): Promise<Src> {
    const a = await convNormAct(this.be, this.wc, srcs, `${key}.block.0.weight`, `${key}.block.1`, stride, "instance");
    tick();
    const b = await convNormAct(this.be, this.wc, [a], `${key}.block.3.weight`, `${key}.block.4`, 1, "instance");
    releaseSrc(this.be, a);
    tick();
    return b;
  }

  /** Logits (9 channels, raw) for an input tensor [1, D, H, W] (dims multiple of 16). */
  async logits(input: Tensor, progress?: Progress): Promise<Tensor> {
    const [D, H, W] = [input.shape.d, input.shape.h, input.shape.w];
    if (input.shape.c !== 1 || Math.min(D, H, W) < 16) throw new Error("U-Net input must be 1 channel, ≥16 voxels per axis");
    let n = 0;
    const tick = (step: string) => () => progress?.(step, ++n, STEPS);
    const skips: Src[] = [];
    let x: Src = { t: input };
    for (let i = 0; i < ENCODERS.length; i++) {
      x = await this.doubleConv(ENCODERS[i]!, [x], i === 0 ? 1 : 2, tick(ENCODERS[i]!));
      skips.push(x);
    }
    let y = skips.pop()!;
    for (const key of DECODERS) {
      const skip = skips.pop()!;
      // nn.Upsample(×2) then _resize_to(skip): a single ×2 resize when the sizes agree,
      // which the ×16 padding guarantees. A second resize is not implemented.
      const target = dimsOf(skip) as Dims;
      if (dimsOf(y).some((v, i) => 2 * v !== target[i])) throw new Error("U-Net decoder size mismatch (input not padded to ×16)");
      const up = upsampled(y, target, false);
      const next = await this.doubleConv(key, [up, skip], 1, tick(key));
      releaseSrc(this.be, y);
      releaseSrc(this.be, skip);
      y = next;
    }
    const h = await convNormAct(this.be, this.wc, [y], "head.0.weight", "head.1", 1, "instance");
    releaseSrc(this.be, y);
    tick("head")();
    const out = await convBias(this.be, this.wc, [h], "head.4");
    releaseSrc(this.be, h);
    tick("head")();
    return out.t;
  }

  /** Label volume (argmax over the 9 classes), D×H×W uint8 in IJK order. */
  async labels(input: Tensor, progress?: Progress): Promise<Uint8Array> {
    const logits = await this.logits(input, progress);
    const lab = await this.be.argmax({ t: logits });
    this.be.release(logits);
    return lab;
  }

  dispose(): void {
    this.wc.dispose();
  }
}
