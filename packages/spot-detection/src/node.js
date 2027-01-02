// Node command-line interface for @neurodesk/spot-detection.
// Runs the exact same Big-FISH LoG detector, elbow threshold, sub-pixel fit, per-cell counter
// and NIfTI spot-ring overlay writer as the Spot detection web application.
import { readdir, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  assertNonEmptyString,
  assertPlainOptions,
  optionName as resolveOptionName,
  parseBooleanFlag,
  readAliasedOption,
  rejectDisallowedFlags,
  resolveOfflineOption,
} from "@neurodesk/node-drivers/cli";
import {
  LOCK_FILENAME as LOCK_NAME,
  commitOutputs,
  createClaimOutputDir,
  readBoundedInputFile,
} from "@neurodesk/node-drivers/output-dir";
import { InputTooLargeError, MAX_INPUT_BYTES } from "@neurodesk/webapp-components/file-io/input-limits";
import packageJson from "../package.json" with { type: "json" };
import { readImageStack } from "./image-stack.js";
import { analyse } from "./pipeline.js";
import { checkRun, DEFAULTS, detectionSettings, outputNames, provenance, voxelFromFile } from "./settings.js";
import { syntheticImage } from "./synthetic.js";
import { niftiBuffer, overlayVolume } from "./volumes.js";

export const MAX_CLI_FILE_BYTES = MAX_INPUT_BYTES;
export { LOCK_NAME, assertNonEmptyString, commitOutputs, rejectDisallowedFlags };

export const OPTIONS = Object.freeze({
  labels: {
    type: "string",
    description: "Optional integer cell label TIFF (2D y×x plane or 3D stack matching the image).",
  },
  voxelZ: {
    type: "number",
    flag: "voxel-z",
    minimum: 1e-6,
    description: `Voxel size along z in nm (omit to use TIFF metadata, else ${DEFAULTS.voxelZ}).`,
  },
  voxelYx: {
    type: "number",
    flag: "voxel-yx",
    minimum: 1e-6,
    description: `Pixel size in y and x in nm (omit to use TIFF metadata, else ${DEFAULTS.voxelYx}).`,
  },
  radiusZ: {
    type: "number",
    flag: "radius-z",
    minimum: 1e-6,
    default: DEFAULTS.radiusZ,
    description: "Spot radius along z in nm.",
  },
  radiusYx: {
    type: "number",
    flag: "radius-yx",
    minimum: 1e-6,
    default: DEFAULTS.radiusYx,
    description: "Spot radius in y and x in nm.",
  },
  threshold: {
    type: "number",
    minimum: 0,
    description: "Manual LoG response threshold (omit for Big-FISH automatic elbow threshold).",
  },
  projection: {
    type: "boolean",
    default: false,
    description: "Detect spots in the 2D maximum intensity projection of a 3D stack.",
  },
  noSubpixel: {
    type: "boolean",
    flag: "no-subpixel",
    default: false,
    description: "Skip Gaussian sub-pixel localization and report integer voxel coordinates.",
  },
  overwrite: {
    type: "boolean",
    default: false,
    description: "Allow writing into a non-empty output directory.",
  },
  offline: {
    type: "boolean",
    default: false,
    description: "Offline mode (spot-detection never uses the network).",
  },
});

const ALLOWED_OPTION_KEYS = new Set([
  "labels",
  "voxel-z",
  "voxelZ",
  "voxel-yx",
  "voxelYx",
  "radius-z",
  "radiusZ",
  "radius-yx",
  "radiusYx",
  "threshold",
  "projection",
  "no-subpixel",
  "noSubpixel",
  "overwrite",
  "offline",
]);

export const optionName = (key) => resolveOptionName(key, OPTIONS);
export const claimOutputDir = createClaimOutputDir("spot-detection");

