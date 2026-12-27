// The lcmodel command line: the web app's fit operation in Node. Files are
// read and sorted as the app sorts dropped files, the committed WebAssembly
// module runs FID-A and LCModel, the pipeline (pipeline.js) makes every choice
// the app makes, and the app's downloads are written under the app's names.
// Library basis sets come from a model directory and are checked against
// model.manifest.json on every load.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { fetchBytesWithRetry } from "@neurodesk/webapp-components/fetch";
import packageJson from "../package.json" with { type: "json" };
import manifest from "../model.manifest.json" with { type: "json" };
import PARAMETERS from "./parameters.json" with { type: "json" };
import { STATUS, fileStem, groupCsvLong, groupCsvWide } from "./group.js";
import { parseEventsText } from "./fmrs.js";
import { expandArchives } from "./archives.js";
import { inferInfixWaterOptions, noReadableSpectroscopyError, parseControl, planWaterPairing, sortInputs, textHead } from "./inputs.js";
import { lcmodelError } from "./lcmodel-io.js";
import { basisLibrary } from "./library.js";
import {
  CUSTOM,
  acquisitionMessage,
  applyEditing,
  chooseBasis,
  computeFitErrorBudget,
  datasetLabel,
  failedEntry,
  fidaInput,
  fitFmrsDataset,
  fitPlanned,
  fitSummary,
  fmrsResultTexts,
  groupMeasurements,
  groupRecords,
  headerFor,
  loadMessages,
  parseCustomBasis,
  planGroup,
  rawAcquisition,
  rawInput,
  reportVersions,
  resultTexts,
  settingsFrom,
} from "./pipeline.js";
import { fitMrsiGrid } from "./mrsi.js";
import { mrsiResultTexts } from "./mrsi-outputs.js";
import { measurePlacementSensitivity } from "./voxel.js";
import { recommendBasis } from "./basis-select.js";
import { correctionFor, tissueTexts } from "./tissue.js";
import { readT1, segmentT1, correctFromT1, tissueMapFiles } from "./t1-node.js";
import { loadLcmodel } from "./wasm.js";

export { PARAMETERS };

const APP = `lcmodel command line ${packageJson.version}`;
const LIBRARY = basisLibrary(manifest);
const FRACTIONS = ["fractionGM", "fractionWM", "fractionCSF"];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const offlineByDefault = () => process.env.NEURODESK_OFFLINE === "1";

/** The command-line option for an automation parameter: basisSet is --basis-set, frequencyMHz --frequency-mhz. */
export function optionName(key) {
  return key.replace(/[A-Z]+/g, (letters) => `-${letters.toLowerCase()}`);
}

/**
 * Typed automation parameters from parseArgs values, checked against
 * parameters.json (the app's fit operation). Absent options stay absent.
 */
export function parseParameters(values = {}) {
  const parameters = {};
  for (const [key, field] of Object.entries(PARAMETERS)) {
    const flag = `--${optionName(key)}`;
    const value = values[optionName(key)];
    if (value === undefined) continue;
    if (field.type === "boolean") {
      parameters[key] = value;
    } else if (field.enum) {
      if (!field.enum.includes(value)) throw new Error(`${flag} must be one of ${field.enum.join(", ")}, not "${value}".`);
      parameters[key] = value;
    } else {
      const number = typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
      if (!Number.isFinite(number)) throw new Error(`${flag} must be a number, not "${value}".`);
      if (number < field.minimum || number > field.maximum) throw new Error(`${flag} must be from ${field.minimum} to ${field.maximum}, not ${number}.`);
      parameters[key] = number;
    }
  }
  const given = FRACTIONS.filter((key) => parameters[key] !== undefined);
  if (given.length && given.length < 3) throw new Error("Give all three tissue fractions (--fraction-gm, --fraction-wm, --fraction-csf), or none.");
  return parameters;
}

// ---------------------------------------------------------------------------
// Basis sets
// ---------------------------------------------------------------------------

function installedSha256() {
  const entries = manifest.assets.map(({ filename, sha256: digest }) => [filename, digest]).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(Object.fromEntries(entries)));
}

