// Isolated single-fold SHIVA-CMB v5 inference worker.
// Spawned per fold and terminated immediately after transferring the Float32Array
// output back so ONNX Runtime's WASM/WebGPU arena is completely reclaimed.
import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { createOrtWorkerRuntime, fetchModel } from '@neurodesk/webapp-components/worker';

// Peak FP32 activation tensor in SHIVA-CMB v5 ResUnet3D-8.7.2 is 183.9 MiB.
const MIN_WEBGPU_STORAGE_BYTES = 268435456;

const ortRuntime = createOrtWorkerRuntime(ort, {
  wasmPaths: { wasm: wasmURL, mjs: wasmModuleURL },
  maxThreads: 4,
  minStorageBufferBindingSize: MIN_WEBGPU_STORAGE_BYTES,
  onLog: (message) => self.postMessage({ type: 'log', message }),
});

async function runOnBackend(modelBytes, tensorData, shape, backend) {
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: [backend],
    graphOptimizationLevel: 'all',
  });
  let input;
  let outputs;
  try {
    input = new ort.Tensor('float32', tensorData, shape);
    outputs = await session.run({ [session.inputNames[0]]: input });
    const raw = await outputs[session.outputNames[0]].getData();
    return Float32Array.from(raw);
  } finally {
    input?.dispose();
    if (outputs) {
      for (const value of Object.values(outputs)) value.dispose();
    }
    await session.release();
  }
}

self.onmessage = async ({ data: job }) => {
  try {
    const { asset, tensor, shape, backend: requestedBackend } = job;
    self.postMessage({ type: 'progress', fraction: 0, message: `Downloading ${asset.filename}…` });
    const buf = await fetchModel(
      { url: asset.url, integrity: { bytes: asset.bytes, sha256: asset.sha256 } },
      {
        onProgress: ({ fraction }) => {
          self.postMessage({ type: 'progress', fraction: (fraction || 0) * 0.35, message: `Downloading ${asset.filename}…` });
        },
      },
    );
    const modelBytes = new Uint8Array(buf);
    const { result: prob, backend } = await ortRuntime.runWithFallback(
      requestedBackend || 'auto',
      (ep) => {
        self.postMessage({ type: 'progress', fraction: 0.4, message: `Running SHIVA-CMB (${ep === 'webgpu' ? 'WebGPU' : 'CPU'})…` });
        return runOnBackend(modelBytes, tensor, shape, ep);
      },
      { onFallback: (err) => self.postMessage({ type: 'log', message: `SHIVA-CMB WebGPU fallback to CPU (${err.message || err})` }) },
    );
    self.postMessage({ type: 'result', prob, backend }, [prob.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
