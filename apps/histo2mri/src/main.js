// Histology to MRI: sets up one histology section for histo2mri (curved-surface
// registration). The page loads the MRI and the section, shows the MRI slice and the mounted
// section the way histo2mri.io will load them (src/section-geometry.js), and either registers a
// cleaned section here (Run in browser: @neurodesk/histo2mri, histo2mri v0.2.0 in
// WebAssembly, in src/registration-worker.js) or exports the `histo2mri register` command
// (src/spec.js) for the container, or sends it to a neurodesk-compute server the user connects
// to (Run on compute server, src/remote-run.js). Nothing is uploaded unless the user runs it there.
// With "Preprocess raw MRI" (histo2mri --preprocess-mri) the loaded MRI is the raw T1w: a
// compute server prepares it (N4, SynthSeg 2.0 brain mask, crop), or this browser does
// (src/mri-preprocess-worker.js: N4 in WebAssembly, SynthSeg 2.0 on WebGPU, loaded only then), and
// the prepared MRI and mask, kept per raw MRI, are what later runs reuse; the result is viewed on
// the prepared MRI alone (the mask is never drawn).
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./mri-on-histo.css";
import NiiVue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  ProgressManager,
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createFileField,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  renderInfoIcon,
} from "@neurodesk/webapp-components/ui";
import { decodeNiftiBuffer, downloadFile, readNiftiHeader, sameVoxelGrid } from "@neurodesk/webapp-components/file-io";
import { parseNiftiVolume } from "@neurodesk/webapp-components/file-io/nifti";
import { assertNiftiDecodedSize } from "@neurodesk/webapp-components/file-io/input-limits";
import { openTiffPages } from "@neurodesk/webapp-components/file-io/tiff";
import { probeRasterImage } from "@neurodesk/webapp-components/file-io/raster-image";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { createComputeConnection, isServedByComputeServer } from "@neurodesk/webapp-components/elements/compute-connection";
import { ComputeError, isTransientError } from "@neurodesk/webapp-components/compute";
import { stageBidsCommand } from "./bids-command.js";
import { createBidsInput } from "./bids-input.js";
import { APP } from "./config.js";
import { edgeLabels, extractSlice, isMirrored, mriViewGeometry, normalizeDegrees, rotatedExtent, sliceFromVoxel, voxelIndex } from "./section-geometry.js";
import { previewFromSums } from "./histology.js";
import {
  DEFAULT_BACKGROUND_THRESHOLD,
  DEFAULT_RANSAC_SAMPLE_SIZE,
  buildRun,
  buildBidsRun,
  parseBackgroundThreshold,
  parsePixelSize,
  pixelSizeText,
  validate,
} from "./spec.js";
import { CHECKER_TILE, greyColours, isColourImage, matchMri, preparedMriSource, mriGrey, renderSheet, sheetCentre, sheetSliceSpan, stainColours, voxelToWorld, worldToVoxel } from "./result.js";
import { histoOnSheetTiff, mriOnSheetTiff, sheetExportNames, sheetExportStem, sheetPixelSizeMm } from "./sheet-export.js";
import { cleanPreview } from "./clean-preview.js";
import { PREPROCESS_CHECK_FAILED, PREPROCESS_FIRST, browserRunReadiness, browserWorkerCount, cleanslideLine, cleanslideWorkingUm, engineSettings, exportMetaFor, outputNames, preparedHint, preparedSummary, progressOf, resolveSectionId, runLog, stageLine } from "./browser-run.js";
import { assessRegistrationQuality, assessSectionContrast } from "./section-quality.js";
import { PREPARED_OUTPUT_NAMES, createRemoteEngine, preprocessReadiness, remoteRunReadiness, remoteTool } from "./remote-run.js";
import { createMriOnHisto, mriVolumeFromNifti, sheetBox, sheetCoverage, sheetWindow, slideFrame, volumeRange } from "./mri-on-histo.js";
import { createMriOnHistoView } from "./mri-on-histo-view.js";
import { createStripPool, exportDescription, exportMriOnHistoTiff, mriOnHistoName } from "./mri-on-histo-export.js";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { buildZip } from "./zip.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const NIFTI = /\.nii(\.gz)?$/i;
const SLIDE = /\.(tiff?|png|jpe?g)$/i;
const NPZ = /\.npz$/i;
// The histology overlay is written on the MRI's whole grid with the MRI's header kept verbatim.
// A box around the sheet alone would be a few MB instead of 4 bytes per MRI voxel, but NiiVue
// misplaces and stretches an RGBA32 overlay whose grid differs from the base volume's (seen on
// 1.0.0-rc.26 and again on rc.186; a scalar overlay with the same box header lands correctly),
// so the box is not used.
const OVERLAY_EXTENT = "full";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Section set-up for histo2mri",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// --- Viewer chrome: the 3D MRI panel (radiological, as the 2D slice), toolbar, log, status.
const viewer = new NiiVue({ isDragDropEnabled: false, isRadiological: true });
const SLICE_TYPES = { multiplanar: SLICE_TYPE.MULTIPLANAR, axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL, render: SLICE_TYPE.RENDER };
let layout = SLICE_TYPE.MULTIPLANAR;
let histologyOpacity = 1;
let mriOpacity = 1;
let attached = null;
// The NiiVue volumes by role, matched by identity: never by position. Only the MRI and, after a
// run, the histology overlay on top are drawn. A brain mask, loaded or made by MRI preprocessing,
// is checked, used for registration and exported, but never drawn.
const roles = { mri: null, overlay: null };
const volumeIndex = (volume) => (volume && attached ? viewer.volumes.indexOf(volume) : -1);
// The names of the volumes drawn, on the canvas, so what the panel shows can be checked.
const markVolumes = () => {
  $("gl1").dataset.volumes = viewer.volumes.map((volume) => volume.name).join("\n");
};
function viewerReady() {
  attached ??= viewer.attachTo("gl1").then(() => {
    viewer.sliceType = layout;
    // Multiplanar is a 2 × 2 grid: the three planes and the 3D render as the fourth tile.
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
    viewer.isRadiological = true;
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string;
      followCrosshair(event.detail);
      followCrosshairOnSlide(event.detail);
    });
  });
  return attached;
}
const toolbar = createViewerToolbar({
  contrast: viewer,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: "multiplanar", label: "Multiplanar", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "render", label: "3D" },
  ],
});
toolbar.addEventListener("nd-view-change", ({ detail }) => {
  layout = SLICE_TYPES[detail.value] ?? SLICE_TYPE.MULTIPLANAR;
  if (attached) void attached.then(() => { viewer.sliceType = layout; });
});
// The toolbar's opacity acts on the histology overlay only.
toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  histologyOpacity = detail.value;
  const index = volumeIndex(roles.overlay);
  if (index >= 0) void viewer.setVolume(index, { opacity: detail.value });
});
function syncOpacitySlider() {
  const value = histologyOpacity;
  const slider = toolbar.querySelector('[data-nd-control="overlayOpacity"]');
  if (!slider) return;
  slider.value = String(value);
  const label = toolbar.querySelector('[data-nd-control="overlayOpacityValue"]');
  if (label) label.textContent = `${Math.round(value * 100)}%`;
}
$("viewer").prepend(toolbar);
const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

// The compute server connection (shared nd-compute-connection): Run on compute server sends the
// case there. What the server offers is logged once per connection.
const connection = createComputeConnection({ id: "computeConnection", storageKey: "histo2mri.compute", autodetect: isServedByComputeServer(document), tool: "histo2mri" });
$("computeControl").append(connection);
function serverMode(info) {
  if (connection.cpuOnly) return "CPU (--cpu)";
  const gpu = remoteTool(info)?.gpu ?? info?.gpu;
  if (gpu?.available) return `GPU ${gpu.name || "available"}`;
  return gpu?.name ? `CPU, cannot use ${gpu.name}` : "CPU, no GPU visible";
}
connection.addEventListener("nd-compute-change", ({ detail }) => {
  if (detail.state === "connected" || detail.state === "simulated") {
    const tool = remoteTool(detail.info);
    const commands = tool?.commands?.join(", ");
    const offered = tool ? `histo2mri ${tool.version} (${commands}) in ${tool.image}` : "no histo2mri register tool";
    const simulated = detail.info.simulated ? "; simulated mode, results are placeholders" : "";
    log.log(`Compute server ${new URL(detail.client.baseUrl).host}: neurodesk-compute ${detail.info.version}, runner ${detail.info.runner || "unknown"}, ${serverMode(detail.info)}, ${offered}${simulated}`, detail.info.simulated || !tool ? "warning" : "info");
  }
  updateRemoteRun();
  updatePreprocess();
  updateBrowserRun();
});

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

function remoteErrorText(action, error) {
  if (error instanceof ComputeError && error.status === 401) return `${action}: server pairing is no longer valid. Pair again.`;
  if (isTransientError(error)) return `${action}: lost contact with server; job may still be running.`;
  return `${action} failed: ${error?.message || error}`;
}

function status(message, error = false) {
  if (error) progress.setError(message);
  else progress.setText(message);
  log.log(message, error ? "error" : "info");
}

// --- State. Files are kept as chosen; the export names them, it never rewrites them.
const state = {
  mri: null, // { file, data, dims, affine, header, range }
  histology: null, // { file, info } (info from readHistology)
  brainMask: null, // { file, header }
  tissueMask: null, // { file, size: [w, h] }
};
// MRI preprocessing: `state.mri` is always the MRI as loaded (the raw T1w when preprocessing).
// BIDS sections that share an MRI reference the same File. Key preparation by that object so a
// different upload with matching file metadata cannot reuse an earlier MRI's preparation.
const prepared = new Map();
let shownMri = null; // the MRI the 3D panel and the slices were last laid out with
const preprocessOn = () => $("preprocessMri").checked;
function preparedFor(file = state.mri?.file, { allowSimulated = true } = {}) {
  const entry = prepared.get(file) ?? null;
  return entry && (allowSimulated || !entry.simulated) ? entry : null;
}
// Whether this browser can prepare the loaded raw MRI (@neurodesk/histo2mri/mri-preprocess): WebGPU,
// its buffer limit for SynthSeg at 1 mm, N4's wasm32 voxel ceiling and the header's qform/sform.
// Checked once per raw MRI, and only while preprocessing is on, so the default path loads none of it.
let browserPrep = { file: null, assessment: null };
let gpuLimits = null;
function gpuInfo() {
  gpuLimits ??= (async () => {
    try {
      const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) return { hasWebGpu: false, maxBufferBytes: 0 };
      return { hasWebGpu: true, maxBufferBytes: Math.min(adapter.limits.maxBufferSize, adapter.limits.maxStorageBufferBindingSize) };
    } catch {
      return { hasWebGpu: false, maxBufferBytes: 0 };
    }
  })();
  return gpuLimits;
}
function browserPrepFor(file = state.mri?.file) {
  return file === browserPrep.file ? browserPrep.assessment : null;
}
function checkBrowserPrep() {
  const mri = state.mri;
  if (!preprocessOn() || !mri) return;
  if (browserPrep.file === mri.file) return;
  const check = { file: mri.file, assessment: null };
  browserPrep = check;
  void (async () => {
    const [{ assessBrowserMriPreprocess, niftiXformProblem }, gpu] = await Promise.all([import("@neurodesk/histo2mri/mri-preprocess"), gpuInfo()]);
    const assessment = assessBrowserMriPreprocess({ header: mri.header, ...gpu, xformProblem: niftiXformProblem(mri.headerBytes) });
    if (browserPrep !== check) return;
    check.assessment = assessment;
    const gpuText = gpu.hasWebGpu ? `WebGPU buffer limit ${Math.round(gpu.maxBufferBytes / 2 ** 20)} MiB` : "no WebGPU";
    const plan = assessment.plan ? `, SynthSeg 1 mm grid ${assessment.plan.paddedShape.join("×")}` : "";
    log.log(`In-browser MRI preprocessing for ${mri.file.name}: ${assessment.ok ? "available" : "not available"} (${gpuText}${plan}, ${(assessment.voxels / 1e6).toFixed(1)} M voxels for N4)${assessment.ok ? "" : `: ${[assessment.reason, assessment.detail].filter(Boolean).join(" ")}`}`, "info");
    updateBrowserRun();
    updatePreprocess();
  })().catch((error) => {
    if (browserPrep !== check) return;
    check.assessment = { ok: false, reason: PREPROCESS_CHECK_FAILED, detail: String(error?.message || error) };
    log.log(`${check.assessment.reason} ${check.assessment.detail}`, "warning");
    updateBrowserRun();
    updatePreprocess();
  });
}
// The MRI everything is viewed, matched and resampled on: the prepared one while preprocessing
// is on and it exists, otherwise the loaded one.
function activeMri() {
  return (preprocessOn() && preparedFor()?.mri) || state.mri;
}
let geometry = null;
let pixelOrigin = null; // "metadata" | "hint" | "manual" | "example"
let busy = false;
// Set once the user picks a greyscale Colour by hand; until then a result shows in stain colour
// whenever its colour slide is loaded. A new or removed result clears it.
let colourChosen = false;
let current = null;
let exported = null; // { run, results } of the last export
let browserRun = null; // { results } of the last in-browser registration: its grid and run log
let remoteRun = null; // { results } of the last compute-server registration: its grid, log and outputs
let registration = null; // the in-browser registration's worker while it runs
let outputRows = {}; // the Output rows as last listed, for Download all outputs
let listedSectionId = ""; // a generic grid can take its name from a later slide
// The registration result: the transform grid, whether the loaded MRI is the run's, the stain
// colours when a matching colour slide is loaded, and the overlay written from them.
// `centre` (sheetCentre) and `span` (sheetSliceSpan) are computed once per grid.
const result = { file: null, grid: null, match: null, mriGrey: null, stain: null, overlay: null, centre: null, span: null };
// The MRI on histology view (src/mri-on-histo-view.js) and what it was opened for: `key` names the
// grid, MRI, slide and run layout; `mapper` answers crosshair questions on this thread.
const MOH_WORKERS = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));
const MOH_MODES = { checkerboard: "Checkerboard", blend: "Blend", mri: "MRI only", histology: "Histology only" };
// The MRI on histology opens on the checkerboard, as the 2D sheet view does.
const DEFAULT_MOH_MODE = "checkerboard";
const moh = { view: null, key: null, mapper: null, volume: null, range: null, window: null, windowShown: null, pickedWorld: null, pickedText: "", problem: "" };
// The full-resolution MRI on histology download (src/mri-on-histo-export.js): an Output row
// whenever the grid, its matched MRI and a slide the sheet falls on are loaded, panel open or
// not. Its strip workers, and the last file written, kept until an input, the MRI window or
// Clear all changes it. `parts` names the grid, MRI, slide and run layout, as moh.key does.
const EXPORT_WORKERS = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
let mohExport = null; // { parts, window, file }
let mohSourceCache = null; // { parts, source } of the last check of the loaded slide
let mohAuto = null; // { parts, window }: the automatic MRI window for those inputs
let mohRowParts = null; // the inputs the Output row was last listed for
const sameParts = (a, b) => Boolean(a && b) && a.length === b.length && a.every((part, i) => part === b[i]);

// --- Inputs: the MRI and the histology section, each in its own shared file field.
const FIELD_TEXT = { mri: "Drop the MRI (NIfTI)", histology: "Drop the histology section" };
const fields = {
  mri: createFileField({ id: "mriInput", rootId: "mriDrop", kind: "image", text: FIELD_TEXT.mri, label: "Choose the MRI volume (NIfTI)" }),
  histology: createFileField({ id: "histologyInput", rootId: "histologyDrop", kind: "image", text: FIELD_TEXT.histology, label: "Choose the histology section (TIFF, PNG or JPEG)" }),
};
$("mriField").append(fields.mri);
$("histologyField").append(fields.histology);
const RESULT_TEXT = "Drop the _transform_grid.npz";
const resultField = createFileField({ id: "resultInput", rootId: "resultDrop", kind: "metadata", text: RESULT_TEXT, label: "Choose the histo2mri transform grid (.npz)" });
$("resultField").append(resultField);

async function readMri(file, signal) {
  if (!file.size) throw new Error(`${file.name} is empty.`);
  await assertNiftiDecodedSize(file);
  const buffer = await decodeNiftiBuffer(await file.arrayBuffer());
  signal?.throwIfAborted();
  const volume = parseNiftiVolume(buffer);
  return { file, data: volume.imageData, dims: volume.dims, affine: volume.affine, header: volume.header, headerBytes: volume.headerBytes, range: displayRange(volume.imageData) };
}

function displayRange(data) {
  const step = Math.max(1, Math.floor(data.length / 200000));
  const sample = [];
  for (let i = 0; i < data.length; i += step) if (Number.isFinite(data[i])) sample.push(data[i]);
  sample.sort((a, b) => a - b);
  const low = sample[Math.floor(sample.length * 0.01)] ?? 0;
  const high = sample[Math.floor(sample.length * 0.995)] ?? 1;
  return [low, high > low ? high : low + 1];
}

const formatMm = (value) => String(Number(value.toFixed(3)));

// Show what a field holds, and tell the page drop which fields are filled so a dropped scan
// goes to an empty one.
function showField(key, file, text) {
  showInfo(`${key}Info`, file ? text : null);
  $(key === "mri" ? "clearMri" : "clearHistology").hidden = !file;
  fields[key].setHasFiles(Boolean(file));
  fields[key].setText(file ? file.name : FIELD_TEXT[key]);
  reportFiles(fields[key].input, file);
}

// A failed read keeps the previous image: state changes only once the new one is read.
async function openMri(file, signal) {
  const mri = await readMri(file, signal);
  signal?.throwIfAborted();
  const before = state.mri;
  mohSourceCache = null;
  state.mri = mri;
  updateGeometry({ recentre: true });
  const spacing = mri.header.voxelSize.map((value) => formatMm(Math.abs(value)));
  try {
    await showVolumes(signal);
    signal?.throwIfAborted();
  } catch (error) {
    // Cancelled while it was drawn: the field never showed it, so the case must not hold it.
    state.mri = before;
    updateGeometry({ recentre: true });
    await showVolumes().catch(() => {});
    throw error;
  }
  if (!bids.enabled() && before?.file && before.file !== file) prepared.delete(before.file);
  showField("mri", file, `${file.name} · ${mri.dims.join("×")} · ${spacing.join("×")} mm`);
  changed();
}