function parseNumeric(raw, flag, { min = -Infinity, exclusiveMin = false, float32Positive = false, float32Mm = false } = {}) {
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean" || raw === null) {
    throw new Error(`--${flag} must be a finite number, got ${JSON.stringify(raw)}.`);
  }
  const trimmed = assertNonEmptyString(raw, flag);
  const value = Number(trimmed);
  if (!Number.isFinite(value)) throw new Error(`--${flag} must be a finite number, got '${raw}'.`);
  if (exclusiveMin ? !(value > min) : value < min) {
    throw new Error(`--${flag} must be ${exclusiveMin ? "greater than" : "at least"} ${min}.`);
  }
  if (float32Positive) {
    const f32 = Math.fround(value);
    if (!Number.isFinite(f32) || !(f32 > 0)) {
      throw new Error(`--${flag} (${raw}) must be representable as a positive finite float32.`);
    }
  }
  if (float32Mm) {
    const mmF32 = Math.fround(value / 1e6);
    if (!Number.isFinite(mmF32) || !(mmF32 > 0)) {
      throw new Error(`--${flag} (${raw} nm) overflows or underflows NIfTI-1 float32 spacing.`);
    }
  }
  return value;
}

export function parseCliOptions(values) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, "Options");
  const labelsPath = assertNonEmptyString(opts.labels, "labels") ?? null;
  const voxelZ = parseNumeric(readAliasedOption(opts, "voxel-z", "voxelZ"), "voxel-z", { min: 0, exclusiveMin: true, float32Positive: true, float32Mm: true });
  const voxelYx = parseNumeric(readAliasedOption(opts, "voxel-yx", "voxelYx"), "voxel-yx", { min: 0, exclusiveMin: true, float32Positive: true, float32Mm: true });
  const radiusZ = parseNumeric(readAliasedOption(opts, "radius-z", "radiusZ"), "radius-z", { min: 0, exclusiveMin: true, float32Positive: true });
  const radiusYx = parseNumeric(readAliasedOption(opts, "radius-yx", "radiusYx"), "radius-yx", { min: 0, exclusiveMin: true, float32Positive: true });
  const threshold = parseNumeric(opts.threshold, "threshold", { min: 0 });
  const projection = parseBooleanFlag(opts.projection, "projection");
  const subpixel = !parseBooleanFlag(readAliasedOption(opts, "no-subpixel", "noSubpixel"), "no-subpixel");
  const overwrite = parseBooleanFlag(opts.overwrite, "overwrite");
  const offline = resolveOfflineOption(opts);

  // Validate eagerly before any file I/O using default voxel sizes if omitted.
  detectionSettings({
    voxelZ: voxelZ ?? DEFAULTS.voxelZ,
    voxelYx: voxelYx ?? DEFAULTS.voxelYx,
    radiusZ: radiusZ ?? DEFAULTS.radiusZ,
    radiusYx: radiusYx ?? DEFAULTS.radiusYx,
    threshold,
    projection,
    subpixel,
  });

  return {
    labelsPath,
    voxelZ,
    voxelYx,
    radiusZ: radiusZ ?? DEFAULTS.radiusZ,
    radiusYx: radiusYx ?? DEFAULTS.radiusYx,
    threshold: threshold ?? null,
    projection,
    subpixel,
    overwrite,
    offline,
  };
}

function readInput(filePath, maxFileBytes = MAX_CLI_FILE_BYTES) {
  return readBoundedInputFile(filePath, {
    maxBytes: maxFileBytes,
    tooLargeError: (size, limit, name) => new InputTooLargeError(size, limit, { subject: name }),
  });
}

/**
 * Detects smFISH spots in one TIFF image or stack (with optional cell labels TIFF) and writes
 * spots CSV, gzipped NIfTI overlay, optional per-cell counts CSV, and provenance JSON atomically.
 */
const DETECT_ARG_KEYS = new Set([
  "input",
  "outputDir",
  "options",
  "onProgress",
  "maxFileBytes",
  "renameFn",
  "readdirFn",
  "openFn",
  "linkFn",
  "unlinkFn",
]);

