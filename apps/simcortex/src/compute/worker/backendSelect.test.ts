// @vitest-environment node
/** The worker's GPU-first back-end choice: WebGPU on hardware; CPU pool, then one thread, only as fallbacks. */
import { describe, expect, it } from "vitest";
import type { Backend } from "../engine/types";
import { chooseBackend, SetupTimeout, withTimeout, type AdapterLike, type BackendFactories } from "./backendSelect";

const fake = (name: string) => ({ info: { name, detail: name, storage: "f32" }, dispose: () => {} }) as unknown as Backend;
const adapter = (fallback = false, bind = 2 ** 30, storageBuffers = 10): AdapterLike => ({
  info: { isFallbackAdapter: fallback },
  features: { has: () => false },
  limits: { maxBufferSize: bind, maxStorageBufferBindingSize: bind, maxStorageBuffersPerShaderStage: storageBuffers, maxComputeInvocationsPerWorkgroup: 256, maxComputeWorkgroupSizeX: 256, maxComputeWorkgroupStorageSize: 16384 },
});

function factories(o: { gpuApi?: boolean; adapter?: AdapterLike | null; level?: "core" | "compatibility"; throwAdapter?: boolean; createFails?: boolean; pool?: boolean; selfCheckFails?: boolean } = {}) {
  const calls: string[] = [];
  const f: BackendFactories = {
    gpuApi: o.gpuApi ?? true,
    requestAdapter: async () => {
      calls.push("requestAdapter");
      if (o.throwAdapter) throw new Error("gpu process crashed");
      const a = o.adapter === undefined ? adapter() : o.adapter;
      return a ? { adapter: a, featureLevel: o.level ?? "core" } : null;
    },
    createWebGpu: async () => {
      calls.push("createWebGpu");
      if (o.createFails) throw new Error("requestDevice failed");
      return fake("webgpu");
    },
    selfCheck: async () => (calls.push("selfCheck"), o.selfCheckFails ? { passed: false, maxError: 0.3, failed: ["conv3x3 stride 2 (alpha, plus)"], ms: 3 } : { passed: true, maxError: 1e-6, failed: [], ms: 3 }),
    poolAvailable: () => o.pool ?? true,
    createPool: () => (calls.push("createPool"), fake("pool")),
    createCpu: () => (calls.push("createCpu"), fake("cpu")),
  };
  return { f, calls };
}

