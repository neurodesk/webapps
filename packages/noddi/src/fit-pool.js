// Spreads the masked voxels over fitting workers, chunk by chunk, and collects the maps. The web
// app's Web Workers and the command line's worker threads run the same chunks through the same
// handler (fit-worker.js), so both fit every voxel with the same inputs.
import { createWorkerPool } from "@neurodesk/webapp-components/worker/pool";
import { CHUNK_VOXELS, chunks, emptyMaps, gatherChunk, isEveryVolume, maskIndices, scatterChunk } from "./pipeline.js";
import { AMICO_DIRECTION_FITS, NODDI_METHODS } from "./wasm.js";

/**
 * Fits the selected tensor backend and optional NODDI on the same input and mask in both hosts.
 * `dtifit(input, signal)` runs the shared dtifit preparation on the host's niimath runtime;
 * `spawn` and `workers` select the host's chunk workers. `onStage` reports dtifit or chunk fitting.
 */
export async function fitVolume({ input, mask, tensorFit = "wls", directionFit = "wls", noddi, method = "amico", dtifit, signal, onStage, onProgress, spawn, workers }) {
  if (!NODDI_METHODS.includes(method)) throw new Error("NODDI method is amico, dmipy or toolbox.");
  if (!AMICO_DIRECTION_FITS.includes(directionFit)) throw new Error("directionFit must be wls or ols.");
  signal?.throwIfAborted();
  const indices = maskIndices(mask);
  const niimath = tensorFit === "niimath-dtifit";
  let tensor = null;
  if (niimath) {
    onStage?.("dtifit");
    const volumes = input.table.dtiVolumes;
    tensor = await dtifit({
      buffer: input.buffer,
      data: isEveryVolume(volumes, input.bvals.length) ? null : input.data,
      dims: input.dims,
      bvals: input.bvals,
      bvecs: input.bvecs,
      volumes,
      mask,
    }, signal);
    signal?.throwIfAborted();
  }
  if (niimath && !noddi) return { tensor, noddi: null };
  onStage?.("chunks");
  const maps = await fitChunks({
    data: input.data,
    voxels: input.voxels,
    volumes: input.bvals.length,
    indices,
    bvals: input.bvals,
    bvecs: input.bvecs,
    weighted: tensorFit === "wls",
    directionFit,
    tensor: !niimath,
    noddi,
    method,
    signal,
    onProgress,
    spawn,
    workers,
  });
  return { tensor: tensor ?? maps.tensor, noddi: maps.noddi, ...(maps.noddiDiagnostics ? { noddiDiagnostics: maps.noddiDiagnostics } : {}) };
}

/**
 * Fits the tensor (unless `tensor` is false) and optional NODDI to every voxel in `indices`.
 * @param spawn returns a new worker running fit-worker.js's handler: an object with
 *   `postMessage(message, transfer)`, `terminate()` and assignable `onmessage({ data })` and
 *   `onerror({ message })`, as a Web Worker has
 * @param workers how many workers to start at most
 * @returns {Promise<{ tensor: Record<string, Float32Array> | null, noddi: Record<string, Float32Array> | null }>}
 */
async function fitChunks({ data, voxels, volumes, indices, bvals, bvecs, weighted, directionFit = "wls", tensor = true, noddi, method, signal, onProgress, spawn, workers: count }) {
  const work = chunks(indices, CHUNK_VOXELS);
  const tensorMaps = tensor ? emptyMaps("tensor", voxels) : null;
  const noddiMaps = noddi ? emptyMaps("noddi", voxels) : null;
  const diagnostics = method !== "amico" && noddi ? { fitted: 0, skipped: 0, nonconverged: 0, failed: 0 } : null;
  if (signal?.aborted) throw signal.reason ?? new DOMException("Fitting cancelled", "AbortError");
  if (!work.length) {
    return { tensor: tensorMaps, noddi: noddiMaps, ...(diagnostics ? { noddiDiagnostics: diagnostics } : {}) };
  }
  const pool = createWorkerPool({
    createWorker: spawn,
    size: Math.max(1, Math.min(count, work.length)),
    lazy: false,
    signal,
    abortMessage: "Fitting cancelled",
    errorMessage: "A fitting worker failed.",
    initWorker: (worker) => worker.postMessage({ type: "init", bvals, bvecs, weighted, directionFit, tensor, noddi, method }),
    isReadyMessage: (message) => message?.type === "ready",
    waitUntilReady: true,
    parseReply: (message) => {
      if (message?.type === "error") return { error: new Error(message.message) };
      if (message?.type !== "done") return { ignore: true };
      return { value: message };
    },
    taskErrorMode: "fail-pool",
  });
  let done = 0;
  try {
    await pool.forEach(
      work,
      (chunkIndices, id) => {
        const chunk = gatherChunk(data, voxels, volumes, chunkIndices);
        return { message: { type: "fit", id, data: chunk, voxels: chunkIndices.length }, transfer: [chunk.buffer] };
      },
      (message) => {
        if (tensorMaps && message.tensor) scatterChunk(tensorMaps, message.tensor, work[message.id]);
        if (noddiMaps && message.noddi) scatterChunk(noddiMaps, message.noddi, work[message.id]);
        if (diagnostics && message.noddiDiagnostics) {
          for (const key of Object.keys(diagnostics)) diagnostics[key] += message.noddiDiagnostics[key];
        }
        done++;
        onProgress?.(done / work.length);
      },
    );
    return { tensor: tensorMaps, noddi: noddiMaps, ...(diagnostics ? { noddiDiagnostics: diagnostics } : {}) };
  } finally {
    await pool.close();
  }
}
