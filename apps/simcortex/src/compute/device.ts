/**
 * Compute-device prediction on the page (ADR 0012 §4, ADR 0013): GPU first.
 *
 * This is advisory only. The pipeline worker makes the authoritative choice
 * when a run starts (worker/backendSelect.ts): it creates the device and runs
 * the GPU self-check, which the page does not. A hardware WebGPU adapter is
 * predicted to run the networks; otherwise the CPU worker pool (or one CPU
 * thread). A software WebGPU adapter (e.g. SwiftShader) counts as no GPU.
 *
 * Adapter identity comes only from WebGPU (`adapter.info`). The WebGL renderer
 * string describes the viewer's renderer, which may be a different GPU or
 * API, and is never used to name the compute adapter. Nothing detected here
 * is sent anywhere.
 */

import { compatOnlyTestFlag, requestBestAdapter, unmetNeeds, type FeatureLevel } from "./engine/adapter";

/** The page's prediction: "unknown" when the probe could not finish (the worker still decides). */
export type ComputePrediction = "gpu" | "cpu" | "unknown";
export type ComputeTier = "recommended" | "slow" | "not-recommended";
/** Why this prediction (codes shared with the worker's GpuFallbackCode where they overlap). */
export type PlanReason = "gpu" | "no-webgpu-api" | "no-adapter" | "software-adapter" | "limits-too-small" | "probe-timeout";

export interface DeviceProbe {
  webgpu: {
    /** `navigator.gpu` exists. */
    api: boolean;
    /** The adapter request did not settle within PROBE_TIMEOUT_MS. */
    timedOut: boolean;
    /** An adapter was returned. */
    available: boolean;
    /** The adapter is a software implementation. */
    fallback: boolean;
    /** WebGPU `adapter.info` fields; null when the browser leaves them empty (common, for privacy). */
    vendor: string | null;
    architecture: string | null;
    device: string | null;
    description: string | null;
    /** Largest single buffer the adapter allows (min of maxBufferSize and maxStorageBufferBindingSize). */
    maxBufferBytes: number | null;
    maxInvocationsPerWorkgroup: number | null;
    f16: boolean;
    /** Feature level of the adapter: core, or compatibility mode (a GPU reachable only through OpenGL ES). */
    featureLevel: FeatureLevel | null;
    /** The engine's needs the adapter's limits cannot meet (engine/adapter.ts). */
    unmet: string[];
  };
  /** The viewer's WebGL renderer (diagnostics only, never the compute adapter's name). */
  viewerRenderer: string | null;
  cores: number | null;
  memoryGB: number | null;
  mobile: boolean;
  crossOriginIsolated: boolean;
  os: "linux" | "mac" | "windows" | "other";
}

export interface ComputePlan {
  prediction: ComputePrediction;
  reason: PlanReason;
  tier: ComputeTier;
  /** CPU threads the networks would use on the CPU (the pool needs cross-origin isolation). */
  cpuThreads: number;
  /** One technical line for diagnostics and tests (data-plan); not shown as product copy. */
  headline: string;
  /** Readiness notes (memory, device type, isolation), most important first. */
  notes: string[];
  probe: DeviceProbe;
}

/** WebGPU's guaranteed minimum storage-binding size; any conformant adapter meets it (the engine tiles to fit). */
export const MIN_GPU_BINDING = 128 * 2 ** 20;

/** How long the page waits for an adapter before saying "unknown" (the worker's own bounds are longer). */
export const PROBE_TIMEOUT_MS = 3000;

/** Threads of the CPU worker pool: all but one core, at most 8 (the main thread and the pipeline worker need one). */
export function defaultPoolThreads(cores: number | null): number {
  return Math.max(1, Math.min(8, (cores || 4) - 1));
}

/** "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 …)" → "NVIDIA GeForce RTX 4070" (viewer renderer, diagnostics). */
export function cleanGpuName(renderer: string | null): string | null {
  if (!renderer) return null;
  let s = renderer.trim();
  const angle = /^ANGLE \((.*)\)$/.exec(s);
  if (angle) {
    const parts = angle[1]!.split(", ");
    s = parts[1] ?? parts[0] ?? s;
  }
  s = s
    .replace(/^ANGLE Metal Renderer: /, "")
    .replace(/ \(0x[0-9a-f]+\)/i, "")
    .replace(/ (Direct3D|vs_|OpenGL|Vulkan|Metal).*$/, "")
    .trim();
  return s || null;
}