// Named after the installed set, so a re-pinned basis set never meets a stale cached copy.
export function defaultCacheDir() {
  if (process.env.NEURODESK_LCMODEL_MODEL_DIR) return process.env.NEURODESK_LCMODEL_MODEL_DIR;
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cache, "neurodesk", "lcmodel", installedSha256().slice(0, 16));
}

async function writeAtomically(path, bytes) {
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes, { flag: "wx" });
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/** One manifest asset, from the model directory or downloaded into it; checked every time. */
async function loadAsset(asset, { cacheDir, offline, onProgress }) {
  const path = join(cacheDir, ...asset.filename.split("/"));
  const verified = (bytes) => bytes.length === asset.bytes && sha256(bytes) === asset.sha256;
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (bytes) {
    if (!verified(bytes)) throw new Error(`Cached ${asset.filename} failed checksum verification. Delete ${path} and download it again.`);
    return bytes;
  }
  if (offline) {
    throw new Error(`${asset.filename} is missing from the offline model directory ${cacheDir}. Run "lcmodel download-models" while online, or reinstall the complete release.`);
  }
  onProgress(`Downloading ${asset.filename}…`);
  const url = asset.url ?? manifest.base_url + asset.filename;
  try {
    bytes = await fetchBytesWithRetry(url, {}, { retryTransient: true });
  } catch (error) {
    throw new Error(`Failed to download ${asset.filename}: ${error.message}. Try again while online.`, { cause: error });
  }
  if (!verified(bytes)) throw new Error(`${asset.filename} download failed checksum verification.`);
  await mkdir(join(path, ".."), { recursive: true });
  await writeAtomically(path, bytes);
  return bytes;
}

/** Every library basis set, downloaded once and verified. */
export async function downloadModels({ cacheDir = defaultCacheDir(), offline = offlineByDefault(), onProgress = () => {} } = {}) {
  for (const asset of manifest.assets) await loadAsset(asset, { cacheDir, offline, onProgress });
  return { directory: resolve(cacheDir), count: manifest.assets.length, installedSha256: installedSha256() };
}

async function libraryBasisText(library, options) {
  const asset = manifest.assets.find((a) => a.filename === library.file);
  return gunzipSync(await loadAsset(asset, options)).toString("utf8");
}

// ---------------------------------------------------------------------------
// FID-A and LCModel
// ---------------------------------------------------------------------------

const wasmBytes = () => readFile(new URL("./lcmodel.wasm", import.meta.url));

/** The pipeline's engine: the WebAssembly module with `files` loaded into it. */
async function createEngine(files, { basisOptions, onProgress, loadOptions } = {}) {
  const lcm = await loadLcmodel(await wasmBytes(), { onProgress });
  for (const file of files) lcm.addFile(file.name, file.bytes);
  const loaded = files.length ? lcm.load(loadOptions ?? {}) : null;
  return {
    loaded,
    async process(k, options) {
      const result = lcm.process(k, options);
      if (result.error) throw new Error(result.error);
      return result;
    },
    async processFmrs(k, options) {
      const result = lcm.processFmrs(k, options);
      if (result.error) throw new Error(result.error);
      return result;
    },
    async fit({ control, files: inputs, basis, fdate }) {
      const text = basis.library ? await libraryBasisText(basis.library, basisOptions) : basis.text;
      onProgress("Fitting with LCModel", 0.35);
      const result = lcm.run({ control, files: { ...inputs, [basis.name]: text }, fdate });
      if (result.error) throw new Error(lcmodelError(result.error, result.outputs));
      return result;
    },
    async fitTimeDomain({ basis, request }) {
      const text = basis.library ? await libraryBasisText(basis.library, basisOptions) : basis.text;
      onProgress("Fitting in time domain (QUEST)", 0.35);
      const result = lcm.fitTimeDomain({ ...request, basis: text });
      if (result.error) throw new Error(result.error);
      return result;
    },
    async jackknifeTransients(k, options, groups = 8) {
      const result = lcm.jackknifeTransients(k, options, groups);
      if (result.error) throw new Error(result.error);
      return result;
    },
    async prepareMrsi(gridIndex, options) {
      const result = lcm.prepareMrsi(gridIndex, options);
      if (result.error) throw new Error(result.error);
      return result;
    },
    async packMrsiVoxel(gridIndex, x, y, z) {
      const result = lcm.packMrsiVoxel(gridIndex, x, y, z);
      if (result.error) throw new Error(result.error);
      return result;
    },
    async initQuestBasis({ basis, request }) {
      const text = basis.library ? await libraryBasisText(basis.library, basisOptions) : basis.text;
      const result = lcm.initQuestBasis({ ...request, basis: text });
      if (result.error) throw new Error(result.error);
      return result;
    },
    async fitTimeDomainPrepared(request) {
      const result = lcm.fitTimeDomainPrepared(request);
      if (result.error) throw new Error(result.error);
      return result;
    },
  };
}

