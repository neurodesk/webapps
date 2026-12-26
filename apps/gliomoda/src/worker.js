// The GlioMODA worker: reads native or SRI24 images, optionally runs co-registration, rigid SRI24
// alignment and skull stripping via @neurodesk/brats-preprocess/browser, downloads and checks the
// model, runs segmentGlioma, and maps probabilities back onto the native centre grid.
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
import { checkAtlasGrid, finalizeGlioModaSegmentation, segmentGlioma } from "@neurodesk/gliomoda";
import { modelById } from "@neurodesk/gliomoda/models";

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message) => self.postMessage({ type: "log", message });

async function segment({ volumes, model, bytes, backend, mirror, returnProbabilities, baseProgress, span }) {
  log(`GlioMODA ${model.id} on ${backend === "webgpu" ? "WebGPU" : `WebAssembly, ${ort.env.wasm.numThreads} threads`}${mirror ? ", with mirroring" : ""}`);
  const session = await ort.InferenceSession.create(bytes, { executionProviders: [backend], graphOptimizationLevel: "all" });
  try {
    return await segmentGlioma({
      volumes,
      model,
      mirror,
      returnProbabilities,
      runPatch: async (tile) => {
        const input = new ort.Tensor("float32", tile, [1, model.channels.length, ...model.patch]);
        let outputs;
        try {
          outputs = await session.run({ [session.inputNames[0]]: input });
          return await outputs[session.outputNames[0]].getData();
        } finally {
          input.dispose();
          for (const output of Object.values(outputs || {})) output.dispose();
        }
      },
      onPatch: (n, total) => progress(baseProgress + span * (n / total), `Segmenting · pass ${n} of ${total}`),
    });
  } finally {
    await session.release();
  }
}

// A software adapter (SwiftShader in headless Chrome and on machines without a GPU driver) runs
// a 3D U-Net many times slower than WebAssembly, so only a hardware adapter selects WebGPU.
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
    const model = modelById(job.modelId);
    const preprocessMode = job.preprocess || "auto";
    const skullStrip = job.skullStrip || "synthstrip";
    const started = performance.now();

    progress(0, "Reading the images…");
    const roleLabels = { t1c: "T1c", t2f: "FLAIR", t1n: "T1", t2w: "T2" };
    const nativeVolumes = {};
    for (const role of model.channels) {
      const file = job.files[role];
      const roleLabel = roleLabels[role] ?? role.toUpperCase();
      let rawBytes;
      try {
        rawBytes = await file.arrayBuffer();
      } catch (error) {
        throw new UserFacingError(formatBorderError(roleLabel, "could not read image", error));
      }
      nativeVolumes[role] = await readNativeNiftiBrowser(rawBytes, { label: roleLabel });
    }

    let prep;
    try {
      prep = await preprocessForBratsBrowser({
        volumes: nativeVolumes,
        roles: model.channels,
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

    if (!prep.preprocessed) {
      try {
        for (const role of model.channels) checkAtlasGrid(role, prep.volumes[role]);
      } catch (error) {
        throw new UserFacingError(error.message);
      }
    }

    const dlStart = prep.preprocessed ? 0.45 : 0;
    const dlSpan = prep.preprocessed ? 0.1 : 0.15;
    const infStart = dlStart + dlSpan;
    const infSpan = prep.preprocessed ? 0.37 : 1 - infStart;

    progress(dlStart, "Downloading the GlioMODA model…");
    let bytes;
    try {
      bytes = await fetchModel({ url: model.url, integrity: { bytes: model.bytes, sha256: model.sha256 } }, {
        onProgress: ({ fraction }) => progress(dlStart + dlSpan * (fraction || 0), "Downloading the GlioMODA model…"),
      });
    } catch (error) {
      throw preserveModelDownloadError(error, "Model download");
    }

    let backend = job.backend === "auto" ? await gpuBackend() : "wasm";
    let result;
    const runInf = async (chosenBackend) => {
      try {
        return await segment({
          volumes: prep.volumes,
          model,
          bytes,
          backend: chosenBackend,
          mirror: job.mirror,
          returnProbabilities: prep.preprocessed,
          baseProgress: infStart,
          span: infSpan,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/^(Every input image is empty|the network returned|The .* image is not aligned|The .* model needs)/i.test(msg)) {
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
      finalized = await finalizeGlioModaSegmentation({
        seg: result,
        prep,
        model,
        backprojectProbabilities: backprojectProbabilitiesBrowser,
      });
    } catch (error) {
      throw error?.userFacing ? error : new UserFacingError(formatBorderError("Postprocessing", "could not map results to native grid", error));
    }

    const transfers = [finalized.labels.buffer];
    if (finalized.brainMask) transfers.push(finalized.brainMask.buffer);
    if (finalized.headerBytes) transfers.push(finalized.headerBytes);

    self.postMessage({
      type: "result",
      labels: finalized.labels,
      brainMask: finalized.brainMask,
      dims: finalized.dims,
      affine: finalized.affine,
      headerBytes: finalized.headerBytes,
      grid: finalized.grid,
      centreRole: prep.centreRole,
      preprocessed: prep.preprocessed,
      qc: prep.qc,
      provenance: {
        model: { id: model.id, file: model.filename, sha256: model.sha256, network: model.network },
        weights: "GlioMODA weights v1.0.2 (Zenodo 15625233), fold_all",
        backend,
        mirroring: job.mirror,
        preprocessed: prep.preprocessed,
        centreSequence: prep.centreRole,
        skullStrip: prep.preprocessed ? skullStrip : "none",
        outputGrid: prep.preprocessed ? "native" : "atlas",
        windows: result.windows,
        passes: result.passes,
        seconds: Math.round((performance.now() - started) / 100) / 10,
      },
    }, transfers);
  } catch (error) {
    self.postMessage({ type: "error", message: formatBorderError("Segmentation", "failed", error) });
  }
};
