// VesSynth Web Worker: decodes the 3D NIfTI volume (and optional ROI mask), downloads & verifies
// the selected modality ONNX model on demand, and runs segmentVessels on WebGPU or threaded WASM.
import * as ort from "onnxruntime-web/webgpu";
import wasmURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmModuleURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { decodeNiftiBuffer, parseNiftiVolume, sameNiftiGrid } from "@neurodesk/webapp-components/file-io/nifti";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import { MAX_VOXELS, segmentVessels } from "@neurodesk/vessynth";
import { DEFAULT_MODALITY, modelById } from "@neurodesk/vessynth/models";
import { spacingMmFromHeader } from "@neurodesk/vessynth/results";

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message) => self.postMessage({ type: "log", message });

const DOWNLOAD = 0.12;

/** Peak intermediate activation buffer (64 channels * patchSize^3 * 4 bytes at decoder level 0). */
function requiredGpuBufferBytes(patchSize) {
  return 64 * patchSize * patchSize * patchSize * 4;
}

async function selectBackend(requestedBackend, patchSize) {
  if (requestedBackend === "wasm") return "wasm";
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!adapter) {
    log("No WebGPU adapter; running on the CPU");
    return "wasm";
  }
  if (adapter.info?.isFallbackAdapter) {
    log(`WebGPU offers only a software adapter (${adapter.info.description || adapter.info.vendor || "fallback"}); running on the CPU`);
    return "wasm";
  }
  const needed = requiredGpuBufferBytes(patchSize);
  const maxStorage = adapter.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024;
  const maxBuffer = adapter.limits?.maxBufferSize ?? 256 * 1024 * 1024;
  const effectiveLimit = Math.min(maxStorage, maxBuffer);
  if (effectiveLimit < needed) {
    log(`WebGPU buffer limit (${Math.round(effectiveLimit / 1048576)} MiB) is below ${Math.round(needed / 1048576)} MiB needed for ${patchSize}³ patches; running on the CPU`);
    return "wasm";
  }
  return "webgpu";
}

async function runInference({ parsed, maskData, model, bytes, backend, patchSize, stepSize, threshold, useWeights }) {
  log(`VesSynth ${model.id} on ${backend === "webgpu" ? `WebGPU (${patchSize}³ patches, step ${stepSize})` : `WebAssembly, ${ort.env.wasm.numThreads} threads (${patchSize}³ patches, step ${stepSize})`}`);
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: [backend],
    graphOptimizationLevel: "all",
  });
  try {
    return await segmentVessels({
      data: parsed.imageData,
      dimsXYZ: parsed.dims.slice(0, 3),
      maskData,
      patchSize,
      stepSize,
      threshold,
      useWeights,
      runModel: async (patch, dims) => {
        const input = new ort.Tensor("float32", patch, dims);
        let outputs;
        try {
          outputs = await session.run({ [session.inputNames[0]]: input });
          const data = await outputs[session.outputNames[0]].getData();
          return data;
        } finally {
          input.dispose();
          for (const output of Object.values(outputs || {})) output.dispose();
        }
      },
      onPatch: (n, total) => progress(DOWNLOAD + (1 - DOWNLOAD) * (n / total), `Segmenting ${model.id} · patch ${n} of ${total}`),
    });
  } finally {
    await session.release();
  }
}