export async function checkInstallation() {
  const engine = await createEngine([], { basisOptions: null, onProgress: () => {} });
  if (engine.loaded !== null) throw new Error("WebAssembly module check failed.");
  const models = process.env.NEURODESK_LCMODEL_MODEL_DIR ? await downloadModels({ offline: true }) : null;
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    executable: process.execPath,
    lcmodelWasmSha256: sha256(await wasmBytes()),
    ...(models ? { models } : {}),
  };
}

// ---------------------------------------------------------------------------
// Inputs and outputs
// ---------------------------------------------------------------------------

function commonAncestor(dirs) {
  const parts = dirs.map((d) => resolve(d).split(sep));
  const minLen = Math.min(...parts.map((p) => p.length));
  let i = 0;
  while (i < minLen && parts.every((p) => p[i] === parts[0][i])) i += 1;
  return i === 0 ? sep : parts[0].slice(0, i).join(sep) || sep;
}

/**
 * Files as the app receives them: a loose file by its name (matching the file
 * picker and content-addressed file paths), a single folder's files relative to
 * that folder's parent (matching the folder picker's webkitRelativePath), or —
 * whenever multiple folders or mixed file/folder arguments are passed — every
 * file relative to one shared common ancestor directory so files from different
 * folders never collide or pair across folders.
 */
export async function readInputs(paths) {
  const dirEntries = [];
  const loose = [];
  const dirRoots = [];
  for (const path of paths) {
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new Error(`Input ${path} does not exist.`);
    }
    if (info.isDirectory()) {
      const root = resolve(path);
      dirRoots.push(root);
      const entries = await readdir(root, { recursive: true, withFileTypes: true });
      const inside = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort();
      for (const file of inside) dirEntries.push({ root, path: file });
    } else {
      loose.push(resolve(path));
    }
  }
  const files = [];
  const allFilePaths = [...dirEntries.map((e) => e.path), ...loose];
  if (dirRoots.length === 1 && loose.length === 0) {
    const root = dirRoots[0];
    for (const entry of dirEntries) {
      files.push({ name: [basename(root), ...relative(root, entry.path).split(sep)].join("/"), path: entry.path });
    }
  } else if (dirRoots.length === 0) {
    for (const file of loose) files.push({ name: basename(file), path: file });
  } else if (allFilePaths.length) {
    const ancestor = commonAncestor(allFilePaths.map((p) => dirname(p)));
    for (const file of allFilePaths) {
      files.push({ name: relative(ancestor, file).split(sep).join("/"), path: file });
    }
  }
  const names = new Set();
  for (const file of files) {
    if (names.has(file.name)) throw new Error(`Two inputs are named ${file.name}; give the folders that hold them instead.`);
    names.add(file.name);
  }
  const loaded = await Promise.all(files.map(async ({ name, path }) => {
    const bytes = new Uint8Array(await readFile(path));
    return { name, bytes, head: textHead(bytes) };
  }));
  const expanded = expandArchives(loaded);
  const expandedNames = new Set();
  for (const item of expanded) {
    if (expandedNames.has(item.name)) {
      throw new Error(`Two inputs expand to the same path ${item.name}; rename one of the archives or folders.`);
    }
    expandedNames.add(item.name);
  }
  return expanded;
}