async function openHistology(file, signal) {
  const started = performance.now();
  const histology = await readHistologyOffThread(file, { signal, onProgress: (fraction) => progress.setProgress(fraction) });
  signal?.throwIfAborted();
  if (histology.preview) log.log(`${file.name}: Gaussian-smoothed preview ${histology.preview.width}×${histology.preview.height} in ${((performance.now() - started) / 1000).toFixed(1)} s`, "info");
  state.histology = { file, info: histology };
  // A slide of one's own takes its pixel size from its own metadata, not from an earlier example.
  if (pixelOrigin === "example" && !exampleLoading) {
    $("pixelSize").value = "";
    pixelOrigin = null;
  }
  if (!bids.enabled()) applyPixelMetadata();
  const preview = histology.preview ? "" : ` · ${histology.note}`;
  showField("histology", file, `${file.name} · ${histology.width}×${histology.height} · ${histology.format.toUpperCase()}${preview}`);
  changed();
  await updateStain();
}

// Runs in the queue, so it never meets a load half done.
function clearInput(key) {
  mohSourceCache = null;
  if (key === "mri") {
    if (state.mri?.file) prepared.delete(state.mri.file);
    state.mri = null;
    updateGeometry({ recentre: true });
    void showVolumes();
  } else {
    state.histology = null;
    applyPixelMetadata();
    void updateStain();
  }
  showField(key, null);
  loaded(key === "mri" ? "MRI removed" : "Histology removed");
  changed();
}
let activeClear = 0;
for (const [id, key] of [["clearMri", "mri"], ["clearHistology", "histology"]]) {
  $(id).addEventListener("click", () => {
    exampleControl.reset();
    activeClear += 1;
    reportFiles(fields[key].input, null, { cancelPending: true });
    void enqueue(() => {
      try {
        clearInput(key);
      } finally {
        activeClear -= 1;
        if (!activeClear && !activeLoad && !waitingLoads) failures.length = 0;
      }
    });
  });
}

// Undo of a page drop hands a field the files it had. Here a file goes where it belongs, whichever
// field it was dropped on, so the app puts back what the drop replaced instead (undoImport).
let undoQueued = false;
for (const field of [...Object.values(fields), resultField]) {
  field.input.toggleAttribute("data-queues", true);
  let undoing = false;
  field.addEventListener("nd-replace", ({ detail }) => { undoing = Boolean(detail?.undo); });
  field.addEventListener("change", (event) => {
    if (!undoing) return;
    undoing = false;
    event.stopPropagation();
    event.target.value = "";
    if (field.disabled || undoQueued) return;
    undoQueued = true;
    queueMicrotask(() => { undoQueued = false; });
    if (withdrawImport()) return status("Queued files removed");
    current?.abort(); // the drop may still be loading
    enqueueLoad(Promise.resolve([]), undoImport);
  }, true);
}

// Loads run one at a time, so a page drop that fills both fields loads them in turn.
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

// Files that arrive while others load wait for them, and the status bar says so. `files` promises
// what was dropped or chosen; `load` gets it once the loads before it are done. The returned
// function takes the files out again if their load has not started, and says whether it did.
let waitingLoads = 0;
let activeLoad = false;
const failures = []; // why loads failed, said again as the ones that waited behind them end
document.addEventListener("nd-drop-error", ({ detail }) => {
  if (detail?.message && (activeLoad || waitingLoads > 0 || exampleLoading) && !failures.includes(detail.message)) {
    failures.push(detail.message);
  }
});
document.addEventListener("nd-drop-ignored", ({ detail }) => {
  if (detail?.message && activeClear > 0 && !failures.includes(detail.message)) {
    failures.push(detail.message);
  }
});
function enqueueLoad(files, load) {
  const waits = busy;
  let started = false;
  let withdrawn = false;
  waitingLoads += 1;
  if (!busy) setBusy(true, { loadsFiles: true });
  exampleControl.disabled = true; // also the menu of an example that these files interrupt
  files.then((dropped) => {
    const [file, ...more] = dropped.flat();
    if (waits && !started && !withdrawn && file) status(`Queued: ${file.name}${more.length ? ` and ${more.length} more` : ""}`);
  }, () => {});
  void enqueue(async () => {
    started = true;
    activeLoad = true;
    waitingLoads -= 1;
    try {
      if (!withdrawn) await load(await files);
    } catch (error) {
      notLoaded(`Could not read the files: ${error.message}`);
    } finally {
      activeLoad = false;
      if (!waitingLoads) {
        if (!activeClear) failures.length = 0;
        setBusy(false);
      }
    }
  });
  return () => {
    if (withdrawn || started) return false;
    withdrawn = true;
    return true;
  };
}

function loaded(text, isError = false) {
  status([text, ...failures].join(" · "), isError || failures.length > 0);
}

function notLoaded(message, name = "") {
  loaded(message, true);
  // Said again beside another file's name, it has to name its own.
  if (waitingLoads) failures.push(message.includes(name) ? message : `${name}: ${message}`);
}

// The slide and its preview are read off the page's thread (src/histology-worker.js): a TIFF in
// row stripes, one worker each, whose Gaussian sums add up to the preview. Aborting terminates
// the workers. The File is only read.
const PREVIEW_WORKERS = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
function readHistologyOffThread(file, { signal, onProgress, workers: count = PREVIEW_WORKERS } = {}) {
  const parts = /\.tiff?$/i.test(file.name) ? count : 1;
  const workers = [];
  const shares = [];
  const done = new Array(parts).fill(0);
  let left = parts;
  return new Promise((resolve, reject) => {
    const abort = () => settle(() => reject(signal.reason ?? new DOMException("Loading cancelled", "AbortError")));
    function settle(then) {
      signal?.removeEventListener("abort", abort);
      for (const worker of workers) worker.terminate();
      then();
    }
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    for (let part = 0; part < parts; part++) {
      const worker = new Worker(new URL("./histology-worker.js", import.meta.url), { type: "module" });
      workers.push(worker);
      worker.onmessage = ({ data }) => {
        if (data.progress !== undefined) {
          done[part] = data.progress;
          onProgress?.(done.reduce((a, b) => a + b, 0) / parts);
        } else if (data.error) settle(() => reject(new Error(data.error)));
        else if (data.info) settle(() => resolve(data.info));
        else if (data.part) {
          shares[part] = data.part;
          if (--left === 0) settle(() => resolve(joinShares(shares)));
        }
      };
      worker.onerror = (event) => {
        event.preventDefault();
        settle(() => reject(new Error(event.message || `${file.name} could not be read.`)));
      };
      worker.postMessage(parts > 1 ? { file, part, parts } : { file });
    }
  });
}

function joinShares(shares) {
  const { previewWidth: width, previewHeight: height, sums, ...info } = shares[0];
  for (const share of shares.slice(1)) for (let i = 0; i < sums.length; i++) sums[i] += share.sums[i];
  return { ...info, preview: { width, height, data: previewFromSums(sums, width, height) }, note: "" };
}

// `loadsFiles`: the file fields stay open, since enqueueLoad takes what they get after this task.
async function perform(message, task, { loadsFiles = false, cancellable = true } = {}) {
  const controller = new AbortController();
  current = controller;
  setBusy(true, { loadsFiles });
  progress.begin(message, { cancellable });
  status(message);
  if (!loadsFiles) reportFiles(fields.mri.input, state.mri?.file ?? null, { cancelPending: true });
  try {
    return await task(controller.signal);
  } finally {
    current = null;
    // Between two loads nothing but the file fields opens.
    setBusy(waitingLoads > 0, { loadsFiles: true });
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function loadFailed(error, name) {
  progress.end(null, { success: false });
  if (error?.name === "AbortError") loaded("Loading cancelled");
  else notLoaded(error?.message || String(error), name);
}

// Either field takes either image: NIfTI files are the MRI and slides the histology, so a drop
// or a choice on the wrong field still lands where it belongs.
// The page drop fills both fields in one turn; collecting them first loads them together.
let incoming = [];
let withdrawImport = () => false; // for the files received last
function receive(files, { resultOnly = false } = {}) {
  incoming.push({ files, resultOnly });
  if (incoming.length === 1) queueMicrotask(() => {
    const batch = incoming;
    incoming = [];
    withdrawImport = enqueueLoad(Promise.all(batch.map((entry) => entry.files)), (groups) => importFiles(groups.map((group, i) => ({ files: group, resultOnly: batch[i].resultOnly }))));
  });
}
fields.mri.onFiles((files) => receive(files));
fields.histology.onFiles((files) => receive(files));
resultField.onFiles((files) => receive(files, { resultOnly: true }));

async function importFiles(entries) {
  const imageFiles = entries.filter((entry) => !entry.resultOnly).flatMap((entry) => entry.files);
  const allFiles = entries.flatMap((entry) => entry.files);
  replaced = [];
  const mri = !bids.enabled() && imageFiles.find((file) => NIFTI.test(file.name));
  const slide = !bids.enabled() && imageFiles.find((file) => SLIDE.test(file.name));
  const grid = allFiles.find((file) => NPZ.test(file.name));
  if (!mri && !slide && !grid) {
    if (allFiles.length) {
      const onlyResult = entries.every((entry) => entry.resultOnly);
      notLoaded(onlyResult
        ? `${allFiles[0].name}: choose a histo2mri transform grid (.npz).`
        : `${allFiles[0].name}: choose the MRI as a NIfTI file, the histology as a TIFF, PNG or JPEG file, or a result .npz.`);
    }
    return;
  }
  await openFiles({ mri, histology: slide, result: grid });
}

const OPENERS = { mri: openMri, histology: openHistology, result: openResult };
const held = (key) => (key === "result" ? result.file : state[key]?.file) ?? null;
let replaced = []; // the files last brought in, each with the one it took the place of

async function openFiles(files) {
  // The result comes last, so it is checked against an MRI dropped with it.
  const loads = Object.keys(OPENERS).filter((key) => files[key]).map((key) => [key, files[key]]);
  const names = loads.map(([, file]) => file.name);
  let opening = "";
  try {
    await perform(`Loading ${names.join(" and ")}…`, async (signal) => {
      for (const [key, file] of loads) {
        opening = file.name;
        const beforePixel = key === "histology" && pixelOrigin === "example"
          ? { value: $("pixelSize").value, source: $("pixelSource").textContent }
          : null;
        replaced.push({ key, file, before: held(key), beforePixel });
        await OPENERS[key](file, signal);
      }
    }, { loadsFiles: true });
    progress.end(`${names.join(" and ")} loaded`);
    // A grid that does not fit the MRI says so rather than "loaded".
    if (result.match && !result.match.ok) loaded(result.match.reason, true);
    else loaded(`${names.join(" and ")} loaded`);
  } catch (error) {
    loadFailed(error, opening);
  }
}

// What the last files brought in goes, and what they replaced comes back. All of it goes first, so
// that an Undo that fails or is cancelled leaves an empty field, never old and new files together.
async function undoImport() {
  const undone = replaced.filter(({ key, file }) => held(key) === file);
  replaced = [];
  for (const { key } of undone) {
    if (key === "result") await clearResult({ keepPrepared: true });
    else clearInput(key);
  }
  const back = undone.filter(({ before }) => before);
  if (back.length) await openFiles(Object.fromEntries(back.map(({ key, before }) => [key, before])));
  const restoredSlide = back.find(({ key, beforePixel }) => key === "histology" && beforePixel);
  if (restoredSlide && state.histology?.file === restoredSlide.before && pixelOrigin !== "manual") {
    $("pixelSize").value = restoredSlide.beforePixel.value;
    pixelOrigin = "example";
    setPixelSource(restoredSlide.beforePixel.source);
    applyPixelMetadata();
    changed();
  }
  replaced = [];
}

// An example is one whole case: the MRI, its brain mask and the raw slide (roles mri, brain-mask
// and section of examples.json; tissue-mask is read too), plus its settings: the example's own
// `parameters` (cleanslide, ransacSampleSize) over `automation.parameters` (mounting, pixel size,
// background threshold, profile). The files are downloaded verified and kept as they are; only the
// preview is downsampled. The fields are the app's own pickers, so the menu lists only the examples.
let exampleLoading = false;
const exampleControl = createExampleSelector({
  examples,
  fileActions: false,
  showLoaded: true,
  onStatus: (message, error) => {
    if (!exampleLoading && failures.length) {
      loaded(message, error);
      if (!activeLoad && !waitingLoads && !activeClear) failures.length = 0;
    } else {
      status(message, error);
    }
  },
  onLoad: (example, { fetchFiles, assertCurrent, signal }) => enqueue(async () => {
    exampleLoading = true;
    try {
      await perform(`Loading ${example.label}…`, async (taskSignal) => {
        const loadSignal = AbortSignal.any([taskSignal, signal]);
        // The footer's cancel stops the example's download too.
        const onAppAbort = () => exampleControl.cancel();
        taskSignal.addEventListener("abort", onAppAbort, { once: true });
        try {
          const files = await fetchFiles();
          assertCurrent();
          const byRole = Object.fromEntries(example.files.map((asset, index) => [asset.role, files[index]]));
          if (!byRole.mri || !byRole.section) throw new Error(`${example.label} needs an mri and a section file.`);
          // Nothing of the previous case survives: masks, result and mounting.
          await resetCase();
          try {
            if (byRole["brain-mask"]) await readBrainMask(byRole["brain-mask"]);
            await openMri(byRole.mri, loadSignal);
            assertCurrent();
            await openHistology(byRole.section, loadSignal);
            assertCurrent();
            if (byRole["tissue-mask"]) await loadTissueMask(byRole["tissue-mask"], loadSignal);
            assertCurrent();
          } catch (error) {
            // A file that waits must not join half an example.
            await resetCase();
            throw error;
          }
          applyExampleParameters({ ...example.automation?.parameters, ...example.parameters });
        } finally {
          taskSignal.removeEventListener("abort", onAppAbort);
        }
      }, { loadsFiles: true });
      progress.end(`${example.label} loaded`);
    } catch (error) {
      progress.end(null, { success: false });
      throw error;
    } finally {
      exampleLoading = false;
      if (signal.aborted && !activeLoad && !waitingLoads && !activeClear) failures.length = 0;
      exampleControl.disabled = busy;
    }
  }),
});
$("exampleControl").append(exampleControl);

let cleanRgb = null;
const bids = createBidsInput({
  reset: (options) => {
    exampleControl.reset();
    return resetCase(options);
  },
  maskFor: mri => state.mri?.file === mri ? state.brainMask?.file : null,
  run: (message, task) => enqueue(async () => {
    try {
      await perform(message, task);
      progress.end("Ready");
    } catch (error) {
      loadFailed(error);
    }
  }),
  async load(section, variant, mode, signal, manualMask) {
    const raw = mode === "raw";
    $("cleanslide").checked = raw;
    // No brain mask in the dataset: histo2mri prepares the raw T1w and makes one. Unchecking it
    // shows the brain-mask field again for a mask of one's own.
    $("preprocessMri").checked = !section.hasBrainMask && !manualMask;
    if ($("preprocessMri").checked) log.log(`${section.id}: no brain mask in the BIDS dataset; MRI preprocessing (--preprocess-mri) is on`, "info");
    const { orientation, rotation, flip } = section.mounting;
    $("orientation").value = orientation ?? "";
    $("rotation").value = rotation ?? "";
    $("flip").value = flip === null ? "unset" : flip || "none";
    $("mountingSource").hidden = [orientation, rotation, flip].every(value => value === null);
    const pixels = variant?.pixelSizeUm;
    $("pixelSize").value = pixels ? (pixels[0] === pixels[1] ? String(pixels[0]) : pixels.join(" ")) : "";
    setPixelSource(variant?.pixelSizeUm ? "From BIDS sidecar" : null);
    if (raw) $("threshold").value = variant?.threshold ?? "";
    for (const issue of section.issues) log.log(issue, "warning");
    if (section.mri) await openMri(section.mri, signal);
    const mask = section.brainMask ?? manualMask;
    if (mask) await readBrainMask(mask);
    signal.throwIfAborted();
    if (preparedFor()) log.log(`${section.mri.name}: reusing the MRI prepared earlier (${preparedFor().t1w.name})`, "info");
    if (raw ? section.hasRaw : section.hasCleaned) {
      await openHistology(variant.image, signal);
      if (!raw) {
        await loadTissueMask(variant.mask, signal);
        if (variant.rgb) cleanRgb = { file: variant.rgb };
      }
    }
    changed();
  },
});

// --- Secondary inputs: brain mask and tissue mask.
function showInfo(id, text) {
  $(id).hidden = !text;
  $(id).textContent = text ?? "";
}

function reportFiles(input, file, detail) {
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: file ? [file] : [], ...detail } }));
}

// The header alone: it is checked against the MRI grid and named in the command, never drawn.
async function readBrainMask(file) {
  if (!NIFTI.test(file.name)) throw new Error(`${file.name}: the brain mask must be NIfTI.`);
  const header = await readNiftiHeader(file);
  state.brainMask = { file, header };
  showInfo("brainMaskInfo", `${file.name} · ${header.dims.slice(1, 4).join("×")}`);
  $("clearBrainMask").hidden = false;
  reportFiles($("brainMaskInput"), file);
}

async function loadBrainMask(file) {
  await readBrainMask(file);
}

$("clearBrainMask").addEventListener("click", () => {
  if (busy || !state.brainMask) return;
  exampleControl.reset();
  state.brainMask = null;
  showInfo("brainMaskInfo", null);
  $("clearBrainMask").hidden = true;
  reportFiles($("brainMaskInput"), null);
  status("Brain mask removed");
  changed();
});

async function imageSize(file) {
  if (/\.tiff?$/i.test(file.name)) {
    const pages = await openTiffPages(file);
    return [pages.width, pages.height];
  }
  const header = probeRasterImage(new Uint8Array(await file.slice(0, 65536).arrayBuffer()));
  if (!header) throw new Error(`${file.name} is not a TIFF or PNG image.`);
  return [header.width, header.height];
}

