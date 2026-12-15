/// <reference lib="webworker" />
/**
 * Runs the whole pipeline off the main thread. All inputs arrive by
 * postMessage; model assets are fetched from pinned URLs and verified; no input is
 * sent anywhere.
 *
 * Lifecycle: phase "prepare" (back-end choice, GPU self-check), "load"
 * (template and weights), then the five stages; each phase reports start and
 * end, with its duration measured here (performance.now).
 */
import { fetchVerified, fullPipelineAvailable } from "../assets";
import { demoInputs, demoSegment } from "../demo";
import { CpuBackend } from "../engine/cpu";
import { CpuPoolBackend, poolAvailable } from "../engine/cpuPool";
import type { Backend } from "../engine/types";
import { GpuFailureError, WebGpuBackend } from "../engine/webgpu";
import { VolumeFormatError } from "../io/volume";
import { runPipeline } from "../pipeline/pipeline";
import { loadWeightPack } from "../weights";
import { requestBestAdapter } from "../engine/adapter";
import { selfCheck } from "../engine/selfCheck";
import { chooseBackend } from "./backendSelect";
import { transferables, type RunRequest, type WorkerMessage, type WorkerPhase } from "./protocol";

const post = (m: WorkerMessage, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);

/** Run one execution phase with start and end messages and a worker-side duration. */
async function phase<T>(name: WorkerPhase, fn: () => Promise<T>): Promise<T> {
  post({ type: "phase-start", phase: name });
  const t0 = performance.now();
  const r = await fn();
  post({ type: "phase-end", phase: name, seconds: (performance.now() - t0) / 1000 });
  return r;
}

/** GPU first (ADR 0013); see backendSelect.ts. The report names the adapter only from WebGPU's own information. */
async function makeBackend(req: RunRequest): Promise<Backend> {
  const gpu = (self.navigator as Navigator & { gpu?: GPU }).gpu;
  const t0 = performance.now();
  const choice = await chooseBackend<GPUAdapter>(
    {
      gpuApi: !!gpu,
      requestAdapter: async () => (gpu ? requestBestAdapter(gpu, { skipCore: import.meta.env.DEV && !!req.testCompatOnly }) : null),
      createWebGpu: (c) => WebGpuBackend.create({ adapter: c.adapter, featureLevel: c.featureLevel }),
      selfCheck: (be) => selfCheck(be),
      poolAvailable,
      createPool: () => new CpuPoolBackend(),
      createCpu: () => new CpuBackend(),
    },
    { allowSoftwareGpu: import.meta.env.DEV && !!req.allowSoftwareGpu, forceCpu: !!req.forceCpu },
  );
  const info = choice.backend.info;
  post({
    type: "backend",
    kind: choice.kind,
    detail: `${info.name} (${info.detail})`,
    fallbackReason: choice.fallbackReason,
    gpuFallback: choice.gpuFallback,
    cpuFallback: choice.cpuFallback,
    featureLevel: choice.featureLevel,
    selfCheck: choice.selfCheck,
    adapter: choice.adapter,
    limits: choice.limits,
    cpuThreads: choice.cpuThreads,
    crossOriginIsolated: typeof crossOriginIsolated !== "undefined" && crossOriginIsolated,
    selectionSeconds: (performance.now() - t0) / 1000,
  });
  return choice.backend;
}

/** A lost or failed GPU device (engine/webgpu.ts check()), as opposed to a problem with the image. */
const GPU_FAILURE = /GPU device lost|GPU error:/;

self.onmessage = async (e: MessageEvent<RunRequest>) => {
  const req = e.data;
  if (req.type !== "run") return;
  let backend: Backend | null = null;
  try {
    if (import.meta.env.PROD && req.mode !== "full") {
      throw new Error("This build only supports full reconstruction.");
    }
    if (req.mode === "full" && !fullPipelineAvailable(req.assets)) {
      throw new Error("Reconstruction assets are unavailable in this build.");
    }
    // Choose (and report) the compute back end first, before any download.
    backend = await phase("prepare", () => makeBackend(req));
    const be = backend;
    let input: ArrayBuffer | Uint8Array | null = null;
    let template: ArrayBuffer | Uint8Array | null = null;
    const assets = await phase("load", async () => {
      if (req.mode === "demo") ({ input, template } = demoInputs());
      else {
        if (!req.input) throw new VolumeFormatError("no input file");
        if (!req.assets.template || !req.assets.seg) throw new Error("this deployment has no model assets configured");
        input = req.input;
        req.input = undefined;
        template = await fetchVerified(req.assets.template, (loaded, total) => post({ type: "asset", name: "template", loaded, total }));
      }
      const seg = req.mode === "demo" ? null : await loadWeightPack(req.assets.seg!, "seg", (loaded, total) => post({ type: "asset", name: "seg", loaded, total }));
      const deform =
        req.mode === "full" && req.assets.deform ? await loadWeightPack(req.assets.deform, "deform", (loaded, total) => post({ type: "asset", name: "deform", loaded, total })) : null;
      return { seg, deform };
    });
    const runPromise = runPipeline({
      input: input!,
      template: template!,
      segWeights: assets.seg ?? { has: () => false, get: () => { throw new Error("no weights in demo mode"); } },
      deformWeights: assets.deform,
      backend: be,
      skipDeform: req.mode !== "full",
      releaseInputs: true,
      progress: (p) =>
        post(
          p.event === "start"
            ? { type: "phase-start", phase: p.stage }
            : p.event === "end"
              ? { type: "phase-end", phase: p.stage, seconds: p.seconds, skipped: p.skipped }
              : { type: "phase-progress", phase: p.stage, fraction: p.fraction, detail: p.detail },
        ),
      testHooks: req.mode === "demo" ? { segment: demoSegment } : undefined,
    });
    // Release raw input/template references from this worker frame so readVolume's
    // decoded volume does not coexist with the raw file bytes during preprocessing/GPU stages.
    input = null;
    template = null;
    const result = await runPromise;
    post({ type: "result", result, backendDetail: `${be.info.name} (${be.info.detail})` }, transferables(result));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = err instanceof VolumeFormatError ? "invalid_input"
      : (err instanceof GpuFailureError || GPU_FAILURE.test(message)) ? "gpu_lost"
      : /out of memory|allocation/i.test(message) ? "resources"
      : "pipeline_failed";
    post({ type: "error", message, code });
  } finally {
    backend?.dispose();
  }
};