/** A user's own .BASIS file, gzipped or not. */
async function readBasisFile(path) {
  let bytes = await readFile(path);
  if (/\.gz$/i.test(path)) bytes = gunzipSync(bytes);
  return parseCustomBasis(basename(path), bytes.toString("utf8"));
}

async function assertNewOutput(directory) {
  let entries;
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (entries.length) throw new Error(`Output directory ${directory} is not empty. Choose a new or empty directory.`);
}

/** Write every file, after checking that no two share a name (dataset names can meet once made safe for files). */
async function writeTexts(directory, texts) {
  const seen = new Set();
  for (const { name } of texts) {
    if (seen.has(name)) throw new Error(`Two datasets would both be saved as ${name}; rename one of their folders.`);
    seen.add(name);
  }
  const written = [];
  for (const item of texts) {
    await writeFile(join(directory, item.name), item.body ?? item.make(), { flag: "wx" });
    written.push(item.name);
  }
  return written;
}

// ---------------------------------------------------------------------------
// The fit operation
// ---------------------------------------------------------------------------

const decode = (file) => new TextDecoder().decode(file.bytes);

/**
 * Preprocess and fit spectroscopy data as the web app's fit operation does, or
 * every dataset among them as its fit-group operation does, and write the
 * app's downloads into `output`, which must be new or empty.
 * @param {{inputs: string[], output: string, basis?: string, t1?: string, parameters?: object,
 *   cacheDir?: string, offline?: boolean, onProgress?: (fraction: number|undefined, message: string) => void,
 *   log?: (message: string, level?: string) => void}} options
 *   `parameters` are the fit operation's (parseParameters).
 */
