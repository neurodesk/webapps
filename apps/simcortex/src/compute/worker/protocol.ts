/** Messages between the page and the pipeline worker. */
import type { AssetConfig } from "../assets";
import type { ComputePrediction } from "../device";
import type { SelfCheckResult } from "../engine/selfCheck";
import type { PipelineResult, StageName } from "../pipeline/pipeline";
import type { AdapterReport, BackendKind, CpuFallbackCode, Fallback, GpuFallbackCode } from "./backendSelect";

export type RunMode = "full" | "initial" | "demo";

/**
 * Execution phases reported by the worker: "prepare" (back-end choice and GPU
 * self-check), "load" (template and weights), then the five scientific stages.
 * The page adds "finalize" (packaging the results) itself.
 */
export type WorkerPhase = "prepare" | "load" | StageName;

export interface RunRequest {
  type: "run";
  mode: RunMode;
  /** The page's advisory prediction; the worker decides (GPU first) and reports it with a "backend" message. */
  prediction: ComputePrediction;
  /** Skip the GPU: a user-requested CPU retry (e.g. after the GPU stopped responding). */
  forceCpu?: boolean;
  /** Development builds only (browser tests): treat a software WebGPU adapter as a GPU. */
  allowSoftwareGpu?: boolean;
  /** Development builds only (browser tests): ignore core adapters, as on a compatibility-only GPU. */
  testCompatOnly?: boolean;
  /** The user's file (absent in demo mode); transferred, never copied elsewhere. */
  input?: ArrayBuffer;
  assets: AssetConfig;
}

/** The back end the worker actually chose (authoritative), sent once, before any download. */
export interface BackendReport {
  kind: BackendKind;
  /** Legacy one-line description, e.g. "webgpu (nvidia ampere)" or "cpu (8 threads)". */
  detail: string;
  /** Legacy free-text reason why WebGPU was not used. */
  fallbackReason: string | null;
  gpuFallback: Fallback<GpuFallbackCode> | null;
  cpuFallback: Fallback<CpuFallbackCode> | null;
  featureLevel: "core" | "compatibility" | null;
  selfCheck: SelfCheckResult | null;
  adapter: AdapterReport | null;
  limits: { maxBufferSize: number; maxStorageBufferBindingSize: number } | null;
  cpuThreads: number | null;
  crossOriginIsolated: boolean;
  /** Worker performance.now(): from the start of the choice to its end (includes the self-check). */
  selectionSeconds: number;
}

export type WorkerMessage =
  /** Lifecycle: a phase has started. */
  | { type: "phase-start"; phase: WorkerPhase }
  /** Within a phase: monotonic fraction when known, and a short technical detail. */
  | { type: "phase-progress"; phase: WorkerPhase; fraction?: number; detail?: string }
  /** Lifecycle: a phase has finished; `seconds` is measured in the worker (performance.now). */
  | { type: "phase-end"; phase: WorkerPhase; seconds: number; skipped?: boolean }
  | ({ type: "backend" } & BackendReport)
  | { type: "asset"; name: "template" | "seg" | "deform"; loaded: number; total: number | null }
  | { type: "result"; result: PipelineResult; backendDetail: string }
  | { type: "error"; message: string; code: "invalid_input" | "pipeline_failed" | "resources" | "gpu_lost" | "internal" };

export function transferables(r: PipelineResult): Transferable[] {
  const t: ArrayBuffer[] = [r.t1Mni.buffer as ArrayBuffer, r.seg9.buffer as ArrayBuffer, r.ribbonProb.buffer as ArrayBuffer];
  for (const set of [r.surfaces.mni, r.surfaces.native]) for (const m of Object.values(set)) t.push(m.verts.buffer as ArrayBuffer, m.faces.buffer as ArrayBuffer);
  return [...new Set(t)];
}