describe("chooseBackend (pipeline worker)", () => {
  it("uses WebGPU on a hardware adapter and never builds a CPU back end", async () => {
    const { f, calls } = factories();
    const c = await chooseBackend(f);
    expect(c.kind).toBe("webgpu");
    expect(c.fallbackReason).toBeNull();
    expect(calls).toEqual(["requestAdapter", "createWebGpu", "selfCheck"]);
    expect(c.selfCheck?.passed).toBe(true);
  });

  it("does not use a GPU that fails the self-check: CPU pool, with the failed kernels named", async () => {
    const c = await chooseBackend(factories({ selfCheckFails: true }).f);
    expect(c.kind).toBe("cpu-pool");
    expect(c.fallbackReason).toMatch(/wrong results in a self-check \(conv3x3 stride 2 \(alpha, plus\)\)/);
    expect(c.selfCheck?.passed).toBe(false);
  });

  it("uses a compatibility-mode GPU (no core adapter) on WebGPU, and reports the feature level", async () => {
    const c = await chooseBackend(factories({ level: "compatibility" }).f);
    expect(c.kind).toBe("webgpu");
    expect(c.featureLevel).toBe("compatibility");
    expect(c.fallbackReason).toBeNull();
  });

  it("falls back with a clear reason when the GPU's limits are below the engine's needs", async () => {
    const c = await chooseBackend(factories({ adapter: adapter(false, 2 ** 30, 4), level: "compatibility" }).f);
    expect(c.kind).toBe("cpu-pool");
    expect(c.fallbackReason).toMatch(/limits are too low for the engine \(maxStorageBuffersPerShaderStage 4 < 7\)/);
  });

  it("treats a software adapter as no GPU (unless the development test flag is set)", async () => {
    const soft = factories({ adapter: adapter(true) });
    const c = await chooseBackend(soft.f);
    expect(c.kind).toBe("cpu-pool");
    expect(c.fallbackReason).toMatch(/software WebGPU adapter/);
    expect(soft.calls).not.toContain("createWebGpu");
    expect((await chooseBackend(factories({ adapter: adapter(true) }).f, { allowSoftwareGpu: true })).kind).toBe("webgpu");
  });

  it("falls back to the CPU pool with a reason when there is no adapter or WebGPU fails", async () => {
    for (const [o, re] of [
      [{ adapter: null }, /no usable GPU adapter at either feature level/],
      [{ gpuApi: false }, /WebGPU is switched off in this browser/],
      [{ throwAdapter: true }, /not available \(gpu process crashed\)/],
      [{ createFails: true }, /could not start on this GPU \(requestDevice failed\)/],
      [{ adapter: adapter(false, 64 * 2 ** 20) }, /below WebGPU's minimum/],
    ] as const) {
      const c = await chooseBackend(factories(o).f);
      expect(c.kind).toBe("cpu-pool");
      expect(c.fallbackReason).toMatch(re);
    }
  });

  it("uses one CPU thread only when the pool is unavailable, and says so", async () => {
    const c = await chooseBackend(factories({ adapter: null, pool: false }).f);
    expect(c.kind).toBe("cpu");
    expect(c.fallbackReason).toMatch(/not cross-origin isolated/);
  });
});

describe("chooseBackend: structured reasons, identity and bounds", () => {
  const never = <T>() => new Promise<T>(() => {});
  const fast = { adapter: 20, device: 20, selfCheck: 20 };

  it("reports a stable code for every GPU fallback, keeping the legacy free text", async () => {
    const cases: [Parameters<typeof factories>[0], string][] = [
      [{ gpuApi: false }, "no-webgpu-api"],
      [{ adapter: null }, "no-adapter"],
      [{ throwAdapter: true }, "no-adapter"],
      [{ adapter: adapter(true) }, "software-adapter"],
      [{ adapter: adapter(false, 64 * 2 ** 20) }, "limits-too-small"],
      [{ adapter: adapter(false, 2 ** 30, 4) }, "limits-too-small"],
      [{ createFails: true }, "device-start-failed"],
      [{ selfCheckFails: true }, "self-check-failed"],
    ];
    for (const [o, code] of cases) {
      const c = await chooseBackend(factories(o).f);
      expect(c.kind, code).toBe("cpu-pool");
      expect(c.gpuFallback?.code, code).toBe(code);
      expect(c.fallbackReason, code).toBe(c.gpuFallback?.message);
      expect(c.cpuFallback).toBeNull();
    }
    const ok = await chooseBackend(factories().f);
    expect([ok.gpuFallback, ok.cpuFallback, ok.fallbackReason]).toEqual([null, null, null]);
  });

  it("reports the adapter exactly as WebGPU described it; empty or masked fields stay null", async () => {
    const masked: AdapterLike = { ...adapter(), info: { vendor: "nvidia", architecture: "", device: "", description: "  ", isFallbackAdapter: false } };
    const c = await chooseBackend(factories({ adapter: masked }).f);
    expect(c.adapter).toEqual({ vendor: "nvidia", architecture: null, device: null, description: null, isFallbackAdapter: false });
    expect(c.limits).toEqual({ maxBufferSize: 2 ** 30, maxStorageBufferBindingSize: 2 ** 30 });
    const none = await chooseBackend(factories({ adapter: null }).f);
    expect([none.adapter, none.limits]).toEqual([null, null]);
  });

  it("counts CPU threads from the back end", async () => {
    const f = factories({ adapter: null }).f;
    f.createPool = () => ({ info: { name: "cpu", detail: "8 threads", storage: "f32", threads: 8 }, dispose: () => {} }) as unknown as Backend;
    expect((await chooseBackend(f)).cpuThreads).toBe(8);
    const g = factories().f;
    expect((await chooseBackend(g)).cpuThreads).toBeNull();
  });

  it("a stalled adapter request, device start or self-check falls back to the CPU instead of hanging", async () => {
    const stallAdapter = factories().f;
    stallAdapter.requestAdapter = () => never();
    const a = await chooseBackend(stallAdapter, { timeoutsMs: fast });
    expect([a.kind, a.gpuFallback?.code]).toEqual(["cpu-pool", "gpu-setup-timeout"]);
    expect(a.gpuFallback?.message).toMatch(/adapter request did not finish/);

    const stallDevice = factories().f;
    stallDevice.createWebGpu = () => never();
    expect((await chooseBackend(stallDevice, { timeoutsMs: fast })).gpuFallback?.code).toBe("gpu-setup-timeout");

    let disposed = 0;
    const stallCheck = factories().f;
    stallCheck.createWebGpu = async () => ({ info: { name: "webgpu", detail: "x", storage: "f32" }, dispose: () => disposed++ }) as unknown as Backend;
    stallCheck.selfCheck = () => never();
    const c = await chooseBackend(stallCheck, { timeoutsMs: fast });
    expect([c.kind, c.gpuFallback?.code, disposed]).toEqual(["cpu-pool", "gpu-setup-timeout", 1]);
  });

  it("a GPU back end that becomes ready after its bound is disposed, never used", async () => {
    let disposed = 0;
    let resolve!: (b: Backend) => void;
    const f = factories().f;
    f.createWebGpu = () => new Promise<Backend>((r) => (resolve = r));
    const c = await chooseBackend(f, { timeoutsMs: fast });
    expect(c.kind).toBe("cpu-pool");
    resolve({ info: { name: "webgpu", detail: "late", storage: "f32" }, dispose: () => disposed++ } as unknown as Backend);
    await new Promise((r) => setTimeout(r, 0));
    expect(disposed).toBe(1);
  });

  it("default bounds are generous: far above the measured self-check (under 1 s) and normal adapter and device times", async () => {
    const { SETUP_TIMEOUTS_MS } = await import("./backendSelect");
    expect(SETUP_TIMEOUTS_MS.adapter).toBeGreaterThanOrEqual(10_000);
    expect(SETUP_TIMEOUTS_MS.device).toBeGreaterThanOrEqual(10_000);
    expect(SETUP_TIMEOUTS_MS.selfCheck).toBeGreaterThanOrEqual(30_000);
    await expect(withTimeout(never(), 5, "adapter")).rejects.toBeInstanceOf(SetupTimeout);
  });

  it("uses one CPU thread when the worker pool cannot start, with its own code", async () => {
    const { f, calls } = factories({ adapter: null });
    f.createPool = () => {
      throw new Error("Worker constructor failed");
    };
    const c = await chooseBackend(f);
    expect([c.kind, c.cpuFallback?.code]).toEqual(["cpu", "cpu-pool-start-failed"]);
    expect(c.gpuFallback?.code).toBe("no-adapter");
    expect(calls).toContain("createCpu");
  });

  it("names the missing cross-origin isolation as the single-thread reason", async () => {
    const c = await chooseBackend(factories({ adapter: null, pool: false }).f);
    expect(c.cpuFallback?.code).toBe("no-cross-origin-isolation");
  });

  it("a user-requested CPU retry never touches the GPU", async () => {
    const { f, calls } = factories();
    const c = await chooseBackend(f, { forceCpu: true });
    expect([c.kind, c.gpuFallback?.code]).toEqual(["cpu-pool", "cpu-requested"]);
    expect(calls).toEqual(["createPool"]);
  });

  it("requests the high-performance adapter (the browser and OS decide which adapter that is)", async () => {
    const { requestBestAdapter } = await import("../engine/adapter");
    const seen: unknown[] = [];
    await requestBestAdapter({ requestAdapter: async (o?: Record<string, unknown>) => (seen.push(o), adapter()) });
    expect(seen).toEqual([{ powerPreference: "high-performance" }]);
  });
});
