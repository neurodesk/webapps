// SVRTK Fetal Segmentation Web Worker: reads 3D fetal MRI NIfTI, downloads & verifies
// pinned FP16-weight ONNX models, and runs BET + BOUNTI 19-label inference on WebGPU
// (falling back cleanly to threaded WASM CPU).
import * as ort from "onnxruntime-web/webgpu";
import wasmURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url";
import wasmModuleURL from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import { fetchModel } from "@neurodesk/webapp-components/worker";
import {
  FetalSegmentationInputError,
  parseNifti3D,
  resolveSegmentationPlan,
  segmentFetalBrain,
} from "@neurodesk/fetalsegmentation";

ort.env.wasm.wasmPaths = { wasm: wasmURL, mjs: wasmModuleURL };
ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(8, navigator.hardwareConcurrency || 1)
  : 1;

const progress = (value, message) => self.postMessage({ type: "progress", value, message });
const log = (message) => self.postMessage({ type: "log", message });

const modelCache = new Map();

async function detectBackend(requested) {
  if (requested === "wasm") return "wasm";
  const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!adapter) {
    log("No WebGPU adapter; running on WebAssembly CPU.");
    return "wasm";
  }
  if (adapter.info?.isFallbackAdapter) {
    log(`WebGPU offers only a software adapter (${adapter.info.description || adapter.info.vendor || "fallback"}); running on WebAssembly CPU.`);
    return "wasm";
  }
  return "webgpu";
}

async function ensureModelBytes(model, baseProg, spanProg, report) {
  const cached = modelCache.get(model.id);
  if (cached) return cached;
  report(baseProg, `Downloading ${model.label}…`);
  const t0 = performance.now();
  const bytes = await fetchModel(
    {
      url: model.url,
      integrity: { bytes: model.bytes, sha256: model.sha256 },
    },
    {
      onProgress: ({ fraction }) => {
        const frac = fraction || 0;
        report(baseProg + spanProg * frac, `Downloading ${model.label} (${Math.round(frac * 100)}%)…`);
      },
      requestFailureMessage: `Could not download ${model.filename}. Check your connection and retry.`,
    },
  );
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  modelCache.set(model.id, u8);
  log(`Verified ${model.filename} (${(u8.byteLength / 1e6).toFixed(1)} MB) in ${((performance.now() - t0) / 1000).toFixed(1)}s.`);
  return u8;
}

async function executePipeline({ volume, plan, gaWeeks, backend, progressState }) {
  const label = backend === "webgpu" ? "WebGPU" : `WebAssembly (${ort.env.wasm.numThreads} threads)`;
  log(`SVRTK ${plan.protocol} (${plan.mode}${plan.useBet ? ", with BET" : ", BET skipped"}) on ${label}.`);

  const emitProgress = (value, message) => {
    const clamped = Math.max(progressState.highWater, Math.min(0.99, value || 0));
    progressState.highWater = clamped;
    progress(clamped, message);
  };

  return segmentFetalBrain({
    volume,
    plan,
    gaWeeks,
    runModel: async (model, fn) => {
      const start = progressState.highWater;
      const bytes = await ensureModelBytes(model, start, 0.04, emitProgress);
      emitProgress(start + 0.04, `Initializing ${model.label} (${backend.toUpperCase()})…`);
      const session = await ort.InferenceSession.create(bytes, {
        executionProviders: [backend],
        graphOptimizationLevel: "all",
      });
      try {
        return await fn(async (patchFloat32, [pd, ph, pw]) => {
          const input = new ort.Tensor("float32", patchFloat32, [1, 1, pd, ph, pw]);
          let outputs;
          try {
            outputs = await session.run({ [session.inputNames[0]]: input });
            const outTensor = outputs[session.outputNames[0]];
            const data = await outTensor.getData();
            return data instanceof Float32Array ? new Float32Array(data) : Float32Array.from(data);
          } finally {
            input.dispose();
            for (const o of Object.values(outputs || {})) o.dispose();
          }
        });
      } finally {
        await session.release();
      }
    },
    onProgress: ({ value, message }) => {
      emitProgress(0.04 + 0.92 * (value || 0), message);
    },
  });
}

self.onmessage = async ({ data: job }) => {
  try {
    const plan = resolveSegmentationPlan({
      protocol: job.protocol,
      mode: job.mode,
      skipBet: job.skipBet,
    });
    progress(0.01, "Reading 3D fetal MRI volume…");
    const volume = parseNifti3D(new Uint8Array(await job.file.arrayBuffer()));
    log(
      `Loaded ${job.file.name} (${volume.dims.join(" × ")} voxels, ${volume.spacing.map((s) => s.toFixed(2)).join(" × ")} mm`
      + `${volume.extractedFrame0 ? `, extracted frame 0 of ${volume.originalFrames}` : ""}).`,
    );

    const started = performance.now();
    const progressState = { highWater: 0.02 };
    let backend = await detectBackend(job.backend || "auto");
    let result;
    try {
      result = await executePipeline({ volume, plan, gaWeeks: job.gaWeeks ?? null, backend, progressState });
    } catch (error) {
      if (backend !== "webgpu" || error instanceof FetalSegmentationInputError || error?.code === "INVALID_INPUT") {
        throw error;
      }
      log(`WebGPU execution failed (${error?.message || error}); falling back to WebAssembly CPU.`);
      backend = "wasm";
      result = await executePipeline({ volume, plan, gaWeeks: job.gaWeeks ?? null, backend, progressState });
    }

    const seconds = Math.round((performance.now() - started) / 100) / 10;
    const transfers = [result.labels.buffer, volume.data.buffer];
    if (result.betMask && result.betMask.buffer !== result.labels.buffer) {
      transfers.push(result.betMask.buffer);
    }

    self.postMessage(
      {
        type: "result",
        protocol: result.protocol,
        labels: result.labels,
        betMask: result.betMask,
        imageData: volume.data,
        dims: result.dims,
        affine: result.affine,
        voxelVolumeMm3: volume.voxelVolumeMm3,
        volumetry: result.volumetry,
        betVoxels: result.betVoxels ?? null,
        betVolumeMl: result.betVolumeMl ?? null,
        provenance: {
          protocol: plan.protocol,
          mode: plan.mode,
          useBet: plan.useBet,
          lrFlipTta: plan.lrFlipTta,
          gaWeeks: job.gaWeeks ?? null,
          backend,
          cropDims: result.cropDims,
          totalPatches: result.totalPatches,
          models: plan.allModels.map((m) => ({ id: m.id, file: m.filename, sha256: m.sha256 })),
          seconds,
        },
      },
      transfers,
    );
  } catch (error) {
    self.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
