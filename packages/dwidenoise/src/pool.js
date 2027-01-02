// Spreads a series over a few workers in three passes: the Gram sums of each voxel chunk, then
// one Cholesky solve per volume of each group, then the predictions of each voxel chunk. The
// caller's thread only gathers chunks, adds partial sums and stores results, so a web page stays
// responsive, and a cancel stops the run between two messages. The web app's Web Workers and the
// command line's worker threads run the same messages through the same handler (worker.js), and
// the partial sums are added in chunk order, so the result does not depend on the host, on how
// many workers run or on which worker answers first.
import { createWorkerPool } from "@neurodesk/webapp-components/worker/pool";
import { gatherChunk, scatterChunk, voxelRanges } from "./pipeline.js";
import { CHUNK_VOXELS } from "./wasm.js";

export { CHUNK_VOXELS };

/**
 * Relative costs of the three passes, in multiply-adds, so that progress moves at about the
 * speed of the work: a Gram chunk adds (n + 1)(n + 2) / 2 products per voxel, a volume solve
 * is a Cholesky factorisation of n - 1 unknowns, and an apply chunk is n² products per voxel.
 */
export function passCosts(groups, nvox) {
  const gram = groups.reduce((sum, group) => sum + ((group.length + 1) * (group.length + 2)) / 2, 0) * nvox;
  const solve = groups.map((group) => (group.length - 1) ** 3 / 3 + group.length ** 2);
  const apply = groups.reduce((sum, group) => sum + group.length ** 2, 0) * nvox;
  return { gram, solve, apply, total: gram + solve.reduce((sum, cost, g) => sum + cost * groups[g].length, 0) + apply };
}

/**
 * Denoises `data` (nvox voxels × frames volumes, volume-major) into `output` (a Float32Array
 * of the same length, for example the data view of the output NIfTI). Returns { data, max }:
 * the output and its largest finite value (-Infinity when there is none), from the workers.
 * The result equals one run of the group solves on the summed Gram matrices: partial sums are
 * added in chunk order, whatever worker answers first.
 * @param groups the fitted volume groups, from fittedGroups(bvals)
 * @param onProgress (fraction, text) after each chunk or volume
 * @param spawn returns a new worker running worker.js's handler: an object with
 *   `postMessage(message, transfer)`, `terminate()` and assignable `onmessage({ data })` and
 *   `onerror({ message })`, as a Web Worker has
 * @param workers how many workers to start at most (default 1)
 */
export async function denoiseSeries({ data, nvox, frames, groups, output, signal, onProgress, spawn, workers: count = 1 }) {
  const out = output ?? new Float32Array(data.length);
  if (out.length !== data.length) throw new Error(`The output holds ${out.length} values, not ${data.length}.`);
  const ranges = voxelRanges(nvox, CHUNK_VOXELS);
  const pool = createWorkerPool({
    createWorker: spawn,
    size: Math.max(1, Math.min(count, ranges.length)),
    lazy: false,
    signal,
    abortMessage: "Denoising cancelled",
    errorMessage: "A denoising worker failed.",
    taskErrorMode: "fail-pool",
  });
  const costs = passCosts(groups, nvox);
  let done = 0;
  const advance = (cost, text) => onProgress?.((done += cost) / costs.total, text);
  const chunk = (first, chunkCount) => gatherChunk(data, nvox, frames, first, chunkCount);
  const runPass = (items, request, receive) => pool.forEach(
    items,
    (item, id) => {
      const message = { id, ...request(...item) };
      return { message, transfer: message.data ? [message.data.buffer] : [] };
    },
    (message, item) => receive(message, item),
  );
  try {
    // Sum the partial Gram matrices in chunk order as they become contiguous, so a run does
    // not depend on which worker answers first and no more parts are held than necessary.
    const grams = [];
    const parts = new Map();
    let next = 0;
    const gramRequest = (first, chunkCount) => ({ type: "gram", data: chunk(first, chunkCount), count: chunkCount, groups });
    const addGrams = (message, [, chunkCount]) => {
      parts.set(message.id, message.grams);
      for (let part = parts.get(next); part; part = parts.get(next)) {
        parts.delete(next++);
        part.forEach((gram, g) => {
          if (!grams[g]) grams[g] = gram;
          else {
            for (let i = 0; i < gram.length; i++) {
              grams[g][i] += gram[i];
            }
          }
        });
      }
      advance((costs.gram * chunkCount) / nvox, "Adding Gram sums…");
    };
    await runPass(ranges, gramRequest, addGrams);

    // One message per volume; every worker gets the Gram matrices first.
    const volumes = groups.flatMap((group, g) => group.map((_t, j) => [g, j]));
    const coefficients = groups.map((group) => new Float64Array(group.length * (group.length + 1)));
    const failures = new Map();
    let solved = 0;
    pool.broadcast({ type: "grams", grams, groups });
    const solveRequest = (g, j) => ({ type: "solve", g, j });
    const keepRow = (message, [g, j]) => {
      if (message.failed) failures.set(message.id, message.failed);
      else coefficients[g].set(message.row, j * (groups[g].length + 1));
      advance(costs.solve[g], `Solving volume ${++solved} of ${volumes.length}…`);
    };
    await runPass(volumes, solveRequest, keepRow);
    // Report the first volume that fails in group order, as one serial solve does.
    if (failures.size) throw new Error(failures.get(Math.min(...failures.keys())));

    let max = -Infinity;
    const applyRequest = (first, chunkCount) => ({ type: "apply", data: chunk(first, chunkCount), count: chunkCount, groups, coefficients });
    const storeChunk = (message, [first, chunkCount]) => {
      scatterChunk(out, message.data, nvox, frames, first, chunkCount);
      max = Math.max(max, message.max);
      advance((costs.apply * chunkCount) / nvox, "Predicting volumes…");
    };
    await runPass(ranges, applyRequest, storeChunk);
    return { data: out, max };
  } finally {
    await pool.close();
  }
}
