// The web app's fitting pool: the shared backend selection on a few Web Workers.
import { fitVolume as fitShared } from "@neurodesk/noddi/fit-pool";
import { defaultWorkerCount } from "@neurodesk/webapp-components/worker/pool";
import { runWorkerTask } from "@neurodesk/webapp-components/worker/task";

export function workerCount(hardware = globalThis.navigator?.hardwareConcurrency ?? 2) {
  return defaultWorkerCount({ maxWorkers: 4, hardwareConcurrency: hardware });
}

const spawn = () => new Worker(new URL("./fit-worker.js", import.meta.url), { type: "module" });

/**
 * Runs the shared tensor and NODDI fit with the browser worker adapters.
 * @returns {Promise<{ tensor: Record<string, Float32Array>, noddi: Record<string, Float32Array> | null }>}
 */
export function fitVolume(options) {
  return fitShared({ ...options, spawn, workers: workerCount(), dtifit: fitDtifitVolume });
}

/** Runs niimath dtifit in its own worker; cancellation terminates its module and filesystem. */
function fitDtifitVolume(input, signal) {
  return runWorkerTask({
    createWorker: () => new Worker(new URL("./dtifit-worker.js", import.meta.url), { type: "module" }),
    message: input,
    signal,
    abortMessage: "Fitting cancelled",
    errorMessage: "The niimath dtifit worker failed.",
    onMessage: (message) => message?.type !== "error" && message?.type !== "done",
    selectResult: (message) => {
      if (message.type === "error") throw new Error(message.message);
      return message.tensor;
    },
  });
}
