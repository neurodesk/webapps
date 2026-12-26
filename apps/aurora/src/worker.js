// AURORA Web Worker: reads native or SRI24 T1c NIfTI, optionally runs rigid SRI24 registration
// and skull stripping via @neurodesk/brats-preprocess/browser, downloads & verifies the pinned
// ONNX model, runs segmentMetastasis, and back-projects probabilities to the native grid.
import * as ort from "onnxruntime-web/webgpu";
import wasmURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmModuleURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { withBackendChoice } from "@neurodesk/runtime-support/mindgrab/backend";
import {
  backprojectProbabilitiesBrowser,
  preprocessForBratsBrowser,
  readNativeNiftiBrowser,
} from "@neurodesk/brats-preprocess/browser";
import { UserFacingError, formatBorderError } from "@neurodesk/brats-preprocess";
import {
  checkPreparedGrid,
  finalizeAuroraSegmentation,
  segmentMetastasis,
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
    log("WebGPU offers only a software adapter; running on the CPU");
    return "wasm";
  }
  return "webgpu";
}

function preserveModelDownloadError(error, fallback) {
  const msg = error instanceof Error ? error.message : String(error);
  if (/^Model download failed/.test(msg)) {
    return new UserFacingError(msg.replace(/:\s*https?:\/\/\S+$/, ""));
  }
  if (/integrity|checksum|sha-?256|byte length/i.test(msg)) {
    return new UserFacingError(`${fallback} failed integrity verification.`);
  }
  return new UserFacingError(`${fallback} failed.`);
}

self.onmessage = async ({ data: job }) => {
  try {
    const model = modelById(job.modelId || DEFAULT_MODEL_ID);
    const preprocessMode = job.preprocess || "auto";
    const skullStrip = job.skullStrip || "synthstrip";
    const started = performance.now();

    progress(0, "Reading T1c image…");
    let rawBytes;
    try {
      rawBytes = await job.file.arrayBuffer();
    } catch (error) {
      throw new UserFacingError(formatBorderError("T1c", "could not read image", error));
    }
    const nativeVolume = await readNativeNiftiBrowser(rawBytes, { label: "T1c" });

    let prep;
    try {
      prep = await preprocessForBratsBrowser({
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
    } catch (error) {
      if (error?.userFacing) throw error;
      if (/^Model download failed/.test(error?.message || "")) throw preserveModelDownloadError(error, "Preprocessing asset download");
      throw new UserFacingError(formatBorderError("Preprocessing", "failed", error));
    }

    const atlasVolume = prep.volumes.t1c;
    if (!prep.preprocessed) {
      try {
        checkPreparedGrid(atlasVolume, "T1c");
      } catch (error) {
        throw new UserFacingError(error.message);
      }
    }

    const dlStart = prep.preprocessed ? 0.45 : 0;
    const dlSpan = prep.preprocessed ? 0.1 : 0.15;
    const infStart = dlStart + dlSpan;
    const infSpan = prep.preprocessed ? 0.37 : 1 - infStart;

    progress(dlStart, "Downloading the AURORA model…");
    let bytes;
    try {
      bytes = await fetchModel({ url: model.url, integrity: { bytes: model.bytes, sha256: model.sha256 } }, {
        onProgress: ({ fraction }) => progress(dlStart + dlSpan * (fraction || 0), "Downloading the AURORA model…"),
      });
    } catch (error) {
      throw preserveModelDownloadError(error, "Model download");
    }

    let backend = job.backend === "auto" ? await gpuBackend() : "wasm";
    let result;
    const runInf = async (chosenBackend) => {
      try {
        return await runInference({
          volume: atlasVolume,
          model,
          bytes,
          backend: chosenBackend,
          threshold: job.threshold,
          returnProbabilities: prep.preprocessed,
          baseProgress: infStart,
          span: infSpan,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/^(The T1c image is constant or empty|The network returned|Probability threshold)/.test(msg)) {
          throw new UserFacingError(msg);
        }
        throw error;
      }
    };
    try {
      result = await runInf(backend);
    } catch (error) {
      if (error?.userFacing || backend !== "webgpu") {
        throw error?.userFacing ? error : new UserFacingError(formatBorderError("Segmentation", "inference failed", error));
      }
      log("WebGPU unavailable; continuing on the CPU");
      backend = "wasm";
      try {
        result = await runInf(backend);
      } catch (cpuError) {
        throw cpuError?.userFacing ? cpuError : new UserFacingError(formatBorderError("Segmentation", "inference failed", cpuError));
      }
    }

    if (prep.preprocessed) {
      progress(0.92, "Mapping segmentation probabilities to native grid…");
    }
    let finalized;
    try {
      finalized = await finalizeAuroraSegmentation({
        seg: result,
        prep,
        nativeVolume,
        threshold: job.threshold,
        backprojectProbabilities: backprojectProbabilitiesBrowser,
      });
    } catch (error) {
      throw error?.userFacing ? error : new UserFacingError(formatBorderError("Postprocessing", "could not map results to native grid", error));
    }

    const transfers = [finalized.labels.buffer, finalized.wholeMask.buffer, finalized.enhancingMask.buffer];
    if (finalized.headerBytes) transfers.push(finalized.headerBytes);
    if (finalized.brainMask) transfers.push(finalized.brainMask.buffer);

    self.postMessage(
      {
        type: "result",
        labels: finalized.labels,
        wholeMask: finalized.wholeMask,
        enhancingMask: finalized.enhancingMask,
        brainMask: finalized.brainMask,
        dims: finalized.dims,
        affine: finalized.affine,
        headerBytes: finalized.headerBytes,
        grid: finalized.grid,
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
    self.postMessage({ type: "error", message: formatBorderError("Segmentation", "failed", error) });
  }
};
