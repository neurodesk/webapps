// @vitest-environment node
/** Engine unit tests that need no golden data (they run in CI). */
import { describe, expect, it, vi } from "vitest";
import { Arena } from "./arena";
import { CpuBackend } from "./cpu";
import { axisMap } from "./cpuKernels";
import { normAffine, StatsAccumulator } from "./norm";
import { GpuFailureError, WebGpuBackend } from "./webgpu";

describe("cpu engine basics", () => {
  it("3×3×3 conv of a delta reproduces the flipped kernel", async () => {
    const be = new CpuBackend();
    const x = new Float32Array(125);
    x[2 * 25 + 2 * 5 + 2] = 1;
    const k = new Float32Array(27).map((_, i) => i + 1);
    const t = await be.upload(x, { c: 1, d: 5, h: 5, w: 5 });
    const w = await be.weight(k, 1, 1, 3);
    const { out } = await be.conv({ srcs: [{ t }], weight: w, cout: 1, k: 3, stride: 1 });
    const y = await be.download(out);
    for (let dz = 0; dz < 3; dz++)
      for (let dy = 0; dy < 3; dy++)
        for (let dx = 0; dx < 3; dx++) expect(y[(1 + dz) * 25 + (1 + dy) * 5 + 1 + dx]).toBe(k[(2 - dz) * 9 + (2 - dy) * 3 + (2 - dx)]);
  });

  it("tracks memory and releases tensors and weights", async () => {
    const be = new CpuBackend();
    const t = await be.upload(new Float32Array(8), { c: 1, d: 2, h: 2, w: 2 });
    const w = await be.weight(new Float32Array(1), 1, 1, 1);
    expect(be.memory().current).toBe(36);
    be.release(t);
    expect(be.memory().current).toBe(4);
    be.release(w);
    expect(be.memory()).toEqual({ current: 0, peak: 36 });
  });

  it("reclaims released weight storage back into the shared arena", async () => {
    const arena = new Arena();
    class ArenaCpuBackend extends CpuBackend {
      protected override floats(n: number): Float32Array {
        return arena.alloc(n);
      }
      protected override recycle(a: Float32Array): void {
        arena.release(a);
      }
    }
    const be = new ArenaCpuBackend();
    const w = await be.weight(new Float32Array(27), 1, 1, 3);
    expect(arena.reservedBytes).toBeGreaterThan(0);
    const freeBefore = arena.freeBytes;
    be.release(w);
    expect(be.memory().current).toBe(0);
    expect(arena.freeBytes).toBeGreaterThan(freeBefore);
    expect(arena.freeBytes).toBe(arena.reservedBytes);
  });

  it("classifies failed WebGPU readback as GpuFailureError and destroys the staging buffer", async () => {
    const destroy = vi.fn();
    const unmap = vi.fn();
    const stagingBuf = {
      mapAsync: vi.fn().mockRejectedValue(new Error("buffer map aborted")),
      getMappedRange: vi.fn(),
      unmap,
      destroy,
    };
    const fakeDevice = {
      limits: {
        maxStorageBufferBindingSize: 128 << 20,
        maxBufferSize: 128 << 20,
        maxComputeWorkgroupsPerDimension: 65535,
        maxComputeInvocationsPerWorkgroup: 256,
        maxComputeWorkgroupSizeX: 256,
      },
      lost: new Promise(() => {}),
      addEventListener: vi.fn(),
      createBuffer: vi.fn((desc: { usage: number }) => ((desc.usage & 0x1) ? stagingBuf : { destroy: vi.fn() })),
      createCommandEncoder: vi.fn(() => ({ copyBufferToBuffer: vi.fn(), finish: vi.fn(() => ({})) })),
      queue: { writeBuffer: vi.fn(), submit: vi.fn() },
      destroy: vi.fn(),
    };
    const fakeAdapter = {
      info: { vendor: "test", architecture: "mock", description: "mock gpu" },
      features: new Set(),
      limits: {
        maxStorageBufferBindingSize: 128 << 20,
        maxBufferSize: 128 << 20,
        maxStorageBuffersPerShaderStage: 8,
        maxComputeWorkgroupSizeX: 256,
        maxComputeInvocationsPerWorkgroup: 256,
        maxComputeWorkgroupStorageSize: 16384,
      },
      requestDevice: vi.fn().mockResolvedValue(fakeDevice),
    };
    const originalNav = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      value: { gpu: {} },
      configurable: true,
    });
    try {
      const be = await WebGpuBackend.create({ adapter: fakeAdapter as unknown as GPUAdapter });
      const tensor = await be.upload(new Float32Array(8), { c: 1, d: 2, h: 2, w: 2 });
      await expect(be.download(tensor)).rejects.toThrow(GpuFailureError);
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: originalNav, configurable: true });
    }
  });

  it("chunked materialise and pooling equal whole-tensor evaluation", async () => {
    const shape = { c: 3, d: 7, h: 6, w: 5 };
    const n = 3 * 7 * 6 * 5;
    const rnd = (seed: number) => new Float32Array(n).map((_, i) => Math.sin(i * 12.9898 + seed) * 4);
    const run = async (be: CpuBackend) => {
      const a = await be.upload(rnd(1), shape);
      const b = await be.upload(rnd(2), shape);
      const src = { t: a, scale: new Float32Array([1.5, -0.5, 2]), shift: new Float32Array([0.1, 0.2, -0.3]), slope: 0.01, plus: { t: b, scale: new Float32Array([0.5, 0.5, 0.5]) } };
      const m = await be.download(await be.materialise(src));
      const up = await be.download(await be.materialise({ t: a, slope: 0.2, up: { out: [14, 12, 10] as [number, number, number], alignCorners: false } }));
      const p = await be.download(await be.avgPool2({ ...src, t: a }));
      return [m, up, p];
    };
    const whole = await run(new CpuBackend());
    const chunked = await run(new CpuBackend({ regionBytes: 1 }));
    for (let i = 0; i < whole.length; i++) expect([...chunked[i]!]).toEqual([...whole[i]!]);
  });

  it("chunked statistics equal the one-pass statistics", () => {
    const xs = Array.from({ length: 1000 }, (_, i) => Math.sin(i) * 5 + 3);
    const acc = new StatsAccumulator(1);
    for (let s = 0; s < 1000; s += 137) {
      const part = xs.slice(s, s + 137);
      const m = part.reduce((a, b) => a + b, 0) / part.length;
      acc.addChunk(part.length, [m], [part.reduce((a, b) => a + (b - m) ** 2, 0)]);
    }
    const r = acc.result();
    const mean = xs.reduce((a, b) => a + b, 0) / 1000;
    expect(r.mean[0]).toBeCloseTo(mean, 12);
    expect(r.m2[0]).toBeCloseTo(xs.reduce((a, b) => a + (b - mean) ** 2, 0), 9);
  });

  it("group norm pools channel statistics", () => {
    const stats = { count: 10, mean: new Float64Array([0, 2]), m2: new Float64Array([10, 10]) };
    const { scale, shift } = normAffine(stats, new Float32Array([1, 1]), new Float32Array([0, 0]), 1, 0);
    // pooled mean 1, variance (20 + 10·1 + 10·1)/20 = 2
    expect(scale[0]).toBeCloseTo(1 / Math.sqrt(2), 6);
    expect(shift[1]).toBeCloseTo(-1 / Math.sqrt(2), 6);
  });

  it("trilinear axis maps follow PyTorch (align_corners False clamps at 0)", () => {
    const m = axisMap(4, 8, false);
    expect([...m.i0]).toEqual([0, 0, 0, 1, 1, 2, 2, 3]);
    expect(m.l1[0]).toBe(0);
    expect(m.l1[2]).toBeCloseTo(0.75, 7);
    expect(m.i1[7]).toBe(3);
    const t = axisMap(4, 7, true);
    expect(t.i0[6]).toBe(3);
    expect(t.l1[6]).toBe(0);
  });
});
