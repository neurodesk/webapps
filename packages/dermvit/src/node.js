// Node command-line adapter for @neurodesk/dermvit.
// Runs the exact same preprocessing, quantized ViT ONNX model, softmax statistics,
// optional 5x5 occlusion sensitivity, and output serializers as the DermViT web app.
import "./ort-env.js";
import { resolve } from "node:path";
import * as ort from "onnxruntime-node";
import {
  createModelCache,
  offlineByDefault,
  probeOnnxRuntime,
  resolveThreads,
} from "@neurodesk/node-drivers/models";
import {
  LOCK_FILENAME as SHARED_OUTPUT_LOCK,
  publishOutputs,
  reserveOutputDir as baseReserveOutputDir,
} from "@neurodesk/node-drivers/output-dir";
import manifest from "../model.manifest.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };
import {
  MAX_DECODED_BYTES,
  MODEL,
  OCCLUSION_GRID,
  SALIENCY_EXPORT_MAX_SIDE,
  SALIENCY_EXPORT_OPACITY,
  buildProvenance,
  computeBoundedDimensions,
} from "./config.js";
import {
  computeOcclusionSensitivity,
  normalizeInputRgba,
  preprocessToTensor,
  resizeRgbaPillowBilinear,
  summarizePredictions,
  upsampleSaliency,
  validateLogits,
} from "./core/vit.js";
import { encodeSaliencyPng, outputStem, predictionsCsv, provenanceJson } from "./outputs.js";
import { readRasterImageFile } from "@neurodesk/dermatology-core/raster";

export const MODEL_ASSETS = manifest.assets;
export { SHARED_OUTPUT_LOCK, publishOutputs, resolveThreads };

const modelCache = createModelCache({
  app: "dermvit",
  tool: "dermvit",
  envVar: "NEURODESK_DERMVIT_MODEL_DIR",
  assets: MODEL_ASSETS,
  revision: manifest.revision,
  baseUrl: manifest.base_url,
});

export const defaultCacheDir = () => modelCache.defaultCacheDir();

function resolveCacheDir(cacheDir) {
  if (cacheDir === undefined) return defaultCacheDir();
  if (typeof cacheDir !== "string" || cacheDir.trim() === "") {
    throw new Error("--cache-dir requires a non-empty directory path.");
  }
  return cacheDir;
}

export function reserveOutputDir(outputDir, { overwrite = false, tool = "dermvit" } = {}) {
  return baseReserveOutputDir(outputDir, { overwrite, tool });
}

export async function downloadModels({
  cacheDir,
  offline = offlineByDefault(),
  onProgress = () => {},
} = {}) {
  return modelCache.downloadModels({ cacheDir: resolveCacheDir(cacheDir), offline, onProgress });
}

async function runForward(session, tensor) {
  const inputTensor = new ort.Tensor("float32", tensor, [1, 3, MODEL.imageSize, MODEL.imageSize]);
  let outputs = null;
  try {
    outputs = await session.run({ [MODEL.input]: inputTensor });
    const logitsTensor = outputs[MODEL.output];
    if (!logitsTensor) throw new Error(`Model output "${MODEL.output}" not found.`);
    const data = logitsTensor.data;
    const copied = data instanceof Float32Array ? new Float32Array(data) : Float32Array.from(data);
    return validateLogits(copied, MODEL.classes.length);
  } finally {
    inputTensor.dispose?.();
    if (outputs) {
      for (const outputTensor of Object.values(outputs)) {
        outputTensor?.dispose?.();
      }
    }
  }
}

export async function checkInstallation({ cacheDir } = {}) {
  const checkDir = cacheDir !== undefined ? resolveCacheDir(cacheDir) : process.env.NEURODESK_DERMVIT_MODEL_DIR;
  const runtime = await probeOnnxRuntime(ort);
  const models = checkDir ? await downloadModels({ cacheDir: checkDir, offline: true }) : null;
  return {
    ok: true,
    package: packageJson.name,
    version: packageJson.version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    ...runtime,
    ...(models ? { models } : {}),
  };
}

