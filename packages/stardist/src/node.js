// Node command-line interface for @neurodesk/stardist.
// Runs the exact same StarDist 2D/3D normalization, tiling, NMS, polygon/polyhedron
// rasterization and TIFF/CSV writers as the StarDist web application, on ONNX Runtime CPU.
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
import { MAX_DECODED_BYTES, interleaveRgb, nucleiCsv, nucleiCsv3D, readImage, writeLabelsTiff } from "./image-io.js";
import { DEFAULT_MODEL_ID, MODEL_ASSETS, MODEL_IDS, manifest, resolveModel } from "./models.js";
import { outputName, segmentationSettings } from "./settings.js";
import { assertFinitePixels, automaticTiles, segment } from "./stardist.js";
import { automaticTiles3D, segment3D } from "./stardist3d.js";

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
    description: "Pretrained StarDist model (2D fluorescence, 2D H&E, DSB 2018 or 3D demo).",
  },
  channel: {
    type: "integer",
    minimum: 1,
    maximum: 1024,
    default: 1,
    description: "1-based channel or page to segment for single-channel models.",
  },
  probThresh: {
    type: "number",
    flag: "prob-thresh",
    minimum: 0.01,
    maximum: 0.99,
    description: "Object probability threshold (default: model-tuned threshold).",
  },
  nmsThresh: {
    type: "number",
    flag: "nms-thresh",
    minimum: 0.01,
    maximum: 0.99,
    description: "Overlap threshold for non-maximum suppression (default: model default).",
  },
  tiles: {
    type: "integer",
    minimum: 0,
    maximum: 8,
    default: 0,
    description: "Tiles per spatial axis (0 chooses automatically from image size).",
  },
  threads: {
    type: "integer",
    minimum: 1,
    description: "ONNX Runtime CPU threads (default: SLURM_CPUS_PER_TASK or all cores).",
  },
  cacheDir: {
    type: "string",
    flag: "cache-dir",
    description: "Model directory (default: NEURODESK_STARDIST_MODEL_DIR or ~/.cache/neurodesk/stardist/<rev>).",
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
  "prob-thresh",
  "probThresh",
  "nms-thresh",
  "nmsThresh",
  "tiles",
  "threads",
  "cache-dir",
  "cacheDir",
  "offline",
  "overwrite",
]);

const modelCache = createModelCache({
  app: "stardist",
  tool: "stardist",
  envVar: "NEURODESK_STARDIST_MODEL_DIR",
  assets: MODEL_ASSETS,
  revision: manifest.revision.slice(0, 12),
});

export const optionName = (key) => resolveOptionName(key, OPTIONS);
export const defaultCacheDir = () => modelCache.defaultCacheDir();
export const resolveThreads = (raw) => baseResolveThreads(raw, { flag: "--threads" });
export const claimOutputDir = createClaimOutputDir("stardist");

export function parseCliOptions(values) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, "Options");
  const modelId = assertNonEmptyString(opts.model, "model") ?? DEFAULT_MODEL_ID;
  const model = resolveModel(modelId);

  const channel = parseNumericFlag(opts.channel, "channel", { integer: true, min: 1, max: 1024 });
  const probThresh = parseNumericFlag(readAliasedOption(opts, "prob-thresh", "probThresh"), "prob-thresh", { min: 0.01, max: 0.99 });
  const nmsThresh = parseNumericFlag(readAliasedOption(opts, "nms-thresh", "nmsThresh"), "nms-thresh", { min: 0.01, max: 0.99 });
  const tiles = parseNumericFlag(opts.tiles, "tiles", { integer: true, min: 0, max: 8 });
  const threadsRaw = Object.hasOwn(opts, "threads") && opts.threads !== undefined ? assertNonEmptyString(opts.threads, "threads") : undefined;
  const threads = resolveThreads(threadsRaw);
  const cacheDir = assertNonEmptyString(readAliasedOption(opts, "cache-dir", "cacheDir"), "cache-dir") ?? defaultCacheDir();
  const overwrite = parseBooleanFlag(opts.overwrite, "overwrite");
  const offline = resolveOfflineOption(opts);

  const settings = segmentationSettings({ model: model.name, channel, probThresh, nmsThresh, tiles }, model);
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

