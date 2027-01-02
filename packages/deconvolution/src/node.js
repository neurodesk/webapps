// Node loader and command-line interface for @neurodesk/deconvolution.
// Runs the exact same WebAssembly Gibson-Lanni PSF and Richardson-Lucy / RL-TV solver
// and calibrated TIFF/NIfTI encoders as the Deconvolution web application.
import { readFileSync } from "node:fs";
import { readdir, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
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
  LOCK_FILENAME as LOCK_NAME,
  commitOutputs,
  createClaimOutputDir,
  readBoundedInputFile,
} from "@neurodesk/node-drivers/output-dir";
import { InputTooLargeError } from "@neurodesk/webapp-components/file-io/input-limits";
import packageJson from "../package.json" with { type: "json" };
import { Deconvolver, gibsonLanniPsf, initSync, paddedDims } from "../wasm/deconvolution_wasm.js";
import {
  DEFAULT_OPTICS,
  checkPsfSpacing,
  deconvolvedNifti,
  outputNames,
  provenance,
  spacingComplete,
  stackTiff,
} from "./format.js";
import {
  MAX_ITERATIONS,
  MAX_PSF_SIDE,
  MAX_TV_WEIGHT,
  METHODS,
  autoPsfSize,
  checkSampling,
  memoryPlan,
  normaliseSum,
  opticsSettings,
  prepareImage,
  prepareMeasuredPsf,
  runSettings,
} from "./index.js";
import { MAX_INPUT_BYTES, readVolume } from "./input.js";

let loaded = null;

export function loadDeconvolution() {
  if (!loaded) {
    initSync({ module: readFileSync(new URL("../wasm/deconvolution_wasm_bg.wasm", import.meta.url)) });
    loaded = Object.freeze({ gibsonLanniPsf, paddedDims, Deconvolver });
  }
  return loaded;
}

export const MAX_CLI_INPUT_BYTES = MAX_INPUT_BYTES;
const CLI_METADATA_BYTES = 2 ** 26;

export { LOCK_NAME, assertNonEmptyString, commitOutputs, rejectDisallowedFlags };

export const OPTIONS = Object.freeze({
  modality: {
    type: "string",
    enum: ["widefield", "confocal"],
    default: DEFAULT_OPTICS.modality,
    description: "Microscope modality for theoretical Gibson-Lanni PSF.",
  },
  method: {
    type: "string",
    enum: Object.keys(METHODS),
    default: "rl",
    description: "Deconvolution method: rl (Richardson-Lucy) or rltv (total variation).",
  },
  iterations: {
    type: "integer",
    minimum: 1,
    maximum: MAX_ITERATIONS,
    default: 20,
    description: "Richardson-Lucy iteration count.",
  },
  tvWeight: {
    type: "number",
    flag: "tv-weight",
    minimum: 0.0001,
    maximum: MAX_TV_WEIGHT,
    default: 0.002,
    description: "Total-variation weight lambda (rltv only).",
  },
  na: {
    type: "number",
    minimum: 0.05,
    maximum: 1.7,
    default: DEFAULT_OPTICS.na,
    description: "Objective numerical aperture (below immersion index).",
  },
  immersionIndex: {
    type: "number",
    flag: "immersion-index",
    minimum: 1,
    maximum: 2,
    default: DEFAULT_OPTICS.immersionIndex,
    description: "Immersion medium refractive index.",
  },
  sampleIndex: {
    type: "number",
    flag: "sample-index",
    minimum: 1,
    maximum: 2,
    default: DEFAULT_OPTICS.sampleIndex,
    description: "Sample refractive index (matters when depth > 0).",
  },
  emissionNm: {
    type: "number",
    flag: "emission-nm",
    minimum: 300,
    maximum: 1500,
    default: DEFAULT_OPTICS.emissionNm,
    description: "Emission wavelength in nanometres.",
  },
  excitationNm: {
    type: "number",
    flag: "excitation-nm",
    minimum: 300,
    maximum: 1500,
    default: DEFAULT_OPTICS.excitationNm,
    description: "Excitation wavelength in nanometres (confocal only).",
  },
  depthUm: {
    type: "number",
    flag: "depth-um",
    minimum: 0,
    maximum: 200,
    default: DEFAULT_OPTICS.depthUm,
    description: "Imaged depth below coverslip in micrometres.",
  },
  voxelXy: {
    type: "number",
    flag: "voxel-xy",
    minimum: 0.001,
    maximum: 100,
    description: "Lateral voxel size in micrometres (overrides file metadata).",
  },
  voxelZ: {
    type: "number",
    flag: "voxel-z",
    minimum: 0.001,
    maximum: 100,
    description: "Axial voxel size in micrometres (overrides file metadata).",
  },
  psfXy: {
    type: "integer",
    flag: "psf-xy",
    minimum: 1,
    maximum: MAX_PSF_SIDE,
    description: "Odd lateral PSF size in voxels (overrides automatic sizing).",
  },
  psfZ: {
    type: "integer",
    flag: "psf-z",
    minimum: 1,
    maximum: MAX_PSF_SIDE,
    description: "Odd axial PSF size in voxels (overrides automatic sizing).",
  },
  psf: {
    type: "string",
    description: "Path to a measured PSF stack (TIFF or NIfTI); replaces theoretical PSF.",
  },
  overwrite: {
    type: "boolean",
    default: false,
    description: "Allow writing into a non-empty output directory.",
  },
  offline: {
    type: "boolean",
    default: false,
    description: "Offline mode (deconvolution never uses the network).",
  },
});

