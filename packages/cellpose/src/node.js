// Node command-line interface for @neurodesk/cellpose.
// Runs the exact same Cellpose 3 2D/3D normalization, tiling, flow dynamics, mask clustering
// and TIFF/CSV writers as the Cellpose web application, on ONNX Runtime CPU.
import { readdir, rename } from "node:fs/promises";
import {
  assertNonEmptyString,
  assertPlainOptions,
  optionName as resolveOptionName,
  parseBooleanFlag,
  parseNumericFlag,
  readAliasedOption,
  rejectDisallowedFlags,
  resolveOfflineOption,
} from "@neurodesk/node-drivers/cli";
import {
  createModelCache,
  probeOnnxRuntime,
  resolveThreads as baseResolveThreads,
} from "@neurodesk/node-drivers/models";
import {
  LOCK_FILENAME as LOCK_NAME,
  commitOutputs,
  createClaimOutputDir,
  readBoundedInputFile,
} from "@neurodesk/node-drivers/output-dir";
import { InputTooLargeError } from "@neurodesk/webapp-components/file-io/input-limits";
import packageJson from "../package.json" with { type: "json" };
import { segment2D, segment3D } from "./cellpose.js";
import { MAX_DECODED_BYTES, cellsCsv, cellsCsv3D, readImage, writeLabelsTiff } from "./image-io.js";
import { DEFAULT_MODEL_ID, MODEL_ASSETS, MODEL_IDS, manifest, resolveModel } from "./models.js";
import { outputName, segmentationSettings } from "./settings.js";

// Unconditionally disable ONNX Runtime telemetry before lazily importing onnxruntime-node.
process.env.ORT_DISABLE_TELEMETRY = "1";

let ortPromise = null;
async function loadOrt() {
  process.env.ORT_DISABLE_TELEMETRY = "1";
  ortPromise ??= import("onnxruntime-node");
  return ortPromise;
}

export { LOCK_NAME, assertNonEmptyString, commitOutputs, rejectDisallowedFlags };

export const OPTIONS = Object.freeze({
  model: {
    type: "string",
    enum: [...MODEL_IDS],
    default: DEFAULT_MODEL_ID,
    description: "Pretrained Cellpose 3 model: cyto3 (cells/cytoplasm) or nuclei.",
  },
  channel: {
    type: "integer",
    minimum: 1,
    maximum: 256,
    default: 1,
    description: "1-based primary channel to segment.",
  },
  nuclearChannel: {
    type: "integer",
    flag: "nuclear-channel",
    minimum: 0,
    maximum: 256,
    default: 0,
    description: "Optional 1-based nuclear channel to guide cyto3 (0 means none).",
  },
  diameter: {
    type: "number",
    minimum: 5,
    maximum: 500,
    description: "Expected object diameter in pixels (default: 30 cyto3, 17 nuclei).",
  },
  flowThresh: {
    type: "number",
    flag: "flow-thresh",
    minimum: 0,
    maximum: 3,
    default: 0.4,
    description: "Maximum allowed flow error in 2D (0 disables flow filtering).",
  },
  cellprobThresh: {
    type: "number",
    flag: "cellprob-thresh",
    minimum: -6,
    maximum: 6,
    default: 0,
    description: "Cell probability logit threshold.",
  },
  minSize: {
    type: "integer",
    flag: "min-size",
    minimum: 1,
    maximum: 100000,
    default: 15,
    description: "Minimum mask area in pixels (2D) or volume in voxels (3D).",
  },
  do3D: {
    type: "boolean",
    flag: "do-3d",
    default: false,
    description: "Run 3D ortho-plane (YX, ZY, ZX) segmentation on a 3D multi-page stack.",
  },
  anisotropy: {
    type: "number",
    minimum: 0.1,
    maximum: 20,
    default: 1,
    description: "Ratio of Z spacing to XY pixel spacing for 3D segmentation.",
  },
  threads: {
    type: "integer",
    minimum: 1,
    description: "ONNX Runtime CPU threads (default: SLURM_CPUS_PER_TASK or all cores).",
  },
  cacheDir: {
    type: "string",
    flag: "cache-dir",
    description: "Model directory (default: NEURODESK_CELLPOSE_MODEL_DIR or ~/.cache/neurodesk/cellpose/<rev>).",
  },
  offline: {
    type: "boolean",
    default: false,
    description: "Never download models; fail if a required model file is missing.",
  },
  overwrite: {
    type: "boolean",
    default: false,
    description: "Allow writing into a non-empty output directory.",
  },
});