export function planFromProbe(p: DeviceProbe, opts: { allowSoftwareGpu?: boolean } = {}): ComputePlan {
  const g = p.webgpu;
  const reason: PlanReason = !g.api
    ? "no-webgpu-api"
    : g.timedOut
      ? "probe-timeout"
      : !g.available
        ? "no-adapter"
        : g.fallback && !opts.allowSoftwareGpu
          ? "software-adapter"
          : (g.maxBufferBytes !== null && g.maxBufferBytes < MIN_GPU_BINDING) || g.unmet.length > 0
            ? "limits-too-small"
            : "gpu";
  const prediction: ComputePrediction = reason === "gpu" ? "gpu" : reason === "probe-timeout" ? "unknown" : "cpu";
  const cpuThreads = p.crossOriginIsolated ? defaultPoolThreads(p.cores) : 1;
  const threads = `${cpuThreads} thread${cpuThreads === 1 ? "" : "s"}`;
  const adapterName = [g.vendor, g.architecture].filter(Boolean).join(" ") || "unnamed adapter";
  const headline =
    prediction === "gpu"
      ? `GPU predicted: WebGPU ${g.featureLevel ?? "core"} adapter (${adapterName})`
      : prediction === "unknown"
        ? `GPU availability unknown (${reason}); CPU fallback ${threads}`
        : `CPU predicted (${reason}), ${threads}`;

  const notes: string[] = [];
  let tier: ComputeTier = prediction === "cpu" ? "slow" : "recommended";
  if (prediction !== "gpu" && !p.crossOriginIsolated) {
    tier = "not-recommended";
    notes.push("This page is not cross-origin isolated, so the processor can use only one thread (a full run could take over an hour). Open the site at its normal address (https or localhost).");
  }
  if (p.memoryGB !== null && p.memoryGB < 8) {
    tier = "not-recommended";
    notes.push(`The browser reports about ${p.memoryGB} GB of memory; a full run needs roughly 3–4 GB for this page and may be stopped by the browser.`);
  }
  if (p.mobile) {
    tier = "not-recommended";
    notes.push("Phones and tablets usually cannot finish a full run. Use a desktop or laptop computer.");
  }
  if (p.cores !== null && p.cores < 4 && tier === "recommended") {
    tier = "slow";
    notes.push(`Only ${p.cores} processor cores are available; the geometry steps will be slow.`);
  }
  return { prediction, reason, tier, cpuThreads, headline, notes, probe: p };
}

function webglRenderer(): string | null {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return null;
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    const r = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : null;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return r;
  } catch {
    return null;
  }
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export async function probeDevice(timeoutMs = PROBE_TIMEOUT_MS): Promise<DeviceProbe> {
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean }; gpu?: GPU };
  const webgpu: DeviceProbe["webgpu"] = { api: !!nav.gpu, timedOut: false, available: false, fallback: false, vendor: null, architecture: null, device: null, description: null, maxBufferBytes: null, maxInvocationsPerWorkgroup: null, f16: false, featureLevel: null, unmet: [] };
  if (nav.gpu)
    try {
      const TIMEOUT = Symbol("timeout");
      const choice = await Promise.race([requestBestAdapter(nav.gpu, { skipCore: compatOnlyTestFlag() }), new Promise<typeof TIMEOUT>((r) => setTimeout(() => r(TIMEOUT), timeoutMs))]);
      if (choice === TIMEOUT) webgpu.timedOut = true;
      else if (choice) {
        const adapter = choice.adapter;
        webgpu.featureLevel = choice.featureLevel;
        webgpu.unmet = unmetNeeds(adapter.limits);
        const info = adapter.info;
        webgpu.available = true;
        webgpu.fallback = !!info?.isFallbackAdapter;
        webgpu.vendor = text(info?.vendor);
        webgpu.architecture = text(info?.architecture);
        webgpu.device = text(info?.device);
        webgpu.description = text(info?.description);
        webgpu.maxBufferBytes = Math.min(adapter.limits.maxBufferSize, adapter.limits.maxStorageBufferBindingSize);
        webgpu.maxInvocationsPerWorkgroup = adapter.limits.maxComputeInvocationsPerWorkgroup;
        webgpu.f16 = adapter.features.has("shader-f16");
      }
    } catch {
      /* no adapter */
    }
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  return {
    webgpu,
    viewerRenderer: cleanGpuName(webglRenderer()),
    cores: typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : null,
    memoryGB: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
    mobile: !!(nav.userAgentData?.mobile ?? (coarse && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent))),
    crossOriginIsolated: typeof crossOriginIsolated !== "undefined" && crossOriginIsolated,
    os: /Android|iPhone|iPad/i.test(navigator.userAgent) ? "other" : /Linux|X11|CrOS/i.test(navigator.userAgent) ? "linux" : /Mac/i.test(navigator.userAgent) ? "mac" : /Win/i.test(navigator.userAgent) ? "windows" : "other",
  };
}

/**
 * Development builds only: `?test-software-gpu` in the page URL treats a
 * software WebGPU adapter as a GPU, so browser tests (which never get a real
 * GPU) can exercise the GPU path. Always false in production builds.
 */
export function allowSoftwareGpu(): boolean {
  return import.meta.env.DEV && typeof location !== "undefined" && new URLSearchParams(location.search).has("test-software-gpu");
}

let cached: Promise<ComputePlan> | null = null;
export function computePlan(): Promise<ComputePlan> {
  cached ??= probeDevice().then((p) => planFromProbe(p, { allowSoftwareGpu: allowSoftwareGpu() }));
  return cached;
}

/** "Check again": forget the cached prediction so the next computePlan() probes again. */
export function resetComputePlan(): void {
  cached = null;
}