const ALLOWED_OPTION_KEYS = new Set([
  "modality",
  "method",
  "iterations",
  "tv-weight",
  "tvWeight",
  "na",
  "immersion-index",
  "immersionIndex",
  "sample-index",
  "sampleIndex",
  "emission-nm",
  "emissionNm",
  "excitation-nm",
  "excitationNm",
  "depth-um",
  "depthUm",
  "voxel-xy",
  "voxelXy",
  "voxel-z",
  "voxelZ",
  "psf-xy",
  "psfXy",
  "psf-z",
  "psfZ",
  "psf",
  "overwrite",
  "offline",
]);

export const optionName = (key) => resolveOptionName(key, OPTIONS);
export const claimOutputDir = createClaimOutputDir("deconvolution");

export function parseCliOptions(values) {
  const opts = assertPlainOptions(values, ALLOWED_OPTION_KEYS, "Options");

  const method = assertNonEmptyString(opts.method, "method") ?? "rl";
  if (!Object.hasOwn(METHODS, method)) {
    throw new Error(`--method must be one of: ${Object.keys(METHODS).join(", ")}.`);
  }
  const modality = assertNonEmptyString(opts.modality, "modality") ?? DEFAULT_OPTICS.modality;
  if (modality !== "widefield" && modality !== "confocal") {
    throw new Error("--modality must be one of: widefield, confocal.");
  }

  const iterations = parseNumericFlag(opts.iterations, "iterations", { integer: true, min: 1, max: MAX_ITERATIONS }) ?? 20;
  const tvWeightRaw = parseNumericFlag(readAliasedOption(opts, "tv-weight", "tvWeight"), "tv-weight", { min: 0.0001, max: MAX_TV_WEIGHT });
  const settings = runSettings({ method, iterations, tvWeight: tvWeightRaw ?? 0.002 });

  const psfPath = assertNonEmptyString(opts.psf, "psf");
  const na = parseNumericFlag(opts.na, "na", { min: 0.05, max: 1.7 }) ?? DEFAULT_OPTICS.na;
  const immersionIndex = parseNumericFlag(readAliasedOption(opts, "immersion-index", "immersionIndex"), "immersion-index", { min: 1, max: 2 }) ?? DEFAULT_OPTICS.immersionIndex;
  const sampleIndex = parseNumericFlag(readAliasedOption(opts, "sample-index", "sampleIndex"), "sample-index", { min: 1, max: 2 }) ?? DEFAULT_OPTICS.sampleIndex;
  const emissionNm = parseNumericFlag(readAliasedOption(opts, "emission-nm", "emissionNm"), "emission-nm", { min: 300, max: 1500 }) ?? DEFAULT_OPTICS.emissionNm;
  const excitationNm = parseNumericFlag(readAliasedOption(opts, "excitation-nm", "excitationNm"), "excitation-nm", { min: 300, max: 1500 }) ?? DEFAULT_OPTICS.excitationNm;
  const depthUm = parseNumericFlag(readAliasedOption(opts, "depth-um", "depthUm"), "depth-um", { min: 0, max: 200 }) ?? DEFAULT_OPTICS.depthUm;

  const optics = psfPath
    ? null
    : opticsSettings({ modality, na, immersionIndex, sampleIndex, emissionNm, excitationNm, depthUm });

  const voxelXy = parseNumericFlag(readAliasedOption(opts, "voxel-xy", "voxelXy"), "voxel-xy", { min: 0.001, max: 100 });
  const voxelZ = parseNumericFlag(readAliasedOption(opts, "voxel-z", "voxelZ"), "voxel-z", { min: 0.001, max: 100 });
  const psfXy = parseNumericFlag(readAliasedOption(opts, "psf-xy", "psfXy"), "psf-xy", { integer: true, min: 1, max: MAX_PSF_SIDE });
  const psfZ = parseNumericFlag(readAliasedOption(opts, "psf-z", "psfZ"), "psf-z", { integer: true, min: 1, max: MAX_PSF_SIDE });
  if (psfXy !== undefined && psfXy % 2 === 0) throw new Error(`--psf-xy must be an odd integer from 1 to ${MAX_PSF_SIDE}.`);
  if (psfZ !== undefined && psfZ % 2 === 0) throw new Error(`--psf-z must be an odd integer from 1 to ${MAX_PSF_SIDE}.`);

  const overwrite = parseBooleanFlag(opts.overwrite, "overwrite");
  const offline = resolveOfflineOption(opts);

  return {
    settings,
    optics,
    psfPath: psfPath ?? null,
    voxelXy,
    voxelZ,
    psfXy,
    psfZ,
    overwrite,
    offline,
  };
}

