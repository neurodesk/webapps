/**
 * Back-end choice inside the pipeline worker (ADR 0013): GPU first. The worker
 * always tries WebGPU on a hardware adapter, whatever the page predicted (the
 * page's probe can time out), and falls back to the CPU worker pool, then one
 * CPU thread, only when no usable GPU is found. The worker's choice is
 * authoritative; it is reported to the page and recorded in the provenance.
 *
 * Every fallback carries a stable code (GpuFallbackCode, CpuFallbackCode) for
 * the interface and the provenance, and the original free-text reason for
 * backward compatibility (`compute_backend_fallback_reason`).
 *
 * Each GPU setup step is bounded (SETUP_TIMEOUTS_MS). A step that does not
 * finish in time is treated like a failure of that step: the run continues on
 * the CPU, and a GPU back end that becomes ready later is disposed.
 */
import type { Backend } from "../engine/types";
import { MIN_GPU_BINDING } from "../device";
import { unmetNeeds, type AdapterChoice, type AdapterLike, type FeatureLevel } from "../engine/adapter";
import type { SelfCheckResult } from "../engine/selfCheck";

export type BackendKind = "webgpu" | "cpu-pool" | "cpu";

/** Why the GPU was not used (stable codes, documented in docs/architecture/browser-only-compute.md §4). */
export type GpuFallbackCode =
  | "no-webgpu-api"
  | "no-adapter"
  | "software-adapter"
  | "limits-too-small"
  | "device-start-failed"
  | "self-check-failed"
  | "gpu-setup-timeout"
  | "cpu-requested";

/** Why the CPU runs on one thread instead of the worker pool. */
export type CpuFallbackCode = "no-cross-origin-isolation" | "cpu-pool-start-failed";

export interface Fallback<C extends string> {
  code: C;
  /** Technical message (not parsed by the application). */
  message: string;
}

/** Adapter facts exactly as WebGPU reported them; empty or missing values are null (never filled in from WebGL). */
export interface AdapterReport {
  vendor: string | null;
  architecture: string | null;
  device: string | null;
  description: string | null;
  isFallbackAdapter: boolean | null;
}

export interface BackendChoice {
  backend: Backend;
  kind: BackendKind;
  /** Legacy free-text reason why WebGPU was not used (null when it was). */
  fallbackReason: string | null;
  gpuFallback: Fallback<GpuFallbackCode> | null;
  cpuFallback: Fallback<CpuFallbackCode> | null;
  /** WebGPU feature level used (null on the CPU). */
  featureLevel: FeatureLevel | null;
  /** GPU self-check against the CPU reference kernels (null when no GPU was tried). */
  selfCheck: SelfCheckResult | null;
  /** The adapter WebGPU returned (null when none was returned), whether or not it was used. */
  adapter: AdapterReport | null;
  limits: { maxBufferSize: number; maxStorageBufferBindingSize: number } | null;
  /** Threads that run the networks on the CPU (null on WebGPU). */
  cpuThreads: number | null;
}

export type { AdapterLike };

export interface BackendFactories<A extends AdapterLike = AdapterLike> {
  /** `navigator.gpu` exists (WebGPU is enabled in this browser). */
  gpuApi: boolean;
  /** The best adapter, core first, then compatibility (engine/adapter.ts requestBestAdapter). */
  requestAdapter(): Promise<AdapterChoice<A> | null>;
  createWebGpu(choice: AdapterChoice<A>): Promise<Backend>;
  /** Compare the GPU back end with the CPU reference kernels (engine/selfCheck.ts). */
  selfCheck(be: Backend): Promise<SelfCheckResult>;
  poolAvailable(): boolean;
  createPool(): Backend;
  createCpu(): Backend;
}

/**
 * Bounds for the GPU setup steps. Normally an adapter arrives in well under a
 * second, a device in a few seconds, and the self-check takes under a second
 * (0.8 s on SwiftShader, ADR 0013 amendment 3). The bounds are far above that,
 * so a slow first-use shader compilation is not mistaken for a hang.
 */
export const SETUP_TIMEOUTS_MS = { adapter: 20_000, device: 30_000, selfCheck: 60_000 } as const;

export class SetupTimeout extends Error {
  constructor(readonly step: "adapter" | "device" | "selfCheck", ms: number) {
    super(`the GPU ${step === "adapter" ? "adapter request" : step === "device" ? "device start" : "self-check"} did not finish within ${Math.round(ms / 1000)} s`);
  }
}