function exportSpacingFor(image, model, is3d) {
  const sp = image.spacing;
  const hasX = sp?.x > 0;
  const hasY = sp?.y > 0;
  if (hasX || hasY) {
    const x = hasX ? sp.x : sp.y;
    const y = hasY ? sp.y : sp.x;
    const z = is3d ? (sp.z > 0 ? sp.z : (model.anisotropy?.[0] > 0 ? model.anisotropy[0] * x : null)) : null;
    return { x, y, z, unit: sp.unit ?? "micron" };
  }
  if (is3d) {
    if (sp?.z > 0 && sp?.unit !== "micron") return { x: null, y: null, z: sp.z, unit: sp.unit ?? null };
    if (model.anisotropy?.[0] > 0) return { x: null, y: null, z: model.anisotropy[0], unit: null };
  }
  return null;
}

function prepareInputForModel(image, name, model, settings) {
  if (model.ndim === 3) {
    if (!image.stack || image.stack.depth < 5) {
      throw new Error(`${model.name} requires a 3D multi-page TIFF stack (at least 5 slices); ${name} has ${image.depth}.`);
    }
    const source = image.stack.channels[settings.channel - 1];
    if (!source) {
      throw new Error(`${name} has ${image.stack.channels.length} channels; channel ${settings.channel} does not exist.`);
    }
    assertFinitePixels(source.data, name);
    const nTiles = settings.tiles ? [settings.tiles, settings.tiles, settings.tiles] : automaticTiles3D(image.stack.depth, image.height, image.width, model);
    return { data: source.data, depth: image.stack.depth, channelLabel: source.label, nTiles };
  }
  if (model.channels === 3) {
    if (!image.isRgb) {
      throw new Error(`${model.name} requires a 3-channel RGB image; ${name} is not an RGB image.`);
    }
    const rgb = interleaveRgb(image.planes.slice(0, 3));
    assertFinitePixels(rgb, name);
    const nTiles = settings.tiles ? [settings.tiles, settings.tiles] : automaticTiles(image.height, image.width);
    return { data: rgb, depth: 1, channelLabel: "RGB", nTiles };
  }
  const source = image.planes[settings.channel - 1];
  if (!source) {
    throw new Error(`${name} has ${image.planes.length} channels; channel ${settings.channel} does not exist.`);
  }
  assertFinitePixels(source.data, name);
  const nTiles = settings.tiles ? [settings.tiles, settings.tiles] : automaticTiles(image.height, image.width);
  return { data: source.data, depth: 1, channelLabel: source.label, nTiles };
}

/**
 * Segments one 2D image (TIFF/OME-TIFF/PNG) or 3D TIFF stack with a pretrained StarDist ONNX model
 * and writes label TIFF, per-nucleus CSV, and provenance JSON atomically into `outputDir`.
 */