export async function fit({
  inputs,
  output,
  basis,
  t1,
  events: eventsPath,
  fmrs,
  mrsi: mrsiOptions,
  parameters: p = {},
  cacheDir = defaultCacheDir(),
  offline = offlineByDefault(),
  onProgress = () => {},
  log = () => {},
}) {
  if (t1 && FRACTIONS.some(key => p[key] !== undefined)) throw new Error("Give either a T1 image or tissue fractions, not both.");
  if (!inputs?.length || !output) throw new Error("Spectroscopy files and an output directory are required.");
  if (basis && p.basisSet && p.basisSet !== "auto") throw new Error("Give --basis or --basis-set, not both.");
  if (eventsPath && !fmrs?.mode) throw new Error("--events requires --fmrs-mode (sliding, blocks, or conditions).");
  if (fmrs?.mode) {
    if (!["sliding", "blocks", "conditions"].includes(fmrs.mode)) {
      throw new Error(`Unknown fMRS mode "${fmrs.mode}"; use sliding, blocks, or conditions.`);
    }
    if (t1 || FRACTIONS.some((key) => p[key] !== undefined)) {
      throw new Error("Tissue correction (--t1 or tissue fractions) is not supported with --fmrs-mode.");
    }
  }
  const destination = resolve(output);
  await assertNewOutput(destination);
  const started = performance.now();
  const structural = t1 ? await readT1(await readInputs([t1]), log) : null;
  const files = await readInputs(inputs);
  const sorted = sortInputs(files);
  const custom = basis ? await readBasisFile(basis) : sorted.basis[0] ? parseCustomBasis(sorted.basis[0].name, decode(sorted.basis[0])) : null;
  const control = sorted.control.length ? parseControl(decode(sorted.control[0])) : null;
  const report = (fraction, message) => onProgress(fraction, message);
  const engineOptions = { basisOptions: { cacheDir, offline, onProgress: (message) => report(undefined, message) }, onProgress: (text, fraction) => report(fraction, text) };
  let input;
  let engine;
  // The app fits the first .RAW of a drop; a command line given more must not quietly drop the rest.
  if (sorted.raw.length > 1 || sorted.water.length > 1) throw new Error("Give one LCModel .RAW (and one .H2O) per run; fit several with one run each.");
  if (sorted.raw.length && sorted.other.length) throw new Error(`Give an LCModel .RAW or scanner files, not both: ${sorted.other.map((f) => basename(f.name)).join(", ")}.`);
  if (sorted.raw.length) {
    const water = sorted.water[0];
    input = rawInput({ name: sorted.raw[0].name, text: decode(sorted.raw[0]), waterName: water?.name ?? null, water: water ? decode(water) : null, control });
    engine = await createEngine([], engineOptions);
  } else if (sorted.other.length) {
    report(undefined, "Reading the data with FID-A…");
    const autoWaterPlan = planWaterPairing(sorted.other);
    for (const note of autoWaterPlan.notes) log(note, "warning");
    const autoWaterOptions = autoWaterPlan.options;
    const fileHeaders = new Map(sorted.other.map((f) => [f.name, { byteLength: f.bytes.byteLength, headBytes: f.bytes.subarray(0, 10240) }]));
    engine = await createEngine(sorted.other, { ...engineOptions, loadOptions: autoWaterOptions ?? undefined });
    const { loaded } = engine;
    for (const { text, level } of loadMessages(loaded, fileHeaders)) log(text, level);
    if (loaded.datasets.length && loaded.mrsi?.length) {
      throw new Error("Mixed single-voxel and MRSI files cannot be run together; fit them in separate runs.");
    }
    if (!loaded.datasets.length && loaded.mrsi?.length > 1) {
      throw new Error(`Found ${loaded.mrsi.length} MRSI grids; pass one MRSI grid (plus its optional matched water MRSI grid) per run.`);
    }
    if (!loaded.datasets.length && loaded.mrsi?.length) {
      const bases = { library: LIBRARY, custom };
      const settings = settingsFrom({ ...p, fitMethod: p.fitMethod ?? "quest" });
      const versions = reportVersions(APP);
      await mkdir(destination, { recursive: true });
      const result = await fitMrsiNode(engine, {
        grid: loaded.mrsi[0],
        p,
        settings,
        bases,
        versions,
        destination,
        mrsiOptions: mrsiOptions ?? {},
        onProgress: report,
        log,
      });
      result.provenance = {
        app: APP,
        parameters: p,
        basisFile: custom ? { name: custom.name, sha256: custom.sha256 ?? null } : null,
        seconds: Math.round((performance.now() - started) / 100) / 10,
        ...result.provenance,
      };
      return { output: destination, ...result };
    }
    if (!loaded.datasets.length) {
      throw new Error(noReadableSpectroscopyError(loaded, fileHeaders));
    }
    input = fidaInput(loaded);
  } else if (sorted.water.length) {
    throw new Error("Only a water reference was found; add the water-suppressed spectrum.");
  } else {
    throw new Error("No spectroscopy data found among the files.");
  }
  applyEditing(input, p.edited);
  const acquisition = input.kind === "raw" ? rawAcquisition(input, p) : null;
  if (acquisition && !(acquisition.hzpppm && acquisition.deltat)) {
    const message = acquisitionMessage(input.name, { ...input.header, ...acquisition });
    log(message.text, message.level);
    throw new Error(`${input.name} records no ${acquisition.hzpppm ? "dwell time" : "spectrometer frequency"}; give --frequency-mhz and --dwell-time-ms.`);
  }
  const bases = { library: LIBRARY, custom };
  const settings = settingsFrom(p);
  const versions = reportVersions(APP);
  const onStep = (message) => report(undefined, message);
  const eligible = input.kind === "fida" && input.datasets.some(dataset => dataset.header?.voxel);
  if (structural && !eligible) throw new Error("These spectroscopy data do not record the voxel position.");
  let segmentation = null;
  if (structural) {
    report(undefined, "Segmenting the T1 image (MindMap on CPU)…");
    segmentation = await segmentT1(structural, log);
  }
  await mkdir(destination, { recursive: true });
  const group = input.kind === "fida" && input.datasets.length > 1;
  // A WebAssembly trap may leave the module broken: the next dataset gets a fresh one.
  const autoRecycleOptions = sorted.other.length ? (inferInfixWaterOptions(sorted.other) ?? undefined) : undefined;
  const recycle = () => createEngine(sorted.other, { ...engineOptions, loadOptions: autoRecycleOptions });
  const events = eventsPath ? parseEventsText(await readFile(eventsPath, "utf8")) : (fmrs?.events ?? []);
  const fmrsConfig = fmrs?.mode ? { ...fmrs, events } : null;
  const result = fmrsConfig
    ? await fitFmrsNode(engine, { input, p, settings, bases, versions, destination, fmrs: fmrsConfig, onStep, onProgress: report, log })
    : group
      ? await fitGroup(engine, { input, p, settings, bases, versions, destination, onStep, log, recycle, segmentation })
      : await fitOne(engine, { input, p, settings, bases, acquisition, versions, destination, onStep, log, segmentation });
  result.provenance = {
    app: APP,
    parameters: p,
    basisFile: custom ? { name: custom.name, sha256: custom.sha256 ?? null } : null,
    preprocessing: input.kind === "fida" ? settings.preprocessing : null,
    seconds: Math.round((performance.now() - started) / 100) / 10,
    ...result.provenance,
  };
  return { output: destination, ...result };
}