// A loaded tissue mask is the one histo2mri uses: loading one turns --cleanslide off, which
// would otherwise make its own mask and ignore it.
async function loadTissueMask(file, signal) {
  let size;
  let preview = null;
  try {
    // A single worker preserves the mask's summation order and finalizes the pixels off-thread.
    const info = await readHistologyOffThread(file, { signal, workers: 1, onProgress: fraction => progress.setProgress(fraction) });
    size = [info.width, info.height];
    preview = info.preview;
  } catch {
    signal?.throwIfAborted();
    size = await imageSize(file);
  }
  signal?.throwIfAborted();
  state.tissueMask = { file, size, preview };
  showInfo("tissueMaskInfo", `${file.name} · ${size.join("×")}`);
  $("clearTissueMask").hidden = false;
  reportFiles($("tissueMaskInput"), file);
  if ($("cleanslide").checked) {
    $("cleanslide").checked = false;
    log.log(`${file.name}: --cleanslide turned off, so histo2mri uses this tissue mask`, "info");
  }
}

$("enableCleanslideForContrast").addEventListener("click", () => {
  if (busy) return;
  $("cleanslide").checked = true;
  changed();
  status("Clean the raw slide (--cleanslide) turned on");
});

$("clearTissueMask").addEventListener("click", () => {
  if (busy || !state.tissueMask) return;
  exampleControl.reset();
  state.tissueMask = null;
  showInfo("tissueMaskInfo", null);
  $("clearTissueMask").hidden = true;
  reportFiles($("tissueMaskInput"), null);
  status(state.histology ? "Tissue mask removed: load another, or turn on --cleanslide to make one" : "Tissue mask removed");
  changed();
});

const LOADERS = {
  brainMaskInput: { load: loadBrainMask, drop: "brainMaskDrop", key: "brainMask" },
  tissueMaskInput: { load: loadTissueMask, drop: "tissueMaskDrop", key: "tissueMask" },
};

async function loadSecondary(id, file) {
  const { load } = LOADERS[id];
  try {
    const cleanslide = $("cleanslide").checked;
    await perform(`Loading ${file.name}…`, signal => load(file, signal), { loadsFiles: true, cancellable: id === "tissueMaskInput" });
    progress.end(`${file.name} loaded`);
    loaded(cleanslide && !$("cleanslide").checked ? `${file.name} loaded · --cleanslide turned off, so this tissue mask is used` : `${file.name} loaded`);
  } catch (error) {
    loadFailed(error, file.name);
  }
  changed();
}

for (const [id, { drop }] of Object.entries(LOADERS)) {
  const receiveMask = (files) => enqueueLoad(files.then((dropped) => dropped.slice(0, 1)), ([file]) => file && loadSecondary(id, file));
  $(id).addEventListener("change", (event) => {
    const files = Array.from(event.target.files);
    event.target.value = "";
    if (files.length) receiveMask(Promise.resolve(files));
  });
  bindFileDrop($(drop), receiveMask, document, () => $(id).disabled);
}

// Forget the whole case, as before anything was loaded: every input, the registration result,
// the export, and the mounting, pixel size and run settings. The example menu is left alone,
// since an example that is loading calls this.
async function resetCase({ keepPrepared = false } = {}) {
  cleanRgb = null;
  // Another section of the same BIDS subject keeps the prepared MRIs; anything else forgets them.
  if (!keepPrepared) prepared.clear();
  $("preprocessMri").checked = false;
  result.overlay = null;
  $("mountingSource").hidden = true;
  for (const key of Object.keys(state)) state[key] = null;
  for (const key of Object.keys(fields)) showField(key, null);
  for (const [id, { key }] of Object.entries(LOADERS)) {
    showInfo(`${key}Info`, null);
    reportFiles($(id), null);
  }
  $("clearBrainMask").hidden = true;
  $("clearTissueMask").hidden = true;
  Object.assign(result, { file: null, grid: null, match: null, mriGrey: null, stain: null, grey: null, centre: null, span: null });
  showInfo("resultInfo", null);
  $("clearResult").hidden = true;
  resultField.setHasFiles(false);
  resultField.setText(RESULT_TEXT);
  reportFiles(resultField.input, null);
  $("resultControls").hidden = true;
  $("panelView").value = "sheet";
  $("sheetMode").value = DEFAULT_SHEET_MODE;
  $("mohMode").value = DEFAULT_MOH_MODE;
  applyMohSettings();
  $("overlayColour").value = "grey";
  colourChosen = false;
  setMriOpacity(1);
  exported = null;
  browserRun = null;
  remoteRun = null;
  mohExport = null;
  mohAuto = null;
  mohSourceCache = null;
  renderResults();
  $("orientation").value = "";
  $("rotation").value = "";
  $("flip").value = "unset";
  $("pixelSize").value = "";
  pixelOrigin = null;
  setPixelSource(null);
  $("cleanslide").checked = false;
  $("threshold").value = DEFAULT_BACKGROUND_THRESHOLD;
  $("cleanView").value = "raw";
  $("profile").value = "default";
  $("ransacSampleSize").value = String(DEFAULT_RANSAC_SAMPLE_SIZE);
  applyPixelMetadata();
  updateColourOptions();
  updateResultMessage();
  updateGeometry({ recentre: true });
  updateSheetControls();
  await showVolumes();
  changed();
}

// Clear all: the whole case and the example menu at once, as on a fresh page, without reloading.
// The MRI on histology view and its tile workers close with the result (syncMohView).
function caseStarted() {
  return Boolean(bids.dataset) || Object.values(state).some(Boolean) || Boolean(result.file || exported || browserRun || remoteRun || mohExport)
    || Boolean($("orientation").value || $("rotation").value.trim() || $("pixelSize").value.trim())
    || $("flip").value !== "unset" || $("cleanslide").checked || preprocessOn() || prepared.size > 0
    || $("threshold").value !== String(DEFAULT_BACKGROUND_THRESHOLD) || $("profile").value !== "default"
    || $("ransacSampleSize").value !== String(DEFAULT_RANSAC_SAMPLE_SIZE);
}

function updateClearAll() {
  $("clearAll").disabled = busy || !caseStarted();
  updateDownloadAll();
}

$("clearAll").addEventListener("click", () => {
  if (busy) return;
  exampleControl.reset();
  activeClear += 1;
  reportFiles(fields.mri.input, null, { cancelPending: true });
  void enqueue(async () => {
    try {
      bids.clear();
      bids.showMode();
      bids.setBusy(false);
      await resetCase();
      $("resultSection").open = false;
      $("outputSection").open = false;
      // An empty bar and no elapsed time, as on a fresh page.
      progress.end(null, { success: false });
      progress.stopTimer(true);
      if (failures.length) loaded("Cleared");
      else status("Cleared");
    } finally {
      activeClear -= 1;
      if (!activeClear && !activeLoad && !waitingLoads) failures.length = 0;
    }
  });
});

// The run settings an example states, by their automation.json names. The example's pixel size is
// used as it is, like a calibrated one; the mounting is the example's own.
function applyExampleParameters(parameters) {
  if (["axial", "coronal", "sagittal"].includes(parameters.orientation)) {
    $("orientation").value = parameters.orientation;
    updateGeometry({ recentre: true });
  }
  if (Number.isFinite(parameters.rotation)) $("rotation").value = String(parameters.rotation);
  if (typeof parameters.flip === "string" && ["", "x", "y", "xy"].includes(parameters.flip)) $("flip").value = parameters.flip === "" ? "none" : parameters.flip;
  if (Array.isArray(parameters.pixelSizeUm) && parameters.pixelSizeUm.length) {
    $("pixelSize").value = pixelSizeText(...parameters.pixelSizeUm);
    pixelOrigin = "example";
    setPixelSource("From the example.");
    applyPixelMetadata();
  }
  if (typeof parameters.cleanslide === "boolean") $("cleanslide").checked = parameters.cleanslide;
  if (typeof parameters.preprocessMri === "boolean") $("preprocessMri").checked = parameters.preprocessMri;
  if (parameters.backgroundThreshold !== undefined) $("threshold").value = String(parameters.backgroundThreshold);
  if (parameters.profile) $("profile").value = parameters.profile;
  if (Number.isInteger(parameters.ransacSampleSize)) $("ransacSampleSize").value = String(parameters.ransacSampleSize);
  void updateStain();
  changed();
}

// --- Pixel size: a calibrated value (OME or ImageJ TIFF) is filled in and used as is; plain TIFF
// tags are only a hint to apply; otherwise the field stays empty. Never defaulted.
function setPixelSource(text) {
  $("pixelSource").hidden = !text;
  $("pixelSource").textContent = text ?? "";
}

function pixelMetadata() {
  return { exact: state.histology?.info.pixel.exact ?? null, hint: state.histology?.info.pixel.hint ?? null };
}

function applyPixelMetadata() {
  const { exact, hint } = pixelMetadata();
  if (pixelOrigin !== "manual" && pixelOrigin !== "example") {
    if (exact) {
      $("pixelSize").value = pixelSizeText(exact.x, exact.y);
      pixelOrigin = "metadata";
      setPixelSource(`From ${exact.source}.`);
    } else if (pixelOrigin === "metadata" || (pixelOrigin === "hint" && !hint)) {
      $("pixelSize").value = "";
      pixelOrigin = null;
    }
  }
  const showHint = Boolean(hint && !exact && pixelOrigin !== "example");
  $("pixelHint").hidden = !showHint;
  $("pixelHint").textContent = showHint ? `${hint.text}; often a nominal value.` : "";
  $("applyPixelHint").hidden = !showHint;
  if (!exact && !pixelOrigin) {
    const format = state.histology?.info.format;
    setPixelSource(format && format !== "tiff" ? `${format.toUpperCase()} files record no pixel size; enter it.` : state.histology ? "No calibrated pixel size in the file; enter it." : null);
  }
}

$("applyPixelHint").addEventListener("click", () => {
  const { hint } = pixelMetadata();
  if (!hint) return;
  $("pixelSize").value = pixelSizeText(hint.x, hint.y);
  pixelOrigin = "hint";
  setPixelSource("Applied from the file tags.");
  changed();
});
$("pixelSize").addEventListener("input", () => {
  pixelOrigin = $("pixelSize").value.trim() ? "manual" : null;
  setPixelSource(pixelOrigin ? "Entered by hand." : null);
  changed();
});

// --- Mounting.
function flipValue() {
  const value = $("flip").value;
  return value === "unset" ? null : value === "none" ? "" : value;
}

function rotationValue() {
  const value = Number($("rotation").value);
  return $("rotation").value.trim() && Number.isFinite(value) ? value : null;
}

function rotateBy(degrees) {
  $("rotation").value = String(normalizeDegrees((rotationValue() ?? 0) + degrees));
  changed();
}
$("rotateCcw").addEventListener("click", () => rotateBy(90));
$("rotateCw").addEventListener("click", () => rotateBy(-90));
$("rotation").addEventListener("input", changed);
$("flip").addEventListener("change", changed);
$("orientation").addEventListener("change", () => {
  updateGeometry({ recentre: true });
  changed();
});
for (const id of ["profile", "cleanView"]) $(id).addEventListener("change", changed);
$("cleanslide").addEventListener("change", () => {
  if (bids.enabled()) {
    bids.changeSource(state.brainMask?.file, {
      orientation: $("orientation").value, rotation: $("rotation").value, flip: $("flip").value,
    }, { profile: $("profile").value, ransacSampleSize: $("ransacSampleSize").value });
    return;
  }
  if ($("cleanslide").checked && state.tissueMask) {
    status(`--cleanslide makes its own tissue mask and ignores ${state.tissueMask.file.name}; remove it, or turn --cleanslide off to use it`);
  }
  changed();
});
$("threshold").addEventListener("input", changed);
$("ransacSampleSize").addEventListener("input", changed);
// The brain-mask field steps aside while histo2mri makes the mask; a loaded mask is kept and
// comes back when preprocessing is turned off. The views follow the MRI that is now active.
$("preprocessMri").addEventListener("change", () => {
  if (preprocessOn() && state.brainMask) log.log(`--preprocess-mri makes its own brain mask; ${state.brainMask.file.name} is kept for when it is off`, "info");
  changed();
  void enqueue(() => syncActiveMri());
});
$("preprocessMriButton").addEventListener("click", () => {
  if (busy) return;
  void enqueue(runPreprocess);
});

// Lay the views out again when the active MRI changed (preprocessing toggled, or prepared).
async function syncActiveMri(signal) {
  if (activeMri() === shownMri) return;
  updateGeometry({ recentre: true });
  await showVolumes(signal);
  changed();
}

function updateGeometry({ recentre = false } = {}) {
  geometry = null;
  const orientation = $("orientation").value;
  const slider = $("sliceIndex");
  if (activeMri() && orientation) {
    try {
      geometry = mriViewGeometry(activeMri().affine, activeMri().dims, orientation);
    } catch (error) {
      status(error.message, true);
    }
  }
  updateSliceSlider({ recentre });
  drawMri();
  syncCrosshair();
}

// The run's result on its own MRI, in either result view: the 3D panel and the slider then follow
// the run's cutting plane.
function matchedSheet() {
  return resultView() && Boolean(result.match?.ok && result.match.geometry);
}

// The layout the Slice slider steps through: the run's when its sheet is shown on its MRI,
// otherwise the cutting plane chosen under Mounting set-up.
function activeSliceGeometry() {
  return matchedSheet() ? result.match.geometry : geometry;
}

// The slider stays live whenever there is an MRI and a cutting plane, in either panel view.
function updateSliceSlider({ recentre = false } = {}) {
  const active = activeSliceGeometry();
  const slider = $("sliceIndex");
  slider.disabled = !activeMri() || !active;
  if (active) {
    const depth = active.size[2];
    slider.max = String(depth - 1);
    if (recentre && matchedSheet() && result.span) slider.value = String(Math.round(result.span.centre));
    else if (recentre || Number(slider.value) > depth - 1) slider.value = String(Math.floor(depth / 2));
  }
  updateSliceLabel();
}

function updateSliceLabel() {
  const active = activeSliceGeometry();
  if (!activeMri() || !active) {
    $("sliceLabel").textContent = activeMri() ? "Set the cutting plane to browse MRI slices" : "";
    return;
  }
  const z = Number($("sliceIndex").value);
  const depth = active.size[2];
  const towards = active.viewAxes[2];
  $("sliceLabel").textContent = matchedSheet() && result.span
    ? `${z + 1} of ${depth} · sheet ${result.span.min + 1}–${result.span.max + 1} · toward ${towards}`
    : `${z + 1} of ${depth} · increasing toward ${towards}`;
}

// The 2D MRI slice follows the slider in the mounting view; the registered sheet stays put.
function showSlice() {
  updateSliceLabel();
  if (!sheetView()) drawMri();
}

$("sliceIndex").addEventListener("input", () => {
  showSlice();
  syncCrosshair();
});

// --- Validation and the primary action.
function formState() {
  const named = (entry) => (entry ? { name: entry.file.name } : null);
  return {
    mri: named(state.mri),
    histology: named(state.histology),
    brainMask: named(state.brainMask),
    tissueMask: named(state.tissueMask),
    cleanslide: $("cleanslide").checked,
    preprocessMri: preprocessOn(),
    preparedMri: Boolean(preprocessOn() && preparedFor(state.mri?.file, { allowSimulated: false })),
    browserPreprocess: preprocessOn() ? browserPrepFor() : null,
    threshold: $("threshold").value,
    profile: $("profile").value,
    ransacSampleSize: $("ransacSampleSize").value,
    pixelSize: { text: $("pixelSize").value },
    orientation: $("orientation").value,
    rotation: $("rotation").value,
    flip: flipValue(),
  };
}

// Checks that need the files themselves: masks must lie on their image's grid.
function gridErrors() {
  const errors = {};
  if (!preprocessOn() && state.mri && state.brainMask && !sameVoxelGrid(state.mri.header, state.brainMask.header)) {
    errors.brainMask = "The brain mask is not on the MRI grid.";
  }
  const histology = state.histology?.info;
  const cleanslide = $("cleanslide").checked;
  const size = state.tissueMask?.size;
  if (!cleanslide && histology && size && (size[0] !== histology.width || size[1] !== histology.height)) {
    errors.tissueMask = `The tissue mask is ${size.join("×")}, the histology ${histology.width}×${histology.height}.`;
  }
  return errors;
}

function currentErrors() {
  const { errors } = validate(formState());
  return { ...errors, ...gridErrors() };
}

// Once a slide is loaded, a missing or invalid pixel size is named first, right above the run
// buttons: it is the one input the files may not record.
function errorList() {
  const errors = currentErrors();
  const { pixelSize, ...rest } = errors;
  return state.histology && pixelSize ? [pixelSize, ...Object.values(rest)] : Object.values(errors);
}

function currentContrastWarning() {
  if ($("cleanslide").checked) return null;
  const histology = state.histology?.info;
  const mask = state.tissueMask;
  if (!histology?.preview || !mask?.preview) return null;
  if (mask.size[0] !== histology.width || mask.size[1] !== histology.height) return null;
  return assessSectionContrast(histology.preview, mask.preview);
}

function changed() {
  syncMohView();
  if (bids.enabled()) bids.showIssue(Boolean(state.brainMask));
  syncBrainMaskGroup();
  const cleanslide = $("cleanslide").checked;
  $("thresholdField").hidden = !cleanslide;
  $("cleanViewField").hidden = !cleanslide;
  // The tissue mask stays loadable either way; with --cleanslide the hint says what happens to it.
  $("cleanslideHint").hidden = !cleanslide;
  $("cleanslideHint").textContent = state.tissueMask
    ? "Turn off cleanslide to use the loaded tissue mask."
    : "cleanslide will make the tissue mask if none is loaded.";
  const contrastWarning = currentContrastWarning();
  $("contrastWarning").hidden = !contrastWarning;
  $("contrastWarning").textContent = contrastWarning ? contrastWarning.message : "";
  $("enableCleanslideForContrast").hidden = !contrastWarning;

  const mirrored = isMirrored(flipValue());
  $("mirroredValue").textContent = mirrored === null ? "Not set" : mirrored ? "Yes" : "No";

  const errors = errorList();
  const anything = Object.values(state).some(Boolean);
  $("exportMessage").hidden = !anything || !errors.length;
  $("exportMessage").textContent = errors.length > 1 ? `${errors[0]} (${errors.length - 1} more)` : errors[0] ?? "";
  $("runButton").disabled = busy || errors.length > 0;
  checkBrowserPrep();
  updateBrowserRun();
  updateRemoteRun();
  updatePreprocess();

  $("emptyState").hidden = Boolean(state.mri || state.histology || result.grid);
  if (exported) {
    exported = null;
    renderResults();
    if (!result.grid) $("outputSection").open = false;
    log.log("Inputs changed; export again for an up-to-date command.", "info");
  }
  updateClearAll();
  drawMri();
  drawHistology();
}

