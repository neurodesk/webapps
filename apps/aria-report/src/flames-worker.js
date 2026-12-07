// Isolated FLAMeS white-matter lesion segmentation worker (reuses @neurodesk/white-matter-lesions).
// Terminated immediately after returning the binary WMH mask so its ORT arena is freed.
import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { fetchModel } from '@neurodesk/webapp-components/worker';
import { runFolds, toNetworkResolution } from '@neurodesk/white-matter-lesions';
import { FLAMES_FOLDS } from '@neurodesk/white-matter-lesions/assets';
import { resampleFromTo } from '@neurodesk/tumour-report/preprocess';

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;

async function pickBackend(requested) {
  if (requested === 'wasm') return 'wasm';
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!adapter || adapter.info?.isFallbackAdapter) return 'wasm';
  if ((adapter.limits?.maxStorageBufferBindingSize ?? 0) < 268435456) return 'wasm';
  return 'webgpu';
}

self.onmessage = async ({ data: job }) => {
  try {
    const { volume, brainMask, backend: requestedBackend } = job;
    const { volume: netVol, resampledFrom } = toNetworkResolution(volume, { skullStripped: false });
    let netMask = brainMask;
    if (resampledFrom) {
      const mVol = { data: Float32Array.from(brainMask, (v) => (v ? 1 : 0)), dims: volume.dims, affine: volume.affine };
      const res = resampleFromTo(mVol, netVol.dims, netVol.affine, 0);
      netMask = Uint8Array.from(res.data, (v) => (v >= 0.5 ? 1 : 0));
    }

    const foldAsset = FLAMES_FOLDS[0];
    let backend = await pickBackend(requestedBackend);

    const runWith = (ep) => runFolds({
      volume: netVol,
      brainMask: netMask,
      folds: 1,
      loadModel: async () => {
        self.postMessage({ type: 'progress', fraction: 0.05, message: 'Downloading FLAMeS model…' });
        return fetchModel(
          { url: foldAsset.url, integrity: { bytes: foldAsset.bytes, sha256: foldAsset.sha256 } },
          {
            onProgress: ({ fraction }) => {
              self.postMessage({ type: 'progress', fraction: 0.05 + 0.25 * (fraction || 0), message: 'Downloading FLAMeS model…' });
            },
          },
        );
      },
      createSession: (bytes) => ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: 'all' }),
      Tensor: ort.Tensor,
      onPatch: (n, total) => {
        self.postMessage({ type: 'progress', fraction: 0.3 + 0.65 * (n / Math.max(1, total)), message: `FLAMeS WMH patch ${n}/${total}` });
      },
    });

    let result;
    try {
      result = await runWith(backend);
    } catch (err) {
      if (backend !== 'webgpu') throw err;
      self.postMessage({ type: 'log', message: `FLAMeS WebGPU fallback to CPU (${err.message || err})` });
      backend = 'wasm';
      result = await runWith('wasm');
    }

    let probNative = result.probability;
    if (resampledFrom) {
      probNative = resampleFromTo(
        { data: result.probability, dims: netVol.dims, affine: netVol.affine },
        volume.dims,
        volume.affine,
        1,
      ).data;
    }
    const mask = new Uint8Array(probNative.length);
    for (let i = 0; i < mask.length; i++) {
      if (probNative[i] >= 0.5) mask[i] = 1;
    }

    self.postMessage(
      {
        type: 'result',
        mask,
        backend,
        model: { id: 'flames-fold0', file: foldAsset.filename, sha256: foldAsset.sha256, license: 'CC-BY-4.0' },
      },
      [mask.buffer],
    );
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || String(error) });
  }
};