/** Bounded native gunzip with CRC32/ISIZE validation and strict maxOutputLength enforcement. */
export function gunzipBounded(bytes, maxOutputLength = MAX_CLI_INPUT_BYTES + CLI_METADATA_BYTES, subject = "Compressed file") {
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

function readInputFile(filePath, maxFileBytes) {
  return readBoundedInputFile(filePath, {
    maxBytes: maxFileBytes,
    asFile: true,
    tooLargeError: (size, limit, name) => new InputTooLargeError(size, limit, { subject: name }),
  });
}

/**
 * Deconvolves one TIFF/OME-TIFF/NIfTI stack on disk and writes calibrated TIFF, gzipped NIfTI,
 * PSF TIFF, and provenance JSON atomically into `outputDir`.
 */
const DECONVOLVE_ARG_KEYS = new Set([
  "input",
  "outputDir",
  "options",
  "onProgress",
  "maxBytes",
  "maxFileBytes",
  "renameFn",
  "readdirFn",
  "openFn",
  "linkFn",
  "unlinkFn",
]);

export async function deconvolveFile(arg) {
  const validated = assertPlainOptions(arg, DECONVOLVE_ARG_KEYS, "deconvolveFile arguments");
  const {
    input,
    outputDir,
    options = {},
    onProgress,
    maxBytes = MAX_CLI_INPUT_BYTES,
    maxFileBytes = maxBytes + CLI_METADATA_BYTES,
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

  const inputFile = await readInputFile(input, maxFileBytes);
  const volume = await readVolume(inputFile, { maxBytes, maxFileBytes, gunzip: gunzipBounded });
  const spacingUm = {
    x: parsed.voxelXy ?? volume.spacingUm.x,
    y: parsed.voxelXy ?? volume.spacingUm.y,
    z: parsed.voxelZ ?? volume.spacingUm.z,
  };
  if (!spacingComplete(spacingUm)) {
    throw new Error("Voxel size is incomplete; pass --voxel-xy and --voxel-z in micrometres.");
  }

  let measuredVolume = null;
  if (parsed.psfPath) {
    const psfFile = await readInputFile(parsed.psfPath, maxFileBytes);
    measuredVolume = await readVolume(psfFile, { maxBytes, maxFileBytes, gunzip: gunzipBounded });
  }

  const reservation = await claimOutputDir(outputDir, { overwrite: parsed.overwrite, readdirFn, ...(openFn ? { openFn } : {}) });
  let committed = false;
  try {
    const wasm = loadDeconvolution();
    const started = performance.now();
    onProgress?.(0.02, "Computing PSF…");

    let psf;
    if (measuredVolume) {
      checkPsfSpacing(measuredVolume.spacingUm, spacingUm, measuredVolume.name);
      const prepared = prepareMeasuredPsf(measuredVolume.data, measuredVolume.dims);
      const peak = prepared.data.reduce((max, v) => Math.max(max, v), 0);
      psf = {
        data: prepared.data.map((v) => v / peak),
        dims: prepared.dims,
        source: "measured",
        file: measuredVolume.name,
        background: prepared.background,
      };
    } else {
      checkSampling({ ...parsed.optics, spacingUm, dims: volume.dims });
      const auto = autoPsfSize({ ...parsed.optics, spacingUm, dims: volume.dims });
      const size = {
        xy: parsed.psfXy ?? auto.xy,
        z: volume.dims[0] === 1 ? 1 : (parsed.psfZ ?? auto.z),
      };
      const rawPsf = wasm.gibsonLanniPsf(
        parsed.optics.na,
        parsed.optics.ni,
        parsed.optics.ns,
        parsed.optics.emissionUm,
        parsed.optics.excitationUm,
        spacingUm.x,
        spacingUm.z,
        size.xy,
        size.z,
        parsed.optics.depthUm,
      );
      psf = { data: rawPsf, dims: [size.z, size.xy, size.xy], source: "theoretical" };
    }

    const plan = memoryPlan(volume.dims, psf.dims, { tv: parsed.settings.tvWeight > 0 });
    if (!plan.fits) {
      throw new Error(`This stack and PSF need about ${Math.round(plan.bytes / 2 ** 20)} MB; crop the stack or shrink the PSF.`);
    }

    const { data: image } = prepareImage(volume.data);
    const solver = new wasm.Deconvolver(
      image,
      Uint32Array.from(volume.dims),
      normaliseSum(psf.data),
      Uint32Array.from(psf.dims),
      parsed.settings.tvWeight,
    );
    let estimate;
    try {
      for (let i = 1; i <= parsed.settings.iterations; i += 1) {
        solver.iterate(1);
        onProgress?.(0.05 + (0.9 * i) / parsed.settings.iterations, `${METHODS[parsed.settings.method].label}: iteration ${i} of ${parsed.settings.iterations}`);
      }
      estimate = Float32Array.from(solver.estimate());
      for (let i = 0; i < estimate.length; i += 1) {
        if (!Number.isFinite(estimate[i])) {
          throw new Error(`Deconvolved output contains a non-finite float32 value at voxel ${i}.`);
        }
      }
    } finally {
      solver.free();
    }

    const seconds = Number(((performance.now() - started) / 1000).toFixed(2));
    const names = outputNames(volume.name);
    const provenanceName = names.tiff.replace(/_deconvolved\.tif$/, "_provenance.json");
    const tiffBytes = new Uint8Array(stackTiff(estimate, volume.dims, spacingUm));
    const spacingOverridden = parsed.voxelXy !== undefined || parsed.voxelZ !== undefined;
    const niftiRaw = deconvolvedNifti(estimate, volume, spacingUm, { spacingOverridden });
    const niftiGz = gzipSync(new Uint8Array(niftiRaw));
    const psfTiffBytes = new Uint8Array(stackTiff(Float32Array.from(psf.data), psf.dims, spacingUm));
    const record = provenance({
      input: volume.name,
      dims: volume.dims,
      spacingUm,
      optics: parsed.optics,
      psf,
      settings: parsed.settings,
      seconds,
    });

    const written = await commitOutputs(
      reservation.dir,
      [
        { name: names.tiff, data: tiffBytes },
        { name: names.nifti, data: niftiGz },
        { name: names.psfTiff, data: psfTiffBytes },
        { name: provenanceName, data: Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8") },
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
      provenance: record,
      dims: volume.dims,
      psfDims: psf.dims,
      seconds,
    };
  } finally {
    await reservation.release({ removeCreated: !committed });
  }
}

/** Offline self-check: verifies WASM module loading, Gibson-Lanni PSF and RL solver on a tiny 3D phantom. */
const CHECK_OPTION_KEYS = new Set(["cacheDir", "cache-dir"]);

export async function checkInstallation(opts) {
  const validated = assertPlainOptions(opts, CHECK_OPTION_KEYS, "checkInstallation options");
  const cacheDirRaw = readAliasedOption(validated, "cache-dir", "cacheDir");
  const cacheDir = cacheDirRaw !== undefined ? assertNonEmptyString(cacheDirRaw, "cache-dir") : undefined;
  const resolvedCache = cacheDir ? resolve(cacheDir) : undefined;
  const wasm = loadDeconvolution();
  const psf = wasm.gibsonLanniPsf(1.4, 1.518, 1.47, 0.52, 0.0, 0.1, 0.2, 5, 5, 0.0);
  if (psf.length !== 125 || !(psf[62] > 0)) {
    throw new Error("Self-check failed: Gibson-Lanni PSF did not peak at center.");
  }
  const image = new Float64Array(8 * 8 * 8);
  image[(4 * 8 + 4) * 8 + 4] = 100;
  const solver = new wasm.Deconvolver(image, Uint32Array.from([8, 8, 8]), normaliseSum(psf), Uint32Array.from([5, 5, 5]), 0);
  let out;
  try {
    solver.iterate(1);
    out = Float32Array.from(solver.estimate());
  } finally {
    solver.free();
  }
  if (out.length !== 512 || !Number.isFinite(out[0])) {
    throw new Error("Self-check failed: Richardson-Lucy solver returned invalid output.");
  }
  return {
    ok: true,
    package: packageJson.name,
    version: packageJson.version,
    executable: process.execPath,
    node: process.version,
    methods: Object.keys(METHODS),
    ...(resolvedCache ? { cacheDir: resolvedCache } : {}),
  };
}