function setBusy(value, { loadsFiles = false } = {}) {
  busy = value;
  const closed = value && !loadsFiles;
  for (const field of [...Object.values(fields), resultField]) field.disabled = closed;
  for (const id of Object.keys(LOADERS)) $(id).disabled = closed;
  for (const id of ["clearMri", "clearHistology", "clearBrainMask", "clearTissueMask"]) $(id).disabled = value;
  // Disabling the selector locks its menu even while a cancelled example cleans up; its Cancel button stays live.
  exampleControl.disabled = value;
  for (const id of [...RESULT_CONTROLS, "clearResult", "orientation", "rotation", "rotateCcw", "rotateCw", "flip", "pixelSize", "applyPixelHint", "cleanslide", "preprocessMri", "threshold", "cleanView", "profile", "ransacSampleSize"]) $(id).disabled = value;
  // Stain colour stays unavailable without a matching colour slide, busy or not.
  if (!value) updateColourOptions();
  // The tile size belongs to the 2D checkerboard sheet view only.
  $("checkerTile").disabled = value || $("sheetMode").value !== "checkerboard";
  bids.setBusy(value);
  results.inert = value;
  $("runButton").disabled = value || Object.keys(currentErrors()).length > 0;
  updateBrowserRun();
  updateRemoteRun();
  updatePreprocess();
  updateClearAll();
}

// Run in browser: enabled for a cleaned TIFF slide with its tissue mask, or a raw TIFF/PNG slide
// with --cleanslide, at any rotation (the engine's scope, src/browser-run.js). What only the in-browser run lacks is said under it; the
// export's own problems are already listed above it.
function browserReadiness() {
  const readiness = browserRunReadiness(formState());
  const gridError = Object.values(gridErrors())[0];
  return readiness.ready && gridError ? { ready: false, blocker: false, reason: gridError } : readiness;
}

function updateBrowserRun() {
  const readiness = browserReadiness();
  const anything = Object.values(state).some(Boolean);
  // Do not repeat a preprocessing blocker already shown right above it under the checkbox.
  const repeated = readiness.blocker && readiness.reason === preprocessHint().text;
  const show = anything && readiness.blocker && !repeated;
  $("browserRunButton").disabled = busy || !readiness.ready;
  showHint("browserRunMessage", show ? { text: readiness.reason, detail: readiness.detail } : { text: "" });
}

const shownHints = new Map();
/** Shows a hint of at most 90 characters, with its detail, if any, in an info icon. */
function showHint(id, { text, detail }) {
  const hint = $(id);
  hint.hidden = !text;
  // Written again only when it changed, so that other updates leave an open tooltip open.
  const key = JSON.stringify([text, detail]);
  if (shownHints.get(id) === key) return;
  shownHints.set(id, key);
  // Only the words are a live region, which stays in place so that a screen reader announces its
  // change; a tooltip that opens is no change of it.
  const words = hint.firstElementChild;
  words.textContent = text;
  while (words.nextSibling) words.nextSibling.remove();
  if (!detail) return;
  hint.append(" ", renderInfoIcon(detail, { label: "MRI preprocessing details", button: true }));
  bindInfoTooltips(hint);
}

// Run on compute server: the same case and settings, checked against what the connected server
// offers (src/remote-run.js). Only the compute route's own problems are said under its button.
// With preprocessing on, an MRI already prepared from the raw one is sent with its mask (plain
// register); otherwise the raw MRI goes alone and the server prepares it (--preprocess-mri).
function remoteCase() {
  const form = formState();
  const ready = form.preprocessMri ? preparedFor(state.mri?.file, { allowSimulated: Boolean(connection.info?.simulated) }) : null;
  const files = { histo: state.histology?.file };
  if (ready) {
    Object.assign(form, { preprocessMri: false, brainMask: { name: ready.mask.name } });
    Object.assign(files, { mri: ready.t1w, mri_mask: ready.mask });
  } else {
    files.mri = state.mri?.file;
    if (!form.preprocessMri) files.mri_mask = state.brainMask?.file;
  }
  if (!form.cleanslide) files.histo_mask = state.tissueMask?.file;
  return { form, files, prepared: ready };
}

function remoteReadiness() {
  const { form, files } = remoteCase();
  const readiness = remoteRunReadiness(form, connection.client ? connection.info : null, files);
  const gridError = Object.values(gridErrors())[0];
  return readiness.ready && gridError ? { ready: false, blocker: false, reason: gridError } : readiness;
}

function updateRemoteRun() {
  const readiness = remoteReadiness();
  const anything = Object.values(state).some(Boolean);
  $("remoteRunButton").disabled = busy || !readiness.ready;
  $("remoteRunMessage").hidden = !anything || !readiness.blocker;
  $("remoteRunMessage").textContent = readiness.blocker ? readiness.reason : "";
  connection.disabled = busy;
  // The sidebar has one primary button. Connecting is a deliberate step, so while the connected
  // server offers histo2mri register its run is the primary one, and otherwise Run in browser.
  const offered = Boolean(connection.client && remoteTool(connection.info));
  setPrimary($("remoteRunButton"), offered);
  setPrimary($("browserRunButton"), !offered);
}

function setPrimary(button, primary) {
  button.classList.toggle("nd-btn-primary", primary);
  button.classList.toggle("nd-btn-secondary", !primary);
}

const results = createResultList({
  element: $("resultList"),
  onDownload: (_stage, item) => {
    if (item.kind === "mri-on-histo") downloadMohTiff();
    else if (item.build) void downloadBuilt(item);
    else if (item.file) downloadFile(item.file);
    else void downloadFromServer(item);
  },
});

function currentSectionId() {
  return resolveSectionId({
    gridSectionId: result.grid?.sectionId,
    gridFileName: result.file?.name,
    histologyFileName: state.histology?.file.name,
  });
}

function overlayName(suffix) {
  return `${sheetExportStem({ sectionId: currentSectionId() })}_histology_in_MRI_volume${suffix}.nii`;
}

// A slide change can rename a grey overlay without changing its pixels. Reuse the compressed bytes.
async function overlayDownload(overlay, name, signal) {
  overlay.download ??= gzipFile(overlay.file, name, signal).catch((error) => {
    overlay.download = null;
    throw error;
  });
  const file = await overlay.download;
  return file.name === name ? file : new File([file], name, { type: file.type });
}

// The Output rows: the exported command, then the histology overlay and the MRI on histology.
function renderResults() {
  listedSectionId = currentSectionId();
  // The prepared MRI in use comes first: the result is viewed on it and the ZIP carries it.
  const ready = preprocessOn() ? preparedFor() : null;
  const rows = { ...(ready ? preparedRows(ready) : {}), ...(browserRun?.results ?? {}), ...(remoteRun?.results ?? {}), ...(exported?.results ?? {}) };
  if (result.overlay) {
    const { overlay } = result;
    const name = `${overlayName(overlay.suffix)}.gz`;
    rows.overlay = {
      description: `Histology in MRI space · ${name}`,
      build: (signal) => overlayDownload(overlay, name, signal),
      kind: "overlay",
      viewable: false,
    };
  }
  // The sheet at MRI resolution: built when Download is pressed (sheet-export.js), never kept.
  if (result.grid) {
    const names = sheetExportNames({ sectionId: listedSectionId });
    rows["mri-on-sheet"] = { description: `MRI on registered sheet (MRI resolution) · ${names.mri}`, build: buildMriOnSheet, kind: "sheet-export", viewable: false };
    rows["histo-on-sheet"] = { description: `Histology on registered sheet (MRI resolution) · ${names.histo}`, build: buildHistoOnSheet, kind: "sheet-export", viewable: false };
  }
  // The MRI on every slide pixel: written when Download is pressed, then kept for the same inputs.
  const source = mohSource();
  mohRowParts = source?.parts ?? null;
  if (mohExport && !(source && sameParts(mohExport.parts, source.parts))) mohExport = null;
  if (source) {
    rows["mri-on-histo"] = { description: `MRI on histology, full resolution · ${source.name}`, kind: "mri-on-histo", viewable: false };
  }
  results.render(rows);
  // Long QC labels and section names can be clipped in the sidebar.
  for (const label of results.querySelectorAll(".nd-stage-label")) label.title = label.textContent;
  outputRows = rows;
  updateDownloadAll();
}

// --- Download all outputs: every Output row, in its listed order, in one store-only ZIP
// (src/zip.js). Rows built on Download (the sheet TIFFs, the full-res MRI on histology) are
// written here, outputs left on the compute server fetched, and the histology overlay gzipped
// as for its own row. One busy task: the footer
// × stops it and nothing is downloaded.

function updateDownloadAll() {
  const button = $("downloadAllButton");
  button.hidden = Object.keys(outputRows).length === 0;
  button.disabled = busy;
}

function archiveStem() {
  const id = currentSectionId();
  return id.replace(/[^\w.-]+/g, "_").replace(/^[._]+|[._]+$/g, "") || APP.id;
}

const yieldToPaint = () => new Promise((resolve) => setTimeout(resolve, 0));

async function downloadAllOutputs() {
  const items = Object.values(outputRows);
  if (busy || !items.length) return;
  const name = `${archiveStem()}_outputs.zip`;
  const started = performance.now();
  // Gathering takes the first 90 % of the bar, the CRC pass over the archive the rest.
  const step = (i, fraction = 0) => (0.9 * (i + fraction)) / items.length;
  let zip = null;
  let count = 0;
  let wroteMoh = false;
  try {
    await perform(`Packaging ${items.length} outputs…`, async (signal) => {
      const entries = [];
      for (const [i, item] of items.entries()) {
        signal.throwIfAborted();
        const label = item.description.split(" · ").pop();
        const text = `Packaging outputs ${i + 1}/${items.length}: ${label}`;
        progress.setProgress(step(i), text);
        status(text);
        await yieldToPaint();
        let file = null;
        if (item.kind === "mri-on-histo") {
          const source = mohSource();
          if (!source) continue;
          const window = mohExportWindow(source);
          const pixelSizeUm = mohExportPixelSize();
          if (mohExport && window && sameParts(mohExport.parts, source.parts) && sameParts(mohExport.window, window) && sameOptionalParts(mohExport.pixelSizeUm, pixelSizeUm)) file = mohExport.file;
          else {
            file = (await writeMohTiff(source, signal, (fraction) => progress.setProgress(step(i, fraction), `${text} (${Math.floor(100 * fraction)}%)`))).file;
            wroteMoh = true;
          }
        } else if (item.build) {
          file = await item.build(signal);
        } else if (item.file) {
          file = item.file;
        } else if (item.remote) {
          const { engine, jobId, output } = item.remote;
          item.file = await engine.download(jobId, output, { signal });
          file = item.file;
        }
        if (!file) continue;
        entries.push({ name: file.name, data: file });
      }
      signal.throwIfAborted();
      count = entries.length;
      const text = `Packaging outputs: writing ${name}`;
      status(text);
      zip = await buildZip(entries, { signal, onProgress: (fraction) => progress.setProgress(0.9 + 0.1 * fraction, text) });
    });
  } catch (error) {
    progress.end(null, { success: false });
    if (error?.name === "AbortError") status("Packaging cancelled");
    else status(`Packaging the outputs failed: ${error?.message || error}`, true);
    return;
  } finally {
    // A full-res MRI on histology written here is kept, as its own Download keeps it.
    if (wroteMoh) renderResults();
  }
  const seconds = (performance.now() - started) / 1000;
  downloadFile(new File([zip], name, { type: "application/zip" }));
  const mib = (zip.size / 2 ** 20).toFixed(1);
  log.log(`Download all ${name}: ${count} file(s), ${mib} MiB (stored; overlay gzipped), ${seconds.toFixed(1)} s`, "info");
  progress.end(`${name} ready in ${seconds.toFixed(1)} s`);
  status(`${name} downloaded · ${count} files · ${mib} MiB`);
}

$("downloadAllButton").addEventListener("click", () => {
  if (busy) return;
  void enqueue(downloadAllOutputs);
});

function exportRun() {
  const errors = Object.values(gridErrors());
  if (errors.length) throw new Error(errors[0]);
  const form = formState();
  let run;
  if (bids.enabled()) {
    const selection = buildBidsRun(form, { dataset: bids.dataset.name, output: bids.section.session ? `out/${bids.section.session}` : "out", ...bids.section });
    run = stageBidsCommand(selection, form, bids.dataset, bids.section, state.brainMask?.file ?? null);
  } else {
    run = buildRun(form);
  }
  const script = `#!/usr/bin/env bash\n# Written by ${APP.title} ${APP.version}. Run where histo2mri is installed, next to the input files.\nset -euo pipefail\n${run.command}\n`;
  const commandFile = new File([script], `histo2mri_${run.argv[1]}.sh`, { type: "text/x-shellscript" });
  exported = {
    run,
    results: {
      command: { description: `histo2mri ${run.argv[1]} command`, file: commandFile, kind: "command", viewable: false },
    },
  };
  renderResults();
  $("outputSection").open = true;
  progress.end("Command ready");
  status(`Command ready · mirrored: ${run.mirrored ? "yes" : "no"}`);
  log.log(run.command, "info");
  return {
    artifacts: [{ role: "command", file: commandFile }],
    provenance: { app: APP.id, version: APP.version, argv: run.argv, registration: "not run; the command runs histo2mri outside the browser" },
  };
}

$("runButton").addEventListener("click", () => {
  if (busy) return;
  try {
    exportRun();
  } catch (error) {
    status(error.message, true);
  }
});
$("browserRunButton").addEventListener("click", () => {
  if (busy) return;
  void enqueue(runInBrowser);
});
$("remoteRunButton").addEventListener("click", () => {
  if (busy) return;
  void enqueue(runOnServer);
});
$("cancelButton").addEventListener("click", () => {
  exampleControl.cancel();
  current?.abort();
});

// --- Run in browser: histo2mri v0.2.0 in WebAssembly, off the page's thread. One worker per
// run (src/registration-worker.js) holds the engine and starts the shortlist workers; the footer
// × terminates it, which ends them all and frees the engine's memory, and the form is as before.
function registerOffThread(message, { signal, onProgress }) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL("./registration-worker.js", import.meta.url), { type: "module" });
    registration = thread;
    function settle(then) {
      signal.removeEventListener("abort", abort);
      thread.terminate();
      if (registration === thread) registration = null;
      then();
    }
    function abort() {
      settle(() => reject(signal.reason instanceof Error ? signal.reason : new DOMException("Registration cancelled", "AbortError")));
    }
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    thread.onmessage = ({ data }) => {
      if (data.type === "progress") onProgress(data.event);
      else if (data.type === "done") settle(() => resolve(data));
      else if (data.type === "error") settle(() => reject(new Error(data.message)));
    };
    thread.onerror = (event) => {
      event.preventDefault();
      settle(() => reject(new Error(event.message || "The registration stopped (out of memory?).")));
    };
    thread.postMessage(message);
  });
}