const ALLOWED_OPTION_KEYS = new Set([
  "model",
  "channel",
  "nuclear-channel",
  "nuclearChannel",
  "diameter",
  "flow-thresh",
  "flowThresh",
  "cellprob-thresh",
  "cellprobThresh",
  "min-size",
  "minSize",
  "do-3d",
  "do3D",
  "anisotropy",
  "threads",
  "cache-dir",
  "cacheDir",
  "offline",
  "overwrite",
]);

const modelCache = createModelCache({
  app: "cellpose",
  tool: "cellpose",
  envVar: "NEURODESK_CELLPOSE_MODEL_DIR",
  assets: MODEL_ASSETS,
  revision: manifest.revision.slice(0, 12),
});

export const optionName = (key) => resolveOptionName(key, OPTIONS);
export const defaultCacheDir = () => modelCache.defaultCacheDir();
export const resolveThreads = (raw) => baseResolveThreads(raw, { flag: "--threads" });
export const claimOutputDir = createClaimOutputDir("cellpose");

export function parseCliOptions(values) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, "Options");
  const modelId = assertNonEmptyString(opts.model, "model") ?? DEFAULT_MODEL_ID;
  const model = resolveModel(modelId);

  const channel = parseNumericFlag(opts.channel, "channel", { integer: true, min: 1, max: 256 });
  const nuclearChannel = parseNumericFlag(readAliasedOption(opts, "nuclear-channel", "nuclearChannel"), "nuclear-channel", { integer: true, min: 0, max: 256 });
  const diameter = parseNumericFlag(opts.diameter, "diameter", { min: 5, max: 500 });
  const flowThresh = parseNumericFlag(readAliasedOption(opts, "flow-thresh", "flowThresh"), "flow-thresh", { min: 0, max: 3 });
  const cellprobThresh = parseNumericFlag(readAliasedOption(opts, "cellprob-thresh", "cellprobThresh"), "cellprob-thresh", { min: -6, max: 6 });
  const minSize = parseNumericFlag(readAliasedOption(opts, "min-size", "minSize"), "min-size", { integer: true, min: 1, max: 100000 });
  const anisotropy = parseNumericFlag(opts.anisotropy, "anisotropy", { min: 0.1, max: 20 });
  const do3D = parseBooleanFlag(readAliasedOption(opts, "do-3d", "do3D"), "do-3d");
  const threadsRaw = Object.hasOwn(opts, "threads") && opts.threads !== undefined ? assertNonEmptyString(opts.threads, "threads") : undefined;
  const threads = resolveThreads(threadsRaw);
  const cacheDir = assertNonEmptyString(readAliasedOption(opts, "cache-dir", "cacheDir"), "cache-dir") ?? defaultCacheDir();
  const overwrite = parseBooleanFlag(opts.overwrite, "overwrite");
  const offline = resolveOfflineOption(opts);

  const settings = segmentationSettings(
    { model: model.name, channel, nuclearChannel, diameter, flowThresh, cellprobThresh, minSize, do3D, anisotropy },
    model,
  );
  return { model, settings, threads, cacheDir, offline, overwrite };
}

const DOWNLOAD_OPTION_KEYS = new Set(["cacheDir", "cache-dir", "offline", "onProgress"]);

export async function downloadModels(opts) {
  const validated = assertPlainOptions(opts, DOWNLOAD_OPTION_KEYS, "downloadModels options");
  const cacheDirRaw = readAliasedOption(validated, "cache-dir", "cacheDir");
  const cacheDir = cacheDirRaw !== undefined ? assertNonEmptyString(cacheDirRaw, "cache-dir") : defaultCacheDir();
  const offline = resolveOfflineOption(validated);
  if (validated.onProgress !== undefined && typeof validated.onProgress !== "function") {
    throw new Error("onProgress must be a function.");
  }
  return modelCache.downloadModels({ cacheDir, offline, onProgress: validated.onProgress ?? (() => {}) });
}

function readInput(filePath) {
  return readBoundedInputFile(filePath, {
    maxBytes: MAX_DECODED_BYTES,
    tooLargeError: (size, limit, name) => new InputTooLargeError(size, limit, { subject: name }),
  });
}

function exportSpacingFor(image, is3d, anisotropy) {
  const sp = image.spacing;
  const hasX = sp?.x > 0;
  const hasY = sp?.y > 0;
  if (!is3d) {
    if (hasX && hasY) return sp;
    if (hasX || hasY) {
      const xy = hasX ? sp.x : sp.y;
      return { x: xy, y: xy, z: sp.z ?? null, unit: sp.unit ?? "micron" };
    }
    return null;
  }
  if (hasX || hasY) {
    const x = hasX ? sp.x : sp.y;
    const y = hasY ? sp.y : sp.x;
    return { x, y, z: anisotropy * x, unit: sp.unit ?? "micron" };
  }
  return { x: null, y: null, z: anisotropy, unit: null };
}

