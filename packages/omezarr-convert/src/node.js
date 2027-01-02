// Node command-line interface for @neurodesk/omezarr-convert.
// Runs the exact same readers, NGFF 0.4/0.5 multiscale writer and zip packager as the web app.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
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
  assertTargetsWritable,
  commitOutputs,
  createClaimOutputDir,
  readBoundedInputFile,
} from "@neurodesk/node-drivers/output-dir";
import { InputTooLargeError, MAX_INPUT_BYTES } from "@neurodesk/webapp-components/file-io/input-limits";
import packageJson from "../package.json" with { type: "json" };
import { VERSIONS } from "./ngff.js";
import { METHODS } from "./pyramid.js";
import { fileKind, openSource } from "./sources/index.js";
import { parseNiftiAnyHeader } from "./sources/nifti.js";
import { archiveBudget, conversionOptions, DEFAULTS, GENERATOR, writeOmeZarr } from "./writer.js";
import { archiveName, ZIP_MAX_ENTRIES, zipStore } from "./zip.js";

export const MAX_CLI_FILE_BYTES = MAX_INPUT_BYTES;
export const ARCHIVE_MAX_BYTES = 1024 ** 3;
export const OUTPUT_FORMATS = Object.freeze(["archive", "dir"]);
const CHUNK_CHOICES = Object.freeze([128, 256, 512, 1024]);

export { LOCK_NAME, assertNonEmptyString, commitOutputs, rejectDisallowedFlags };

export const OPTIONS = Object.freeze({
  version: {
    type: "string",
    enum: [...VERSIONS],
    default: DEFAULTS.version,
    description: "OME-NGFF version: 0.5 (Zarr v3) or 0.4 (Zarr v2).",
  },
  method: {
    type: "string",
    enum: [...METHODS],
    default: DEFAULTS.method,
    description: "Pyramid downsampling method: mean (intensity) or nearest (labels).",
  },
  chunk: {
    type: "integer",
    enum: [...CHUNK_CHOICES],
    default: DEFAULTS.chunk,
    description: "Chunk size in Y and X in pixels (128, 256, 512 or 1024).",
  },
  compressionLevel: {
    type: "integer",
    flag: "compression-level",
    minimum: 0,
    maximum: 9,
    default: DEFAULTS.compressionLevel,
    description: "zlib (0.4) or gzip (0.5) compression level (0 to 9).",
  },
  format: {
    type: "string",
    enum: [...OUTPUT_FORMATS],
    default: "archive",
    description: "Output layout: archive (.ozx / .ome.zarr.zip) or dir (<stem>.ome.zarr/).",
  },
  overwrite: {
    type: "boolean",
    default: false,
    description: "Allow writing into a non-empty output directory (never overwrites existing directories).",
  },
  offline: {
    type: "boolean",
    default: false,
    description: "Offline mode (omezarr-convert never uses the network).",
  },
});

const ALLOWED_OPTION_KEYS = new Set([
  "version",
  "method",
  "chunk",
  "compression-level",
  "compressionLevel",
  "format",
  "overwrite",
  "offline",
]);

export const optionName = (key) => resolveOptionName(key, OPTIONS);
export const claimOutputDir = createClaimOutputDir("omezarr-convert");

function parseIntOption(raw, flag) {
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean" || raw === null) {
    throw new Error(`--${flag} must be an integer, got ${JSON.stringify(raw)}.`);
  }
  const trimmed = assertNonEmptyString(raw, flag);
  if (!/^-?\d+$/.test(trimmed)) throw new Error(`--${flag} must be an integer, got '${raw}'.`);
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) throw new Error(`--${flag} must be a safe integer, got '${raw}'.`);
  return value;
}

export function parseCliOptions(values) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, "Options");

  const version = assertNonEmptyString(opts.version, "version") ?? DEFAULTS.version;
  if (!VERSIONS.includes(version)) {
    throw new Error(`--version must be one of: ${VERSIONS.join(", ")}.`);
  }

  const method = assertNonEmptyString(opts.method, "method") ?? DEFAULTS.method;
  if (!METHODS.includes(method)) {
    throw new Error(`--method must be one of: ${METHODS.join(", ")}.`);
  }

  const chunk = parseIntOption(opts.chunk, "chunk") ?? DEFAULTS.chunk;
  if (!CHUNK_CHOICES.includes(chunk)) {
    throw new Error(`--chunk must be one of: ${CHUNK_CHOICES.join(", ")}.`);
  }

  const compressionLevel = parseIntOption(
    readAliasedOption(opts, "compression-level", "compressionLevel"),
    "compression-level",
  ) ?? DEFAULTS.compressionLevel;
  if (compressionLevel < 0 || compressionLevel > 9) {
    throw new Error("--compression-level must be an integer from 0 to 9.");
  }

  const format = assertNonEmptyString(opts.format, "format") ?? "archive";
  if (!OUTPUT_FORMATS.includes(format)) {
    throw new Error(`--format must be one of: ${OUTPUT_FORMATS.join(", ")}.`);
  }

  const overwrite = parseBooleanFlag(opts.overwrite, "overwrite");
  const offline = resolveOfflineOption(opts);

  const settings = conversionOptions({ version, method, chunk, compressionLevel });
  return { settings, format, overwrite, offline };
}