const hex = (buffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
const mib = (bytes) => `${Math.round(bytes / 2 ** 20)} MiB`;

// What the run log records of the inputs: names, sizes and image dimensions, never the data.
function inputSummary() {
  const sized = (entry, extra = {}) => (entry ? { name: entry.file.name, bytes: entry.file.size, ...extra } : null);
  return {
    histology: sized(state.histology, { width: state.histology?.info.width, height: state.histology?.info.height }),
    tissueMask: sized(state.tissueMask, { width: state.tissueMask?.size[0], height: state.tissueMask?.size[1] }),
    mri: sized(state.mri, { dims: state.mri ? Array.from(state.mri.dims) : null }),
    brainMask: preprocessOn() ? null : sized(state.brainMask),
    ...(preprocessOn() && preparedFor() ? { preparedMri: preparedSummaryRecord(preparedFor()) } : {}),
  };
}

async function runInBrowser() {
  const readiness = browserReadiness();
  if (!readiness.ready) {
    status(readiness.reason, true);
    return;
  }
  const form = formState();
  const settings = engineSettings(form);
  const contrastWarning = currentContrastWarning();
  // With preprocessing on, the browser registers to the prepared MRI: one prepared already (here or
  // on a compute server), or one it prepares first (readiness.prepares).
  const raw = state.mri.file;
  let ready = form.preprocessMri ? preparedFor(raw, { allowSimulated: false }) : null;
  const workers = browserWorkerCount(navigator.hardwareConcurrency);
  const workingUm = settings.cleanslide ? cleanslideWorkingUm(settings.pixelSizeUm[0], settings.cleanslide.maxWorkingUm) : null;
  // Preparing first takes the first half of the status bar.
  const share = readiness.prepares ? (fraction) => 0.5 + 0.5 * fraction : (fraction) => fraction;
  let seconds = 0;
  let names = null;
  let runQuality = null;
  try {
    await perform(`${readiness.prepares ? `Preparing ${raw.name}, then registering` : "Registering"} ${state.histology.file.name} in the browser…`, async (signal) => {
      if (readiness.prepares) {
        log.log(`Run in browser: preparing the raw MRI ${raw.name} first; histo2mri 0.2.0 preprocess-mri (ANTs N4 in WebAssembly, SynthSeg 2.0 on WebGPU)`, "info");
        ready = await prepareInBrowser(raw, signal, { from: 0, to: 0.5 });
        // Kept and listed even if the registration then fails: the next run reuses it.
        await syncActiveMri(signal);
        renderResults();
      }
      const files = { histology: state.histology.file, mri: ready ? ready.t1w : state.mri.file, brainMask: ready ? ready.mask : state.brainMask.file };
      if (!settings.cleanslide) files.tissueMask = state.tissueMask.file;
      // With --cleanslide the engine records the raw slide's crop itself.
      const exportMeta = exportMetaFor(files.histology.name, files.mri.name, settings.cleanslide ? null : bids.section?.cleaned?.json, bids.section);
      const { labels, ...meta } = exportMeta;
      names = outputNames(meta.sectionId);
      log.log(`Run in browser: ${files.histology.name} on ${files.mri.name}${workingUm ? `, cleanslide at ${Number(workingUm.toFixed(2))} µm (threshold ${settings.cleanslide.backgroundThreshold})` : ""}, rotation ${settings.mounting.rotationDeg}°, flip "${settings.mounting.flip}", ${workers} shortlist worker(s), labels as ${labels}`, "info");
      const done = await registerOffThread({ type: "run", ...files, settings, exportMeta: meta, workers }, {
        signal,
        onProgress: (event) => {
          const shown = progressOf(event, { workingUm });
          if (shown) progress.setProgress(share(shown.fraction), shown.text);
          if (event.type === "stage" && event.state === "done") {
            log.log(stageLine(event.stage, event.seconds), "info");
            if (event.stage === "cleanslide" && event.info) log.log(cleanslideLine(event.info), "info");
          }
        },
      });
      const { summary, version } = done;
      seconds = summary.timings.total;
      const gridFile = new File([done.grid], names.grid, { type: "application/octet-stream" });
      const memory = performance.memory ? { pageJsHeapUsedBytes: performance.memory.usedJSHeapSize } : {};
      const recordArgs = {
        app: { id: APP.id, title: APP.title, version: APP.version },
        engine: version,
        form,
        exportMeta,
        out: { ...summary, transformGrid: done.grid },
        gridName: names.grid,
        gridSha256: hex(await crypto.subtle.digest("SHA-256", done.grid)),
        workers,
        environment: { userAgent: navigator.userAgent, hardwareConcurrency: navigator.hardwareConcurrency ?? null, crossOriginIsolated: globalThis.crossOriginIsolated ?? false },
        memory,
        inputs: inputSummary(),
      };
      const record = runLog(recordArgs);
      const logFile = new File([`${JSON.stringify(record, null, 2)}\n`], names.log, { type: "application/json" });
      const { results: r, timingsSeconds: t } = record;
      log.log(`Scale ${r.scale.chosen.toFixed(3)} (score ${r.scale.score.toFixed(4)}), patch ${r.patchConfig.patch} px, strides ${r.patchConfig.histologyStride}/${r.patchConfig.mriStride}, z centre ${r.zCenter}, ${r.matches.clean} clean matches, plane tilt ${r.plane.tiltDeg.toFixed(2)}°, folding ${(r.refinement.foldingPct ?? 0).toFixed(3)} %`, "info");
      log.log(`Times: ${t.cleanslide !== undefined ? `cleanslide ${t.cleanslide.toFixed(1)} s, ` : ""}1A ${t["1A"].toFixed(1)} s, 1B ${t["1B"].toFixed(1)} s, 1C ${t["1C"].toFixed(2)} s, 1D ${t["1D"].toFixed(1)} s, export ${t.export.toFixed(2)} s, total ${t.total.toFixed(1)} s; ${workers} worker(s); WebAssembly memory ${mib(summary.memory.mainWasmBytes)} + ${mib(summary.memory.workerWasmBytesMax)} per worker`, "info");
      const nextBrowserRun = {
        results: {
          grid: { description: `Transform grid · ${names.grid}`, file: gridFile, kind: "grid", viewable: false },
          log: { description: `Run log · ${names.log}`, file: logFile, kind: "log", viewable: false },
          ...(ready ? preparedRows(ready) : {}),
        },
        quality: null,
      };
      await openResult(gridFile, signal, { nextBrowserRun, nextRemoteRun: null });
      runQuality = assessRegistrationQuality({ record, grid: result.grid, contrastWarning });
      nextBrowserRun.quality = runQuality;
      const finalRecord = runLog({
        ...recordArgs,
        quality: {
          lowConfidence: runQuality.lowConfidence,
          inliers: runQuality.inliers,
          inliersTotal: runQuality.inliersTotal,
          sheetCorrelation: runQuality.sheetCorrelation,
          inputContrastInverted: runQuality.inputContrastInverted,
          reasons: runQuality.reasons,
        },
      });
      nextBrowserRun.results.log.file = new File([`${JSON.stringify(finalRecord, null, 2)}\n`], names.log, { type: "application/json" });
      if (runQuality.lowConfidence) log.log(runQuality.logMessage, "warning");
      updateResultMessage();
      renderResults();
      $("outputSection").open = true;
    });
    progress.end(runQuality?.lowConfidence ? runQuality.statusMessage : `Registered in ${seconds.toFixed(1)} s`, { success: !runQuality?.lowConfidence });
    if (result.match && !result.match.ok) status(result.match.reason, true);
    else if (runQuality?.lowConfidence) status(runQuality.statusMessage, true);
    else status(`Registered in the browser in ${seconds.toFixed(1)} s · ${names.grid} loaded`);
  } catch (error) {
    progress.end(null, { success: false });
    if (error?.name === "AbortError") status("Registration cancelled");
    else status(`Registration failed: ${error?.message || error}`, true);
  }
}

// --- Run on compute server: histo2mri register in the pinned container on the user's own
// neurodesk-compute server. Progress, elapsed time and the footer × are the shared status bar's;
// the job, image and GPU or CPU mode go to the technical log. The returned grid loads as a
// browser run's does.
const OUTPUT_LABELS = {
  "qc_00_cleanslide_stages.png": "QC 00: cleanslide stages",
  "cleanslide_outputs.png": "cleanslide: outputs",
  "qc_01_preprocessed_inputs.png": "QC 01: preprocessed inputs",
  "qc_02_patch_matches.png": "QC 02: patch matches",
  "qc_03_roi_plane_3d.png": "QC 03: ROI plane (3D)",
  "qc_04_roi_support.png": "QC 04: ROI support",
  "qc_05_initial_surface.png": "QC 05: initial surface",
  "qc_06_refined_sheet.png": "QC 06: refined sheet",
  "qc_07_sheet_in_mri_volume.png": "QC 07: sheet in MRI volume",
  "qc_08_mri_on_histology.png": "QC 08: MRI on histology",
  "qc_09_mri_on_histology_rgb.png": "QC 09: MRI on histology (RGB)",
  "histo_in_mri_space.png": "Single panel: histology in MRI space",
  "mri_on_histo.png": "Single panel: MRI on histology",
  "clean_BF.tif": "cleanslide: cleaned slide",
  "tissue_mask.tif": "cleanslide: tissue mask",
  "clean_BF.json": "cleanslide: sidecar",
  "qc_00_mri_preproc.png": "QC 00: MRI preparation",
  "preproc_T1w.nii.gz": "Prepared MRI",
  "brain_mask.nii.gz": "Brain mask (SynthSeg 2.0)",
  "preproc_T1w.json": "Prepared MRI sidecar",
};

// --- MRI preprocessing (histo2mri --preprocess-mri / preprocess-mri on a compute server). The
// prepared files are kept per raw MRI, named after it, and listed under Output while in use.
const mriStem = (name) => String(name).replace(/\.nii(\.gz)?$/i, "").replace(/_T1w$/i, "").replace(/[^\w.-]+/g, "_") || "mri";

function preparedSummaryRecord(entry) {
  return { t1w: entry.t1w.name, mask: entry.mask.name, measurements: entry.sidecar?.Measurements ?? null, simulated: Boolean(entry.simulated) };
}

/** The Output rows of a prepared MRI: the T1w and mask the registration uses, its sidecar and QC. */
function preparedRows(entry) {
  const sim = entry.simulated ? " (simulated placeholder)" : "";
  const rows = {
    "prepared-mri": { description: `${OUTPUT_LABELS["preproc_T1w.nii.gz"]}${sim} · ${entry.t1w.name}`, file: entry.t1w, kind: "prepared", viewable: false },
    "prepared-mask": { description: `${OUTPUT_LABELS["brain_mask.nii.gz"]}${sim} · ${entry.mask.name}`, file: entry.mask, kind: "prepared", viewable: false },
    "prepared-sidecar": { description: `${OUTPUT_LABELS["preproc_T1w.json"]}${sim} · ${entry.sidecarFile.name}`, file: entry.sidecarFile, kind: "sidecar", viewable: false },
  };
  if (entry.qc) rows["prepared-qc"] = { description: `${OUTPUT_LABELS["qc_00_mri_preproc.png"]}${sim} · ${entry.qc.name}`, file: entry.qc, kind: "prepared", viewable: false };
  else if (entry.buildQc) rows["prepared-qc"] = {
    description: `${OUTPUT_LABELS["qc_00_mri_preproc.png"]}${sim} · ${entry.qcName}`,
    build: entry.buildQc,
    kind: "prepared",
    viewable: false,
  };
  return rows;
}

/**
 * Keep what a compute server prepared from `raw`: read the prepared T1w (it becomes the active
 * MRI) and the mask's header, check both share one grid, and parse the sidecar.
 * @param {File} raw the loaded raw MRI
 * @param {Record<string, File>} files by output name: preproc_T1w.nii.gz, brain_mask.nii.gz,
 *   preproc_T1w.json and optionally qc_00_mri_preproc.png
 */
async function storePrepared(raw, files, signal, { browser = false, simulated = false } = {}) {
  const stem = mriStem(raw.name);
  const named = (file, name) => (file.name === name ? file : new File([file], name, { type: file.type }));
  const t1w = named(files["preproc_T1w.nii.gz"], `${stem}_preproc_T1w.nii.gz`);
  const mask = named(files["brain_mask.nii.gz"], `${stem}_brain_mask.nii.gz`);
  const sidecarFile = named(files["preproc_T1w.json"], `${stem}_preproc_T1w.json`);
  const qc = files["qc_00_mri_preproc.png"] ? named(files["qc_00_mri_preproc.png"], `${stem}_qc_00_mri_preproc.png`) : null;
  const sidecarText = (await sidecarFile.text()).trim();
  let sidecar = null;
  try {
    sidecar = JSON.parse(sidecarText);
  } catch {
    log.log(`${sidecarFile.name} is not valid JSON; its measurements are not shown`, "warning");
  }
  const mri = await readMri(t1w, signal);
  const maskHeader = await readNiftiHeader(mask);
  if (!sameVoxelGrid(mri.header, maskHeader)) throw new Error(`${mask.name} is not on the grid of ${t1w.name}.`);
  const isSimulated = Boolean(simulated || sidecar?.Simulated);
  const entry = { t1w, mask, sidecarFile, qc, sidecar, mri, maskHeader, simulated: isSimulated };
  if (browser) {
    entry.qcName = `${stem}_qc_00_mri_preproc.png`;
    entry.buildQc = async (downloadSignal) => {
      const { buildMriPreprocessQc } = await import("./mri-preprocess-qc.js");
      entry.qc ??= await buildMriPreprocessQc(mri, mask, entry.qcName, downloadSignal);
      return entry.qc;
    };
  }
  prepared.set(raw, entry);
  log.log(`${raw.name}: ${preparedSummary(entry)}${isSimulated ? " (the raw MRI and its nonzero voxels)" : ""}`, isSimulated ? "warning" : "info");
  return entry;
}

// The brain-mask field: hidden while histo2mri makes the mask, and in BIDS mode while the
// dataset's own mask is used.
function syncBrainMaskGroup() {
  const bidsMask = bids.enabled() && (!bids.section || bids.section.hasBrainMask);
  $("brainMaskGroup").hidden = preprocessOn() || bidsMask;
  $("brainMaskGroup").inert = $("brainMaskGroup").hidden;
}

/**
 * Where Preprocess MRI runs: on a connected compute server that advertises preprocess-mri, else in
 * this browser when its check passed. Otherwise the reason, which says what to do instead, and its
 * detail for the tooltip.
 */
function preprocessRoute() {
  const raw = state.mri?.file ?? null;
  const server = preprocessReadiness(raw, connection.client ? connection.info : null);
  if (server.ready) return { route: "server", ready: true, reason: null };
  if (!raw || !NIFTI.test(raw.name)) return { route: null, ready: false, reason: server.reason };
  const browser = browserPrepFor(raw);
  if (browser?.ok) return { route: "browser", ready: true, reason: null };
  return { route: null, ready: false, reason: browser ? browser.reason : PREPROCESS_FIRST, detail: browser?.detail };
}

/** The line under the checkbox (at most 90 characters with its icon) and the icon's tooltip, if any. */
function preprocessHint() {
  if (!preprocessOn()) return { text: "" };
  const entry = preparedFor();
  if (entry) return preparedHint(entry);
  const { ready, reason, detail } = preprocessRoute();
  return ready ? { text: "" } : { text: reason, detail };
}

function updatePreprocess() {
  const on = preprocessOn();
  const readiness = preprocessRoute();
  const button = $("preprocessMriButton");
  button.hidden = !on;
  button.disabled = busy || !on || !readiness.ready;
  button.textContent = readiness.route === "server"
    ? "Preprocess MRI on compute server"
    : readiness.route === "browser"
      ? "Preprocess MRI in browser"
      : "Preprocess MRI";
  button.title = readiness.route === "browser"
    ? "Runs in this browser: N4 (WebAssembly) and SynthSeg 2.0 (WebGPU; its 53 MB model is downloaded on first use)"
    : readiness.route === "server" && connection.client
      ? `Uploads the raw MRI to ${new URL(connection.client.baseUrl).host} for histo2mri preprocess-mri`
      : "";
  showHint("preprocessMriHint", preprocessHint());
  const section = bids.enabled() ? bids.section : null;
  let note = "";
  if (on && section && !section.hasBrainMask) note = "No brain mask in BIDS; MRI preprocessing enabled (uncheck to load a mask manually).";
  else if (on && section?.hasBrainMask) note = "A new brain mask will be made; the dataset's brain mask is not used.";
  $("preprocessMriNote").hidden = !note;
  $("preprocessMriNote").textContent = note;
}

// Preprocess MRI: histo2mri preprocess-mri on the connected server, or in this browser, for the
// loaded raw MRI.
async function runPreprocess() {
  const readiness = preprocessRoute();
  if (!preprocessOn() || !readiness.ready) {
    status(readiness.reason || "Turn on MRI preprocessing first.", true);
    return;
  }
  if (readiness.route === "browser") return preprocessHere();
  const raw = state.mri.file;
  const client = connection.client;
  const tool = remoteTool(connection.info);
  const engine = createRemoteEngine({ client, toolInfo: tool });
  const host = new URL(client.baseUrl).host;
  const stem = mriStem(raw.name);
  log.log(`Preprocess MRI: ${raw.name} at ${host}; histo2mri ${tool.version} preprocess-mri, ${tool.image}${connection.info.simulated ? "; simulated server" : ""}`, "info");
  const started = performance.now();
  let entry = null;
  let simulated = false;
  try {
    await perform(`Uploading ${raw.name} to ${host}…`, async (signal) => {
      signal.addEventListener("abort", () => status("Cancelling the compute server job…"), { once: true });
      const job = engine.preparePreprocess(raw);
      log.log(`Job spec: ${JSON.stringify(job.spec)}`, "info");
      const outcome = await engine.start(job, {
        sectionId: stem,
        signal,
        onProgress: ({ fraction, message }) => progress.setProgress(fraction, message),
        onLog: (line, level) => log.log(line, level),
      });
      simulated = outcome.simulated;
      const files = Object.fromEntries(outcome.outputs.filter((output) => output.file).map((output) => [output.name, output.file]));
      entry = await storePrepared(raw, files, signal, { simulated });
      log.log(`Job ${outcome.job.id} ${simulated ? "finished in simulated mode" : "succeeded"}: ${outcome.outputs.map((output) => output.fileName).join(", ")}`, simulated ? "warning" : "info");
      await syncActiveMri(signal);
      renderResults();
      $("outputSection").open = true;
    });
    const seconds = (performance.now() - started) / 1000;
    progress.end(`MRI prepared on ${host} in ${seconds.toFixed(1)} s`);
    status(simulated ? `Simulated MRI preparation from ${host} loaded · the server did not run N4 or SynthSeg` : `MRI prepared on ${host} in ${seconds.toFixed(1)} s · ${preparedSummary(entry)}`);
  } catch (error) {
    progress.end(null, { success: false });
    if (error?.name === "AbortError") status("MRI preprocessing cancelled");
    else {
      status(remoteErrorText("MRI preprocessing", error), true);
      if (error?.job?.error) log.log(JSON.stringify(error.job.error), "error");
    }
  }
}

// --- MRI preprocessing in this browser (src/mri-preprocess-worker.js): one worker per run, with N4
// in a nested worker of its own. The footer × terminates it, which frees N4's, SynthSeg's and the
// module's memory and the GPU session; it is terminated when done too, before any registration.
function preprocessOffThread(file, { signal, onProgress, onLog }) {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL("./mri-preprocess-worker.js", import.meta.url), { type: "module" });
    function settle(then) {
      signal.removeEventListener("abort", abort);
      thread.terminate();
      then();
    }
    function abort() {
      settle(() => reject(signal.reason instanceof Error ? signal.reason : new DOMException("MRI preprocessing cancelled", "AbortError")));
    }
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    thread.onmessage = ({ data }) => {
      if (data.type === "progress") onProgress(data.fraction, data.message);
      else if (data.type === "log") onLog(data.line);
      else if (data.type === "done") settle(() => resolve(data));
      else if (data.type === "error") settle(() => reject(new Error(data.message)));
    };
    thread.onerror = (event) => {
      event.preventDefault();
      settle(() => reject(new Error(event.message || "MRI preprocessing stopped (out of memory?).")));
    };
    thread.postMessage({ type: "run", file, app: `${APP.title} ${APP.version}` });
  });
}

/**
 * Prepare `raw` in this browser and keep it as a compute server's preparation is kept: the files
 * are listed under Output, zipped with Download all and reused by every section of this MRI.
 * Progress runs from `from` to `to` of the status bar.
 */
