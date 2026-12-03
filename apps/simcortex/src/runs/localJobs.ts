/**
 * Jobs that run entirely in this tab (ADR 0012). A job owns one Web Worker
 * running the pipeline and then one packaging worker. Nothing is persisted:
 * closing or reloading the tab discards the job and its results.
 *
 * Lifecycle (ADR 0013, amendment 4): the worker reports each phase's start and
 * end explicitly ("prepare", "load", the five stages), with its duration
 * measured in the pipeline worker. The export worker handles finalization.
 * Progress stays monotonic and reaches 100 % after packaging succeeds.
 */
import pipelineWorkerUrl from "../compute/worker/pipeline.worker.ts?worker&url";
import packageWorkerUrl from "../compute/worker/package.worker.ts?worker&url";
import type { JobView as SourceJobView, OutputEntry, OutputKey, PhaseId, StageView } from "../api/types";
import { fullPipelineAvailable, type AssetConfig } from "../compute/assets";
import { deploymentAssets, sourceWebapp } from "../deployment-assets";
import { transferables } from "../compute/worker/protocol";
import app from "../../package.json";
import { runAbortable } from "@neurodesk/webapp-components/automation";
import { allowSoftwareGpu, type ComputePrediction, type PlanReason } from "../compute/device";
import { compatOnlyTestFlag } from "../compute/engine/adapter";
import { demoInputs } from "../compute/demo";
import type { PackagedFile, RunInfo, ComputeProvenance, TimingProvenance } from "../compute/io/package";
import type { PipelineResult } from "../compute/pipeline/pipeline";
import type { BackendReport, RunMode, RunRequest, WorkerMessage } from "../compute/worker/protocol";

const APP_VERSION = app.version;
type JobView = Pick<SourceJobView, "state" | "progress" | "stages" | "error">;

/**
 * The phases of a run. `weight` is each phase's share of the progress bar: a
 * progress weight only, never a time estimate (time remaining: lib/eta.ts).
 */
const PHASE_DEFS: { id: PhaseId; label: string; description: string; weight: number; scientific: boolean }[] = [
  { id: "prepare", label: "Preparing", description: "Choosing GPU or CPU and checking the GPU", weight: 2, scientific: false },
  { id: "load", label: "Loading resources", description: "MNI152 template and model weights", weight: 6, scientific: false },
  { id: "preproc", label: "Preprocessing", description: "N4 bias correction and affine registration to MNI152", weight: 18, scientific: true },
  { id: "segmentation", label: "Segmentation", description: "3D U-Net, nine tissue classes", weight: 18, scientific: true },
  { id: "initsurf", label: "Initial surfaces", description: "Topology-corrected white and pial surfaces", weight: 12, scientific: true },
  { id: "deform", label: "Joint deformation", description: "Diffeomorphic surface refinement", weight: 34, scientific: true },
  { id: "export", label: "Export", description: "Native-space surfaces", weight: 2, scientific: true },
  { id: "finalize", label: "Finalizing results", description: "Result files, checksums and provenance", weight: 8, scientific: false },
];

const PHASE_FAILURE: Record<PhaseId, string> = {
  prepare: "Preparing the run failed.",
  load: "Loading the model files failed.",
  preproc: "Preprocessing (bias correction and registration to MNI152) failed. Check that the file is a whole-head T1-weighted MRI.",
  segmentation: "Tissue segmentation failed on this image.",
  initsurf: "Initial surface extraction failed. This can happen with low image quality or unusual anatomy.",
  deform: "Surface deformation failed on this image.",
  export: "Exporting the native-space surfaces failed.",
  finalize: "Preparing the result files failed.",
};

export interface LocalJobDetail {
  mode: RunMode;
  /** The Run page's advisory prediction (null when it was not available). */
  prediction: { prediction: ComputePrediction; reason: PlanReason } | null;
  /** The worker's authoritative back end, as soon as it has chosen. */
  backend: BackendReport | null;
  /** Legacy description, e.g. "webgpu (nvidia ampere)" or "cpu (8 threads)". */
  backendDetail: string | null;
  backendKind: BackendReport["kind"] | null;
  fallbackReason: string | null;
  featureLevel: BackendReport["featureLevel"];
  selfCheck: BackendReport["selfCheck"];
  /** The tab was hidden at some point while the run was in progress. */
  hiddenDuringRun: boolean;
}

interface Job {
  view: JobView;
  detail: LocalJobDetail;
  worker: Worker | null;
  files: PackagedFile[] | null;
  inputBytes: Uint8Array | null;
  inputName: string | null;
  assets: AssetConfig;
  listeners: Set<() => void>;
  stopVisibility: (() => void) | null;
}