/**
 * Bounded native gunzip with CRC32/ISIZE validation and strict maxOutputLength enforcement.
 */
export function gunzipBounded(bytes, maxOutputLength = MAX_CLI_FILE_BYTES, subject = "Compressed file") {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    const out = gunzipSync(view, { maxOutputLength });
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new InputTooLargeError(maxOutputLength + 1, maxOutputLength, { subject });
    }
    throw new Error(`${subject}: invalid gzip stream (${error.message}).`, { cause: error });
  }
}

/**
 * NiBabel affine precedence (`sform > qform > LAS-centered fallback`) for NIfTI-1 and NIfTI-2 headers.
 */
export function niftiAffine(headerBuffer) {
  return parseNiftiAnyHeader(headerBuffer).affine;
}

const formatGiB = (bytes) => `${Number((bytes / 1024 ** 3).toPrecision(3))} GiB`;

/** Checks archive entry count and uncompressed byte budget before building an in-memory archive. */
export function assertArchiveBudget(shape, dtype, settings, maxBytes = ARCHIVE_MAX_BYTES) {
  const budget = archiveBudget(shape, dtype, settings);
  if (budget.entries > ZIP_MAX_ENTRIES) {
    throw new Error(`The store has ${budget.entries} files; a zip archive holds at most ${ZIP_MAX_ENTRIES}. Use --format dir instead.`);
  }
  if (budget.bytes > maxBytes) {
    throw new Error(
      `The OME-Zarr can reach ${formatGiB(budget.bytes)} before compression; an archive is built in memory and holds at most ${formatGiB(maxBytes)}. Use --format dir instead.`,
    );
  }
  return budget;
}

async function readBoundedFile(filePath, maxFileBytes = MAX_CLI_FILE_BYTES) {
  const loaded = await readBoundedInputFile(filePath, {
    maxBytes: maxFileBytes,
    tooLargeError: (size, limit, name) => new InputTooLargeError(size, limit, { subject: name }),
  });
  let { bytes, name } = loaded;
  if (/\.nii\.gz$/i.test(name) || (fileKind(name) === "nifti" && bytes[0] === 0x1f && bytes[1] === 0x8b)) {
    const inflated = gunzipBounded(bytes, maxFileBytes, name);
    bytes = new Uint8Array(inflated);
    name = name.replace(/\.gz$/i, "");
  }
  return new File([bytes], name);
}

async function resolveInputFiles(inputs, maxFileBytes) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  if (!list.length) throw new Error("Provide at least one input file or directory.");
  const paths = [];
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) throw new Error("Input path must be a non-empty string.");
    const resolved = resolve(item);
    const info = await stat(resolved);
    if (info.isDirectory()) {
      const entries = await readdir(resolved, { withFileTypes: true });
      const images = entries
        .filter((e) => e.isFile() && !e.name.startsWith(".") && fileKind(e.name))
        .map((e) => join(resolved, e.name))
        .sort();
      if (!images.length) throw new Error(`Directory '${item}' contains no supported TIFF, PNG, JPEG or NIfTI files.`);
      paths.push(...images);
    } else {
      paths.push(resolved);
    }
  }
  const files = [];
  for (const p of paths) files.push(await readBoundedFile(p, maxFileBytes));
  return files;
}

/**
 * Converts one input file (or sequence / directory of slices) to an OME-Zarr archive or directory
 * and writes a JSON conversion summary into `outputDir`.
 * In `--format dir` mode, chunks stream directly to a staged `.partial` directory on disk instead
 * of buffering the entire store in memory.
 */
const CONVERT_ARG_KEYS = new Set([
  "inputs",
  "outputDir",
  "options",
  "onProgress",
  "maxFileBytes",
  "maxArchiveBytes",
  "renameFn",
  "readdirFn",
  "writeFileFn",
  "linkFn",
  "unlinkFn",
  "mkdirFn",
  "openFn",
]);