async function prepareInBrowser(raw, signal, { from = 0, to = 1 } = {}) {
  const started = performance.now();
  const done = await preprocessOffThread(raw, {
    signal,
    onProgress: (fraction, message) => progress.setProgress(from + (to - from) * fraction, `Preparing the MRI · ${message}`),
    onLog: (line) => log.log(line, "info"),
  });
  const files = {
    "preproc_T1w.nii.gz": new File([done.t1w], "preproc_T1w.nii.gz", { type: "application/gzip" }),
    "brain_mask.nii.gz": new File([done.mask], "brain_mask.nii.gz", { type: "application/gzip" }),
    "preproc_T1w.json": new File([`${JSON.stringify(done.sidecar, null, 2)}\n`], "preproc_T1w.json", { type: "application/json" }),
  };
  const m = done.measurements;
  log.log(`MRI prepared in the browser in ${((performance.now() - started) / 1000).toFixed(1)} s (N4 ${m.n4_sec} s, SynthSeg 2.0 ${m.synthseg_sec} s): crop ${m.crop_size_xyz.join("×")} from voxel ${m.crop_index_xyz.join(",")}${m.resampled_isotropic ? ", resampled isotropic" : ""}; histo2mri module memory ${Math.round(done.memory.histo2mriWasmBytes / 2 ** 20)} MiB`, "info");
  return storePrepared(raw, files, signal, { browser: true });
}

async function preprocessHere() {
  const raw = state.mri.file;
  log.log(`Preprocess MRI: ${raw.name} in this browser; histo2mri 0.2.0 preprocess-mri (ANTs N4 in WebAssembly, SynthSeg 2.0 on WebGPU)`, "info");
  const started = performance.now();
  let entry = null;
  try {
    await perform(`Preparing ${raw.name} in the browser…`, async (signal) => {
      entry = await prepareInBrowser(raw, signal);
      await syncActiveMri(signal);
      renderResults();
      $("outputSection").open = true;
    });
    const seconds = (performance.now() - started) / 1000;
    progress.end(`MRI prepared in the browser in ${seconds.toFixed(1)} s`);
    status(`MRI prepared in the browser in ${seconds.toFixed(1)} s · ${preparedSummary(entry)}`);
  } catch (error) {
    progress.end(null, { success: false });
    if (error?.name === "AbortError") status("MRI preprocessing cancelled");
    else status(`MRI preprocessing failed: ${error?.message || error}`, true);
  }
}

async function runOnServer() {
  const readiness = remoteReadiness();
  const client = connection.client;
  if (!readiness.ready || !client) {
    status(readiness.reason || "Connect to a compute server first.", true);
    return;
  }
  const info = connection.info;
  const tool = remoteTool(info);
  const engine = createRemoteEngine({ client, toolInfo: tool });
  const { form, files, prepared: ready } = remoteCase();
  const raw = state.mri.file;
  const { sectionId } = exportMetaFor(files.histo.name, files.mri.name, null, bids.section);
  const host = new URL(client.baseUrl).host;
  const how = ready ? `, reusing the prepared MRI ${ready.t1w.name}` : form.preprocessMri ? ", preparing the raw MRI first (--preprocess-mri)" : "";
  log.log(`Run on compute server: ${files.histo.name} on ${files.mri.name} at ${host}${how}; histo2mri ${tool.version}, ${tool.image}; ${serverMode(info)}${info.simulated ? "; simulated server" : ""}`, "info");
  const started = performance.now();
  let outcome = null;
  try {
    await perform(`Uploading ${files.histo.name} to ${host}…`, async (signal) => {
      signal.addEventListener("abort", () => status("Cancelling the compute server job…"), { once: true });
      const job = await engine.prepare(form, files);
      log.log(`Job spec: ${JSON.stringify(job.spec)}`, "info");
      outcome = await engine.start(job, {
        sectionId,
        signal,
        onProgress: ({ fraction, message }) => progress.setProgress(fraction, message),
        onLog: (line, level) => log.log(line, level),
      });
      const jobId = outcome.job.id;
      // The server prepared the raw MRI: keep it (it is what the grid is on) and view on it.
      let entry = ready;
      if (form.preprocessMri) {
        const made = Object.fromEntries(outcome.outputs.filter((output) => output.file).map((output) => [output.name, output.file]));
        entry = await storePrepared(raw, made, signal, { simulated: outcome.simulated });
        await syncActiveMri(signal);
      }
      const rows = {
        grid: { description: `Transform grid${outcome.simulated ? " (simulated placeholder)" : ""} · ${outcome.grid.name}`, file: outcome.grid, kind: "grid", viewable: false },
        log: { description: `Compute server log · ${outcome.log.name}`, file: outcome.log, kind: "log", viewable: false },
        ...(entry ? preparedRows(entry) : {}),
      };
      for (const output of outcome.outputs) {
        // Listed once, as the kept prepared files.
        if (entry && (PREPARED_OUTPUT_NAMES.includes(output.name) || (output.name === "qc_00_mri_preproc.png" && entry.qc))) continue;
        const label = OUTPUT_LABELS[output.name] ?? output.name;
        const later = output.file ? "" : `, ${Math.round(output.bytes / 2 ** 20)} MiB on the server`;
        rows[`remote-${output.name.replace(/[^\w]+/g, "-")}`] = {
          description: `${label} · ${output.fileName}${later}`,
          file: output.file,
          remote: output.file ? null : { engine, jobId, output },
          kind: "remote-output",
          viewable: false,
        };
      }
      log.log(`Job ${jobId} ${outcome.simulated ? "finished in simulated mode" : "succeeded"}: ${[outcome.grid, outcome.log, ...outcome.outputs].map((file) => file.name ?? file.fileName).join(", ")}`, outcome.simulated ? "warning" : "info");
      await openResult(outcome.grid, signal, { nextBrowserRun: null, nextRemoteRun: { results: rows } });
      renderResults();
      $("outputSection").open = true;
    });
    const seconds = (performance.now() - started) / 1000;
    progress.end(`Registered on ${host} in ${seconds.toFixed(1)} s`);
    if (result.match && !result.match.ok) status(result.match.reason, true);
    else if (outcome.simulated) status(`Simulated result from ${host} loaded · the server did not run histo2mri`);
    else status(`Registered on ${host} in ${seconds.toFixed(1)} s · ${outcome.grid.name} loaded`);
  } catch (error) {
    progress.end(null, { success: false });
    if (error?.name === "AbortError") status("Compute server run cancelled");
    else {
      status(remoteErrorText("Compute server run", error), true);
      if (error?.job?.error) log.log(JSON.stringify(error.job.error), "error");
    }
  }
}

// The sheet exports at MRI resolution, written when their Download is pressed and then let go.
function buildMriOnSheet() {
  const { grid } = result;
  const name = sheetExportNames({ sectionId: currentSectionId() }).mri;
  const file = new File([mriOnSheetTiff(grid)], name, { type: "image/tiff" });
  const pixel = sheetPixelSizeMm(grid);
  log.log(`MRI on registered sheet ${name}: ${grid.width}×${grid.height} px of ${formatMm(pixel.x)} × ${formatMm(pixel.y)} mm, 8-bit greyscale (1st–99th percentiles), 0 off the sheet`, "info");
  return file;
}

function buildHistoOnSheet() {
  const { grid } = result;
  const name = sheetExportNames({ sectionId: currentSectionId() }).histo;
  const { bytes, rgb } = histoOnSheetTiff(grid, result.stain?.colours ?? null);
  const pixel = sheetPixelSizeMm(grid);
  log.log(`Histology on registered sheet ${name}: ${grid.width}×${grid.height} px of ${formatMm(pixel.x)} × ${formatMm(pixel.y)} mm, ${rgb ? `8-bit RGB stain colour from ${result.stain.name}` : "8-bit greyscale (1st–99th percentiles)"}, 0 off the sheet`, "info");
  return new File([bytes], name, { type: "image/tiff" });
}

async function downloadBuilt(item) {
  if (busy) return;
  try {
    let file;
    await perform(`Writing ${item.description.split(" · ").pop()}…`, async (signal) => {
      await yieldToPaint();
      signal.throwIfAborted();
      file = await item.build(signal);
      signal.throwIfAborted();
    });
    downloadFile(file);
    progress.end();
    status(`${file.name} downloaded · ${(file.size / 2 ** 20).toFixed(1)} MiB`);
  } catch (error) {
    progress.end(null, { success: false });
    if (error?.name === "AbortError") status("Download cancelled");
    else status(`The export failed: ${error?.message || error}`, true);
  }
}

// An output left on the server because of its size, fetched when its Download is pressed.
async function downloadFromServer(item) {
  if (busy || !item.remote) return;
  const { engine, jobId, output } = item.remote;
  try {
    await enqueue(() => perform(`Downloading ${output.fileName}…`, async (signal) => {
      item.file = await engine.download(jobId, output, { signal });
    }));
    progress.end(`${output.fileName} downloaded`);
    downloadFile(item.file);
  } catch (error) {
    loadFailed(error);
  }
}

// --- Drawing: the MRI slice and the mounted section, letterboxed with edge labels.
function token(name) {
  return getComputedStyle($("viewer")).getPropertyValue(name).trim();
}

function prepareCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
  const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext("2d");
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, width, height);
  return { context, width, height, ratio };
}

// The largest rectangle of this aspect that fits, leaving room for the edge labels.
function fit(width, height, contentWidth, contentHeight, margin) {
  const scale = Math.min((width - 2 * margin) / contentWidth, (height - 2 * margin) / contentHeight);
  const w = contentWidth * scale;
  const h = contentHeight * scale;
  return { x: (width - w) / 2, y: (height - h) / 2, w, h, scale };
}

