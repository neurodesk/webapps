// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { cancelJob, computeProvenance, deleteJob, getJob, jobDetail, jobFiles, startJob, subscribe } from "./localJobs";
import type { WorkerMessage, WorkerPhase } from "../compute/worker/protocol";
import type { PipelineResult } from "../compute/pipeline/pipeline";

class FakeWorker {
  onmessage?: (event: { data: unknown }) => void;
  onerror?: (event: { message: string }) => void;
  terminate = vi.fn();
  postMessage = vi.fn();

  constructor() { workers.push(this); }
  send(data: WorkerMessage | { fraction?: number; files?: object[] }) {
    this.onmessage?.({ data });
  }
}

const workers: FakeWorker[] = [];
const jobs: string[] = [];

async function start() {
  vi.stubGlobal("Worker", FakeWorker);
  const id = await startJob({ mode: "demo", inputBytes: new Uint8Array([1, 2, 3]), forceCpu: true });
  jobs.push(id);
  return id;
}

function deliverResult(worker: FakeWorker) {
  const result = {
    surfaceKind: "initial",
    t1Mni: new Float32Array(1),
    seg9: new Uint8Array(1),
    ribbonProb: new Float32Array(1),
    surfaces: { mni: {}, native: {} },
  } as PipelineResult;
  worker.send({ type: "result", result, backendDetail: "cpu" });
}

afterEach(() => {
  for (const id of jobs.splice(0)) deleteJob(id);
  workers.length = 0;
  vi.unstubAllGlobals();
});

it("rejects a full run before launch when scientific assets are absent", async () => {
  const { deploymentAssets } = await import("../deployment-assets");
  const template = deploymentAssets.template;
  deploymentAssets.template = null;
  try {
    vi.stubGlobal("Worker", FakeWorker);
    await expect(startJob({ mode: "full" })).rejects.toThrow("assets are unavailable");
    expect(workers).toHaveLength(0);
  } finally {
    deploymentAssets.template = template;
  }
});

it("aborts without creating a worker when input reading completes late", async () => {
  vi.stubGlobal("Worker", FakeWorker);
  let finish!: (value: ArrayBuffer) => void;
  const file = { name: "synthetic.nii", arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { finish = resolve; }) } as File;
  const controller = new AbortController();
  const pending = startJob({ mode: "initial", file, signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  finish(new ArrayBuffer(32));
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(workers).toHaveLength(0);
});

const workerPhases: WorkerPhase[] = ["prepare", "load", "preproc", "segmentation", "initsurf", "deform", "export"];
it.each(workerPhases)("terminates the pipeline and ignores a late result when cancelling %s", async phase => {
  const id = await start();
  const [pipeline] = workers;
  pipeline.send({ type: "phase-start", phase });
  cancelJob(id);
  expect(pipeline.terminate).toHaveBeenCalledTimes(1);
  deliverResult(pipeline);
  expect(workers).toHaveLength(1);
  expect(getJob(id)?.state).toBe("cancelled");
  expect(jobFiles(id)).toEqual([]);
});

it("keeps progress monotonic and publishes completion only after packaging", async () => {
  const id = await start();
  const progress: number[] = [];
  subscribe(id, () => progress.push(getJob(id)!.progress));
  const [pipeline] = workers;
  pipeline.send({ type: "phase-start", phase: "preproc" });
  pipeline.send({ type: "phase-progress", phase: "preproc", fraction: 0.7 });
  pipeline.send({ type: "phase-progress", phase: "preproc", fraction: 0.3 });
  pipeline.send({ type: "phase-end", phase: "preproc", seconds: 1 });
  deliverResult(pipeline);
  const exporter = workers[1];
  deliverResult(pipeline);
  pipeline.onerror?.({ message: "Late pipeline error" });
  expect(workers).toHaveLength(2);
  exporter.send({ fraction: 1 });
  expect(getJob(id)?.state).toBe("running");
  expect(progress.at(-1)).toBeLessThan(1);
  const file = { key: "archive", data: new Uint8Array([1]) };
  exporter.send({ files: [file] });
  expect(progress).toEqual([...progress].sort((a, b) => a - b));
  expect(getJob(id)?.progress).toBe(1);
  expect(getJob(id)?.state).toBe("succeeded");
  expect(jobFiles(id)).toEqual([file]);
  expect(exporter.terminate).toHaveBeenCalledTimes(1);
});

it("ignores late packaging completion after cancellation", async () => {
  const id = await start();
  deliverResult(workers[0]);
  cancelJob(id);
  const exporter = workers[1];
  exporter.send({ files: [{ key: "archive" }] });
  expect(exporter.terminate).toHaveBeenCalledTimes(1);
  expect(getJob(id)?.state).toBe("cancelled");
  expect(jobFiles(id)).toEqual([]);
});

it("surfaces a worker startup or export failure without publishing results", async () => {
  const id = await start();
  workers[0].onerror?.({ message: "Worker stopped" });
  expect(getJob(id)?.error?.message).toBe("Worker stopped");
  const second = await start();
  deliverResult(workers[1]);
  workers[2].onerror?.({ message: "Export stopped" });
  expect(getJob(second)?.state).toBe("failed");
  expect(getJob(second)?.error?.message).toBe("Export stopped");
  expect(jobFiles(second)).toEqual([]);
});

it("keeps only prediction and reason in page_prediction provenance", async () => {
  vi.stubGlobal("Worker", FakeWorker);
  const leakyPlan = {
    prediction: "gpu",
    reason: "gpu",
    webglRenderer: "ANGLE (Secret GPU)",
    cores: 16,
    ram: 32,
  } as unknown as { prediction: "gpu"; reason: "gpu" };
  const id = await startJob({
    mode: "full",
    inputBytes: new Uint8Array([1]),
    prediction: leakyPlan,
  });
  jobs.push(id);
  workers[0].send({
    type: "backend",
    kind: "cpu-pool",
    detail: "cpu (4 threads)",
    fallbackReason: null,
    gpuFallback: null,
    cpuFallback: null,
    featureLevel: null,
    selfCheck: null,
    adapter: null,
    limits: null,
    cpuThreads: 4,
    crossOriginIsolated: true,
    selectionSeconds: 0.1,
  });
  const prov = computeProvenance(jobDetail(id)!);
  expect(prov?.page_prediction).toEqual({ prediction: "gpu", reason: "gpu" });
  expect(Object.keys(prov?.page_prediction ?? {})).toEqual(["prediction", "reason"]);
});
