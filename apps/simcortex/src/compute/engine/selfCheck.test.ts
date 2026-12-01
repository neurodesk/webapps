// @vitest-environment node
/** The GPU self-check passes a correct back end and catches wrong or failing kernels. */
import { describe, expect, it } from "vitest";
import { CpuBackend } from "./cpu";
import { selfCheck } from "./selfCheck";
import type { ConvParams, ConvResult, Src, Tensor } from "./types";

/** A back end with one subtly wrong kernel, as a shader-compiler bug would produce. */
class Faulty extends CpuBackend {
  constructor(private readonly fault: "conv-stride2" | "upsample" | "throws") {
    super();
  }
  override async conv(p: ConvParams): Promise<ConvResult> {
    const r = await super.conv(p);
    if (this.fault === "conv-stride2" && p.stride === 2) {
      const d = await this.download(r.out);
      d[5] += 0.05; // one wrong voxel
      this.release(r.out);
      return { ...r, out: await this.upload(d, r.out.shape) };
    }
    if (this.fault === "throws") throw new Error("device lost");
    return r;
  }
  override async materialise(s: Src): Promise<Tensor> {
    const t = await super.materialise(s);
    if (this.fault !== "upsample" || !s.up?.alignCorners) return t;
    const d = await this.download(t);
    let k = 0;
    for (let i = 1; i < d.length; i++) if (Math.abs(d[i]!) > Math.abs(d[k]!)) k = i;
    d[k] *= 1.01; // 1 % off at one voxel
    this.release(t);
    return this.upload(d, t.shape);
  }
}

describe("GPU self-check", () => {
  it("passes a correct back end (error 0 against the CPU reference) and leaks nothing", async () => {
    const be = new CpuBackend();
    const r = await selfCheck(be);
    expect(r).toMatchObject({ passed: true, maxError: 0, failed: [] });
    expect(be.memory().current).toBe(0);
  });

  it("catches one wrong voxel in a strided convolution", async () => {
    const r = await selfCheck(new Faulty("conv-stride2"));
    expect(r.passed).toBe(false);
    expect(r.failed).toContain("conv3x3 stride 2 (alpha, plus)");
  });

  it("catches a 1 % error at one voxel in one upsampling mode", async () => {
    const r = await selfCheck(new Faulty("upsample"));
    expect(r.passed).toBe(false);
    expect(r.failed).toEqual(["trilinear upsampling (alignCorners true)"]);
  });

  it("fails (does not throw) when the back end errors", async () => {
    const r = await selfCheck(new Faulty("throws"));
    expect(r.passed).toBe(false);
    expect(r.failed[0]).toMatch(/device lost/);
  });
});
