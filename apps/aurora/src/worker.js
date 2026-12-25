// AURORA Web Worker: reads native or SRI24 T1c NIfTI, optionally runs rigid SRI24 registration
// and skull stripping via @neurodesk/brats-preprocess/browser, downloads & verifies the pinned
// ONNX model, runs segmentMetastasis, and back-projects probabilities to the native grid.
import * as ort from "onnxruntime-web/webgpu";
import wasmURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmModuleURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { decodeNiftiBuffer, parseNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { withBackendChoice } from "@neurodesk/runtime-support/mindgrab/backend";
import {
  backprojectProbabilitiesBrowser,
  preprocessForBratsBrowser,
} from "@neurodesk/brats-preprocess/browser";
import {
  checkPreparedGrid,
  monaiToNiftiFloat32,
  segmentMetastasis,
  thresholdProbabilities,
} from "@neurodesk/aurora";
import { DEFAULT_MODEL_ID, modelById } from "@neurodesk/aurora/models";

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message) => self.postMessage({ type: "log", message });

async function runInference({ volume, model, bytes, backend, threshold, returnProbabilities, baseProgress, span }) {
  log(`AURORA ${model.id} on ${backend === "webgpu" ? "WebGPU" : `WebAssembly, ${ort.env.wasm.numThreads} threads`} (threshold ${threshold.toFixed(2)}, tta=false)`);
  const session = await ort.InferenceSession.create(bytes, { executionProviders: [backend], graphOptimizationLevel: "all" });
  try {
    return await segmentMetastasis({
      volume,
      model,
      threshold,
      returnProbabilities,
      runPatch: async (tile) => {
        const input = new ort.Tensor("float32", tile, [1, 1, ...model.patch]);
        let outputs;
        try {
          outputs = await session.run({ [session.inputNames[0]]: input });
          return await outputs[session.outputNames[0]].getData();
        } finally {
          input.dispose();
          for (const output of Object.values(outputs || {})) output.dispose();
        }
      },
      onPatch: (n, total) => progress(baseProgress + span * (n / total), `Segmenting · window ${n} of ${total}`),
    });
  } finally {
    await session.release();
  }
}

// Software adapters (SwiftShader) run 3D U-Nets much slower than threaded WASM, so only use hardware WebGPU.
async function gpuBackend() {
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!adapter) {
    log("No WebGPU adapter; running on the CPU");
    return "wasm";
  }
  if (adapter.info?.isFallbackAdapter) {
    log(`WebGPU offers only a software adapter (${adapter.info.description || adapter.info.vendor || "fallback"}); running on the CPU`);
    return "wasm";
  }
  return "webgpu";
}

self.onmessage = async ({ data: job }) => {
  try {
    const model = modelById(job.modelId || DEFAULT_MODEL_ID);
    const preprocessMode = job.preprocess || "auto";
    const skullStrip = job.skullStrip || "synthstrip";
    const started = performance.now();

    progress(0, "Reading T1c image…");
    const parsed = parseNiftiVolume(await decodeNiftiBuffer(await job.file.arrayBuffer()));
    const nativeVolume = {
      data: parsed.imageData,
      dims: parsed.dims,
      affine: parsed.affine,
    };
    const { headerBytes } = parsed;

    const prep = await preprocessForBratsBrowser({
      volumes: { t1c: nativeVolume },
      roles: ["t1c"],
      mode: preprocessMode,
      skullStrip,
      ort,
      assetBase: job.assetBase,
      backend: job.backend || "auto",
      withMindgrabBackend: withBackendChoice,
      onProgress: (fraction, message) => progress(0.45 * fraction, message),
      onLog: log,
    });

    const atlasVolume = prep.volumes.t1c;
    if (!prep.preprocessed) {
      checkPreparedGrid(atlasVolume, "T1c");
    }

    const dlStart = prep.preprocessed ? 0.45 : 0;
    const dlSpan = prep.preprocessed ? 0.1 : 0.15;
    const infStart = dlStart + dlSpan;
    const infSpan = prep.preprocessed ? 0.37 : 1 - infStart;

    progress(dlStart, "Downloading the AURORA model…");
    const bytes = await fetchModel({ url: model.url, integrity: { bytes: model.bytes, sha256: model.sha256 } }, {
      onProgress: ({ fraction }) => progress(dlStart + dlSpan * (fraction || 0), "Downloading the AURORA model…"),
    });

    let backend = job.backend === "auto" ? await gpuBackend() : "wasm";
    let result;
    try {
      result = await runInference({
        volume: atlasVolume,
        model,
        bytes,
        backend,
        threshold: job.threshold,
        returnProbabilities: prep.preprocessed,
        baseProgress: infStart,
        span: infSpan,
      });
    } catch (error) {
      if (backend !== "webgpu") throw error;
      log(`WebGPU failed (${error.message}); continuing on the CPU`);
      backend = "wasm";
      result = await runInference({
        volume: atlasVolume,
        model,
        bytes,
        backend,
        threshold: job.threshold,
        returnProbabilities: prep.preprocessed,
        baseProgress: infStart,
        span: infSpan,
      });
    }

    let labels = result.labels;
    let wholeMask = result.wholeMask;
    let enhancingMask = result.enhancingMask;
    let outDims = result.dims;
    let outAffine = result.affine;
    const brainMask = prep.preprocessed ? prep.nativeBrainMask : null;

    if (prep.preprocessed) {
      progress(0.92, "Mapping segmentation probabilities to native grid…");
      const [atlasWhole, atlasEnh] = result.probabilities.map((ch) => monaiToNiftiFloat32(ch, result.dims));
      const [nativeWhole, nativeEnh] = await backprojectProbabilitiesBrowser({
        channels: [atlasWhole, atlasEnh],
        atlasDims: prep.atlasDims,
        atlasAffine: prep.atlasAffine,
        nativeCentreNii: prep.nativeCentreNii,
        centerToAtlasMatrix: prep.centerToAtlasMatrix,
      });
      const thresholded = thresholdProbabilities(nativeWhole, nativeEnh, job.threshold);
      labels = thresholded.labels;
      wholeMask = thresholded.wholeMask;
      enhancingMask = thresholded.enhancingMask;
      outDims = nativeVolume.dims;
      outAffine = nativeVolume.affine;
    }

    const transfers = [labels.buffer, wholeMask.buffer, enhancingMask.buffer, headerBytes];
    if (brainMask) transfers.push(brainMask.buffer);

    self.postMessage(
      {
        type: "result",
        labels,
        wholeMask,
        enhancingMask,
        brainMask,
        dims: outDims,
        affine: outAffine,
        headerBytes,
        preprocessed: prep.preprocessed,
        qc: prep.qc,
        provenance: {
          model: { id: model.id, file: model.filename, sha256: model.sha256, network: model.network },
          weights: "BrainLesion AURORA weights v1.0.0 (Zenodo 10557069), t1c-o_best",
          backend,
          tta: false,
          threshold: job.threshold,
          preprocessed: prep.preprocessed,
          skullStrip: prep.preprocessed ? skullStrip : "none",
          outputGrid: prep.preprocessed ? "native" : "atlas",
          windows: result.windows,
          seconds: Math.round((performance.now() - started) / 100) / 10,
        },
      },
      transfers,
    );
  } catch (error) {
    self.postMessage({ type: "error", message: error.message || String(error) });
  }
};