export async function classifyFile({
  input,
  outputDir,
  colorConstancy = false,
  computeSaliency = false,
  threads,
  cacheDir,
  offline = offlineByDefault(),
  overwrite = false,
  onProgress = () => {},
} = {}) {
  if (!input || !outputDir || String(input).trim() === "" || String(outputDir).trim() === "") {
    throw new Error("Provide an input JPEG/PNG image and an output directory.");
  }
  const started = performance.now();
  const intraOpNumThreads = resolveThreads(threads);
  const resolvedCache = resolveCacheDir(cacheDir);
  const reservation = await reserveOutputDir(outputDir, { overwrite, tool: "dermvit" });
  let published = false;

  try {
    onProgress(0.05, "Decoding input image…");
    const decoded = await readRasterImageFile(resolve(input), { maxBytes: MAX_DECODED_BYTES });
    const normalized = normalizeInputRgba(decoded.rgba, decoded.width, decoded.height);

    onProgress(0.15, "Loading verified DermViT ONNX model…");
    const modelBytes = await modelCache.loadAsset(MODEL_ASSETS[0], {
      cacheDir: resolvedCache,
      offline,
      onProgress: (message) => onProgress(0.2, message),
    });

    onProgress(0.35, "Preprocessing dermoscopy image (224 × 224)…");
    const { tensor, colorConstancyGains } = preprocessToTensor(normalized.rgba, decoded.width, decoded.height, {
      size: MODEL.imageSize,
      mean: MODEL.mean,
      std: MODEL.std,
      colorConstancy: Boolean(colorConstancy),
    });

    onProgress(0.45, "Initializing ONNX Runtime CPU session…");
    const inferStart = performance.now();
    const session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
      intraOpNumThreads,
      interOpNumThreads: 1,
    });

    let summary;
    let saliency = null;
    let saliencyPng = null;
    try {
      onProgress(0.55, "Running Vision Transformer inference…");
      const logits = await runForward(session, tensor);
      summary = summarizePredictions(logits, MODEL.classes);

      if (computeSaliency) {
        const grid = OCCLUSION_GRID;
        const occlusion = await computeOcclusionSensitivity(
          tensor,
          summary,
          (occludedTensor) => runForward(session, occludedTensor),
          {
            size: MODEL.imageSize,
            grid,
            onProgress: (done, total) => {
              onProgress(0.6 + 0.32 * (done / total), `Computing occlusion sensitivity · ${done} / ${total}`);
            },
          },
        );
        const exportDims = computeBoundedDimensions(decoded.width, decoded.height, SALIENCY_EXPORT_MAX_SIDE);
        const exportRgba =
          exportDims.width === decoded.width && exportDims.height === decoded.height
            ? normalized.rgba
            : resizeRgbaPillowBilinear(normalized.rgba, decoded.width, decoded.height, exportDims.width, exportDims.height);
        const exportMap = upsampleSaliency(occlusion.normalized, grid, exportDims.width, exportDims.height);
        saliencyPng = encodeSaliencyPng(
          exportRgba,
          exportMap,
          exportDims.width,
          exportDims.height,
          SALIENCY_EXPORT_OPACITY,
        );
        saliency = {
          grid,
          raw: Array.from(occlusion.raw),
          normalized: Array.from(occlusion.normalized),
          maxDrop: occlusion.maxDrop,
          topClassCode: occlusion.topClassCode,
          topClassIndex: occlusion.topClassIndex,
          exportWidth: exportDims.width,
          exportHeight: exportDims.height,
          exportOpacity: SALIENCY_EXPORT_OPACITY,
        };
      }
    } finally {
      await session.release();
    }

    const inferenceSeconds = (performance.now() - inferStart) / 1000;
    const totalSeconds = (performance.now() - started) / 1000;
    const settings = {
      backend: "cpu",
      colorConstancy: Boolean(colorConstancy),
      computeSaliency: Boolean(computeSaliency),
    };
    const record = buildProvenance({
      file: { name: decoded.name, size: decoded.size },
      width: decoded.width,
      height: decoded.height,
      format: decoded.format,
      alphaComposited: normalized.hadTransparency,
      settings,
      result: {
        summary,
        backend: "cpu",
        threads: intraOpNumThreads,
        ortVersion: ort.env.versions.node,
        inferenceSeconds,
        colorConstancyGains,
        saliency,
      },
      seconds: totalSeconds,
    });

    const stem = outputStem(decoded.name);
    const filesToPublish = [
      {
        name: `${stem}_dermvit-predictions.csv`,
        bytes: Buffer.from(predictionsCsv(summary, decoded.name), "utf8"),
      },
      {
        name: `${stem}_dermvit-provenance.json`,
        bytes: Buffer.from(provenanceJson(record), "utf8"),
      },
    ];
    if (saliencyPng) {
      filesToPublish.push({
        name: `${stem}_dermvit-saliency.png`,
        bytes: saliencyPng,
      });
    }

    const outputs = await publishOutputs(reservation.dir, filesToPublish, { overwrite });
    published = true;

    onProgress(1, "Classification complete");
    return {
      outputDir: reservation.dir,
      outputs,
      primaryOutput: outputs[0],
      summary,
      provenance: record,
      seconds: totalSeconds,
    };
  } finally {
    await reservation.release({ removeIfEmpty: !published });
  }
}