function drawLabels(context, box, labels, ratio) {
  const size = 12 * ratio;
  context.font = `600 ${size}px Inter, system-ui, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  const half = size * 0.8;
  const places = {
    left: [Math.max(half, box.x - half - 2 * ratio), box.y + box.h / 2],
    right: [Math.min(context.canvas.width - half, box.x + box.w + half + 2 * ratio), box.y + box.h / 2],
    top: [box.x + box.w / 2, Math.max(half, box.y - half - 2 * ratio)],
    bottom: [box.x + box.w / 2, Math.min(context.canvas.height - half, box.y + box.h + half + 2 * ratio)],
  };
  for (const [edge, letter] of Object.entries(labels)) {
    const [x, y] = places[edge];
    context.fillStyle = token("--nd-color-surface");
    context.fillRect(x - half, y - half, 2 * half, 2 * half);
    context.fillStyle = token("--nd-color-text");
    context.fillText(letter, x, y);
  }
}

function sliceImage(slice, [low, high]) {
  const canvas = document.createElement("canvas");
  canvas.width = slice.width;
  canvas.height = slice.height;
  const context = canvas.getContext("2d");
  const image = context.createImageData(slice.width, slice.height);
  const scale = 255 / (high - low);
  for (let i = 0; i < slice.data.length; i++) {
    const value = Math.max(0, Math.min(255, (slice.data[i] - low) * scale));
    image.data[4 * i] = value;
    image.data[4 * i + 1] = value;
    image.data[4 * i + 2] = value;
    image.data[4 * i + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function drawMri() {
  if (mohView()) return;
  if (sheetView()) {
    drawSheet();
    return;
  }
  $("mriSlice").setAttribute("aria-label", "MRI slice in the cutting plane");
  $("mriPanelTitle").textContent = geometry ? `MRI ${$("orientation").value} slice` : "MRI slice";
  const { context, width, height, ratio } = prepareCanvas($("mriSlice"));
  if (!activeMri() || !geometry) return;
  const z = Number($("sliceIndex").value);
  const slice = extractSlice(activeMri().data, activeMri().dims, geometry, z);
  const box = fit(width, height, slice.width * geometry.spacing[0], slice.height * geometry.spacing[1], 22 * ratio);
  context.imageSmoothingEnabled = false;
  context.drawImage(sliceImage(slice, activeMri().range), box.x, box.y, box.w, box.h);
  drawLabels(context, box, edgeLabels(geometry), ratio);
}

let previewCanvas = null;
let previewSource = null;
function histologyCanvas(image) {
  if (previewSource === image) return previewCanvas;
  previewCanvas = document.createElement("canvas");
  previewCanvas.width = image.width;
  previewCanvas.height = image.height;
  previewCanvas.getContext("2d").putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
  previewSource = image;
  return previewCanvas;
}

// The cleaning preview (src/clean-preview.js) of the section's preview at the current threshold
// and pixel size. The first one for a preview is made at once; later ones (a threshold being
// typed) wait for a pause, and the panel keeps the previous one meanwhile. The file and its
// preview are only read.
const CLEAN_DELAY_MS = 150;
const cleaned = { preview: null, key: "", result: null, timer: 0 };
function cleaningInputs() {
  const threshold = parseBackgroundThreshold($("threshold").value);
  const pixel = parsePixelSize($("pixelSize").value).values;
  if (threshold.error) return { problem: "needs a valid threshold" };
  if (!pixel || pixel.length !== 1) return { problem: "needs one pixel size" };
  return { threshold: threshold.value === "auto" ? "auto" : Number(threshold.value), pixelUm: pixel[0] };
}

function computeCleaning(section, inputs, key) {
  const started = performance.now();
  const result = cleanPreview(section.preview, { pixelUm: inputs.pixelUm, fullWidth: section.width, fullHeight: section.height, threshold: inputs.threshold });
  // One image object per style, so the drawn canvas is reused across redraws.
  result.images = Object.fromEntries(["rgb", "grey"].map((style) => [style, { width: result.width, height: result.height, data: result[style] }]));
  Object.assign(cleaned, { preview: section.preview, key, result });
  const { info } = result;
  log.log(`Cleaning preview: threshold ${info.backgroundThreshold}${inputs.threshold === "auto" ? " (auto)" : ""}, ${info.previewPixelUm.toFixed(1)} µm preview pixels, tissue ${info.maskAreaPx} px, crop ${result.width}×${result.height} from ${result.origin.join(",")}, ${Math.round(performance.now() - started)} ms`, "info");
  return result;
}

function cleaningFor(section) {
  const inputs = cleaningInputs();
  if (inputs.problem) return { problem: inputs.problem };
  const key = `${inputs.threshold}|${inputs.pixelUm}`;
  if (cleaned.preview === section.preview && cleaned.key === key) return { result: cleaned.result };
  clearTimeout(cleaned.timer);
  if (cleaned.preview !== section.preview) return { result: computeCleaning(section, inputs, key) };
  cleaned.timer = setTimeout(() => {
    if (state.histology?.info === section && $("cleanslide").checked) {
      computeCleaning(section, inputs, key);
      drawHistology();
    }
  }, CLEAN_DELAY_MS);
  return { result: cleaned.result };
}

const CLEAN_LABELS = { rgb: "cleaned RGB", grey: "inverted grey" };
function drawHistology() {
  // In the sheet view drawMri paints both panels; the MRI on histology view hides both.
  if (sheetView() || mohView()) return;
  $("histologyPreview").setAttribute("aria-label", "Histology after rotation and flip");
  const { context, width, height, ratio } = prepareCanvas($("histologyPreview"));
  const section = state.histology?.info;
  const parts = [];
  if (rotationValue() === null) parts.push("rotation");
  if (flipValue() === null) parts.push("flip");
  const unset = section && parts.length ? ` · ${parts.join(", ")} not set` : "";
  // With --cleanslide the panel shows the approximate cleaned section; raw otherwise.
  const style = $("cleanslide").checked ? $("cleanView").value : "raw";
  let image = section?.preview ?? null;
  let title = "Histology as mounted";
  delete $("histologyPreview").dataset.cleanThreshold;
  if (image && style !== "raw") {
    let cleaning;
    try {
      cleaning = cleaningFor(section);
    } catch (error) {
      cleaning = { problem: "failed (see the log)" };
      log.log(`Cleaning preview: ${error.message}`, "error");
    }
    if (cleaning.result) {
      image = cleaning.result.images[style];
      title = `Cleaning preview (approx.) · ${CLEAN_LABELS[style]}`;
      $("histologyPreview").dataset.cleanThreshold = String(cleaning.result.info.backgroundThreshold);
    } else {
      title = `Cleaning preview ${cleaning.problem} · raw slide shown`;
    }
  }
  $("histologyPanelTitle").textContent = `${title}${unset}`;
  if (!image) return;
  const pixel = parsePixelSize($("pixelSize").value).values ?? [1];
  const [sx, sy = sx] = pixel;
  const degrees = rotationValue() ?? 0;
  const flip = flipValue() ?? "";
  // The image's extent in slide pixels: the preview is downsampled, the cleaned one also cropped.
  const physicalWidth = image.width * (section.width / section.preview.width) * sx;
  const physicalHeight = image.height * (section.height / section.preview.height) * sy;
  const [extentWidth, extentHeight] = rotatedExtent(physicalWidth, physicalHeight, degrees);
  const box = fit(width, height, extentWidth, extentHeight, 22 * ratio);
  // Rotation first (counter-clockwise on screen), then the flip: the order histo2mri applies.
  context.save();
  context.translate(box.x + box.w / 2, box.y + box.h / 2);
  context.scale(flip.includes("x") ? -1 : 1, flip.includes("y") ? -1 : 1);
  context.rotate((-degrees * Math.PI) / 180);
  const drawWidth = physicalWidth * box.scale;
  const drawHeight = physicalHeight * box.scale;
  context.drawImage(histologyCanvas(image), -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
  context.restore();
  if (geometry) drawLabels(context, box, edgeLabels(geometry), ratio);
}

new ResizeObserver(() => {
  drawMri();
  drawHistology();
}).observe(document.querySelector(".nd-viewer-panel-grid"));

// --- The 3D panel: the MRI with the histology over it. Every change to the
// panel's volumes runs in one queue, so a reload and an overlay never interleave.
let viewerQueue = Promise.resolve();
function inViewer(task) {
  const run = viewerQueue.then(task);
  viewerQueue = run.catch(() => {});
  return run;
}

function showVolumes(signal) {
  return inViewer(async () => {
    roles.mri = roles.overlay = null;
    const mri = activeMri();
    shownMri = mri;
    if (!mri) {
      if (attached) await viewer.removeAllVolumes?.();
      await buildOverlay();
      return;
    }
    await viewerReady();
    // Only the MRI (the prepared one after MRI preprocessing): no brain mask is drawn.
    await viewer.loadVolumes([{ url: mri.file, name: mri.file.name, colormap: "gray" }]);
    roles.mri = viewer.volumes[0] ?? null;
    if (mriOpacity < 1) await viewer.setVolume(volumeIndex(roles.mri), { opacity: mriOpacity });
    signal?.throwIfAborted();
    syncCrosshair();
    await buildOverlay();
  });
}

// Set while the app itself moves the crosshair, so its locationChange is not fed back to the slider.
let movingCrosshair = false;
function moveCrosshair(voxel, affine = baseAffine()) {
  movingCrosshair = true;
  try {
    viewer.crosshairPos = viewer.model.mm2scene(voxelToWorld(affine, voxel));
  } catch (error) {
    log.log(`Crosshair not moved: ${error.message}`, "warning");
  } finally {
    movingCrosshair = false;
  }
}

// A crosshair moved in the 3D panel moves the slider to its slice along the cutting axis. NiiVue's
// own `vox` counts voxels of its RAS-reoriented copy, so the location's mm is mapped back to the
// stored voxel through the affine the crosshair is placed with. The slider does not move the
// crosshair back.
function followCrosshair(location) {
  const mm = location?.mm;
  if (movingCrosshair || !activeMri() || !location?.vox || !mm || mm.length < 3) return;
  const active = activeSliceGeometry();
  if (!active) return;
  const ijk = worldToVoxel(baseAffine(), Array.from(mm).slice(0, 3).map(Number));
  if (!ijk?.every(Number.isFinite)) return;
  const depth = active.size[2];
  const z = Math.min(depth - 1, Math.max(0, Math.round(sliceFromVoxel(active, activeMri().dims, ijk))));
  const slider = $("sliceIndex");
  if (z === Number(slider.value)) return;
  slider.value = String(z);
  showSlice();
}

// The voxel-to-world matrix NiiVue placed the MRI with (it may read qform where the file
// parser reads sform); the overlay copies it, so both sit on the same voxels.
function baseAffine() {
  const affine = roles.mri?.hdr?.affine;
  const rows = affine?.length === 4 ? Array.from(affine, (row) => Array.from(row, Number)) : null;
  return rows?.every((row) => row.length === 4 && row.every(Number.isFinite)) ? rows : Array.from(activeMri().affine, (row) => Array.from(row));
}

// The crosshair goes to the slider's slice, at the sheet's in-plane centre when the run's sheet is
// shown on its MRI and at the slice centre otherwise.
function syncCrosshair() {
  const active = activeSliceGeometry();
  if (!active || !activeMri() || !attached || !viewer.volumes.length) return;
  const [width, height] = active.size;
  const [x, y] = matchedSheet() && result.centre ? result.centre : [(width - 1) / 2, (height - 1) / 2];
  moveCrosshair(voxelIndex(active, activeMri().dims, x, y, Number($("sliceIndex").value)));
}

// --- Registration result: the transform grid, its 2D sheet, and the histology in the 3D panel.
const RESULT_CONTROLS = ["panelView", "sheetMode", "sheetWeight", "checkerTile", "mriOpacity", "overlayColour", "mohMode", "mohOpacity", "mohChecker", "mohWindowMin", "mohWindowMax", "mohReset"];
// The 2D sheet opens on the checkerboard, as histo2mri's own QC does.
const DEFAULT_SHEET_MODE = "checkerboard";
const SHEET_LABELS = { blend: "Blend", checkerboard: "Checkerboard", mri: "MRI" };

// The transform grid is unpacked and the sheet rasterised in a worker; each request is answered once.
let worker = null;
let requests = 0;
const pending = new Map();
function callWorker(message, transfer = []) {
  if (!worker) {
    worker = new Worker(new URL("./result-worker.js", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => {
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      if (data.error) request.reject(new Error(data.error));
      else request.resolve(data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      for (const request of pending.values()) request.reject(new Error(event.message || "The result reader stopped."));
      pending.clear();
      worker?.terminate();
      worker = null;
    };
  }
  const id = ++requests;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...message, id }, transfer);
  });
}

function checkerTile() {
  const value = Number($("checkerTile").value);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : CHECKER_TILE;
}

function sheetView() {
  return Boolean(result.grid) && $("panelView").value === "sheet";
}

// "Histology on MRI" (the registered sheet) or "MRI on histology": the views of a loaded result.
function resultView() {
  return Boolean(result.grid) && ["sheet", "mri-on-histo"].includes($("panelView").value);
}

function mohView() {
  return Boolean(result.grid) && $("panelView").value === "mri-on-histo";
}

const shortName = (name, max = 48) => (name.length > max ? `${name.slice(0, max - 1)}…` : name);

async function openResult(file, signal, { nextBrowserRun = null, nextRemoteRun = null } = {}) {
  if (!file.size) throw new Error(`${file.name} is empty.`);
  const buffer = await file.arrayBuffer();
  signal?.throwIfAborted();
  const { grid } = await callWorker({ type: "read", buffer }, [buffer]);
  signal?.throwIfAborted();
  browserRun = nextBrowserRun;
  remoteRun = nextRemoteRun;
  mohExport = null;
  mohAuto = null;
  mohSourceCache = null;
  Object.assign(result, { file, grid, match: null, mriGrey: mriGrey(grid), stain: null, grey: null, centre: sheetCentre(grid), span: sheetSliceSpan(grid) });
  showInfo("resultInfo", `${file.name} · v${grid.version} · ${grid.orientation} · ${grid.validCount} sheet pixels`);
  $("clearResult").hidden = false;
  resultField.setHasFiles(true);
  resultField.setText(file.name);
  reportFiles(resultField.input, file);
  $("resultControls").hidden = false;
  $("resultSection").open = true;
  $("panelView").value = "sheet";
  $("sheetMode").value = DEFAULT_SHEET_MODE;
  $("mohMode").value = DEFAULT_MOH_MODE;
  applyMohSettings();
  $("overlayColour").value = "grey";
  colourChosen = false;
  log.log(`${file.name}: ${grid.orientation} run of ${grid.histoSource || "a section"} on ${grid.mriSource || "an MRI"}; canvas ${grid.width}×${grid.height}, MRI ${grid.mriSize.join("×")}`, "info");
  await updateStain({ redraw: false });
  updateSheetControls();
  // A grid alone already has downloads: the sheet at MRI resolution.
  renderResults();
  $("outputSection").open = true;
  changed();
  await refreshOverlay();
}

// Runs in the queue, as clearInput does.
async function clearResult({ keepPrepared = false } = {}) {
  Object.assign(result, { file: null, grid: null, match: null, mriGrey: null, stain: null, grey: null, centre: null, span: null });
  // Every Output row goes with the result, including the preparation for this MRI.
  if (!keepPrepared) prepared.delete(state.mri?.file);
  result.overlay = null;
  exported = null;
  browserRun = null;
  remoteRun = null;
  mohExport = null;
  mohAuto = null;
  mohSourceCache = null;
  showInfo("resultInfo", null);
  $("clearResult").hidden = true;
  resultField.setHasFiles(false);
  resultField.setText(RESULT_TEXT);
  reportFiles(resultField.input, null);
  $("resultControls").hidden = true;
  $("sheetMode").value = DEFAULT_SHEET_MODE;
  $("mohMode").value = DEFAULT_MOH_MODE;
  applyMohSettings();
  $("overlayColour").value = "grey";
  colourChosen = false;
  setMriOpacity(1);
  updateColourOptions();
  updateResultMessage();
  updateSheetControls();
  renderResults();
  changed();
  await syncActiveMri();
  void refreshOverlay();
  loaded("Result removed");
}
$("clearResult").addEventListener("click", () => {
  activeClear += 1;
  reportFiles(resultField.input, null, { cancelPending: true });
  void enqueue(async () => {
    try {
      await clearResult();
    } finally {
      activeClear -= 1;
      if (!activeClear && !activeLoad && !waitingLoads) failures.length = 0;
    }
  }).catch((error) => status(error.message, true));
});

// Histology colours per canvas pixel: the stain when a matching colour slide is loaded, else grey
// (inverted when the Colour menu asks for it).
function resultColours() {
  if ($("overlayColour").value === "stain" && result.stain) return result.stain.colours;
  const invert = $("overlayColour").value === "grey-inverted";
  if (result.grey?.invert !== invert) result.grey = { invert, colours: greyColours(result.grid, { invert }) };
  return result.grey.colours;
}

// Stain colour needs the run's slide in colour: the histology section itself, when it is the colour
// slide (the raw one is recognised by its size and placed with crop_origin_xy).
const colourImages = new WeakMap();
async function updateStain({ redraw = true } = {}) {
  const before = result.stain;
  result.stain = null;
  if (result.grid) {
    const sources = [];
    const colour = cleanRgb;
    if (colour) {
      try {
        colour.info ??= await readHistologyOffThread(colour.file, { signal: current?.signal });
        if (colour !== cleanRgb || !result.grid) return;
        sources.push({ name: colour.file.name, info: colour.info });
      } catch (error) {
        if (error.name === "AbortError") throw error;
        log.log(`Colour overlay unavailable: ${error.message}`, "warning");
      }
    }
    if (state.histology?.info.preview) sources.push({ name: state.histology.file.name, info: state.histology.info });
    for (const { name, info } of sources) {
      if (!info?.preview) continue;
      if (!colourImages.has(info.preview)) colourImages.set(info.preview, isColourImage(info.preview.data));
      if (!colourImages.get(info.preview)) continue;
      const stain = stainColours(result.grid, info);
      if (stain.coverage < 0.9) {
        log.log(`${name}: only ${(stain.coverage * 100).toFixed(1)}% of the sheet falls on it, so it is not the run's slide`, "warning");
        continue;
      }
      result.stain = { ...stain, name };
      log.log(`Stain colour from ${name} (${stain.frame}; ${(stain.coverage * 100).toFixed(1)}% of the sheet)`, "info");
      break;
    }
  }
  updateColourOptions();
  if (redraw && result.grid && before !== result.stain) {
    drawMri();
    drawHistology();
    await refreshOverlay();
  }
}

function updateColourOptions() {
  const select = $("overlayColour");
  select.querySelector('option[value="stain"]').disabled = !result.stain;
  if (!result.stain && select.value === "stain") select.value = "grey";
  else if (result.stain && !colourChosen) select.value = "stain";
  $("colourHint").hidden = !result.grid;
  $("colourHint").textContent = result.stain ? `Stain from ${shortName(result.stain.name)}` : "Load the run's colour slide as the histology section for stain colour.";
}

function updateResultMessage() {
  const message = $("resultMessage");
  let text = "";
  let kind = "warning";
  if (result.grid && !activeMri()) text = `Load the run's MRI (${shortName(result.grid.mriSource || "T1w", 40)}) to see it in 3D.`;
  else if (result.grid && result.match && !result.match.ok) {
    text = preparedMriSource(result.grid)
      ? "The run used a prepared MRI: load its preproc_T1w.nii.gz, or turn on MRI preprocessing."
      : "This is not the run's MRI, so the 3D overlay is off. See the log.";
    kind = "error";
  } else if (result.grid && browserRun?.quality?.lowConfidence) {
    text = browserRun.quality.resultMessage;
    kind = "warning";
  }
  message.className = `nd-message ${kind}`;
  message.textContent = text;
  message.hidden = !text;
}

function updateSheetControls() {
  const moh = mohView();
  $("sheetModeField").hidden = moh;
  $("checkerTileField").hidden = moh;
  $("sheetWeightField").hidden = moh || $("sheetMode").value !== "blend";
  $("mohControls").hidden = !moh;
  $("sheetWeightValue").textContent = `${Math.round(Number($("sheetWeight").value) * 100)}%`;
  // The tile size sits under Sheet view and is enabled with the 2D checkerboard only.
  $("checkerTile").disabled = busy || $("sheetMode").value !== "checkerboard";
  $("checkerTileValue").textContent = `${checkerTile()} px`;
  updateSliceLabel();
}

// The registered sheet, row 0 at the top as on the mounting preview: the chosen view on the
// left, the histology on the sheet beside it.
function drawSheet() {
  const mode = $("sheetMode").value;
  const colours = resultColours();
  $("mriPanelTitle").textContent = `Registered sheet · ${SHEET_LABELS[mode]}`;
  $("histologyPanelTitle").textContent = "Histology on the sheet";
  $("mriSlice").setAttribute("aria-label", `Registered sheet, ${SHEET_LABELS[mode]}`);
  $("histologyPreview").setAttribute("aria-label", "Histology on the registered sheet");
  paintSheet($("mriSlice"), { colours, mri: result.mriGrey, mode, weight: Number($("sheetWeight").value), tile: checkerTile() });
  paintSheet($("histologyPreview"), { colours, mri: result.mriGrey, mode: "histology" });
}

// The sheet is resampled at the canvas's own pixels (renderSheet): smooth tissue edges and
// histology, hard checkerboard tiles. composeSheet's per-pixel picture is not scaled up.
function paintSheet(canvas, options) {
  const { width: columns, height: rows } = result.grid;
  const { context, width, height, ratio } = prepareCanvas(canvas);
  const box = fit(width, height, columns, rows, 8 * ratio);
  const w = Math.max(1, Math.round(box.w));
  const h = Math.max(1, Math.round(box.h));
  context.putImageData(new ImageData(renderSheet(result.grid, options, w, h), w, h), Math.round(box.x), Math.round(box.y));
}

$("panelView").addEventListener("change", () => {
  updateSheetControls();
  if (matchedSheet()) centreOnSheet();
  else updateGeometry();
  changed();
});

// --- MRI on histology: the run's MRI pulled back onto the full-resolution slide
// (src/mri-on-histo-view.js), one large panel beside the 3D MRI panel. It opens when the grid,
// its matched MRI and the run's slide are loaded, and is rebuilt only when one of them changes.

function mohPanelView() {
  moh.view ??= createMriOnHistoView({
    canvas: $("mohCanvas"),
    overlay: $("mohOverlay"),
    panel: $("mohPanel"),
    token,
    workers: MOH_WORKERS,
    onPick: pickOnSlide,
  });
  return moh.view;
}

function mohPixelUm() {
  const values = parsePixelSize($("pixelSize").value).values;
  return values?.length ? values[0] : null;
}

function setMohProblem(text) {
  moh.problem = text;
  $("mohHint").hidden = !text;
  $("mohHint").textContent = text;
  $("mohPanelTitle").textContent = text ? `MRI on histology · ${text}` : `MRI on histology · ${MOH_MODES[$("mohMode").value]}`;
}

function closeMoh() {
  moh.view?.close();
  Object.assign(moh, { key: null, mapper: null, volume: null, range: null, window: null, windowShown: null, pickedWorld: null });
}

// Layout and panel contents for the current view; called after every change.
function syncMohView() {
  // The Output row follows the inputs whether or not the panel is shown.
  if ((mohSource()?.parts ?? null) !== mohRowParts || (result.grid && currentSectionId() !== listedSectionId)) renderResults();
  const active = mohView();
  $("panelGrid").dataset.layout = active ? "mri-on-histo" : "";
  $("mriPanel").hidden = active;
  $("histologyPanel").hidden = active;
  $("mohPanel").hidden = !active;
  if (!active) {
    if (moh.key) closeMoh();
    return;
  }
  const histology = state.histology?.info;
  let problem = "";
  if (!activeMri()) problem = "load the run's MRI";
  else if (!result.match) problem = "checking the MRI…";
  else if (!result.match.ok) problem = "the loaded MRI is not the run's";
  else if (!histology?.preview) problem = "load the run's slide (raw or cleaned)";
  const layout = problem ? "" : JSON.stringify([result.match.geometry.axes, result.match.geometry.reversed, result.match.geometry.size]);
  const key = problem ? null : [result.grid, activeMri(), histology, layout];
  if (problem) {
    if (moh.key) closeMoh();
    setMohProblem(problem);
    return;
  }
  if (moh.key && moh.key.every((part, i) => part === key[i])) {
    moh.view?.setPixelSize(mohPixelUm());
    applyMohSettings();
    return;
  }
  closeMoh();
  moh.key = key;
  void openMoh(key);
}

async function openMoh(key) {
  const [grid, mri, histology] = key;
  const { geometry } = result.match;
  const started = performance.now();
  try {
    const slide = { width: histology.width, height: histology.height };
    const frame = slideFrame(grid, slide);
    const coverage = sheetCoverage(grid, frame);
    if (coverage < 0.9) {
      log.log(`${state.histology.file.name}: only ${(coverage * 100).toFixed(1)}% of the sheet falls on it, so it is not the run's slide`, "warning");
      setMohProblem("the loaded slide is not the run's");
      return;
    }
    const volume = mriVolumeFromNifti(mri.data, mri.dims, geometry, sheetBox(grid));
    const mapper = createMriOnHisto(grid, volume, slide, { geometry, dims: mri.dims, affine: baseAffine() });
    const range = volumeRange(volume);
    const window = sheetWindow(mapper);
    if (moh.key !== key) return;
    Object.assign(moh, { mapper, volume, range, window });
    mohAuto = { parts: key, window };
    setMohWindowControls(range, window);
    // Checkerboard tiles of about a twelfth of the slide, in powers of two.
    const longest = Math.max(frame.display.width, frame.display.height);
    $("mohChecker").value = String(Math.min(14, Math.max(2, Math.round(Math.log2(longest / 12)))));
    setMohProblem("");
    const view = mohPanelView();
    applyMohSettings();
    log.log(`MRI on histology: ${frame.raw ? "raw slide, crop origin applied" : "slide as loaded"}, display ${frame.display.width}×${frame.display.height} px, ${mapper.triangles} sheet triangles, MRI box ${volume.box.map(([a, b]) => b - a + 1).join("×")}, ${MOH_WORKERS} workers, ${Math.round(performance.now() - started)} ms`, "info");
    await view.open({
      init: { type: "init", file: state.histology.file, preview: histology.preview, grid, slide, volume: { data: volume.data, size: volume.size, box: volume.box }, range },
      display: frame.display,
      pixelUm: mohPixelUm(),
      range,
      window,
    });
    if (moh.key !== key) return;
    // The crosshair starts where the 3D panel's is, when it lies on the sheet.
    if (attached && viewer.volumes.length) followCrosshairOnSlide({ mm: Array.from(viewer.model.scene2mm(viewer.crosshairPos)) });
  } catch (error) {
    if (moh.key !== key) return;
    setMohProblem("could not be drawn (see the log)");
    log.log(`MRI on histology: ${error.message}`, "error");
  }
}

