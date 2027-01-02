import * as ort from 'onnxruntime-web/webgpu';
import wasmURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmModuleURL from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { runSynthstrip } from '@neurodesk/synthstrip';
import { createBrowserSession } from '@neurodesk/synthstrip/browser';
import { createOrtWorkerRuntime, fetchModel } from '@neurodesk/webapp-components/worker';
import { SYNTHSTRIP_MODEL, SYNTHSTRIP_NOCSF_MODEL } from '@neurodesk/synthstrip/model';

const ortRuntime = createOrtWorkerRuntime(ort, {
  wasmPaths: { wasm: wasmURL, mjs: wasmModuleURL },
  maxThreads: 4,
});

// noCsf selects mri_synthstrip --no-csf's weights: the same graph, trained to leave CSF out.
export async function extractSynthstrip({ volume, noCsf = false, onProgress }) {
  const asset = noCsf ? SYNTHSTRIP_NOCSF_MODEL : SYNTHSTRIP_MODEL;
  await ortRuntime.configure();
  return runSynthstrip({
    volume,
    async loadModel() {
      const { url, bytes, sha256 } = asset;
      onProgress(0, 'Downloading SynthStrip model…');
      const model = await fetchModel({ url, integrity: { bytes, sha256 } }, {
        onProgress: ({ fraction }) => onProgress((fraction || 0) * 0.15, 'Downloading SynthStrip model…'),
      });
      return { bytes: model, hash: sha256 };
    },
    // Layer by layer in slabs: one whole-graph session outgrows the 4 GB WebAssembly heap at 256³.
    createSession: (bytes, dims) => createBrowserSession(bytes, dims, ort, { asset }),
    Tensor: ort.Tensor,
    onProgress,
  });
}