export async function convertFiles(arg) {
  const validated = assertPlainOptions(arg, CONVERT_ARG_KEYS, "convertFiles arguments");
  const {
    inputs,
    outputDir,
    options = {},
    onProgress,
    maxFileBytes = MAX_CLI_FILE_BYTES,
    maxArchiveBytes = ARCHIVE_MAX_BYTES,
    renameFn = rename,
    readdirFn = readdir,
    writeFileFn = writeFile,
    linkFn,
    unlinkFn,
    mkdirFn,
    openFn,
  } = validated;
  if (onProgress !== undefined && typeof onProgress !== "function") {
    throw new Error("onProgress must be a function.");
  }
  const { settings, format, overwrite } = parseCliOptions(options);
  if (typeof outputDir !== "string" || !outputDir.trim()) throw new Error("Output directory path is required.");
  const files = await resolveInputFiles(inputs, maxFileBytes);
  const source = await openSource(files);

  if (format === "archive") {
    assertArchiveBudget(source.shape, source.dtype, settings, maxArchiveBytes);
  }

  const safeStem = (source.stem || "image").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "image";
  const summaryName = `${safeStem}_summary.json`;
  const primaryName = format === "dir" ? `${safeStem}.ome.zarr` : archiveName(safeStem, settings.version);

  const reservation = await claimOutputDir(outputDir, { overwrite, readdirFn, ...(openFn ? { openFn } : {}) });
  let committed = false;
  try {
    await assertTargetsWritable(
      reservation.dir,
      [{ kind: format === "dir" ? "dir" : "file", name: primaryName }, { kind: "file", name: summaryName }],
      overwrite,
    );

    const started = performance.now();
    let written;
    const outputItems = [];

    if (format === "dir") {
      // Stream chunks directly to a staged .partial directory on disk (zero in-memory Map buffering).
      const token = randomBytes(6).toString("hex");
      const stagedDir = join(reservation.dir, `.${primaryName}.${token}.partial`);
      reservation.trackPartial(stagedDir);
      await mkdir(stagedDir, { recursive: false });
      const createdSubdirs = new Set([stagedDir]);
      const diskStore = {
        async set(key, value) {
          const dest = join(stagedDir, ...key.split("/"));
          const parent = dirname(dest);
          if (!createdSubdirs.has(parent)) {
            await mkdir(parent, { recursive: true });
            createdSubdirs.add(parent);
          }
          await writeFileFn(dest, value, { flag: "wx" });
        },
      };
      written = await writeOmeZarr(source, diskStore, settings, { onProgress });
      outputItems.push({ kind: "staged-dir", name: primaryName, stagedPath: stagedDir });
    } else {
      const storeMap = new Map();
      const store = { set: (key, value) => { storeMap.set(key, value); } };
      written = await writeOmeZarr(source, store, settings, { onProgress, maxBytes: maxArchiveBytes });
      const blob = await zipStore(storeMap, settings.version);
      outputItems.push({ kind: "file", name: primaryName, data: new Uint8Array(await blob.arrayBuffer()) });
    }

    const seconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const summary = {
      generator: GENERATOR,
      input: source.files ?? [files[0].name],
      format: source.format,
      output: primaryName,
      outputFormat: format,
      ngffVersion: settings.version,
      method: settings.method,
      chunk: settings.chunk,
      compressionLevel: settings.compressionLevel,
      dtype: source.dtype,
      shape: source.shape,
      scale: source.scale,
      units: source.units,
      levels: written.plan.map((level, index) => ({ level: String(index), shape: level.shape, chunks: level.chunks })),
      ranges: written.ranges,
      chunksWritten: written.chunksWritten,
      bytesWritten: written.bytesWritten,
      notes: source.notes,
      seconds,
    };

    outputItems.push({ kind: "file", name: summaryName, data: Buffer.from(`${JSON.stringify(summary, null, 2)}\n`, "utf8") });

    const writtenPaths = await commitOutputs(reservation.dir, outputItems, {
      overwrite,
      renameFn,
      writeFileFn,
      ...(linkFn ? { linkFn } : {}),
      ...(unlinkFn ? { unlinkFn } : {}),
      ...(mkdirFn ? { mkdirFn } : {}),
      claim: reservation,
    });
    committed = true;
    return {
      outputDir: reservation.dir,
      outputs: writtenPaths,
      primaryOutput: writtenPaths[0],
      summary,
      seconds,
    };
  } finally {
    await reservation.release({ removeCreated: !committed });
  }
}

/**
 * Offline self-check: verifies the writer and zip store work on a tiny synthetic plane.
 */
const CHECK_OPTION_KEYS = new Set(["cacheDir", "cache-dir"]);

export async function checkInstallation(opts) {
  const validated = assertPlainOptions(opts, CHECK_OPTION_KEYS, "checkInstallation options");
  const cacheDirRaw = readAliasedOption(validated, "cache-dir", "cacheDir");
  const cacheDir = cacheDirRaw !== undefined ? assertNonEmptyString(cacheDirRaw, "cache-dir") : undefined;
  const resolvedCache = cacheDir ? resolve(cacheDir) : undefined;
  const storeMap = new Map();
  const source = {
    name: "self-check",
    stem: "self-check",
    format: "synthetic",
    dtype: "uint8",
    shape: { t: 1, c: 1, z: 1, y: 16, x: 16 },
    scale: { t: null, z: 1, y: 1, x: 1 },
    units: { t: null, z: "micrometer", y: "micrometer", x: "micrometer" },
    channels: [{ label: "ch0", color: "ffffff" }],
    notes: [],
    readPlane: async () => new Uint8Array(16 * 16).fill(42),
  };
  const written = await writeOmeZarr(source, { set: (k, v) => { storeMap.set(k, v); } }, { version: "0.5", method: "mean", chunk: 16, compressionLevel: 1 });
  if (written.chunksWritten < 1 || !storeMap.has("zarr.json")) {
    throw new Error("Self-check failed: synthetic OME-Zarr write produced no chunks.");
  }
  return {
    ok: true,
    package: packageJson.name,
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    versions: [...VERSIONS],
    methods: [...METHODS],
    ...(resolvedCache ? { cacheDir: resolvedCache } : {}),
  };
}