function setMohWindowControls([lo, hi], [wlo, whi]) {
  for (const id of ["mohWindowMin", "mohWindowMax"]) {
    $(id).min = String(lo);
    $(id).max = String(hi);
    $(id).step = String((hi - lo) / 1000);
  }
  $("mohWindowMin").value = String(wlo);
  $("mohWindowMax").value = String(whi);
  // The sliders snap to their step; until one is moved, the window is the automatic one exactly.
  moh.windowShown = [$("mohWindowMin").value, $("mohWindowMax").value];
}

const formatValue = (value) => (Math.abs(value) >= 100 ? value.toFixed(0) : Number(value.toPrecision(3)).toString());

function applyMohSettings() {
  const mode = $("mohMode").value;
  $("mohOpacityField").hidden = mode !== "blend";
  $("mohCheckerField").hidden = mode !== "checkerboard";
  const opacity = Number($("mohOpacity").value);
  $("mohOpacityValue").textContent = `${Math.round(opacity * 100)}%`;
  const tile = 2 ** Number($("mohChecker").value);
  const um = mohPixelUm();
  $("mohCheckerValue").textContent = um ? `${tile} px · ${formatMicrometres(tile * um)}` : `${tile} px`;
  const [lo, hi] = mohWindow();
  $("mohWindowMinValue").textContent = formatValue(lo);
  $("mohWindowMaxValue").textContent = formatValue(hi);
  if (!moh.problem) $("mohPanelTitle").textContent = `MRI on histology · ${MOH_MODES[mode]}`;
  const view = moh.view;
  if (!view) return;
  view.setMode(mode);
  view.setOpacity(opacity);
  view.setCheckerSize(tile);
  if (moh.range) view.setWindow([lo, hi]);
}

// The MRI window the controls set, in MRI units; the download uses it as the panel draws it.
function mohWindow() {
  const shown = [$("mohWindowMin").value, $("mohWindowMax").value];
  if (moh.window && sameParts(moh.windowShown, shown)) return moh.window;
  const lo = Number($("mohWindowMin").value);
  let hi = Number($("mohWindowMax").value);
  if (hi <= lo) hi = lo + Number($("mohWindowMax").step || 1e-6);
  return [lo, hi];
}

function formatMicrometres(um) {
  return um >= 1000 ? `${Number((um / 1000).toPrecision(3))} mm` : `${Number(um.toPrecision(3))} µm`;
}

for (const id of ["mohMode", "mohOpacity", "mohChecker", "mohWindowMin", "mohWindowMax"]) {
  $(id).addEventListener(id === "mohMode" ? "change" : "input", applyMohSettings);
}
$("mohReset").addEventListener("click", () => moh.view?.resetView());

// The inputs the full-res MRI on histology is written from, when the grid, its matched MRI and a
// slide the sheet falls on (raw or cleaned) are loaded; null otherwise. The slide is checked as
// openMoh checks it, once per grid, MRI, slide and run layout.
function mohSource() {
  const histology = state.histology?.info;
  if (!result.grid || !result.match?.ok || !activeMri() || !histology) return null;
  const { geometry } = result.match;
  const layout = JSON.stringify([geometry.axes, geometry.reversed, geometry.size]);
  const parts = [result.grid, activeMri(), histology, layout];
  if (mohSourceCache && sameParts(mohSourceCache.parts, parts)) return mohSourceCache.source;
  let source = null;
  try {
    const slide = { width: histology.width, height: histology.height };
    const frame = slideFrame(result.grid, slide);
    if (sheetCoverage(result.grid, frame) >= 0.9) {
      const slideName = state.histology.file.name;
      source = { parts, slide, slideName, name: mriOnHistoName(currentSectionId()) };
    }
  } catch {
    source = null;
  }
  mohSourceCache = { parts, source };
  return source;
}

// The MRI window the file is written under: the panel's, while it is open on these inputs;
// otherwise the automatic one it would open with (null until computed).
function mohOpenOn(source) {
  return Boolean(moh.mapper && moh.volume && sameParts(moh.key, source.parts));
}

function mohExportWindow(source) {
  if (mohOpenOn(source)) return mohWindow();
  return mohAuto && sameParts(mohAuto.parts, source.parts) ? mohAuto.window : null;
}

function mohExportPixelSize() {
  const values = parsePixelSize($("pixelSize").value).values;
  return values?.length ? [values[0], values[1] ?? values[0]] : null;
}

function sameOptionalParts(a, b) {
  return a === b || (Boolean(a && b) && sameParts(a, b));
}

// Download on the Output row: the file already written for these inputs, window and pixel size, or a new one.
function downloadMohTiff() {
  if (busy) return;
  const source = mohSource();
  if (!source) return;
  const window = mohExportWindow(source);
  const pixelSizeUm = mohExportPixelSize();
  if (mohExport && window && sameParts(mohExport.parts, source.parts) && sameParts(mohExport.window, window) && sameOptionalParts(mohExport.pixelSizeUm, pixelSizeUm)) {
    downloadFile(mohExport.file);
    status(`${mohExport.file.name} downloaded · ${(mohExport.file.size / 2 ** 20).toFixed(1)} MiB`);
    return;
  }
  void enqueue(() => exportMohTiff(source));
}

// The full-res MRI on histology: the MRI on every pixel of the loaded slide (raw or cleaned, as
// loaded), under the panel's MRI window when it is open, else the automatic window it opens
// with, as a striped Deflate TIFF written strip by strip in workers. Without the panel, the MRI
// box and sampler are built here as openMoh builds them. The footer × terminates the workers;
// nothing is kept from a cancelled export.
async function exportMohTiff(source) {
  if (busy || !sameParts(mohSource()?.parts, source.parts)) return;
  const text = (fraction) => `Exporting full-res MRI on histology (${Math.floor(100 * fraction)}%)`;
  let written;
  try {
    written = await perform(text(0), (signal) => writeMohTiff(source, signal, (fraction) => progress.setProgress(fraction, text(fraction))));
  } catch (error) {
    progress.end(null, { success: false });
    if (error?.name === "AbortError") status("Export cancelled");
    else status(`The MRI on histology export failed: ${error?.message || error}`, true);
    return;
  }
  const { file, out, seconds } = written;
  renderResults();
  $("outputSection").open = true;
  updateClearAll();
  downloadFile(file);
  progress.end(`Exported ${file.name} in ${seconds.toFixed(1)} s`);
  status(`${file.name} exported · ${source.slide.width}×${source.slide.height} px · ${(out.bytes / 2 ** 20).toFixed(1)} MiB`);
}

// Writes the full-res MRI on histology for `source` inside a busy task (its signal and progress),
// keeps it for these inputs and window, logs it, and returns { file, out, seconds }.
async function writeMohTiff(source, signal, onProgress) {
  const [grid, mri] = source.parts;
  const { slide, slideName, name } = source;
  const { width, height } = slide;
  const pixelSizeUm = mohExportPixelSize();
  const started = performance.now();
  let out = null;
  let mriWindow = null;
  onProgress(0);
  let { mapper, volume } = moh;
  if (mohOpenOn(source)) mriWindow = mohWindow();
  else {
    // Let the status paint before the MRI box is sampled.
    await yieldToPaint();
    signal.throwIfAborted();
    const { geometry } = result.match;
    volume = mriVolumeFromNifti(mri.data, mri.dims, geometry, sheetBox(grid));
    mapper = createMriOnHisto(grid, volume, slide, { geometry, dims: mri.dims, affine: baseAffine() });
    mriWindow = sheetWindow(mapper);
    mohAuto = { parts: source.parts, window: mriWindow };
    signal.throwIfAborted();
  }
  const pool = createStripPool({
    count: EXPORT_WORKERS,
    init: { grid, slide: mapper.frame.slide, volume: { data: volume.data, size: volume.size, box: volume.box }, window: mriWindow },
  });
  const stop = () => pool.dispose();
  signal.addEventListener("abort", stop, { once: true });
  try {
    out = await exportMriOnHistoTiff({
      width,
      height,
      pixelSizeUm,
      description: exportDescription({ app: `${APP.title} ${APP.version}`, slideName, window: mriWindow, pixelSizeUm }),
      software: `${APP.title} ${APP.version}`,
      concurrency: pool.workers,
      render: (strip, s) => pool.render(strip, s),
      signal,
      onProgress: ({ fraction }) => onProgress(fraction),
    });
  } finally {
    signal.removeEventListener("abort", stop);
    pool.dispose();
  }
  const seconds = (performance.now() - started) / 1000;
  const file = new File([out.blob], name, { type: "image/tiff" });
  // Kept only while the inputs, window and pixel size it was written from are still active.
  if (sameParts(mohSource()?.parts, source.parts)) mohExport = { parts: source.parts, window: mriWindow, pixelSizeUm, file };
  const pixel = pixelSizeUm ? `${pixelSizeUm.map((um) => Number(um.toPrecision(6))).join(" × ")} µm pixels` : "no pixel size (no resolution tags)";
  log.log(`MRI on histology export ${name}: ${width}×${height} px (the loaded slide's grid), ${pixel}, MRI window ${formatValue(mriWindow[0])}–${formatValue(mriWindow[1])}, ${out.strips} Deflate strips of ${out.rowsPerStrip} rows, ${(out.bytes / 2 ** 20).toFixed(1)} MiB (${((width * height) / 2 ** 20).toFixed(1)} MiB uncompressed), ${EXPORT_WORKERS} worker(s), ${seconds.toFixed(1)} s`, "info");
  return { file, out, seconds };
}

// A click on the slide moves the 3D panel's crosshair to the MRI point registered under it.
function pickOnSlide({ u, v }) {
  if (!moh.mapper) return;
  const [x, y] = moh.mapper.displayToSlide(u, v);
  const hit = moh.mapper.slidePixelToMriWorld(x, y);
  const where = `Slide ${Math.round(x)}, ${Math.round(y)} px`;
  if (!hit?.ijk) {
    $("location").textContent = `${where} · off the registered sheet`;
    return;
  }
  moh.pickedWorld = hit.world;
  moh.pickedText = where;
  if (attached && viewer.volumes.length) moveCrosshair(hit.ijk);
  $("location").textContent = `${where} · MRI voxel ${hit.ijk.map((value) => value.toFixed(1)).join(", ")} · ${hit.world.map((value) => value.toFixed(1)).join(", ")} mm · ${formatValue(hit.value)}`;
}

// The 3D panel's crosshair, moved there, moves this one to the slide pixel whose sheet point lies
// over it along the cutting axis. A pick's own echo is ignored.
function followCrosshairOnSlide(location) {
  const mm = location?.mm;
  if (!moh.mapper || !moh.view?.active || !mm || mm.length < 3) return;
  const world = Array.from(mm).slice(0, 3).map(Number);
  if (moh.pickedWorld) {
    const echo = Math.hypot(...world.map((value, i) => value - moh.pickedWorld[i])) < 0.5 * Math.max(...(result.grid.mriSpacing ?? [1]));
    const text = moh.pickedText;
    moh.pickedWorld = null;
    if (echo) {
      $("location").textContent += ` · ${text}`;
      return;
    }
  }
  const point = moh.mapper.mriWorldToSlidePixel(world);
  moh.view.setCrosshair(point ? { u: point.u, v: point.v } : null, { reveal: true });
  if (point) $("location").textContent += ` · slide ${Math.round(point.x)}, ${Math.round(point.y)} px (${point.distanceMm.toFixed(1)} mm from the sheet)`;
}
$("sheetMode").addEventListener("change", () => {
  updateSheetControls();
  drawMri();
});
$("sheetWeight").addEventListener("input", () => {
  updateSheetControls();
  drawMri();
});
// The tile size only redraws the 2D sheet; the 3D overlay is always solid.
$("checkerTile").addEventListener("input", () => {
  updateSheetControls();
  drawMri();
});
// The MRI's opacity in the 3D panel: lowered, the histology sheet shows inside the volume.
function setMriOpacity(value) {
  mriOpacity = Math.max(0, Math.min(1, value));
  $("mriOpacity").value = String(mriOpacity);
  $("mriOpacityValue").textContent = `${Math.round(mriOpacity * 100)}%`;
  const index = volumeIndex(roles.mri);
  if (index >= 0) void viewer.setVolume(index, { opacity: mriOpacity });
}
$("mriOpacity").addEventListener("input", () => setMriOpacity(Number($("mriOpacity").value)));
$("overlayColour").addEventListener("change", () => {
  colourChosen = $("overlayColour").value !== "stain";
  drawMri();
  void refreshOverlay();
});

function refreshOverlay() {
  return inViewer(buildOverlay);
}

// Runs in the viewer queue: drop the old overlay, check the MRI against the grid, and write the
// sheet into the MRI's voxel grid as RGBA (alpha 0 off the sheet) on top of it.
async function buildOverlay() {
  const hadOverlay = Boolean(result.overlay);
  let newlyMatched = false;
  try {
    const index = volumeIndex(roles.overlay);
    if (index >= 0) await viewer.removeVolume(index);
    roles.overlay = null;
    markVolumes();
    result.overlay = null;
    const previous = result.match;
    result.match = result.grid && activeMri() ? matchMri(result.grid, activeMri().affine, activeMri().dims) : null;
    newlyMatched = Boolean(result.match?.ok) && !previous?.ok;
    updateResultMessage();
    // A grid just matched to its MRI: the slider takes the run's cutting plane, on the sheet's centre.
    updateSliceSlider({ recentre: newlyMatched && matchedSheet() });
    if (result.match && !result.match.ok && result.match.reason !== previous?.reason) status(result.match.reason, true);
    if (!result.match?.ok || !attached || !roles.mri) return;
    const colour = $("overlayColour").value;
    const suffix = colour === "stain" && result.stain ? "" : colour === "grey-inverted" ? "_grey_inverted" : "_grey";
    const name = overlayName(suffix);
    const started = performance.now();
    const reply = await callWorker({
      type: "overlay",
      grid: result.grid,
      geometry: result.match.geometry,
      dims: Array.from(activeMri().dims),
      affine: baseAffine(),
      sourceHeader: activeMri().headerBytes,
      colours: resultColours(),
      extent: OVERLAY_EXTENT,
      name: "histo2mri histology overlay",
    });
    const file = new File([reply.nifti], name, { type: "application/octet-stream" });
    await viewer.addVolume({ url: file, name, opacity: histologyOpacity });
    roles.overlay = viewer.volumes.at(-1) ?? null;
    markVolumes();
    result.overlay = { file, suffix, centreVoxel: reply.centreVoxel, grid: result.grid };
    log.log(`Histology overlay ${name}: curved sheet, ${reply.voxels} voxels in a ${reply.size.join("×")} box from voxel ${reply.origin.join(",")}, slices ${reply.zRange.join("–")}, ${Math.round(performance.now() - started)} ms`, "info");
    if (!hadOverlay || newlyMatched) centreOnSheet();
    if (!hadOverlay) $("outputSection").open = true;
  } catch (error) {
    status(`The histology overlay was not drawn: ${error.message}`, true);
  } finally {
    syncMohView();
    syncOpacitySlider();
    if (hadOverlay || result.overlay) renderResults();
  }
}

// The slider jumps to the sheet's centre slice (along whichever cutting plane it steps through)
// and the crosshair to the sheet's centre.
function centreOnSheet() {
  if (!result.grid || !result.match?.ok || !activeMri()) return;
  const centreVoxel = result.overlay?.centreVoxel ?? voxelIndex(result.match.geometry, activeMri().dims, ...result.centre);
  const active = activeSliceGeometry();
  if (active) {
    const slider = $("sliceIndex");
    slider.value = String(Math.min(active.size[2] - 1, Math.max(0, Math.round(sliceFromVoxel(active, activeMri().dims, centreVoxel)))));
    showSlice();
  }
  if (attached && viewer.volumes.length) moveCrosshair(centreVoxel);
}

// --- Browser agents: the same inputs and fields, then the export.
registerAppAutomation({
  app: APP.id,
  operations: {
    "export-command": async ({ inputs, parameters, signal }) => {
      // The operation's inputs are the whole case: nothing loaded before carries over, and nothing
      // queued behind it (such as picking an example) can interleave before exportRun() finishes.
      return enqueue(async () => {
        $("inputMode").value = "files";
        bids.clear();
        bids.showMode();
        exampleControl.reset();
        await resetCase();
        await readBrainMask(inputs.brainMask[0]);
        await openMri(inputs.mri[0], signal);
        await openHistology(inputs.section[0], signal);
        if (inputs.tissueMask?.[0]) await loadTissueMask(inputs.tissueMask[0], signal);
        $("orientation").value = parameters.orientation;
        $("rotation").value = String(parameters.rotation);
        $("flip").value = parameters.flip === "" ? "none" : parameters.flip;
        $("pixelSize").value = parameters.pixelSizeUm.join(" ");
        pixelOrigin = "manual";
        $("cleanslide").checked = Boolean(parameters.cleanslide);
        $("threshold").value = parameters.backgroundThreshold ?? DEFAULT_BACKGROUND_THRESHOLD;
        $("profile").value = parameters.profile ?? "default";
        $("ransacSampleSize").value = String(parameters.ransacSampleSize ?? DEFAULT_RANSAC_SAMPLE_SIZE);
        updateGeometry({ recentre: true });
        changed();
        signal?.throwIfAborted();
        return exportRun();
      });
    },
  },
});

window.addEventListener("pagehide", () => {
  moh.view?.dispose();
  exampleControl.destroy();
  current?.abort();
  worker?.terminate();
  registration?.terminate();
});
changed();

export default Object.freeze({ workspace, toolbar, log, info, results });
