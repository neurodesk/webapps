// SPDX-License-Identifier: Apache-2.0
// The web app's runtimes for the Synb0-DisCo pipeline (synb0/pipeline.js): this package's
// n4-worker.js for N4, @neurodesk/greedy's single-threaded worker, @neurodesk/pepolar's worker,
// ONNX Runtime Web in the calling worker, the app's MindGrab and CompressionStream. Every N4,
// greedy and pepolar call gets its own worker, terminated when it ends or the run is cancelled.
import * as ort from 'onnxruntime-web/wasm';
import { gzip } from '../syn/browser.js';

/** ONNX Runtime Web gains little past 4 threads on this network (the #508 benchmarks). */
export const MAX_ORT_THREADS = 4;

/**
 * Posts one message to a new module worker and resolves with `pick(reply)`. `onReply(data)` sees
 * every reply first and returns true for the ones that are not the answer (pepolar's log lines).
 */
function once(url, message, signal, pick, onReply = () => false) {
  signal?.throwIfAborted();
  const worker = new Worker(url, { type: 'module' });
  return new Promise((resolve, reject) => {
    const settle = (error, value) => {
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => settle(signal.reason ?? new DOMException('Cancelled.', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onerror = (event) => settle(new Error(event.message || 'A worker failed.'));
    worker.onmessage = ({ data }) => {
      if (onReply(data)) return;
      if (data?.error !== undefined) settle(new Error(data.error));
      else settle(null, pick(data));
    };
    worker.postMessage(message);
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
 * @param {{ wasm?: string, numThreads?: number }} [options.ort] ort-wasm-simd-threaded.wasm's URL and threads
 * @param {(bytes: Uint8Array, options: { signal?: AbortSignal }) => Promise<Uint8Array>} [options.mindgrab]
 *   the app's MindGrab ('mindgrab' model) brain mask; not needed when the user gives the T1w mask
 */
export function browserRuntime({ n4Worker, n4Kernel, greedyWorker, pepolarWorker, pepolarKernel, ort: ortOptions = {}, mindgrab } = {}) {
  if (!n4Worker || !n4Kernel || !greedyWorker || !pepolarWorker || !pepolarKernel) {
    throw new Error('The Synb0-DisCo browser runtime needs the N4, greedy and pepolar worker URLs and kernels.');
  }
  if (ortOptions.wasm) ort.env.wasm.wasmPaths = { wasm: String(ortOptions.wasm) };
  const isolated = globalThis.crossOriginIsolated === true;
  ort.env.wasm.numThreads = ortOptions.numThreads ?? (isolated ? Math.min(MAX_ORT_THREADS, navigator.hardwareConcurrency || 1) : 1);
  return {
    ort,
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
      const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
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