/** Race a step against its bound; a result that arrives too late is handed to `late` (e.g. to dispose it). */
export function withTimeout<T>(p: Promise<T>, ms: number, step: SetupTimeout["step"], late?: (v: T) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let expired = false;
  return Promise.race([
    p.then((v) => {
      if (expired) late?.(v);
      return v;
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new SetupTimeout(step, ms));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export function adapterReport(a: AdapterLike): AdapterReport {
  const i = a.info;
  return { vendor: text(i?.vendor), architecture: text(i?.architecture), device: text(i?.device), description: text(i?.description), isFallbackAdapter: typeof i?.isFallbackAdapter === "boolean" ? i.isFallbackAdapter : null };
}

export interface ChooseOptions {
  allowSoftwareGpu?: boolean;
  /** Skip the GPU (a user-requested CPU retry). */
  forceCpu?: boolean;
  timeoutsMs?: { adapter: number; device: number; selfCheck: number };
}

export async function chooseBackend<A extends AdapterLike>(f: BackendFactories<A>, opts: ChooseOptions = {}): Promise<BackendChoice> {
  const t = opts.timeoutsMs ?? SETUP_TIMEOUTS_MS;
  let gpuFallback: Fallback<GpuFallbackCode> | null = null;
  const fallback = (code: GpuFallbackCode, message: string) => (gpuFallback = { code, message });
  let choice: AdapterChoice<A> | null = null;
  let check: SelfCheckResult | null = null;
  let report: AdapterReport | null = null;
  let limits: BackendChoice["limits"] = null;
  if (opts.forceCpu) fallback("cpu-requested", "the CPU was requested for this run");
  else if (!f.gpuApi) fallback("no-webgpu-api", "WebGPU is switched off in this browser (navigator.gpu is missing)");
  else
    try {
      choice = await withTimeout(f.requestAdapter(), t.adapter, "adapter");
    } catch (e) {
      if (e instanceof SetupTimeout) fallback("gpu-setup-timeout", e.message);
      else fallback("no-adapter", `WebGPU is not available (${(e as Error).message})`);
    }
  if (choice) {
    const { adapter } = choice;
    report = adapterReport(adapter);
    limits = { maxBufferSize: adapter.limits.maxBufferSize, maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize };
    const bind = Math.min(adapter.limits.maxBufferSize, adapter.limits.maxStorageBufferBindingSize);
    const unmet = unmetNeeds(adapter.limits);
    if (adapter.info?.isFallbackAdapter && !opts.allowSoftwareGpu) fallback("software-adapter", "only a software WebGPU adapter is available (no hardware GPU)");
    else if (bind < MIN_GPU_BINDING) fallback("limits-too-small", `the GPU's buffer limit (${Math.round(bind / 2 ** 20)} MB) is below WebGPU's minimum`);
    else if (unmet.length) fallback("limits-too-small", `the GPU's WebGPU limits are too low for the engine (${unmet.join(", ")})`);
    else {
      let gpu: Backend | null = null;
      try {
        gpu = await withTimeout(f.createWebGpu(choice), t.device, "device", (late) => late.dispose());
      } catch (e) {
        if (e instanceof SetupTimeout) fallback("gpu-setup-timeout", e.message);
        else fallback("device-start-failed", `WebGPU could not start on this GPU (${(e as Error).message})`);
      }
      if (gpu) {
        try {
          check = await withTimeout(f.selfCheck(gpu), t.selfCheck, "selfCheck");
        } catch (e) {
          gpu.dispose();
          gpu = null;
          fallback("gpu-setup-timeout", (e as Error).message);
        }
        if (gpu && check?.passed) return { backend: gpu, kind: "webgpu", fallbackReason: null, gpuFallback: null, cpuFallback: null, featureLevel: choice.featureLevel, selfCheck: check, adapter: report, limits, cpuThreads: null };
        if (gpu && check) {
          gpu.dispose();
          fallback("self-check-failed", `the GPU gave wrong results in a self-check (${check.failed.join(", ")}), so it is not used`);
        }
      }
    }
  } else if (!gpuFallback) fallback("no-adapter", "WebGPU is on, but the browser found no usable GPU adapter at either feature level (core or compatibility)");
  const gf = gpuFallback as Fallback<GpuFallbackCode> | null;
  const reason = gf?.message ?? "";
  const cpu = (backend: Backend, kind: BackendKind, cpuFallback: Fallback<CpuFallbackCode> | null, legacy: string): BackendChoice => ({
    backend, kind, fallbackReason: legacy, gpuFallback: gf, cpuFallback, featureLevel: null, selfCheck: check, adapter: report, limits, cpuThreads: backend.info.threads ?? null,
  });
  if (f.poolAvailable()) {
    try {
      return cpu(f.createPool(), "cpu-pool", null, reason);
    } catch (e) {
      return cpu(f.createCpu(), "cpu", { code: "cpu-pool-start-failed", message: `the CPU worker pool could not start (${(e as Error).message})` }, `${reason}; the CPU worker pool could not start, so only one CPU thread is used`);
    }
  }
  return cpu(f.createCpu(), "cpu", { code: "no-cross-origin-isolation", message: "the page is not cross-origin isolated, so the CPU worker pool is unavailable" }, `${reason}; the page is not cross-origin isolated, so only one CPU thread is used`);
}