async function fitOne(engine, { input, p, settings, bases, acquisition, versions, destination, onStep, log, segmentation }) {
  const choice = chooseBasis(input, 0, { basisSet: p.basisSet ?? "auto", bases, acquisition });
  const entry = await fitPlanned(engine, { input, index: 0, basisId: choice, settings, bases, acquisition, onStep, log });
  const f = entry.fit;
  const header = input.kind === "fida" ? input.datasets[0].header : null;
  const fractions = p.fractionGM === undefined ? null : { gm: p.fractionGM, wm: p.fractionWM, csf: p.fractionCSF };
  const correction = correctionFor(f.rows, { fractions, header, waterScaled: f.water, edited: Boolean(f.lcm.edited), metaboliteRelaxation: p.metaboliteRelaxation ?? true });
  if (correction?.reason) throw new Error(correction.reason);
  f.correction = correction ? { ...correction, source: { kind: "entered" } } : null;
  let tissueOutputFiles = [];
  let placement = null;
  if (segmentation) {
    tissueOutputFiles = [
      ...correctFromT1(segmentation, entry, header, fileStem(datasetLabel(input, 0)), p.metaboliteRelaxation ?? true),
      ...tissueMapFiles(segmentation),
    ];
    if (settings.errorBudget !== "off" && header?.voxel) {
      placement = measurePlacementSensitivity(header.voxel.affine, segmentation, segmentation.maps, {
        placementSdMm: settings.placementSdMm ?? 1,
      });
    }
  } else if (f.correction) {
    tissueOutputFiles = Object.values(tissueTexts(f.correction, fileStem(datasetLabel(input, 0)), f.ratioTo, { voxel: header?.voxel ?? null }));
  }
  if (settings.errorBudget && settings.errorBudget !== "off") {
    f.errorBudget = await computeFitErrorBudget(engine, {
      entry,
      input,
      settings,
      bases,
      placement,
      onStep,
      log,
    });
  }
  const texts = [...Object.values(resultTexts(entry, input, versions)), ...tissueOutputFiles];
  const written = await writeTexts(destination, texts);
  const summary = fitSummary(entry, choice === CUSTOM ? bases.custom.name : choice);
  return { files: written, ...summary };
}

