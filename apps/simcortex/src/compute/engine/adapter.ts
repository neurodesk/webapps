/**
 * WebGPU adapter and device selection, shared by the page's device probe, the
 * pipeline worker and the engine.
 *
 * Core feature level first; if there is no core adapter, the compatibility
 * feature level. Browsers expose a GPU only in compatibility mode when it is
 * reachable just through OpenGL ES, e.g. Chrome on Linux without Vulkan, where
 * Dawn's OpenGL ES backend runs on ANGLE. The engine's kernels need only
 * storage buffers, uniforms and compute shaders, which compatibility mode
 * keeps. Its lower default limits are lifted to what the adapter really
 * supports, and checked against the engine's needs.
 */

export type FeatureLevel = "core" | "compatibility";

/** What the engine's kernels need (webgpu.ts, wgsl.ts). */
export const ENGINE_NEEDS = {
  /** Eval kernel: output + 2 per lazy-chain member, chains of at most 3. */
  maxStorageBuffersPerShaderStage: 7,
  /** Every other kernel uses 64 threads; the statistics kernel adapts down to this. */
  maxComputeInvocationsPerWorkgroup: 64,
  maxComputeWorkgroupSizeX: 64,
} as const;

export interface AdapterLimitsLike {
  maxBufferSize: number;
  maxStorageBufferBindingSize: number;
  maxStorageBuffersPerShaderStage: number;
  maxComputeInvocationsPerWorkgroup: number;
  maxComputeWorkgroupSizeX: number;
  maxComputeWorkgroupStorageSize: number;
}

export interface AdapterLike {
  info?: { vendor?: string; architecture?: string; description?: string; device?: string; isFallbackAdapter?: boolean };
  features: { has(name: string): boolean };
  limits: AdapterLimitsLike;
}

export interface GpuLike<A> {
  requestAdapter(options?: Record<string, unknown>): Promise<A | null>;
}

export interface AdapterChoice<A> {
  adapter: A;
  featureLevel: FeatureLevel;
}

/**
 * The best adapter: the high-performance core adapter, else a compatibility
 * adapter (upgraded to core when it supports "core-features-and-limits").
 * `skipCore` (development test flag only) simulates a machine without one.
 */
export async function requestBestAdapter<A extends AdapterLike>(gpu: GpuLike<A>, opts: { skipCore?: boolean } = {}): Promise<AdapterChoice<A> | null> {
  if (!opts.skipCore) {
    const core = await gpu.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
    if (core) return { adapter: core, featureLevel: "core" };
  }
  // `featureLevel` is the standard option; `compatibilityMode` is its earlier name in Chrome.
  const compat = await gpu.requestAdapter({ powerPreference: "high-performance", featureLevel: "compatibility", compatibilityMode: true }).catch(() => null);
  if (!compat) return null;
  return { adapter: compat, featureLevel: compat.features.has("core-features-and-limits") ? "core" : "compatibility" };
}

/** Which of the engine's needs the adapter cannot meet (empty when it can run the engine). */
export function unmetNeeds(l: AdapterLimitsLike): string[] {
  return (Object.keys(ENGINE_NEEDS) as (keyof typeof ENGINE_NEEDS)[]).filter((k) => l[k] < ENGINE_NEEDS[k]).map((k) => `${k} ${l[k]} < ${ENGINE_NEEDS[k]}`);
}

/** Workgroup size of the statistics reduction: 256, or the largest power of two the device allows. */
export function statsWorkgroupSize(l: Pick<AdapterLimitsLike, "maxComputeInvocationsPerWorkgroup" | "maxComputeWorkgroupSizeX" | "maxComputeWorkgroupStorageSize">): number {
  const cap = Math.min(256, l.maxComputeInvocationsPerWorkgroup, l.maxComputeWorkgroupSizeX, Math.floor(l.maxComputeWorkgroupStorageSize / 4));
  let wg = 1;
  while (wg * 2 <= cap) wg *= 2;
  return wg;
}

/**
 * Device descriptor: the adapter's own limits wherever the engine benefits
 * (compatibility mode's defaults would be too low), and core features when a
 * compatibility adapter offers them.
 */
export function deviceDescriptor(adapter: AdapterLike): { requiredLimits: Record<string, number>; requiredFeatures: string[] } {
  const l = adapter.limits;
  return {
    requiredLimits: {
      maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
      maxBufferSize: l.maxBufferSize,
      maxStorageBuffersPerShaderStage: Math.min(l.maxStorageBuffersPerShaderStage, 10),
      maxComputeInvocationsPerWorkgroup: Math.min(l.maxComputeInvocationsPerWorkgroup, 256),
      maxComputeWorkgroupSizeX: Math.min(l.maxComputeWorkgroupSizeX, 256),
      maxComputeWorkgroupStorageSize: Math.min(l.maxComputeWorkgroupStorageSize, 16384),
    },
    requiredFeatures: adapter.features.has("core-features-and-limits") ? ["core-features-and-limits"] : [],
  };
}

/** Development builds only: `?test-compat-only` hides core adapters (browser tests of the compatibility path). */
export function compatOnlyTestFlag(): boolean {
  return import.meta.env.DEV && typeof location !== "undefined" && new URLSearchParams(location.search).has("test-compat-only");
}
