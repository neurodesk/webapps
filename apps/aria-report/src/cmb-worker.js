// Isolated single-fold SHIVA-CMB v5 inference worker.
// Spawned per fold and terminated immediately after transferring the Float32Array
// output back so ONNX Runtime's WASM/WebGPU arena is completely reclaimed.
import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { fetchModel } from '@neurodesk/webapp-components/worker';

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

// Peak FP32 activation tensor in SHIVA-CMB v5 ResUnet3D-8.7.2 is 183.9 MiB.
const MIN_WEBGPU_STORAGE_BYTES = 268435456;

async function pickBackend(requested) {
  if (requested === 'wasm') return 'wasm';
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!adapter || adapter.info?.isFallbackAdapter) return 'wasm';
  const maxStorage = adapter.limits?.maxStorageBufferBindingSize ?? 0;
  if (maxStorage < MIN_WEBGPU_STORAGE_BYTES) return 'wasm';
  return 'webgpu';
}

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
    let backend = await pickBackend(requestedBackend);
    self.postMessage({ type: 'progress', fraction: 0.4, message: `Running SHIVA-CMB (${backend === 'webgpu' ? 'WebGPU' : 'CPU'})…` });
    let prob;
    try {
      prob = await runOnBackend(modelBytes, tensor, shape, backend);
    } catch (err) {
      if (backend !== 'webgpu') throw err;
      self.postMessage({ type: 'log', message: `SHIVA-CMB WebGPU fallback to CPU (${err.message || err})` });
      backend = 'wasm';
      prob = await runOnBackend(modelBytes, tensor, shape, 'wasm');
    }
    self.postMessage({ type: 'result', prob, backend }, [prob.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