async function fitMrsiNode(engine, { grid, p, settings, bases, versions, destination, mrsiOptions, onProgress, log }) {
  const header = {
    hzpppm: grid.header?.hzpppm,
    teMs: grid.header?.teMs,
    tmMs: grid.header?.tmMs ?? null,
    sequence: grid.header?.family || grid.header?.sequence,
  };
  const choice = bases.custom
    ? CUSTOM
    : (p.basisSet && p.basisSet !== "auto")
      ? p.basisSet
      : recommendBasis(header, bases.library)?.basis.id;
  if (!choice) throw new Error("No library basis set suits this MRSI grid; supply a .BASIS file.");
  const range = [settings.range?.[0] ?? 4.0, settings.range?.[1] ?? 0.2];
  const mrsiResult = await fitMrsiGrid(engine, {
    grid,
    gridIndex: 0,
    choice,
    range,
    settings,
    bases,
    mrsiOptions,
    onProgress,
    log,
  });
  const texts = Object.values(mrsiResultTexts(mrsiResult, versions));
  const written = await writeTexts(destination, texts);
  return {
    files: written,
    measurements: {
      dims: mrsiResult.dims,
      unit: mrsiResult.unit,
      ratioTo: mrsiResult.ratioTo,
      fittedVoxels: mrsiResult.fittedCount,
      failedVoxels: mrsiResult.failedCount,
      maskedVoxels: mrsiResult.maskedCount,
      metabolites: Object.fromEntries(mrsiResult.metaboliteSummaries.map((m) => [m.name, {
        reliableVoxels: m.reliableVoxels,
        medianConcentration: m.medianConcentration,
        iqrConcentration: m.iqrConcentration,
        medianRatio: m.medianRatio,
        iqrRatio: m.iqrRatio,
        medianSdPercent: m.medianSdPercent,
      }])),
    },
    provenance: {
      fitMethod: mrsiResult.method,
      basisSet: choice === CUSTOM ? bases.custom.name : choice,
      hammingApplied: mrsiResult.hammingApplied,
    },
  };
}

async function fitGroup(engine, { input, p, settings, bases, versions, destination, onStep, log, recycle, segmentation }) {
  if (p.fractionGM !== undefined) throw new Error("Tissue fractions describe one voxel; give them with one dataset, not a group of datasets.");
  const explicit = Boolean(p.basisSet && p.basisSet !== "auto");
  const first = headerFor(input, 0, null);
  const choice = bases.custom ? CUSTOM : explicit ? p.basisSet : recommendBasis(first, bases.library)?.basis.id ?? null;
  const plan = planGroup(input, { choice, explicit, bases, acquisition: null });
  const n = input.datasets.length;
  log(`Fitting ${n} datasets. ${plan.description}`);
  const fits = new Map();
  const tissueFiles = [];
  for (let k = 0; k < n; k += 1) {
    const label = input.datasets[k].label;
    const step = (message) => onStep(`Dataset ${k + 1} of ${n} (${label}): ${message}`);
    try {
      const entry = await fitPlanned(engine, { input, index: k, basisId: plan.bases[k], settings, bases, acquisition: null, onStep: step, log });
      const header = input.datasets[k].header;
      if (segmentation && entry.fit.water && header?.voxel) {
        try {
          tissueFiles.push(...correctFromT1(segmentation, entry, header, fileStem(datasetLabel(input, k)), p.metaboliteRelaxation ?? true));
        } catch (error) {
          log(`${label}: tissue correction skipped: ${error.message}`, "warning");
        }
      }
      fits.set(k, entry);
      log(`${label}: fitted with ${entry.basis.label}`);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) engine = await recycle();
      fits.set(k, failedEntry(k, error, plan.bases[k]));
      log(`${label}: ${error.message}`, "error");
    }
  }
  const entries = [...fits.values()];
  const fitted = entries.filter((e) => e.status === STATUS.fitted);
  if (!fitted.length) throw new Error(`No dataset could be fitted: ${entries[0]?.error ?? "unknown error"}`);
  const { records } = groupRecords(input, fits);
  const texts = [
    { name: "lcmodel_group.csv", body: groupCsvLong(records) },
    { name: "lcmodel_group_wide.csv", body: groupCsvWide(records) },
  ];
  texts.push(...tissueFiles);
  if (tissueFiles.length) texts.push(...tissueMapFiles(segmentation));
  for (const entry of fitted) texts.push(...Object.values(resultTexts(entry, input, versions)));
  const written = await writeTexts(destination, texts);
  return {
    files: written,
    measurements: { datasets: groupMeasurements(records) },
    provenance: {
      basisSelection: plan.mode,
      basisNote: plan.description,
      lineBroadening: settings.lineBroadening,
      macromoleculeModel: settings.mmModel,
      fitted: fitted.length,
      failed: entries.length - fitted.length,
    },
  };
}

