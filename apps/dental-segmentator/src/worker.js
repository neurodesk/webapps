// DentalSegmentator worker: fetches & verifies pinned 3D nnU-Net ONNX weights,
// initializes WebGPU/WASM session, and runs Gaussian sliding-window 5-class CBCT segmentation.
import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { createOrtWorkerRuntime, fetchModel } from '@neurodesk/webapp-components/worker';
import { MODEL } from './config.js';
import { runDentalSegmentatorPipeline } from './core/dentalSegmentator.js';

let cachedModelBytes = null;
let cachedSession = null;
let cachedBackend = null;

const progress = (pct, message) => self.postMessage({ type: 'progress', pct, message });
const log = (message) => self.postMessage({ type: 'log', message });

const ortRuntime = createOrtWorkerRuntime(ort, {
  wasmPaths: { wasm: wasmURL, mjs: wasmModuleURL },
  maxThreads: 8,
  onLog: log,
});

async function ensureModelBytes() {
  if (cachedModelBytes) return cachedModelBytes;
  progress(2, 'Downloading DentalSegmentator 3D nnU-Net model...');
  const t0 = performance.now();
  const bytes = await fetchModel(
    { url: MODEL.url, integrity: { bytes: MODEL.bytes, sha256: MODEL.sha256 } },
    {
      onProgress: ({ fraction }) => {
        const pct = 2 + Math.round(14 * (fraction || 0));
        progress(pct, `Downloading DentalSegmentator model (${Math.round(100 * (fraction || 0))}%)...`);
      },
      requestFailureMessage: 'Could not download DentalSegmentator model weights. Check your connection and retry.',
    },
  );
  cachedModelBytes = bytes;
  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  log(`Verified ${MODEL.filename} (${(bytes.byteLength / 1048576).toFixed(1)} MB) in ${elapsed}s.`);
  return cachedModelBytes;
}

async function ensureSession(requestedBackend) {
  const backend = await ortRuntime.selectBackend(requestedBackend);
  if (cachedSession && cachedBackend === backend) {
    return { session: cachedSession, backend };
  }
  if (cachedSession) {
    try {
      await cachedSession.release();
    } catch {
      // Ignore release errors when switching backends.
    }
    cachedSession = null;
    cachedBackend = null;
  }

  const bytes = await ensureModelBytes();
  progress(16, `Initializing ${backend === 'webgpu' ? 'WebGPU' : 'WebAssembly'} session...`);
  const created = await ortRuntime.createSession(bytes, {
    executionProviders: [backend],
    fallbackToWasm: requestedBackend === 'auto' && backend === 'webgpu',
    onFallback: (err) => log(`WebGPU session failed (${err?.message || err}); falling back to WebAssembly.`),
  });
  cachedSession = created.session;
  cachedBackend = created.backend;
  log(`Initialized ONNX Runtime Web session on ${created.backend}.`);
  return { session: cachedSession, backend: cachedBackend };
}

self.onmessage = async (event) => {
  const { vol, options } = event.data || {};
  try {
    const requestedBackend = options.backend || 'auto';
    let { session, backend } = await ensureSession(requestedBackend);
    const t0 = performance.now();

    const patchRunner = async (patchFloat32, patchShape) => {
      const runOnce = async (sess) => {
        const inputTensor = new ort.Tensor('float32', patchFloat32, [1, 1, patchShape[0], patchShape[1], patchShape[2]]);
        try {
          const outputs = await sess.run({ input: inputTensor });
          const outTensor = outputs.logits || Object.values(outputs)[0];
          const logits = new Float32Array(outTensor.data);
          outTensor.dispose?.();
          return logits;
        } finally {
          inputTensor.dispose?.();
        }
      };
      try {
        return await runOnce(session);
      } catch (err) {
        if (requestedBackend === 'auto' && backend === 'webgpu') {
          ortRuntime.markWebGpuFailed();
          log(`WebGPU patch execution failed (${err?.message || err}); falling back to WebAssembly.`);
          const fb = await ensureSession('wasm');
          session = fb.session;
          backend = fb.backend;
          return runOnce(session);
        }
        throw err;
      }
    };

    const result = await runDentalSegmentatorPipeline(vol, patchRunner, {
      ...options,
      onProgress: (pct, msg) => progress(Math.max(18, pct), msg),
    });

    const inferenceMs = Math.round(performance.now() - t0);
    log(`DentalSegmentator completed ${result.patchCount} patch(es) in ${(inferenceMs / 1000).toFixed(1)}s (${backend}).`);
    self.postMessage(
      {
        type: 'done',
        result: {
          backend,
          inferenceMs,
          result,
        },
      },
      [result.labels.buffer],
    );
  } catch (err) {
    self.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
