// The GlioMODA worker: reads native or SRI24 images, optionally runs co-registration, rigid SRI24
// alignment and skull stripping via @neurodesk/brats-preprocess/browser, downloads and checks the
// model, runs segmentGlioma, and maps probabilities back onto the native centre grid.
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
import { checkAtlasGrid, segmentGlioma, thresholdRegionProbabilities } from "@neurodesk/gliomoda";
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
    log(`WebGPU offers only a software adapter (${adapter.info.description || adapter.info.vendor || "fallback"}); running on the CPU`);
    return "wasm";
  }
  return "webgpu";
}

self.onmessage = async ({ data: job }) => {
  try {
    const model = modelById(job.modelId);
    const preprocessMode = job.preprocess || "auto";
    const skullStrip = job.skullStrip || "synthstrip";
    const started = performance.now();

    progress(0, "Reading the images…");
    const nativeVolumes = {};
    const nativeHeaders = {};
    for (const role of model.channels) {
      const parsed = parseNiftiVolume(await decodeNiftiBuffer(await job.files[role].arrayBuffer()));
      nativeVolumes[role] = { data: parsed.imageData, dims: parsed.dims, affine: parsed.affine };
      nativeHeaders[role] = parsed.headerBytes;
    }

    const prep = await preprocessForBratsBrowser({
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

    if (!prep.preprocessed) {
      for (const role of model.channels) checkAtlasGrid(role, prep.volumes[role]);
    }

    const dlStart = prep.preprocessed ? 0.45 : 0;
    const dlSpan = prep.preprocessed ? 0.1 : 0.15;
    const infStart = dlStart + dlSpan;
    const infSpan = prep.preprocessed ? 0.37 : 1 - infStart;

    progress(dlStart, "Downloading the GlioMODA model…");
    const bytes = await fetchModel({ url: model.url, integrity: { bytes: model.bytes, sha256: model.sha256 } }, {
      onProgress: ({ fraction }) => progress(dlStart + dlSpan * (fraction || 0), "Downloading the GlioMODA model…"),
    });

    let backend = job.backend === "auto" ? await gpuBackend() : "wasm";
    let result;
    try {
      result = await segment({
        volumes: prep.volumes,
        model,
        bytes,
        backend,
        mirror: job.mirror,
        returnProbabilities: prep.preprocessed,
        baseProgress: infStart,
        span: infSpan,
      });
    } catch (error) {
      if (backend !== "webgpu") throw error;
      log(`WebGPU failed (${error.message}); continuing on the CPU`);
      backend = "wasm";
      result = await segment({
        volumes: prep.volumes,
        model,
        bytes,
        backend,
        mirror: job.mirror,
        returnProbabilities: prep.preprocessed,
        baseProgress: infStart,
        span: infSpan,
      });
    }

    let labels = result.labels;
    let outDims = result.dims;
    let outAffine = result.affine;
    let headerBytes = null;
    const brainMask = prep.preprocessed ? prep.nativeBrainMask : null;

    if (prep.preprocessed) {
      progress(0.92, "Mapping segmentation probabilities to native grid…");
      const nativeChannels = await backprojectProbabilitiesBrowser({
        channels: result.probabilities,
        atlasDims: prep.atlasDims,
        atlasAffine: prep.atlasAffine,
        nativeCentreNii: prep.nativeCentreNii,
        centerToAtlasMatrix: prep.centerToAtlasMatrix,
      });
      labels = thresholdRegionProbabilities(nativeChannels, model.regionsClassOrder);
      outDims = prep.nativeCentre.dims;
      outAffine = prep.nativeCentre.affine;
      headerBytes = nativeHeaders[prep.centreRole] ?? null;
    }

    const transfers = [labels.buffer];
    if (brainMask) transfers.push(brainMask.buffer);
    if (headerBytes) transfers.push(headerBytes);

    self.postMessage({
      type: "result",
      labels,
      brainMask,
      dims: outDims,
      affine: outAffine,
      headerBytes,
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
    self.postMessage({ type: "error", message: error.message || String(error) });
  }
};