async function fitFmrsNode(engine, { input, p, settings, bases, versions, destination, fmrs, onStep, onProgress, log }) {
  if (input.kind !== "fida") {
    throw new Error("Functional MRS requires multi-transient raw spectroscopy data (not an averaged .RAW file).");
  }
  if (input.datasets.length !== 1) {
    throw new Error(`Functional MRS fits one multi-transient dataset at a time, not ${input.datasets.length} datasets.`);
  }
  const choice = chooseBasis(input, 0, { basisSet: p.basisSet ?? "auto", bases, acquisition: null });
  const range = settings.range ?? null;
  const fmrsResult = await fitFmrsDataset(engine, {
    input,
    index: 0,
    choice,
    range,
    settings,
    bases,
    fmrs,
    onStep,
    onBinProgress: (fraction, message) => onProgress(fraction, message),
    log,
  });
  if (!fmrsResult.windows.some((w) => w.status === STATUS.fitted)) {
    const firstErr = fmrsResult.windows.find((w) => w.error)?.error ?? "all bins failed";
    throw new Error(`No fMRS windows could be fitted: ${firstErr}`);
  }
  const texts = Object.values(fmrsResultTexts(fmrsResult, versions));
  const written = await writeTexts(destination, texts);
  return {
    files: written,
    measurements: {
      mode: fmrsResult.mode,
      windows: fmrsResult.windows.map((w) => ({
        id: w.id,
        label: w.label,
        condition: w.condition,
        midTimeS: w.midTimeS,
        averagesKept: w.averagesKept,
        status: w.status,
        qcStatus: w.qc?.status ?? null,
        fwhmPpm: w.fwhmPpm ?? null,
        lwHz: w.lwHz ?? null,
        broadeningAppliedHz: w.broadeningAppliedHz ?? 0,
        linewidthMatchStatus: w.linewidthMatchStatus ?? "off",
        snr: w.lcmSnr ?? null,
        metabolites: Object.fromEntries((w.metabolites ?? []).map((m) => [m.name, { concentration: m.concentration, sdPercent: m.sdPercent, ratio: m.ratio }])),
      })),
      conditionSummary: fmrsResult.conditionSummary,
      windowedStats: fmrsResult.windowedStats,
      dynamicGlm: fmrsResult.dynamicGlm
        ? {
            aligned: fmrsResult.dynamicGlm.aligned,
            alignmentRms: fmrsResult.dynamicGlm.alignmentRms ?? null,
            error: fmrsResult.dynamicGlm.error ?? null,
            seMethod: fmrsResult.dynamicGlm.seMethod ?? null,
            transientsUsed: fmrsResult.dynamicGlm.transientsUsed,
            degreesOfFreedom: fmrsResult.dynamicGlm.degreesOfFreedom,
            baseline: fmrsResult.dynamicGlm.baseline,
            metabolites: fmrsResult.dynamicGlm.metabolites,
            boldLinewidth: fmrsResult.dynamicGlm.boldLinewidth?.contrasts ?? null,
            freqShift: fmrsResult.dynamicGlm.freqShift?.contrasts ?? null,
          }
        : null,
    },
    provenance: {
      basisSet: choice === CUSTOM ? bases.custom.name : choice,
      timingModel: fmrsResult.timingModel ?? "fixed-tr",
      trS: fmrsResult.trS ?? null,
      mode: fmrsResult.mode,
      matchLinewidth: fmrsResult.matchLinewidth,
      targetLinewidthHz: fmrsResult.targetLinewidthHz,
      lineBroadening: settings.lineBroadening,
      simulateMacromolecules: settings.simulateMacromolecules,
      baselineStiffness: settings.baselineStiffness,
    },
  };
}
