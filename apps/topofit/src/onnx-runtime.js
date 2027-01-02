import * as ort from 'onnxruntime-web/wasm';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { createOrtWorkerRuntime } from '@neurodesk/webapp-components/worker';

// A fixed count keeps every machine on the same arithmetic. Two threads reproduce the
// single-thread outputs bit for bit; four or more change rounding in trega and white orders 1-3.
const ortRuntime = createOrtWorkerRuntime(ort, {
  wasmPaths: { wasm: wasmURL, mjs: wasmModuleURL },
  maxThreads: 2,
});

export const Tensor = ort.Tensor;

export function configureBrowserRuntime() {
  return ortRuntime.configure();
}

export async function createBrowserSession(bytes) {
  const { session } = await ortRuntime.createSession(bytes, {
    executionProviders: ['wasm'],
    fallbackToWasm: false,
  });
  return session;
}

export function browserRuntime() {
  return {
    inference: 'ONNX Runtime Web WASM',
    onnxruntime: ortRuntime.version || '1.29.0',
    // Without cross-origin isolation or nested workers ONNX Runtime runs on one thread.
    threads: ortRuntime.threads,
    graphOptimizationLevel: 'all',
  };
}
