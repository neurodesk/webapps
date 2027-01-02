// A pool of @neurodesk/hmc-registration kernels, each in its own worker. The workers speak the
// kernel worker's protocol (@neurodesk/hmc-registration/worker):
//
//   in:  { id, argv, inputs, kernel? }        inputs: { "name.nii": Uint8Array, ... }
//   out: { id, outputs, log } or { id, error, log }
//
// The web app spawns that module worker; the command line spawns a worker thread
// (node-worker.js) that answers in the same way. Each kernel holds one registration at a time
// and starts at the INITIAL_MEMORY of its build (256 MiB), so `workers` sets the memory too.
//
// Cancellation: the pool checks the AbortSignal before it sends each task, and an abort
// terminates every worker at once, the running tasks included, which frees their memory.
import { createWorkerPool } from "@neurodesk/webapp-components/worker/pool";

/** The error a cancelled run rejects with when the signal gives no reason. */
export function cancelled() {
  return new DOMException("Head-motion correction cancelled.", "AbortError");
}

/**
 * @param {object} options
 * @param {() => object} options.spawn returns a new worker: `postMessage(message, transfer)`,
 *   `terminate()` (a Promise or nothing) and assignable `onmessage({ data })` and
 *   `onerror({ message })`, as a Web Worker has
 * @param {number} options.workers how many workers to start at most
 * @param {AbortSignal} [options.signal] cancels every task and terminates the workers
 * @param {{ module: string, wasm: string }} [options.kernel] kernel file URLs for the browser worker
 */
export function createRegistrationPool({ spawn, workers, signal, kernel }) {
  if (!Number.isInteger(workers) || workers < 1) throw new Error("workers must be a positive whole number.");
  const pool = createWorkerPool({
    createWorker: spawn,
    size: workers,
    signal,
    abortMessage: "Head-motion correction cancelled.",
    errorMessage: "A registration worker failed.",
    closedMessage: "The registration pool is closed.",
    lazy: true,
    taskErrorMode: "reject-task",
    parseReply: (data, job) => {
      if (data?.id !== job.matchId) return { ignore: true };
      if (data.error !== undefined) {
        const error = new Error(data.error);
        error.log = data.log ?? [];
        return { error };
      }
      return { value: { outputs: data.outputs, log: data.log ?? [] } };
    },
  });

  return {
    /**
     * Queues one kernel run. `task.inputs` may be a function, called when a worker is free, so
     * that a long series does not hold every volume's NIfTI at once; `task.transfer` moves the
     * input buffers to the worker instead of copying them.
     * @param {{ argv: string[], inputs: Record<string, Uint8Array> | (() => Record<string, Uint8Array>), transfer?: boolean }} task
     * @returns {Promise<{ outputs: Record<string, Uint8Array>, log: string[] }>}
     */
    run(task) {
      return pool.run({
        prepare: (id) => {
          const inputs = typeof task.inputs === "function" ? task.inputs() : task.inputs;
          const transfer = task.transfer ? [...new Set(Object.values(inputs).map((bytes) => bytes.buffer))] : [];
          const message = { id, argv: task.argv, inputs };
          if (kernel) message.kernel = kernel;
          return { message, transfer, matchId: id };
        },
      });
    },
    /** Terminates every worker. Resolves when they have all ended. */
    close() {
      return pool.close();
    },
    /** How many workers were started. */
    get started() {
      return pool.started;
    },
  };
}