const SEGMENT_ARG_KEYS = new Set([
  "input",
  "outputDir",
  "options",
  "onProgress",
  "runModel",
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
    runModel,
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
  const prepared = prepareInputForModel(image, name, parsed.model, parsed.settings);

  const reservation = await claimOutputDir(outputDir, { overwrite: parsed.overwrite, readdirFn, ...(openFn ? { openFn } : {}) });
  let committed = false;
  try {
    const started = performance.now();
    let result;
    let ortVersion = null;

    if (runModel) {
      result = parsed.model.ndim === 3
        ? await segment3D(prepared.data, prepared.depth, image.height, image.width, parsed.model, {
          pmin: parsed.model.normalization.pmin,
          pmax: parsed.model.normalization.pmax,
          probThresh: parsed.settings.probThresh,
          nmsThresh: parsed.settings.nmsThresh,
          nTiles: prepared.nTiles,
          run: runModel,
        })
        : await segment(prepared.data, image.height, image.width, parsed.model, {
          pmin: parsed.model.normalization.pmin,
          pmax: parsed.model.normalization.pmax,
          probThresh: parsed.settings.probThresh,
          nmsThresh: parsed.settings.nmsThresh,
          nTiles: prepared.nTiles,
          run: runModel,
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
        if (parsed.model.ndim === 3) {
          const run = async (tile, depth, height, width) => {
            const output = await session.run({
              [parsed.model.input]: new ort.Tensor("float32", tile, [1, depth, height, width, parsed.model.channels]),
            });
            return { prob: output.prob.data, dist: output.dist.data };
          };
          result = await segment3D(prepared.data, prepared.depth, image.height, image.width, parsed.model, {
            pmin: parsed.model.normalization.pmin,
            pmax: parsed.model.normalization.pmax,
            probThresh: parsed.settings.probThresh,
            nmsThresh: parsed.settings.nmsThresh,
            nTiles: prepared.nTiles,
            run,
            onTile: (done, total) => onProgress?.(0.1 + (0.8 * done) / total, total > 1 ? `Predicting 3D · tile ${done} of ${total}` : "Predicting 3D"),
            onStage: (stage) => onProgress?.(stage === "nms" ? 0.9 : 0.97, stage === "nms" ? "Suppressing overlapping polyhedra…" : "Drawing 3D nuclei…"),
          });
        } else {
          const run = async (tile, height, width) => {
            const output = await session.run({
              [parsed.model.input]: new ort.Tensor("float32", tile, [1, height, width, parsed.model.channels]),
            });
            return { prob: output.prob.data, dist: output.dist.data };
          };
          result = await segment(prepared.data, image.height, image.width, parsed.model, {
            pmin: parsed.model.normalization.pmin,
            pmax: parsed.model.normalization.pmax,
            probThresh: parsed.settings.probThresh,
            nmsThresh: parsed.settings.nmsThresh,
            nTiles: prepared.nTiles,
            run,
            onTile: (done, total) => onProgress?.(0.1 + (0.8 * done) / total, total > 1 ? `Predicting · tile ${done} of ${total}` : "Predicting"),
            onStage: (stage) => onProgress?.(stage === "nms" ? 0.9 : 0.97, stage === "nms" ? "Suppressing overlapping polygons…" : "Drawing nuclei…"),
          });
        }
      } finally {
        await session.release();
      }
    }

    const seconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const base = name.replace(/\.(ome\.)?(tiff?|png)$/i, "");
    const exportSpacing = exportSpacingFor(image, parsed.model, parsed.model.ndim === 3);
    const labelsName = outputName(base, "labels.tif");
    const tableName = outputName(base, "nuclei.csv");
    const provName = outputName(base, "provenance.json");

    const labelsBytes = new Uint8Array(
      writeLabelsTiff(result.labels, image.width, image.height, prepared.depth, exportSpacing),
    );
    const csvText = parsed.model.ndim === 3 ? nucleiCsv3D(result.nuclei) : nucleiCsv(result.nuclei);
    const provenance = {
      app: "stardist",
      version: packageJson.version,
      input: name,
      model: parsed.model.name,
      ndim: parsed.model.ndim,
      dimensions: parsed.model.ndim === 3
        ? { x: image.width, y: image.height, z: prepared.depth }
        : { x: image.width, y: image.height },
      channel: prepared.channelLabel,
      probThresh: parsed.settings.probThresh,
      nmsThresh: parsed.settings.nmsThresh,
      tiles: prepared.nTiles,
      normalization: result.normalization,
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

/**
 * Self-check verifying ONNX Runtime CPU execution and (when --cache-dir or NEURODESK_STARDIST_MODEL_DIR
 * is set) SHA-256 integrity of all bundled StarDist models offline.
 */
const CHECK_OPTION_KEYS = new Set(["cacheDir", "cache-dir"]);

export async function checkInstallation(opts) {
  const validated = assertPlainOptions(opts, CHECK_OPTION_KEYS, "checkInstallation options");
  const cacheDirRaw = readAliasedOption(validated, "cache-dir", "cacheDir");
  const cacheDir = cacheDirRaw !== undefined ? assertNonEmptyString(cacheDirRaw, "cache-dir") : undefined;
  const runtime = await probeOnnxRuntime(loadOrt);
  const explicitDir = cacheDir ?? process.env.NEURODESK_STARDIST_MODEL_DIR;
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
