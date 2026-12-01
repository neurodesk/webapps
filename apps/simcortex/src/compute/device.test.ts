// @vitest-environment node
/**
 * GPU-first prediction on the page (ADR 0013): a hardware WebGPU adapter is
 * predicted to run the networks; the CPU only without a usable GPU; "unknown"
 * when the probe times out. The prediction is advisory (the worker decides),
 * and the compute adapter is named only from WebGPU, never from WebGL.
 */
import { describe, expect, it } from "vitest";
import { cleanGpuName, computePlan, defaultPoolThreads, MIN_GPU_BINDING, planFromProbe, resetComputePlan, type DeviceProbe } from "./device";

const probe = (over: Partial<DeviceProbe["webgpu"]> = {}, rest: Partial<DeviceProbe> = {}): DeviceProbe => ({
  webgpu: { api: true, timedOut: false, available: true, fallback: false, vendor: "nvidia", architecture: "ampere", device: null, description: null, maxBufferBytes: 2 ** 31, maxInvocationsPerWorkgroup: 1024, f16: true, featureLevel: "core", unmet: [], ...over },
  viewerRenderer: "NVIDIA GeForce RTX 4070",
  cores: 16,
  memoryGB: 8,
  mobile: false,
  crossOriginIsolated: true,
  os: "windows",
  ...rest,
});

describe("planFromProbe: GPU first", () => {
  it("predicts the GPU on a hardware WebGPU adapter, named only from WebGPU's adapter info", () => {
    const p = planFromProbe(probe());
    expect([p.prediction, p.reason, p.tier]).toEqual(["gpu", "gpu", "recommended"]);
    expect(p.headline).toBe("GPU predicted: WebGPU core adapter (nvidia ampere)");
    expect(p.headline).not.toContain("RTX 4070");
  });

  it("never names the compute adapter from the WebGL renderer, even when WebGPU reports no name", () => {
    const p = planFromProbe(probe({ vendor: null, architecture: null }, { viewerRenderer: "NVIDIA RTX A6000" }));
    expect(p.headline).toBe("GPU predicted: WebGPU core adapter (unnamed adapter)");
    expect(JSON.stringify({ h: p.headline, n: p.notes })).not.toContain("A6000");
  });

  it("keeps the GPU even where the tier is lowered (low memory, phone, few cores)", () => {
    for (const rest of [{ memoryGB: 4 }, { mobile: true }, { cores: 2 }, { memoryGB: null }]) expect(planFromProbe(probe({}, rest)).prediction, JSON.stringify(rest)).toBe("gpu");
  });

  it("uses a GPU reachable only in compatibility mode (regression: Linux without Vulkan)", () => {
    const p = planFromProbe(probe({ featureLevel: "compatibility" }, { os: "linux" }));
    expect(p.prediction).toBe("gpu");
    expect(p.headline).toBe("GPU predicted: WebGPU compatibility adapter (nvidia ampere)");
  });

  it("accepts a GPU with only WebGPU's minimum limits (the engine tiles to fit)", () => {
    expect(planFromProbe(probe({ maxBufferBytes: MIN_GPU_BINDING })).prediction).toBe("gpu");
  });

  it("predicts the CPU only without a usable GPU, with a stable reason code", () => {
    const cases: [Partial<DeviceProbe["webgpu"]>, string][] = [
      [{ fallback: true, vendor: "google", architecture: "swiftshader" }, "software-adapter"],
      [{ available: false }, "no-adapter"],
      [{ api: false, available: false }, "no-webgpu-api"],
      [{ maxBufferBytes: 64 * 2 ** 20 }, "limits-too-small"],
      [{ featureLevel: "compatibility", unmet: ["maxStorageBuffersPerShaderStage 4 < 7"] }, "limits-too-small"],
    ];
    for (const [over, reason] of cases) {
      const p = planFromProbe(probe(over));
      expect([p.prediction, p.reason], reason).toEqual(["cpu", reason]);
      expect(p.headline).toBe(`CPU predicted (${reason}), 8 threads`);
    }
  });

  it("a probe timeout is 'unknown', not the CPU (the worker checks again)", () => {
    const p = planFromProbe(probe({ timedOut: true, available: false }));
    expect([p.prediction, p.reason, p.tier]).toEqual(["unknown", "probe-timeout", "recommended"]);
    expect(p.headline).toBe("GPU availability unknown (probe-timeout); CPU fallback 8 threads");
  });

  it("a software adapter counts as a GPU only with the development test flag", () => {
    expect(planFromProbe(probe({ fallback: true }), { allowSoftwareGpu: true }).prediction).toBe("gpu");
  });

  it("CPU tier: pool threads, or one thread (not recommended) without cross-origin isolation", () => {
    const pooled = planFromProbe(probe({ api: false, available: false }));
    expect([pooled.cpuThreads, pooled.tier]).toEqual([8, "slow"]);
    const single = planFromProbe(probe({ api: false, available: false }, { crossOriginIsolated: false }));
    expect([single.cpuThreads, single.tier]).toEqual([1, "not-recommended"]);
    expect(single.headline).toMatch(/1 thread$/);
    expect(single.notes.join(" ")).toMatch(/not cross-origin isolated/);
  });

  it("no plan note recommends unsafe browser flags", () => {
    for (const p of [probe({ api: false, available: false }, { os: "linux" }), probe({ available: false }), probe({ fallback: true })])
      expect(planFromProbe(p).notes.join(" ")).not.toMatch(/flags|unsafe|blocklist|Vulkan|sandbox/i);
  });
});

describe("device helpers", () => {
  it("pool threads: all but one core, 1 to 8", () => {
    expect([defaultPoolThreads(40), defaultPoolThreads(4), defaultPoolThreads(1), defaultPoolThreads(null)]).toEqual([8, 3, 1, 3]);
  });
  it("viewer renderer names from WebGL renderer strings (diagnostics only)", () => {
    expect(cleanGpuName("ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe("NVIDIA GeForce RTX 4070");
    expect(cleanGpuName("ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)")).toBe("Apple M2");
    expect(cleanGpuName("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)")).toMatch(/SwiftShader/);
    expect(cleanGpuName("Apple GPU")).toBe("Apple GPU");
    expect(cleanGpuName(null)).toBeNull();
  });
});

describe("cached prediction and Check again", () => {
  it("computePlan is cached until resetComputePlan(), which forces a new probe", async () => {
    const a = computePlan();
    expect(computePlan()).toBe(a);
    resetComputePlan();
    const b = computePlan();
    expect(b).not.toBe(a);
    expect((await b).prediction).toMatch(/^(gpu|cpu|unknown)$/);
  });
});