const jobs = new Map<string, Job>();
const LOAD_SPAN_FULL = { template: [0, 0.15], seg: [0.15, 0.4], deform: [0.4, 0.99] } as const;
const LOAD_SPAN_REDUCED = { template: [0, 0.3], seg: [0.3, 0.99], deform: [0.99, 0.99] } as const;
const perfNow = () => performance.now() / 1000;

function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function emit(j: Job): void {
  for (const l of j.listeners) l();
}

function phases(): StageView[] {
  return PHASE_DEFS.map((s) => ({ ...s, state: "pending", started_at: null, finished_at: null, seconds: null, fraction: 0 }));
}

/** Overall progress: finished phases count fully, the running phase by its fraction. Never 1 before success. */
export function progressOf(v: JobView): number {
  const total = v.stages.reduce((a, s) => a + s.weight, 0);
  let done = 0;
  for (const s of v.stages) {
    if (s.state === "done" || s.state === "skipped") done += s.weight;
    else if (s.state === "running") done += s.weight * Math.min(1, Math.max(0, s.fraction));
  }
  const p = done / total;
  return v.state === "succeeded" ? 1 : Math.min(p, 0.999);
}

function setProgress(v: JobView): void {
  v.progress = Math.max(v.progress, progressOf(v));
}

export interface StartOptions {
  mode: RunMode;
  /** The Run page's advisory prediction. */
  prediction?: { prediction: ComputePrediction; reason: PlanReason } | null;
  file?: File;
  signal?: AbortSignal;
  /** Bytes supplied by synthetic tests. */
  inputBytes?: Uint8Array;
  /** Skip the GPU (a user-requested CPU retry). */
  forceCpu?: boolean;
}

export async function startJob(o: StartOptions): Promise<string> {
  const id = newId();
  o.signal?.throwIfAborted();
  if (import.meta.env.PROD && o.mode !== "full") {
    throw new Error("This build only supports full reconstruction.");
  }
  const assets = deploymentAssets;
  if (o.mode === "full" && !fullPipelineAvailable(assets)) {
    throw new Error("Reconstruction assets are unavailable in this build.");
  }
  // The demo packages its synthetic phantom as the native-space input, like a real run.
  const file = o.file;
  const inputBytes = o.inputBytes ?? (file
    ? new Uint8Array(await runAbortable(o.signal, () => file.arrayBuffer(), () => undefined))
    : o.mode === "demo" ? demoInputs().input : null);
  o.signal?.throwIfAborted();
  const view: JobView = {
    state: "running",
    progress: 0,
    stages: phases(),
    error: null,
  };
  const job: Job = {
    view,
    detail: {
      mode: o.mode,
      prediction: o.prediction ? { prediction: o.prediction.prediction, reason: o.prediction.reason } : null,
      backend: null,
      backendDetail: null,
      backendKind: null,
      fallbackReason: null,
      featureLevel: null,
      selfCheck: null,
      hiddenDuringRun: typeof document !== "undefined" && document.visibilityState === "hidden",
    },
    worker: null,
    files: null,
    inputBytes,
    inputName: o.file?.name ?? (o.mode === "demo" ? "synthetic-demo-phantom.nii" : null),
    assets,
    listeners: new Set(),
    stopVisibility: null,
  };
  const worker = new Worker(pipelineWorkerUrl, { type: "module", name: "simcortex-pipeline" });
  jobs.set(id, job);
  if (typeof document !== "undefined") {
    const onVis = () => {
      if (document.visibilityState === "hidden") job.detail.hiddenDuringRun = true;
    };
    document.addEventListener("visibilitychange", onVis);
    job.stopVisibility = () => document.removeEventListener("visibilitychange", onVis);
  }
  job.worker = worker;
  worker.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
    if (job.worker === worker) onMessage(job, data);
  };
  worker.onerror = event => {
    if (job.worker === worker) {
      fail(job, "internal", event.message || "The processing worker stopped unexpectedly (possibly out of memory).");
    }
  };
  const req: RunRequest = {
    type: "run",
    mode: o.mode,
    prediction: o.prediction?.prediction ?? "unknown",
    forceCpu: !!o.forceCpu,
    assets,
    allowSoftwareGpu: allowSoftwareGpu(),
    testCompatOnly: compatOnlyTestFlag(),
  };
  // The worker gets its own copy; the page keeps the original for the native-space viewer.
  const copy = inputBytes && o.mode !== "demo" ? inputBytes.slice().buffer : undefined;
  if (copy) req.input = copy;
  worker.onmessageerror = () => {
    if (job.worker === worker) fail(job, "internal", "Could not read the processing worker response.");
  };
  try {
    worker.postMessage(req, copy ? [copy] : []);
  } catch (error) {
    deleteJob(id);
    throw error;
  }
  return id;
}

function phase(v: JobView, id: PhaseId): StageView {
  return v.stages.find((s) => s.id === id)!;
}

