// SPDX-License-Identifier: Apache-2.0
// The web app's runtimes for the Synb0-DisCo pipeline (synb0/pipeline.js): this package's
// n4-worker.js for N4, @neurodesk/greedy's single-threaded worker, @neurodesk/pepolar's worker,
// ONNX Runtime Web in the calling worker, the app's MindGrab and CompressionStream. Every N4,
// greedy and pepolar call gets its own worker, terminated when it ends or the run is cancelled.
import * as ort from 'onnxruntime-web/wasm';
import { createOrtWorkerRuntime } from '@neurodesk/webapp-components/worker/ort';
import { runWorkerTask } from '@neurodesk/webapp-components/worker/task';
import { gzip } from '../syn/browser.js';

/** ONNX Runtime Web gains little past 4 threads on this network (the #508 benchmarks). */
export const MAX_ORT_THREADS = 4;

function sameOriginWorkerUrl(url) {
  const base = globalThis.location?.href;
  const resolved = base ? new URL(String(url), base) : new URL(String(url));
  const origin = globalThis.location?.origin;
  if (origin && origin !== 'null' && resolved.origin !== origin) {
    throw new Error(`Refusing cross-origin worker URL: ${resolved.origin}`);
  }
  return resolved;
}

/**
 * Posts one message to a new module worker and resolves with `pick(reply)`. `onReply(data)` sees
 * every reply first and returns true for the ones that are not the answer (pepolar's log lines).
 */
function once(url, message, signal, pick, onReply = () => false) {
  const workerUrl = sameOriginWorkerUrl(url);
  return runWorkerTask({
    createWorker: () => new Worker(workerUrl, { type: 'module' }),
    message,
    signal,
    abortMessage: 'Cancelled.',
    errorMessage: 'A worker failed.',
    onMessage: onReply,
    selectResult: (data) => {
      if (data?.error !== undefined) throw new Error(data.error);
      return pick(data);
    },
  });
}

/**
 * The runtime correctSynb0 takes, on Web Workers.
 * @param {object} options
 * @param {string | URL} options.n4Worker the bundler's URL of this package's src/syn/n4-worker.js
 * @param {{ module: string, wasm?: string }} options.n4Kernel the URLs of @neurodesk/n4/module and /wasm
 * @param {string | URL} options.greedyWorker the bundler's URL of @neurodesk/greedy/worker
 * @param {string | URL} options.pepolarWorker the bundler's URL of @neurodesk/pepolar/worker
 * @param {{ threadsUrl: string, singleUrl: string, threads: number }} options.pepolarKernel the staged pepolar glue
 * @param {{ wasm?: string, numThreads?: number, onLog?: (line: string) => void }} [options.ort] ort-wasm-simd-threaded.wasm's URL and threads
 * @param {(bytes: Uint8Array, options: { signal?: AbortSignal }) => Promise<Uint8Array>} [options.mindgrab]
 *   the app's MindGrab ('mindgrab' model) brain mask; not needed when the user gives the T1w mask
 */
export function browserRuntime({ n4Worker, n4Kernel, greedyWorker, pepolarWorker, pepolarKernel, ort: ortOptions = {}, mindgrab } = {}) {
  if (!n4Worker || !n4Kernel || !greedyWorker || !pepolarWorker || !pepolarKernel) {
    throw new Error('The Synb0-DisCo browser runtime needs the N4, greedy and pepolar worker URLs and kernels.');
  }
  const ortRuntime = createOrtWorkerRuntime(ort, {
    wasmPaths: ortOptions.wasm ? { wasm: String(ortOptions.wasm) } : undefined,
    maxThreads: ortOptions.numThreads ?? MAX_ORT_THREADS,
    onLog: ortOptions.onLog,
  });
  return {
    ort,
    configureOrt: (options) => ortRuntime.configure(options),
    gzip,
    n4T1: (image, weight, { signal } = {}) =>
      once(n4Worker, { image, weight, kernel: n4Kernel, profile: 'default' }, signal, (data) => data.output),
    greedy: (method, args, { signal } = {}) => once(greedyWorker, { id: 1, method, ...args }, signal, (data) => data.result),
    pepolar: ({ image, acqparams, options }, { signal, onLog } = {}) =>
      once(pepolarWorker, { ...pepolarKernel, image, acqparams, options }, signal, (data) => data.result, (data) => {
        if (data?.log === undefined) return false;
        onLog?.(data.log);
        return true;
      }),
    /** One fold: a session for it alone, released after the run, so only one fold's heap is live. */
    async infer({ model, input, shape }, { signal } = {}) {
      signal?.throwIfAborted();
      const { session } = await ortRuntime.createSession(model, {
        executionProviders: ['wasm'],
        fallbackToWasm: false,
        signal,
      });
      try {
        signal?.throwIfAborted();
        const outputs = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, shape) });
        return Float32Array.from(outputs[session.outputNames[0]].data);
      } finally {
        await session.release();
      }
    },
    mindgrab: mindgrab ?? (() => Promise.reject(new Error('Give the T1w brain mask, or a MindGrab runtime.'))),
  };
}
