/// <reference lib="webworker" />
import { packageResult, type RunInfo } from "../io/package";
import type { PipelineResult } from "../pipeline/pipeline";

self.onmessage = async ({ data }: MessageEvent<{ result: PipelineResult; info: RunInfo }>) => {
  const worker = self as DedicatedWorkerGlobalScope;
  try {
    const files = await packageResult(data.result, data.info, fraction => worker.postMessage({ fraction }));
    worker.postMessage({ files }, files.map(file => file.data.buffer as ArrayBuffer));
  } catch (error) {
    worker.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