function startPhase(v: JobView, id: PhaseId): void {
  const s = phase(v, id);
  if (s.state !== "pending") return;
  s.state = "running";
  s.started_at = perfNow();
  s.fraction = 0;
}

function endPhase(v: JobView, id: PhaseId, seconds: number, skipped = false): void {
  const s = phase(v, id);
  if (s.state === "pending") s.started_at = perfNow();
  s.state = skipped ? "skipped" : "done";
  s.finished_at = perfNow();
  s.seconds = seconds;
  s.fraction = 1;
}

function onMessage(job: Job, m: WorkerMessage): void {
  const v = job.view;
  if (v.state !== "running") return;
  if (m.type === "phase-start") {
    startPhase(v, m.phase);
  } else if (m.type === "phase-progress") {
    const s = phase(v, m.phase);
    if (s.state === "running" && m.fraction !== undefined) s.fraction = Math.max(s.fraction, Math.min(1, m.fraction));
  } else if (m.type === "phase-end") {
    endPhase(v, m.phase, m.seconds, m.skipped);
  } else if (m.type === "backend") {
    const { type: _t, ...report } = m;
    job.detail.backend = report;
    job.detail.backendKind = report.kind;
    job.detail.backendDetail = report.detail;
    job.detail.fallbackReason = report.fallbackReason;
    job.detail.featureLevel = report.featureLevel;
    job.detail.selfCheck = report.selfCheck;
  } else if (m.type === "asset") {
    // Template, then segmentation weights, then deformation weights (full mode): coarse shares of "load".
    const span = job.detail.mode === "full" ? LOAD_SPAN_FULL[m.name] : LOAD_SPAN_REDUCED[m.name];
    const s = phase(v, "load");
    if (s.state === "running" && m.total) s.fraction = Math.max(s.fraction, span[0] + (span[1] - span[0]) * Math.min(1, m.loaded / m.total));
  } else if (m.type === "error") {
    const running = v.stages.find((s) => s.state === "running")?.id;
    fail(job, m.code, running && m.code !== "invalid_input" ? `${PHASE_FAILURE[running]} (${m.message})` : m.message);
    return;
  } else if (m.type === "result") {
    job.detail.backendDetail ??= m.backendDetail;
    job.worker?.terminate();
    job.worker = null;
    finalize(job, m.result);
    return;
  }
  setProgress(v);
  emit(job);
}

/** Structured compute facts for provenance and the Technical details (one source for both). */
export function computeProvenance(d: LocalJobDetail): ComputeProvenance | null {
  const b = d.backend;
  if (!b) return null;
  return {
    backend: b.kind,
    browser_interface: b.kind === "webgpu" ? "WebGPU" : null,
    requested_power_preference: b.gpuFallback?.code === "cpu-requested" || b.gpuFallback?.code === "no-webgpu-api" ? null : "high-performance",
    feature_level: b.featureLevel,
    adapter: b.adapter && { vendor: b.adapter.vendor, architecture: b.adapter.architecture, device: b.adapter.device, description: b.adapter.description, is_fallback_adapter: b.adapter.isFallbackAdapter },
    adapter_limits: b.limits && { max_buffer_size: b.limits.maxBufferSize, max_storage_buffer_binding_size: b.limits.maxStorageBufferBindingSize },
    cpu_threads: b.cpuThreads,
    cross_origin_isolated: b.crossOriginIsolated,
    gpu_fallback: b.gpuFallback,
    cpu_fallback: b.cpuFallback,
    self_check: b.selfCheck && { passed: b.selfCheck.passed, max_relative_error: Number.isFinite(b.selfCheck.maxError) ? b.selfCheck.maxError : null, failed: b.selfCheck.failed, seconds: b.selfCheck.ms / 1000 },
    page_prediction: d.prediction ? { prediction: d.prediction.prediction, reason: d.prediction.reason } : null,
  };
}

function timingProvenance(j: Job): TimingProvenance {
  const sec = (id: PhaseId) => phase(j.view, id).seconds;
  return {
    clock: "seconds; stage, selection and resource times measured in the pipeline worker with performance.now()",
    backend_selection_seconds: j.detail.backend?.selectionSeconds ?? null,
    self_check_seconds: j.detail.backend?.selfCheck ? j.detail.backend.selfCheck.ms / 1000 : null,
    resource_loading_seconds: sec("load"),
    stage_seconds: { preproc: sec("preproc"), segmentation: sec("segmentation"), initsurf: sec("initsurf"), deform: sec("deform"), export: sec("export") },
    tab_hidden_during_run: j.detail.hiddenDuringRun,
  };
}

