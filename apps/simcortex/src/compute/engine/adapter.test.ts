// @vitest-environment node
/** Adapter selection: core first, then compatibility mode (a GPU reachable only through OpenGL ES). */
import { describe, expect, it } from "vitest";
import { deviceDescriptor, ENGINE_NEEDS, requestBestAdapter, statsWorkgroupSize, unmetNeeds, type AdapterLike } from "./adapter";

const limits = { maxBufferSize: 2 ** 31, maxStorageBufferBindingSize: 2 ** 30, maxStorageBuffersPerShaderStage: 16, maxComputeInvocationsPerWorkgroup: 1024, maxComputeWorkgroupSizeX: 1024, maxComputeWorkgroupStorageSize: 49152 };
const fakeAdapter = (name: string, features: string[] = []): AdapterLike & { name: string } => ({ name, features: new Set(features), limits: { ...limits } });

/** A fake navigator.gpu that answers core and compatibility requests separately. */
function gpu(core: AdapterLike | null, compat: AdapterLike | null) {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    requestAdapter: async (o: Record<string, unknown> = {}) => {
      calls.push(o);
      return o.featureLevel === "compatibility" ? compat : core;
    },
  };
}

describe("requestBestAdapter", () => {
  it("prefers the core adapter", async () => {
    const g = gpu(fakeAdapter("core"), fakeAdapter("compat"));
    const c = await requestBestAdapter(g);
    expect(c?.featureLevel).toBe("core");
    expect((c?.adapter as unknown as { name: string }).name).toBe("core");
    expect(g.calls).toEqual([{ powerPreference: "high-performance" }]);
  });

  it("finds a GPU exposed only in compatibility mode (regression: Linux/ANGLE-OpenGL ES, no Vulkan)", async () => {
    const g = gpu(null, fakeAdapter("NVIDIA via OpenGL ES"));
    const c = await requestBestAdapter(g);
    expect(c?.featureLevel).toBe("compatibility");
    expect((c?.adapter as unknown as { name: string }).name).toBe("NVIDIA via OpenGL ES");
    expect(g.calls[1]).toMatchObject({ featureLevel: "compatibility", compatibilityMode: true, powerPreference: "high-performance" });
  });

  it("treats a compatibility adapter that offers core features as core", async () => {
    const c = await requestBestAdapter(gpu(null, fakeAdapter("x", ["core-features-and-limits"])));
    expect(c?.featureLevel).toBe("core");
  });

  it("returns null only when neither feature level has an adapter; survives a throwing request", async () => {
    expect(await requestBestAdapter(gpu(null, null))).toBeNull();
    const throwing = { requestAdapter: async () => { throw new Error("gpu process crashed"); } };
    expect(await requestBestAdapter(throwing)).toBeNull();
  });

  it("skipCore (development test flag) goes straight to compatibility mode", async () => {
    const c = await requestBestAdapter(gpu(fakeAdapter("core"), fakeAdapter("compat")), { skipCore: true });
    expect(c?.featureLevel).toBe("compatibility");
  });
});

describe("device descriptor and engine needs", () => {
  it("requests the adapter's real limits (compatibility defaults would be too low), capped where the engine needs no more", () => {
    const d = deviceDescriptor(fakeAdapter("x"));
    expect(d.requiredLimits).toEqual({
      maxStorageBufferBindingSize: 2 ** 30,
      maxBufferSize: 2 ** 31,
      maxStorageBuffersPerShaderStage: 10,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupStorageSize: 16384,
    });
    expect(d.requiredFeatures).toEqual([]);
    expect(deviceDescriptor(fakeAdapter("x", ["core-features-and-limits"])).requiredFeatures).toEqual(["core-features-and-limits"]);
  });

  it("names unmet needs; compatibility-mode defaults alone (4 storage buffers) are not enough", () => {
    expect(unmetNeeds(limits)).toEqual([]);
    expect(unmetNeeds({ ...limits, maxStorageBuffersPerShaderStage: 4 })).toEqual([`maxStorageBuffersPerShaderStage 4 < ${ENGINE_NEEDS.maxStorageBuffersPerShaderStage}`]);
  });

  it("statistics workgroup: 256, or the largest power of two the device allows", () => {
    expect(statsWorkgroupSize(limits)).toBe(256);
    expect(statsWorkgroupSize({ ...limits, maxComputeInvocationsPerWorkgroup: 128, maxComputeWorkgroupSizeX: 128 })).toBe(128);
    expect(statsWorkgroupSize({ ...limits, maxComputeInvocationsPerWorkgroup: 192 })).toBe(128);
  });
});
