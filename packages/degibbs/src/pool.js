// Spreads the volumes of a series over a few Web Workers and collects the corrected series. Each
// volume is corrected on its own, so the result equals one degibbs call on the whole series.
import { createWorkerPool, defaultWorkerCount } from "@neurodesk/webapp-components/worker/pool";

const startWorker = () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" });

/**
 * Corrects every volume of the typed array `data` (dims[0] × dims[1] × dims[2] × frames, frame-major).
 * With `startTimeoutMs` it rejects when a worker is not ready in that time.
 */
export async function correctVolumes({ data, dims, frames, axes, signal, onProgress, startTimeoutMs, spawn = startWorker }) {
  const voxels = dims[0] * dims[1] * dims[2];
  if (!frames) throw new Error("The series has no volumes.");
  if (data.length !== voxels * frames) throw new Error(`Expected ${voxels * frames} voxels, received ${data.length}.`);
  const out = new Float32Array(data.length);
  const frameIndices = Array.from({ length: frames }, (_, index) => index);
  const pool = createWorkerPool({
    createWorker: spawn,
    size: Math.min(defaultWorkerCount({ maxWorkers: 4 }), frames),
    lazy: false,
    signal,
    abortMessage: "Correction cancelled",
    errorMessage: "A correction worker failed.",
    startTimeoutMs,
    startTimeoutMessage: "A correction worker did not start.",
    isReadyMessage: (message) => Boolean(message?.ready),
    waitUntilReady: false,
    taskErrorMode: "fail-pool",
  });
  let done = 0;
  try {
    await pool.forEach(
      frameIndices,
      (id) => {
        const volume = data.slice(id * voxels, (id + 1) * voxels);
        return { message: { id, data: volume, dims, axes }, transfer: [volume.buffer] };
      },
      (message) => {
        out.set(message.data, message.id * voxels);
        done++;
        onProgress?.(done / frames);
      },
    );
    return out;
  } finally {
    await pool.close();
  }
}