function prepareInputForRun(image, name, model, settings) {
  if (settings.do3D) {
    if (!image.stack || image.stack.depth < 2) {
      throw new Error(`3D segmentation requires a multi-page 3D TIFF stack (at least 2 slices); ${name} has ${image.depth}.`);
    }
    const primary = image.stack.channels[settings.channel - 1];
    if (!primary) {
      throw new Error(`${name} has ${image.stack.channels.length} channels; channel ${settings.channel} does not exist.`);
    }
    const nuclear = model.supportsNuclearChannel && settings.nuclearChannel > 0
      ? image.stack.channels[settings.nuclearChannel - 1]
      : null;
    if (model.supportsNuclearChannel && settings.nuclearChannel > 0 && !nuclear) {
      throw new Error(`${name} has ${image.stack.channels.length} channels; nuclear channel ${settings.nuclearChannel} does not exist.`);
    }
    return {
      primary: primary.data,
      nuclear: nuclear ? nuclear.data : null,
      depth: image.stack.depth,
      channelLabel: nuclear ? `${primary.label} + ${nuclear.label}` : primary.label,
    };
  }
  const primary = image.planes[settings.channel - 1];
  if (!primary) {
    throw new Error(`${name} has ${image.planes.length} channels; channel ${settings.channel} does not exist.`);
  }
  const nuclear = model.supportsNuclearChannel && settings.nuclearChannel > 0
    ? image.planes[settings.nuclearChannel - 1]
    : null;
  if (model.supportsNuclearChannel && settings.nuclearChannel > 0 && !nuclear) {
    throw new Error(`${name} has ${image.planes.length} channels; nuclear channel ${settings.nuclearChannel} does not exist.`);
  }
  return {
    primary: primary.data,
    nuclear: nuclear ? nuclear.data : null,
    depth: 1,
    channelLabel: nuclear ? `${primary.label} + ${nuclear.label}` : primary.label,
  };
}

/**
 * Segments one 2D image or 3D TIFF stack with Cellpose 3 (`cyto3` or `nuclei`) and writes
 * label TIFF, per-cell CSV, and provenance JSON atomically into `outputDir`.
 */
const SEGMENT_ARG_KEYS = new Set([
  "input",
  "outputDir",
  "options",
  "onProgress",
  "runBatch",
  "renameFn",
  "readdirFn",
  "openFn",
  "linkFn",
  "unlinkFn",
]);