self.onmessage = async ({ data: job }) => {
  try {
    const model = modelById(job.modality || DEFAULT_MODALITY);
    progress(0, "Reading 3D volume…");
    const parsed = parseNiftiVolume(await decodeNiftiBuffer(await job.file.arrayBuffer()));
    if (parsed.dims.length < 3 || (parsed.dims[3] ?? 1) > 1) {
      throw new Error("Expected a single 3D volume (4D time series are not supported).");
    }
    const dimsXYZ = parsed.dims.slice(0, 3);
    const totalVoxels = dimsXYZ[0] * dimsXYZ[1] * dimsXYZ[2];
    if (totalVoxels > MAX_VOXELS) {
      throw new Error(`Volume has ${totalVoxels.toLocaleString()} voxels, exceeding the browser limit of ${MAX_VOXELS.toLocaleString()} voxels.`);
    }

    const spacing = spacingMmFromHeader(parsed.headerBytes);
    const validSpacing = spacing.filter((v) => Number.isFinite(v) && v > 0);
    const gridToleranceMm = validSpacing.length ? Math.min(0.01, Math.min(...validSpacing) * 0.25) : 0.01;

    let maskData = null;
    let maskGridMismatch = false;
    if (job.maskFile) {
      progress(0.02, "Reading ROI mask…");
      const parsedMask = parseNiftiVolume(await decodeNiftiBuffer(await job.maskFile.arrayBuffer()));
      const maskDims = parsedMask.dims.slice(0, 3);
      if (maskDims[0] !== dimsXYZ[0] || maskDims[1] !== dimsXYZ[1] || maskDims[2] !== dimsXYZ[2]) {
        throw new Error(`ROI mask dimensions (${maskDims.join(" × ")}) do not match the input volume (${dimsXYZ.join(" × ")}).`);
      }
      if (!sameNiftiGrid(parsed.headerBytes, parsedMask.headerBytes, gridToleranceMm)) {
        maskGridMismatch = true;
        log("Warning: ROI mask affine differs from the input scan affine; applying voxelwise as in upstream VesSynth.");
      }
      maskData = parsedMask.imageData;
    }

    progress(0.03, `Downloading VesSynth ${model.id} model…`);
    const bytes = await fetchModel({ url: model.url, integrity: { bytes: model.bytes, sha256: model.sha256 } }, {
      onProgress: ({ fraction }) => progress(DOWNLOAD * (fraction || 0), `Downloading VesSynth ${model.id} model…`),
    });

    const started = performance.now();
    let backend = await selectBackend(job.backend, job.patchSize);
    let result;
    try {
      result = await runInference({
        parsed,
        maskData,
        model,
        bytes,
        backend,
        patchSize: job.patchSize,
        stepSize: job.stepSize,
        threshold: job.threshold,
        useWeights: job.useWeights,
      });
    } catch (error) {
      if (backend !== "webgpu") throw error;
      log(`WebGPU failed (${error.message}); continuing on the CPU`);
      backend = "wasm";
      result = await runInference({
        parsed,
        maskData,
        model,
        bytes,
        backend,
        patchSize: job.patchSize,
        stepSize: job.stepSize,
        threshold: job.threshold,
        useWeights: job.useWeights,
      });
    }

    if (result.nonFiniteReplaced > 0) {
      log(`Replaced ${result.nonFiniteReplaced.toLocaleString()} non-finite (NaN/Inf) input voxels with 0 before inference.`);
    }

    const headerCopy = parsed.headerBytes.slice(0);
    self.postMessage(
      {
        type: "result",
        probabilities: result.probabilities,
        binaryMask: result.binaryMask,
        dims: dimsXYZ,
        spacing,
        roiVoxels: result.roiVoxels,
        headerBytes: headerCopy,
        provenance: {
          model: { id: model.id, file: model.filename, sha256: model.sha256, checkpoint: model.checkpoint },
          weights: "VesSynth (chiara-mauri/VesSynth@1f02f40b, MIT; vnmd/vessynth_2026.10.9:20261010)",
          backend,
          patchSize: result.patchSize,
          stepSize: result.stepSize,
          useWeights: result.useWeights,
          threshold: result.threshold,
          patches: result.patches,
          skippedConstantPatches: result.skippedConstantPatches,
          nonFiniteReplaced: result.nonFiniteReplaced,
          spacingMm: spacing,
          masked: Boolean(maskData),
          roiVoxels: result.roiVoxels,
          maskGridMismatch,
          seconds: Math.round((performance.now() - started) / 100) / 10,
        },
      },
      [result.probabilities.buffer, result.binaryMask.buffer, headerCopy],
    );
  } catch (error) {
    self.postMessage({ type: "error", message: error.message || String(error) });
  }
};