export async function detectSpotsFile(arg) {
  const validated = assertPlainOptions(arg, DETECT_ARG_KEYS, "detectSpotsFile arguments");
  const {
    input,
    outputDir,
    options = {},
    onProgress,
    maxFileBytes = MAX_CLI_FILE_BYTES,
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

  const { name, buffer } = await readInput(input, maxFileBytes);
  const image = await readImageStack(buffer);

  let labels = null;
  let labelsName = null;
  if (parsed.labelsPath) {
    const labelFile = await readInput(parsed.labelsPath, maxFileBytes);
    labelsName = labelFile.name;
    const loadedLabels = await readImageStack(labelFile.buffer);
    if (!["uint8", "uint16"].includes(loadedLabels.dtype)) {
      throw new Error(`Cell labels (${labelsName}) must be an integer TIFF (uint8 or uint16), got ${loadedLabels.dtype}.`);
    }
    labels = loadedLabels;
  }

  const fromMeta = voxelFromFile(image.voxelSize);
  const settings = detectionSettings({
    voxelZ: parsed.voxelZ ?? fromMeta.voxelZ ?? DEFAULTS.voxelZ,
    voxelYx: parsed.voxelYx ?? fromMeta.voxelYx ?? DEFAULTS.voxelYx,
    radiusZ: parsed.radiusZ,
    radiusYx: parsed.radiusYx,
    threshold: parsed.threshold,
    projection: parsed.projection,
    subpixel: parsed.subpixel,
  });
  checkRun(image, settings, labels);

  const reservation = await claimOutputDir(outputDir, { overwrite: parsed.overwrite, readdirFn, ...(openFn ? { openFn } : {}) });
  let committed = false;
  try {
    const started = performance.now();
    const result = analyse(image, {
      ...settings,
      labels,
      onProgress: (stage, fraction) => onProgress?.(fraction, stage),
    });
    const seconds = Number(((performance.now() - started) / 1000).toFixed(2));

    const names = outputNames(name, result.image.shape.length === 2 && image.shape.length === 3);
    const provenanceName = names.spots.replace(/_spots\.csv$/, "_provenance.json");
    const overlay = overlayVolume(result.image.shape, result.spots);
    const overlayGz = gzipSync(new Uint8Array(niftiBuffer(overlay, settings.voxelSize)));
    const record = {
      ...provenance({ input: name, labels: labelsName, settings, result }),
      version: packageJson.version,
      seconds,
    };

    const outputFiles = [
      { name: names.spots, data: Buffer.from(result.spotsCsv, "utf8") },
      { name: names.overlay, data: overlayGz },
      ...(result.cellsCsv ? [{ name: names.cells, data: Buffer.from(result.cellsCsv, "utf8") }] : []),
      { name: provenanceName, data: Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8") },
    ];

    const written = await commitOutputs(reservation.dir, outputFiles, {
      overwrite: parsed.overwrite,
      renameFn,
      ...(linkFn ? { linkFn } : {}),
      ...(unlinkFn ? { unlinkFn } : {}),
      claim: reservation,
    });
    committed = true;

    return {
      outputDir: reservation.dir,
      outputs: written,
      primaryOutput: written[0],
      spots: result.spots.length,
      threshold: result.threshold,
      provenance: record,
      seconds,
    };
  } finally {
    await reservation.release({ removeCreated: !committed });
  }
}

/** Offline self-check: detects synthetic diffraction-limited spots and verifies exact recovery. */
const CHECK_OPTION_KEYS = new Set(["cacheDir", "cache-dir"]);

export async function checkInstallation(opts) {
  const validated = assertPlainOptions(opts, CHECK_OPTION_KEYS, "checkInstallation options");
  const cacheDirRaw = readAliasedOption(validated, "cache-dir", "cacheDir");
  const cacheDir = cacheDirRaw !== undefined ? assertNonEmptyString(cacheDirRaw, "cache-dir") : undefined;
  const resolvedCache = cacheDir ? resolve(cacheDir) : undefined;
  const image = syntheticImage([64, 64], 12, 3);
  const result = analyse(image, {
    voxelSize: [300, 100, 100],
    spotRadius: [350, 90, 90],
    threshold: null,
    subpixel: true,
  });
  if (result.spots.length !== 12 || result.threshold !== 30) {
    throw new Error(`Self-check failed: expected 12 spots at threshold 30, got ${result.spots.length} at ${result.threshold}.`);
  }
  return {
    ok: true,
    package: packageJson.name,
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    spotsRecovered: result.spots.length,
    threshold: result.threshold,
    ...(resolvedCache ? { cacheDir: resolvedCache } : {}),
  };
}