function finalize(job: Job, result: PipelineResult): void {
  const v = job.view;
  startPhase(v, "finalize");
  setProgress(v);
  emit(job);
  if (v.state !== "running") return;
  const t0 = performance.now();
  try {
    const info: RunInfo = {
      mode: job.detail.mode,
      backend: job.detail.backendDetail ?? "unknown",
      backendKind: job.detail.backendKind,
      fallbackReason: job.detail.fallbackReason,
      featureLevel: job.detail.featureLevel,
      selfCheck: job.detail.selfCheck,
      compute: computeProvenance(job.detail),
      timing: timingProvenance(job),
      appVersion: APP_VERSION,
      sourceWebapp,
      inputFilename: job.inputName,
      inputBytes: job.inputBytes,
      assetHashes: Object.fromEntries(Object.entries({
        template: job.assets.template?.sha256,
        template_uncompressed: job.assets.template?.sha256Uncompressed,
        seg: job.assets.seg?.sha256,
        seg_manifest: job.assets.seg?.manifest?.sha256,
        seg_checkpoint: job.assets.seg?.checkpointSha256,
        deform: job.assets.deform?.sha256,
        deform_manifest: job.assets.deform?.manifest?.sha256,
        deform_checkpoint: job.assets.deform?.checkpointSha256,
      }).filter(([, hash]) => hash)) as Record<string, string>,
    };
    const worker = new Worker(packageWorkerUrl, { type: "module", name: "simcortex-export" });
    job.worker = worker;
    worker.onerror = event => fail(job, "internal", event.message || PHASE_FAILURE.finalize);
    worker.onmessageerror = () => fail(job, "internal", PHASE_FAILURE.finalize);
    worker.onmessage = ({ data }: MessageEvent<{ fraction?: number; files?: PackagedFile[]; error?: string }>) => {
      if (v.state !== "running") return;
      if (data.error) {
        fail(job, "internal", data.error);
        return;
      }
      if (!data.files) {
        const s = phase(v, "finalize");
        s.fraction = Math.max(s.fraction, Math.min(0.95, data.fraction ?? 0));
        setProgress(v);
        emit(job);
        return;
      }
      worker.terminate();
      job.worker = null;
      job.files = data.files;
      job.inputBytes = null;
      endPhase(v, "finalize", (performance.now() - t0) / 1000);
      job.stopVisibility?.();
      v.state = "succeeded";
      v.progress = 1;
      emit(job);
    };
    const buffers = transferables(result);
    if (job.inputBytes) buffers.push(job.inputBytes.buffer as ArrayBuffer);
    worker.postMessage({ result, info }, buffers);
    job.inputBytes = null;
  } catch (error) {
    fail(job, "internal", `${PHASE_FAILURE.finalize} (${(error as Error).message})`);
  }
}

function fail(job: Job, code: NonNullable<JobView["error"]>["code"], message: string): void {
  const v = job.view;
  if (v.state !== "running") return;
  for (const s of v.stages) if (s.state === "running") (s.state = "failed"), (s.finished_at = perfNow());
  v.state = code === "cancelled" ? "cancelled" : "failed";
  v.error = { code, message };
  job.stopVisibility?.();
  job.worker?.terminate();
  job.worker = null;
  job.inputBytes = null;
  emit(job);
}

export function getJob(id: string): JobView | null {
  return jobs.get(id)?.view ?? null;
}

export function jobDetail(id: string): LocalJobDetail | null {
  return jobs.get(id)?.detail ?? null;
}

export function subscribe(id: string, fn: () => void): () => void {
  const j = jobs.get(id);
  if (!j) return () => undefined;
  j.listeners.add(fn);
  return () => j.listeners.delete(fn);
}

export function cancelJob(id: string): void {
  const j = jobs.get(id);
  if (!j || j.view.state !== "running") return;
  for (const s of j.view.stages) if (s.state === "running") s.state = "cancelled";
  fail(j, "cancelled", "Cancelled. Nothing was kept.");
}

export function deleteJob(id: string): void {
  const j = jobs.get(id);
  if (!j) return;
  cancelJob(id);
  j.stopVisibility?.();
  jobs.delete(id);
}

/** Authoritative seconds of the five scientific stages (the same values as provenance.json stage_seconds). */
export function stageSeconds(v: JobView): Record<string, number> {
  return Object.fromEntries(v.stages.filter((s) => s.scientific && s.seconds !== null).map((s) => [s.id, s.seconds!]));
}

export function jobOutputs(id: string): OutputEntry[] {
  return jobFiles(id).map(file => ({
    key: file.key as OutputKey,
    label: file.label,
    kind: file.kind,
    space: file.space,
    filename: file.filename,
    bytes: file.data.byteLength,
    sha256: file.sha256,
    postprocessed: file.postprocessed,
  }));
}

export function jobFiles(id: string): readonly PackagedFile[] {
  return jobs.get(id)?.files ?? [];
}
