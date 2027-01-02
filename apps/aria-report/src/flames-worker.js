// Isolated FLAMeS white-matter lesion segmentation worker (reuses @neurodesk/white-matter-lesions).
// Terminated immediately after returning the binary WMH mask so its ORT arena is freed.
import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { createOrtWorkerRuntime, fetchModel } from '@neurodesk/webapp-components/worker';
import { runFolds, toNetworkResolution } from '@neurodesk/white-matter-lesions';
import { FLAMES_FOLDS } from '@neurodesk/white-matter-lesions/assets';
import { resampleFromTo } from '@neurodesk/tumour-report/preprocess';

const ortRuntime = createOrtWorkerRuntime(ort, {
  wasmPaths: { wasm: wasmURL, mjs: wasmModuleURL },
  maxThreads: 8,
  minStorageBufferBindingSize: 268435456,
  onLog: (message) => self.postMessage({ type: 'log', message }),
});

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

    const { result, backend } = await ortRuntime.runWithFallback(
      requestedBackend || 'auto',
      runWith,
      { onFallback: (err) => self.postMessage({ type: 'log', message: `FLAMeS WebGPU fallback to CPU (${err.message || err})` }) },
    );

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