export async function segmentFile(arg) {
  const validated = assertPlainOptions(arg, SEGMENT_ARG_KEYS, "segmentFile arguments");
  const {
    input,
    outputDir,
    options = {},
    onProgress,
    runBatch,
    renameFn = rename,
    readdirFn = readdir,
    openFn,
    linkFn,
    unlinkFn,
  } = validated;
  if (onProgress !== undefined && typeof onProgress !== "function") {
    throw new Error("onProgress must be a function.");
  }
  const parsed = parseCliOptions(options);
  if (!input || !String(input).trim()) throw new Error("Input file path is required.");
  if (!outputDir || !String(outputDir).trim()) throw new Error("Output directory path is required.");

  const { name, buffer } = await readInput(input);
  const image = await readImage(name, buffer);
  const prepared = prepareInputForRun(image, name, parsed.model, parsed.settings);

  const reservation = await claimOutputDir(outputDir, { overwrite: parsed.overwrite, readdirFn, ...(openFn ? { openFn } : {}) });
  let committed = false;
  try {
    const started = performance.now();
    let result;
    let ortVersion = null;

    if (runBatch) {
      result = parsed.settings.do3D
        ? await segment3D(prepared.primary, prepared.nuclear, prepared.depth, image.height, image.width, parsed.model, {
          diameter: parsed.settings.diameter,
          anisotropy: parsed.settings.anisotropy,
          cellprobThresh: parsed.settings.cellprobThresh,
          minSize: parsed.settings.minSize,
          runBatch,
        })
        : await segment2D(prepared.primary, prepared.nuclear, image.height, image.width, parsed.model, {
          diameter: parsed.settings.diameter,
          flowThresh: parsed.settings.flowThresh,
          cellprobThresh: parsed.settings.cellprobThresh,
          minSize: parsed.settings.minSize,
          runBatch,
        });
    } else {
      const asset = MODEL_ASSETS.find((item) => item.filename === parsed.model.filename);
      const modelBytes = await modelCache.loadAsset(asset, {
        cacheDir: parsed.cacheDir,
        offline: parsed.offline,
        onProgress: (msg) => onProgress?.(0.05, msg),
      });
      const ort = await loadOrt();
      ortVersion = ort.env.versions.node;
      const session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
        executionProviders: ["cpu"],
        graphOptimizationLevel: "all",
        intraOpNumThreads: parsed.threads,
        interOpNumThreads: 1,
      });
      try {
        const execBatch = async (inputData, batchSize, height, width) => {
          const output = await session.run({
            [parsed.model.input]: new ort.Tensor("float32", inputData, [batchSize, parsed.model.channels, height, width]),
          });
          return output.flows.data;
        };
        if (parsed.settings.do3D) {
          result = await segment3D(prepared.primary, prepared.nuclear, prepared.depth, image.height, image.width, parsed.model, {
            diameter: parsed.settings.diameter,
            anisotropy: parsed.settings.anisotropy,
            cellprobThresh: parsed.settings.cellprobThresh,
            minSize: parsed.settings.minSize,
            runBatch: execBatch,
            onPlane: (done, total, axis) => onProgress?.(0.12 + 0.72 * (done / total), `Predicting 3D (${axis}) · ${done} of ${total} slices`),
            onStage: (stage) => onProgress?.(stage === "dynamics" ? 0.86 : 0.94, stage === "dynamics" ? "Following 3D flows…" : "Clustering 3D masks…"),
          });
        } else {
          result = await segment2D(prepared.primary, prepared.nuclear, image.height, image.width, parsed.model, {
            diameter: parsed.settings.diameter,
            flowThresh: parsed.settings.flowThresh,
            cellprobThresh: parsed.settings.cellprobThresh,
            minSize: parsed.settings.minSize,
            runBatch: execBatch,
            onTile: (done, total) => onProgress?.(0.12 + 0.7 * (done / total), total > 1 ? `Predicting · tile ${done} of ${total}` : "Predicting"),
            onStage: (stage) => onProgress?.(stage === "dynamics" ? 0.84 : stage === "masks" ? 0.92 : 0.96, `Stage: ${stage}`),
          });
        }
      } finally {
        await session.release();
      }
    }

    const seconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const base = name.replace(/\.(ome\.)?(tiff?|png)$/i, "");
    const exportSpacing = exportSpacingFor(image, parsed.settings.do3D, parsed.settings.anisotropy);
    const labelsName = outputName(base, "labels.tif");
    const tableName = outputName(base, "cells.csv");
    const provName = outputName(base, "provenance.json");

    const labelsBytes = new Uint8Array(
      writeLabelsTiff(result.labels, image.width, image.height, prepared.depth, exportSpacing),
    );
    const csvText = parsed.settings.do3D ? cellsCsv3D(result.cells) : cellsCsv(result.cells);
    const provenance = {
      app: "cellpose",
      version: packageJson.version,
      input: name,
      model: parsed.model.name,
      do3D: parsed.settings.do3D,
      dimensions: parsed.settings.do3D
        ? { x: image.width, y: image.height, z: prepared.depth }
        : { x: image.width, y: image.height },
      channel: prepared.channelLabel,
      diameter: parsed.settings.diameter,
      flowThresh: parsed.settings.flowThresh,
      cellprobThresh: parsed.settings.cellprobThresh,
      minSize: parsed.settings.minSize,
      anisotropy: parsed.settings.anisotropy,
      count: result.count,
      onnxRuntime: ortVersion,
      threads: parsed.threads,
      seconds,
    };

    const written = await commitOutputs(
      reservation.dir,
      [
        { name: labelsName, data: labelsBytes },
        { name: tableName, data: Buffer.from(csvText, "utf8") },
        { name: provName, data: Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`, "utf8") },
      ],
      {
        overwrite: parsed.overwrite,
        renameFn,
        ...(linkFn ? { linkFn } : {}),
        ...(unlinkFn ? { unlinkFn } : {}),
        claim: reservation,
      },
    );
    committed = true;

    return {
      outputDir: reservation.dir,
      outputs: written,
      primaryOutput: written[0],
      count: result.count,
      provenance,
      seconds,
    };
  } finally {
    await reservation.release({ removeCreated: !committed });
  }
}

const CHECK_OPTION_KEYS = new Set(["cacheDir", "cache-dir"]);

export async function checkInstallation(opts) {
  const validated = assertPlainOptions(opts, CHECK_OPTION_KEYS, "checkInstallation options");
  const cacheDirRaw = readAliasedOption(validated, "cache-dir", "cacheDir");
  const cacheDir = cacheDirRaw !== undefined ? assertNonEmptyString(cacheDirRaw, "cache-dir") : undefined;
  const runtime = await probeOnnxRuntime(loadOrt);
  const explicitDir = cacheDir ?? process.env.NEURODESK_CELLPOSE_MODEL_DIR;
  const models = explicitDir ? await downloadModels({ cacheDir: explicitDir, offline: true }) : null;
  return {
    ok: true,
    package: packageJson.name,
    version: packageJson.version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    ...runtime,
    modelIds: [...MODEL_IDS],
    ...(models ? { models } : {}),
  };
}
