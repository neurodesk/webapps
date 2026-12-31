import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  createFileField,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { sha256 } from "@neurodesk/webapp-components/file-io/hash";
import { getSharedLocalMounts, requestHandlePermission } from "@neurodesk/webapp-components/local-mounts";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { zipSync } from "fflate";
import { APP } from "./config.js";
import {
  buildSeedMatrix,
  createInspector,
  ENGINE,
  extractVertexHrfMaps,
  fineParamNames,
  formatTimecourseCsv,
  isNiftiName,
  isNiftiTimeSeries,
  isNiftiVolume3D,
  parseSeedMapSpec,
  readMapSet,
  readNiftiHeaderFromFile,
  readSingleScalarMap,
  sameNiftiGrid,
  writeFloat32Nifti,
} from "./engine.js";
import {
  ARITHMETIC_REFERENCES,
  arithmeticReference,
  buildAnalysisProvenance,
  EXPORT_CONVENTIONS,
  exportConvention,
  modelFileName,
  provenanceFileName,
  serializeModelJson,
} from "@neurodesk/samsrf";
import { prepareInspection, runAnalysis, workerCount } from "./pool.js";
import { createSurfaceViewer } from "./viewer.js";
import { createInspectView } from "./inspect-view.js";
import { loadSavedResultEntries } from "./results.js";
import {
  ANALYSES,
  DEFAULT_SETTINGS,
  HRF_OPTIONS,
  PRESETS,
  applyMatlabFitSettings,
  applyModelHrfOverride,
  buildModel,
  changeScalingFactor,
  fineFit,
  fineFitUnsupportedReason,
  hrfModel,
  hrfValue,
  isFlagEnabled,
  parseModel,
  presetsFor,
  reconcileHookeJeevesSteps,
  setFineFit,
  singleUnsupportedReason,
  withInputNames,
} from "./models.js";
import {
  classifyFile,
  displaySurfaceSpec,
  emptyInputs,
  hasBilateralRuns,
  inputSpace,
  mergeInputs,
  missingInputs,
  previewHemisphereConflict,
  sameScientificInputs,
  scientificHemisphere,
  sortFiles,
} from "./inputs.js";
import { compareRunNames, isSubjectHrf, isSubjectHrfFile, isVertexHrf, subjectHrfName } from "@neurodesk/samsrf/inputs";
import { hemisphereStem } from "@neurodesk/samsrf/bilateral";
import {
  describeSeedSource,
  describeVertexHrf,
  hasVertexHrfRows,
  reconcileSeedMapping,
  safeVertexHrfModelName,
  selectableSourceRows,
  snapshotFromResult,
} from "./seeds.js";
import { countClamped, countShown, encodeOverlay, encodePolarOverlay, hemisphereOf, mapKind, mapLabel, mapOrder, mapStyle, scaleKey, thresholdRowLabel, thresholdRowName } from "./display.js";
import {
  MAX_SCHEME_FILE_BYTES,
  activeSchemeForKind,
  applyColourDefaults,
  defaultColourState,
  isColourJsonObject,
  loadPersistedColourState,
  parseColourSchemeFile,
  savePersistedColourState,
  schemesForKind,
  serializeColourSettings,
  setScaleBounds,
} from "./colour-schemes.js";
import { paintColorRamp, paintPolarWheel } from "./legend.js";
import {
  OUTPUT_MODEL_SIDECAR,
  createManualBatchJob,
  describeBatchJob,
  isIgnoredBatchPath,
  isMultiParticipantBatch,
  jobInputSignature,
  planBatch,
  relativePathOf,
  revalidateBatchJobs,
} from "./batch.js";
import {
  assembleBatchZip,
  assertSafeOutputFilename,
  buildBatchSummary,
  createFolderSink,
  createZipSink,
  expectedJobInputRecords,
  runBatch,
} from "./batch-run.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Population receptive field mapping",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// ---- Viewer chrome ----

const thresholdLabel = document.createElement("span");
thresholdLabel.textContent = "R² >";
const threshold = document.createElement("input");
Object.assign(threshold, { id: "r2Threshold", type: "range", min: "0", max: "1", step: "0.01", value: "0.1" });
threshold.setAttribute("aria-label", "R² threshold");
const thresholdValue = document.createElement("span");
thresholdValue.textContent = "0.10";
const thresholdControl = document.createElement("label");
thresholdControl.className = "nd-opacity-control";
thresholdControl.append(thresholdLabel, threshold, thresholdValue);
const opacity = document.createElement("input");
Object.assign(opacity, { id: "mapOpacity", type: "range", min: "0", max: "1", step: "0.05", value: "1" });
opacity.setAttribute("aria-label", "Map opacity");
const opacityControl = document.createElement("label");
opacityControl.className = "nd-opacity-control";
opacityControl.append("Opacity", opacity);

const UNILATERAL_VIEWS = new Set(["medial", "lateral", "posterior", "ventral"]);
const BILATERAL_VIEWS = new Set(["posterior", "ventral", "dorsal", "left", "right"]);
const VOLUME_VIEWS = new Set(["multiplanar", "axial", "coronal", "sagittal"]);

const toolbar = createViewerToolbar({
  views: [
    { id: "medial", label: "Medial", active: true },
    { id: "lateral", label: "Lateral" },
    { id: "posterior", label: "Posterior" },
    { id: "ventral", label: "Ventral" },
    { id: "dorsal", label: "Dorsal" },
    { id: "left", label: "Left" },
    { id: "right", label: "Right" },
    { id: "multiplanar", label: "Multiplanar" },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "inspect", label: "Inspect" },
  ],
  window: false,
  overlay: false,
  colormap: true,
  download: false,
  screenshot: false,
  actions: [thresholdControl, opacityControl],
});
const colormapSelect = toolbar.control("colormapSelect");
$("viewer").prepend(toolbar);
const log = createConsole({ id: "technicalLog", resizable: true, channels: [{ id: "analysis", label: "Analysis" }, { id: "technical", label: "Technical" }] });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

const viewer = createSurfaceViewer("gl1");
let view = "medial";
let activeTab = "medial";

function setToolbarMode(mode) {
  const isVolume = mode === "volume";
  const allowed = mode === "volume" ? VOLUME_VIEWS : mode === "bilateral" ? BILATERAL_VIEWS : UNILATERAL_VIEWS;
  for (const button of toolbar.querySelectorAll("[data-view]")) {
    const id = button.dataset.view;
    if (id === "inspect") continue;
    button.hidden = !allowed.has(id);
  }
  const vertexLabel = $("vertexInputLabel");
  if (vertexLabel) vertexLabel.textContent = isVolume ? "Voxel" : "Vertex";
  if (!allowed.has(view)) {
    view = mode === "volume" ? "multiplanar" : mode === "bilateral" ? "posterior" : "medial";
  }
  if (activeTab !== "inspect") {
    activeTab = view;
    toolbar.setActive(activeTab);
  }
}

setToolbarMode("surface");

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeTab = detail.value;
  const inspecting = activeTab === "inspect";
  $("inspectReport").hidden = !inspecting;
  if (inspecting) {
    $("colourLegend").hidden = true;
    syncThresholdControl();
    renderInspect();
  } else {
    view = activeTab;
    viewer.setView(view, hemisphere());
    syncThresholdControl();
    updateLegendVisibility();
  }
});

function status(message, { error = false, channel = "technical" } = {}) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

// ---- Session state ----

/** @type {import('./inputs.js').Inputs} */
let inputs = emptyInputs();
let inputGeneration = 0;
/** @type {Record<string, unknown>} */
let model = buildModel("gaussian");
let modelFromPreset = true;
let editableScalingFactor = DEFAULT_SETTINGS.scalingFactor;
/** The finished or loaded analysis: its maps by name, its files, and the map on screen. */
let result = null;
/** Immutable snapshot of the last completed or loaded result for one-click fine-fit seeding / vertex HRF. */
let lastCompleted = null;
let seedRowsSignature = "";
let seedMapsLoadSeq = 0;
let extraSeedLoadSeq = 0;
let vertexHrfLoadSeq = 0;
/** Active scientific inspector over `result`, optional second inspector for comparisons. */
let inspector = null;
let compareInspector = null;
let compareLabel = null;
let selectedVertex = null;
let inspectComparison = "visual-field";
let inspectCompareMap = null;
let lastTimecourse = null;
let inspectPrepController = null;
let inspectGeneration = 0;
let resultsLoadSeq = 0;
let compareLoadSeq = 0;
let inspectDirty = true;
/** The load or run in progress, cancelled by the status bar's ×. */
let busy = null;
let shownSurface = { mesh: null, partnerMesh: null, curv: null, partnerCurv: null, role: null };
let colourState = loadPersistedColourState();
let colourImportSeq = 0;
let lastLegendSpec = null;
let batchFolderState = null;
let batchDataFallback = emptyInputs();
let batchJobs = [];
let batchHasSessions = false;
const localMounts = getSharedLocalMounts(window);
let batchSink = createZipSink();
let batchOutputDirHandle = null;
let batchOutputDirName = null;
let batchStudyModelError = null;
let batchRunMeta = null;
let batchLoadSeq = 0;
let batchViewSeq = 0;
let batchFilterTimer = 0;

const analysis = () => $("analysis").value;
const presetId = () => $("preset").value;
const hemisphere = () => {
  if (viewer.isBilateral) return "bi";
  if (viewer.surfaceFile) {
    const displayed = hemisphereOf(viewer.surfaceFile.name);
    if (displayed) return displayed;
  }
  if (hasBilateralRuns(inputs) || result?.hemisphere === "bi") return "bi";
  return hemisphereOf([
    ...inputs.runs,
    ...(inputs.partner?.runs ?? []),
    ...Object.values(inputs.surfaces),
    ...Object.values(inputs.partner?.surfaces ?? {}),
  ].map((file) => file.name));
};
const activeNvertLh = () => result?.nvertLh ?? viewer.nvertLh ?? null;
const activeMapName = () => (result?.shown ? result.mapOf.get(result.shown) ?? null : null);
const activeMapKind = () => {
  const shownName = activeMapName();
  return shownName ? mapKind(shownName) : "polar";
};

// ---- Input fields ----

function field(id, config) {
  const element = createFileField({ id: `${id}Input`, rootId: `${id}Drop`, ...config });
  $(`${id}Field`).append(element);
  return element;
}

const EMPTY_STATE_DEFAULT = $("emptyState").textContent;
const EMPTY_STATE_RESULTS = "Maps ready in Output. Drop a surface mesh to view them.";

function updateEmptyState() {
  $("emptyState").hidden = viewer.hasScene;
  $("emptyState").textContent = result && !viewer.hasScene ? EMPTY_STATE_RESULTS : EMPTY_STATE_DEFAULT;
}

const fields = {
  runs: field("runs", { kind: "dataset", multiple: true, text: "Drop runs (GIfTI / NIfTI) or a data folder", label: "Choose run GIfTI or 4D NIfTI files, or a data folder" }),
  apertures: field("apertures", { kind: "metadata", text: "Apertures (.mat, .nii, .gif)", label: "Choose the stimulus apertures" }),
  roi: field("roi", { kind: "surface", text: "ROI (.label or NIfTI mask)", label: "Choose an optional FreeSurfer ROI label or 3D NIfTI mask" }),
  template: field("template", { kind: "surface", text: "Drop a template map GIfTI (e.g. Benson)", label: "Choose the template map" }),
  seed: field("seed", { kind: "surface", text: "Drop the seed region label", label: "Choose the seed region label" }),
  area: field("area", { kind: "surface", multiple: false, text: "Drop the surface area file (lh.area)", label: "Choose the FreeSurfer surface area file" }),
  white: field("white", { kind: "surface", multiple: false, text: "Drop the white surface (for Smoothing)", label: "Choose the white surface for smoothing" }),
  subjectHrf: field("subjectHrf", { kind: "metadata", accept: ".mat", text: "Drop the subject HRF fit (hrf_*.mat)", label: "Choose the subject's HRF fit (hrf_*.mat)" }),
  vertexHrf: field("vertexHrf", { kind: "dataset", multiple: true, text: "Drop vertex HRF maps (.zip, lossless, .gii/.nii)", label: "Choose vertex-wise HRF parameter maps (RLat, ULat, RDisp, UDisp, AmpRat)" }),
  seedMaps: field("seedMaps", { kind: "dataset", multiple: true, text: "Drop prefit maps (.zip, lossless, .gii/.nii)", label: "Choose prefit parameter maps for Seed_Fine_Fit" }),
  extraSeed: field("extraSeed", { kind: "dataset", multiple: true, text: "Add individual map (.gii / .nii)", label: "Add individual scalar map files for per-parameter seeding" }),
  model: field("model", { kind: "model", accept: ".json", text: "Load a model JSON", label: "Choose a SamSrf model JSON file" }),
  results: field("results", { kind: "dataset", multiple: true, text: "Load saved results (.zip, lossless or maps)", label: "Choose saved SamSrf results (.zip, lossless, GIfTI or NIfTI maps)" }),
  compare: field("compare", { kind: "dataset", multiple: true, text: "Compare with second results (optional)", label: "Choose a second SamSrf result set to compare" }),
  scheme: field("scheme", { kind: "metadata", accept: ".csv,.txt,.tsv,.lut,.cmap,.clut,.json", text: "Load custom scheme (.csv, .lut, .json)", label: "Choose a custom colour scheme or SamSrf_defaults.json" }),
  batchFolder: field("batchFolder", { kind: "dataset", directory: true, text: "Choose study folder (sub-*/…)", label: "Choose a study folder containing participant folders for batch analysis" }),
};
const FIELD_TEXT = Object.fromEntries(Object.entries(fields).map(([slot, element]) => [slot, element.getAttribute("text")]));

function slotText(slot) {
  if (slot === "runs") {
    if (hasBilateralRuns(inputs)) {
      return `${inputs.runs.length} LH + ${inputs.partner.runs.length} RH run${inputs.runs.length === 1 ? "" : "s"} (bilateral)`;
    }
    return inputs.runs.length ? `${inputs.runs.length} run${inputs.runs.length === 1 ? "" : "s"}` : null;
  }
  if (slot === "roi") {
    if (inputs.roi && inputs.partner?.roi) return `${inputs.roi.name} + ${inputs.partner.roi.name}`;
    return inputs.roi?.name ?? null;
  }
  if (slot === "area") return inputs.surfaces.area?.name ?? null;
  if (slot === "white") return inputs.surfaces.white?.name ?? null;
  if (slot === "vertexHrf") return inputs.vertexHrf?.label ?? null;
  if (slot === "seedMaps") return inputs.seedSource?.label ?? null;
  if (slot === "extraSeed") {
    const count = inputs.seedExtraMaps?.size ?? 0;
    return count ? `${count} extra map${count === 1 ? "" : "s"}` : null;
  }
  return inputs[slot]?.name ?? null;
}

function renderInputs() {
  for (const slot of ["runs", "apertures", "roi", "template", "seed", "area", "white", "subjectHrf", "vertexHrf", "seedMaps", "extraSeed"]) {
    const text = slotText(slot);
    fields[slot].setText(text ?? FIELD_TEXT[slot]);
    fields[slot].setHasFiles(Boolean(text));
  }
  const allRuns = [...inputs.runs, ...(inputs.partner?.runs ?? [])];
  $("runsInfo").hidden = !allRuns.length;
  $("runsInfo").textContent = allRuns.map((file) => file.name).join(", ");
  model = withInputNames(model, analysis(), inputs);
  renderModel();
}

function shortUseLabel(label) {
  const full = `Use ${label}`;
  return full.length > 36 ? `${full.slice(0, 33)}…` : full;
}

function renderSeedAndVertexHrfControls() {
  const kind = analysis();
  const hasLast = Boolean(lastCompleted);
  const lastHasHrf = hasVertexHrfRows(lastCompleted);

  // Vertex-wise HRF controls (always selectable in #hrf, so show only when vertex-wise HRF is selected)
  const showVertexHrf = kind !== "cf" && isVertexHrf(model.Hrf);
  $("vertexHrfControl").hidden = !showVertexHrf;
  $("useLastVertexHrf").hidden = !lastHasHrf;
  if (lastHasHrf) $("useLastVertexHrf").textContent = shortUseLabel(lastCompleted.label);
  $("clearVertexHrf").hidden = !inputs.vertexHrf;
  const vhInfo = describeVertexHrf(inputs.vertexHrf);
  $("vertexHrfInfo").hidden = !vhInfo;
  $("vertexHrfInfo").textContent = vhInfo;

  // Fine-fit seed controls (prf only)
  const hasSeedSource = Boolean(inputs.seedSource || inputs.seedExtraMaps?.size);
  $("useLastSeedBtn").hidden = !hasLast;
  if (hasLast) $("useLastSeedBtn").textContent = shortUseLabel(lastCompleted.label);
  $("clearSeedBtn").hidden = !hasSeedSource;
  const seedInfo = describeSeedSource(inputs.seedSource, inputs.seedExtraMaps);
  $("seedSourceInfo").hidden = !seedInfo;
  $("seedSourceInfo").textContent = seedInfo;
  $("extraSeedField").hidden = !hasSeedSource;

  const container = $("seedMappingRows");
  if (kind !== "prf" || !hasSeedSource) {
    container.hidden = true;
    if (seedRowsSignature) {
      seedRowsSignature = "";
      container.replaceChildren();
    }
    return;
  }

  const reconciled = reconcileSeedMapping(model, inputs.seedSource, inputs.seedMapping, inputs.seedExtraMaps);
  if (JSON.stringify(reconciled) !== JSON.stringify(inputs.seedMapping)) {
    inputs = { ...inputs, seedMapping: reconciled };
  }

  const { base, optional } = fineParamNames(model);
  const optionalSet = new Set(optional);
  const params = [...base, ...optional];
  const sourceRows = selectableSourceRows(inputs.seedSource);
  const extraKeys = [...inputs.seedExtraMaps.keys()];
  const sig = JSON.stringify([params, sourceRows, extraKeys]);

  if (sig !== seedRowsSignature) {
    seedRowsSignature = sig;
    container.replaceChildren();
    for (const param of params) {
      const isOptional = optionalSet.has(param);
      const wrap = document.createElement("div");
      wrap.className = "nd-field";
      wrap.dataset.seedParam = param;
      const label = document.createElement("label");
      const selectId = `seedSelect_${param.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      label.setAttribute("for", selectId);
      label.append(param);
      if (isOptional) {
        const tag = document.createElement("small");
        tag.textContent = "optional";
        label.append(" ", tag);
      }

      const row = document.createElement("div");
      row.className = "nd-row";

      const select = document.createElement("select");
      select.id = selectId;
      select.dataset.seedSelect = param;
      select.setAttribute("aria-label", `Seed source for ${param}`);
      if (isOptional) {
        select.append(new Option("SamSrf default", "default:"));
      } else {
        select.append(new Option("— Choose seed —", "unset:"));
      }
      if (sourceRows.length) {
        const group = document.createElement("optgroup");
        group.label = inputs.seedSource?.label ?? "Prefit maps";
        for (const rowName of sourceRows) {
          group.append(new Option(rowName, `source:${rowName}`));
        }
        select.append(group);
      }
      if (extraKeys.length) {
        const group = document.createElement("optgroup");
        group.label = "Extra map files";
        for (const key of extraKeys) {
          group.append(new Option(key, `file:${key}`));
        }
        select.append(group);
      }
      select.append(new Option("Constant value", "constant:"));

      const num = document.createElement("input");
      num.type = "number";
      num.step = "any";
      num.dataset.seedNumber = param;

      select.addEventListener("change", () => {
        const chosen = select.value;
        let entry;
        if (chosen === "default:") entry = { mode: "default" };
        else if (chosen === "unset:") entry = { mode: "unset" };
        else if (chosen === "constant:") entry = { mode: "constant", value: 0 };
        else if (chosen.startsWith("source:")) entry = { mode: "source", source: chosen.slice(7), scale: 1 };
        else if (chosen.startsWith("file:")) entry = { mode: "file", file: chosen.slice(5), scale: 1 };
        else entry = { mode: "unset" };
        inputs = { ...inputs, seedMapping: { ...inputs.seedMapping, [param]: entry } };
        if (result?.source !== "loaded") clearResult();
        syncSeedRowControl(wrap, param);
        updateRunButton();
      });

      num.addEventListener("input", () => {
        const current = inputs.seedMapping[param];
        const parsed = num.value === "" ? NaN : Number(num.value);
        if (!current) return;
        if (current.mode === "constant") {
          inputs = { ...inputs, seedMapping: { ...inputs.seedMapping, [param]: { mode: "constant", value: parsed } } };
        } else if (current.mode === "source" || current.mode === "file") {
          inputs = { ...inputs, seedMapping: { ...inputs.seedMapping, [param]: { ...current, scale: parsed } } };
        }
        if (result?.source !== "loaded") clearResult();
        updateRunButton();
      });

      row.append(select, num);
      wrap.append(label, row);
      container.append(wrap);
    }
  }

  for (const wrap of container.querySelectorAll("[data-seed-param]")) {
    syncSeedRowControl(wrap, wrap.dataset.seedParam);
  }
  container.hidden = false;
}

function syncSeedRowControl(wrap, param) {
  const entry = inputs.seedMapping[param];
  const select = wrap.querySelector("[data-seed-select]");
  const num = wrap.querySelector("[data-seed-number]");
  if (!select || !num) return;
  const locked = Boolean(busy);
  select.disabled = locked;
  num.disabled = locked;
  if (!entry || entry.mode === "unset") {
    select.value = "unset:";
    num.hidden = true;
  } else if (entry.mode === "default") {
    select.value = "default:";
    num.hidden = true;
  } else if (entry.mode === "constant") {
    select.value = "constant:";
    num.hidden = false;
    num.placeholder = "Value";
    num.title = `Constant value for ${param}`;
    num.setAttribute("aria-label", `Constant value for ${param}`);
    if (document.activeElement !== num) num.value = Number.isFinite(entry.value) ? String(entry.value) : "";
  } else if (entry.mode === "source") {
    select.value = `source:${entry.source}`;
    num.hidden = false;
    num.placeholder = "Scale";
    num.title = `Scale multiplier for ${param}`;
    num.setAttribute("aria-label", `Scale for ${param}`);
    if (document.activeElement !== num) num.value = Number.isFinite(entry.scale) ? String(entry.scale) : "1";
  } else if (entry.mode === "file") {
    select.value = `file:${entry.file}`;
    num.hidden = false;
    num.placeholder = "Scale";
    num.title = `Scale multiplier for ${param}`;
    num.setAttribute("aria-label", `Scale for ${param}`);
    if (document.activeElement !== num) num.value = Number.isFinite(entry.scale) ? String(entry.scale) : "1";
  }
}

let cachedRunGrid = { file: null, header: null };
const importSeq = new Map();

function nextImportToken(slotKey) {
  const next = (importSeq.get(slotKey) ?? 0) + 1;
  importSeq.set(slotKey, next);
  return next;
}

function isCurrentImport(slotKey, token, generation) {
  return generation === inputGeneration && importSeq.get(slotKey) === token && !busy;
}

function snapshotInputsForFallback(src) {
  return {
    ...src,
    runs: [...(src?.runs ?? [])],
    surfaces: { ...(src?.surfaces ?? {}) },
    seedExtraMaps: new Map(src?.seedExtraMaps ?? []),
    seedMapping: structuredClone(src?.seedMapping ?? {}),
    partner: {
      runs: [...(src?.partner?.runs ?? [])],
      roi: src?.partner?.roi ?? null,
      surfaces: { ...(src?.partner?.surfaces ?? {}) },
    },
  };
}

async function sniffNiftiFiles(files) {
  const info = new Map();
  for (const file of files) {
    if (!isNiftiName(file.name)) continue;
    try {
      const header = await readNiftiHeaderFromFile(file);
      const kind = isNiftiTimeSeries(header) ? "run" : isNiftiVolume3D(header) ? "volume3d" : "other";
      info.set(file, { kind, header });
    } catch (error) {
      throw new Error(`${file.name}: ${error.message}`, { cause: error });
    }
  }
  return info;
}

/** Batch-safe NIfTI header sniffing: skips ignored trees and isolates unreadable files to their owning job. */
async function sniffBatchNiftiFiles(files) {
  const niftiInfo = new Map();
  const niftiErrors = new Map();
  for (const file of files) {
    if (!isNiftiName(file.name)) continue;
    if (isIgnoredBatchPath(relativePathOf(file))) continue;
    try {
      const header = await readNiftiHeaderFromFile(file);
      const kind = isNiftiTimeSeries(header) ? "run" : isNiftiVolume3D(header) ? "volume3d" : "other";
      niftiInfo.set(file, { kind, header });
    } catch (error) {
      niftiErrors.set(file, `${file.name}: ${error.message}`);
    }
  }
  return { niftiInfo, niftiErrors };
}

const BATCH_AUX_SLOTS = new Set(["apertures", "roi", "template", "seed", "subjectHrf", "surfaces"]);

/** SHA-256 hashes auxiliary batch inputs so combine-sessions verifies content equality rather than name+size. */
async function hashBatchAuxFiles(files, { niftiInfo, niftiErrors }) {
  const hashes = new Map();
  if (!globalThis.crypto?.subtle) return hashes;
  for (const file of files) {
    if (niftiErrors?.has(file)) continue;
    if (isIgnoredBatchPath(relativePathOf(file))) continue;
    const niftiKind = niftiInfo?.get(file)?.kind ?? null;
    const classified = classifyFile(file.name, { niftiKind });
    if (!classified || !BATCH_AUX_SLOTS.has(classified.slot)) continue;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      hashes.set(file, await sha256(bytes));
    } catch {
      // Fail closed: an unreadable aux file stays unhashed so combine-sessions will not treat it as identical.
    }
  }
  return hashes;
}

async function currentRunGrid() {
  const firstRun = inputs.runs[0];
  if (!firstRun || !isNiftiName(firstRun.name)) return null;
  if (cachedRunGrid.file === firstRun) return cachedRunGrid.header;
  try {
    const header = await readNiftiHeaderFromFile(firstRun);
    cachedRunGrid = { file: firstRun, header };
    return header;
  } catch {
    return null;
  }
}

async function provenanceMapFileNames(files) {
  const provFile = files.find((file) => /_provenance\.json$/i.test(file.name));
  if (!provFile) return null;
  try {
    const prov = JSON.parse(await provFile.text());
    const names = new Set([...Object.values(prov?.mapFiles ?? {}), ...(Array.isArray(prov?.outputs) ? prov.outputs : [])]);
    return names.size ? names : null;
  } catch {
    return null;
  }
}

async function provenanceMapFileNamesByDir(files) {
  const byDir = new Map();
  for (const file of files) {
    if (!/_provenance\.json$/i.test(file.name)) continue;
    const rel = relativePathOf(file);
    if (isIgnoredBatchPath(rel)) continue;
    const idx = rel.lastIndexOf("/");
    const dir = idx >= 0 ? rel.slice(0, idx) : "";
    try {
      const prov = JSON.parse(await file.text());
      const names = [
        ...Object.values(prov?.mapFiles ?? {}),
        ...(Array.isArray(prov?.outputs) ? prov.outputs : []),
        ...(typeof prov?.lossless?.file === "string" ? [prov.lossless.file] : []),
        ...(typeof prov?.modelFile === "string" ? [prov.modelFile] : typeof prov?.prefix === "string" ? [modelFileName(prov.prefix)] : []),
        file.name,
      ];
      if (!names.length) continue;
      if (!byDir.has(dir)) byDir.set(dir, new Set());
      const set = byDir.get(dir);
      for (const name of names) set.add(name);
    } catch {
      // Ignore unreadable provenance files during scanning.
    }
  }
  return byDir;
}

async function detectBatchModelFiles(files, provenanceByDir = null) {
  const detected = new Set();
  for (const file of files) {
    if (!/\.json$/i.test(file.name)) continue;
    const rel = relativePathOf(file);
    if (isIgnoredBatchPath(rel)) continue;
    const idx = rel.lastIndexOf("/");
    const dir = idx >= 0 ? rel.slice(0, idx) : "";
    if (provenanceByDir?.get(dir)?.has(file.name)) continue;
    if (OUTPUT_MODEL_SIDECAR.test(file.name)) continue;
    if (/_(?:bold|events|physio|stim|sbref|t1w|t2w|flair|dwi|provenance)\.json$/i.test(file.name)) continue;
    if (/^(?:dataset_description|participants)\.json$/i.test(file.name)) continue;
    if (file.size > 512 * 1024) continue;
    try {
      const obj = JSON.parse(await file.text());
      if (obj && typeof obj === "object" && !Array.isArray(obj) && ("Prf_Function" in obj || "Param_Names" in obj || "SeedRoi" in obj)) {
        detected.add(file);
      }
    } catch {
      // Ignore non-model JSON files in study folders.
    }
  }
  return detected;
}

function readBatchJobFiles(job) {
  if (job.artifact?.kind === "directory") return batchSink.readJobFiles(job);
  return createZipSink().readJobFiles(job);
}

function renderBatchQueue() {
  const container = $("batchQueue");
  const locked = Boolean(busy);
  $("batchSessionModeField").hidden = !batchHasSessions;
  $("chooseBatchOutputBtn").hidden = typeof window.showDirectoryPicker !== "function";
  if (batchOutputDirName) {
    $("batchOutputInfo").textContent = `Saving outputs to ${batchOutputDirName}/`;
    $("batchOutputInfo").hidden = false;
  } else {
    $("batchOutputInfo").textContent = "";
    $("batchOutputInfo").hidden = true;
  }

  container.replaceChildren();
  if (!batchJobs.length) {
    const empty = document.createElement("p");
    empty.className = "nd-empty-state";
    empty.textContent = "No batch jobs queued";
    container.append(empty);
  } else {
    for (const job of batchJobs) {
      const row = document.createElement("div");
      row.className = "nd-volume-toggle";
      row.dataset.batchJob = job.id;

      const viewable = (job.status === "done" || job.status === "saved") && !locked;
      const viewBtn = document.createElement("button");
      viewBtn.className = "nd-view-btn";
      viewBtn.type = "button";
      viewBtn.textContent = "View";
      viewBtn.disabled = !viewable;
      viewBtn.setAttribute("aria-label", `View ${job.id}`);
      viewBtn.title = viewable ? `View ${job.id} in the viewer` : "Available when completed";
      viewBtn.addEventListener("click", () => void viewBatchJob(job).catch(report));

      const label = document.createElement("span");
      label.className = "nd-stage-label";
      label.textContent = describeBatchJob(job);
      label.title = job.error || job.problems?.join("; ") || label.textContent;

      const dlBtn = document.createElement("button");
      dlBtn.className = "nd-download-btn";
      dlBtn.type = "button";
      dlBtn.textContent = "Download";
      dlBtn.disabled = !(job.status === "done" || job.status === "saved") || locked;
      dlBtn.setAttribute("aria-label", `Download ${job.id}`);
      dlBtn.title = `Download ${job.id} results`;
      dlBtn.addEventListener("click", () => void downloadSingleBatchJob(job).catch(report));

      const removeBtn = document.createElement("button");
      removeBtn.className = "nd-btn-icon nd-btn-icon-sm";
      removeBtn.type = "button";
      removeBtn.textContent = "×";
      removeBtn.disabled = locked;
      removeBtn.setAttribute("aria-label", `Remove ${job.id} from batch`);
      removeBtn.title = `Remove ${job.id}`;
      removeBtn.addEventListener("click", () => {
        batchJobs = batchJobs.filter((item) => item.id !== job.id);
        renderBatchQueue();
      });

      row.append(viewBtn, label, dlBtn, removeBtn);
      container.append(row);

      const detail = job.error || (job.problems?.length ? job.problems[0] : null);
      if (detail) {
        const note = document.createElement("p");
        note.className = "nd-hint";
        note.textContent = detail.length > 88 ? `${detail.slice(0, 85)}…` : detail;
        note.title = detail;
        container.append(note);
      }
    }
  }

  const invalidModel = !$("modelJson").checkValidity();
  const blockedCount = batchJobs.filter((job) => job.status === "blocked").length;
  const runnableCount = batchJobs.filter((job) => job.status === "queued" || job.status === "cancelled" || job.status === "failed").length;
  const completedCount = batchJobs.filter((job) => job.status === "done" || job.status === "saved").length;
  const hasResume = batchJobs.some((job) => job.status === "cancelled" || job.status === "failed");

  const runBtn = $("runBatchBtn");
  runBtn.disabled = locked || invalidModel || Boolean(batchStudyModelError) || blockedCount > 0 || runnableCount === 0;
  runBtn.textContent = runnableCount > 0
    ? `${hasResume ? "Resume batch" : "Run batch"} (${runnableCount})`
    : "Run batch";

  const hint = $("batchHint");
  hint.title = "";
  if (batchStudyModelError) {
    hint.textContent = batchStudyModelError.length > 88 ? `${batchStudyModelError.slice(0, 85)}…` : batchStudyModelError;
    hint.title = batchStudyModelError;
  } else if (invalidModel) hint.textContent = "Fix the model JSON before running";
  else if (blockedCount > 0) hint.textContent = `Resolve or remove ${blockedCount} blocked job${blockedCount === 1 ? "" : "s"}`;
  else if (batchJobs.length > 0 && runnableCount === 0 && completedCount > 0) hint.textContent = `All ${completedCount} batch jobs completed`;
  else hint.textContent = "";
  hint.hidden = !hint.textContent;

  $("downloadBatchBtn").disabled = locked || completedCount === 0;
  $("clearBatchBtn").disabled = locked || batchJobs.length === 0;
}

function rebuildFolderBatchJobs({ preserveCompleted = true } = {}) {
  if (!batchFolderState) {
    batchJobs = revalidateBatchJobs(batchJobs, { analysis: analysis(), model, dataInputs: batchDataFallback });
    renderBatchQueue();
    return null;
  }
  const manualJobs = batchJobs.filter((job) => job.origin === "manual");
  const completedBySig = new Map();
  if (preserveCompleted) {
    for (const job of batchJobs) {
      if (job.origin === "folder" && (job.status === "done" || job.status === "saved")) {
        completedBySig.set(jobInputSignature(job, batchFolderState.fileHashes), job);
      }
    }
  }
  const planned = planBatch(batchFolderState.files, {
    niftiInfo: batchFolderState.niftiInfo,
    niftiErrors: batchFolderState.niftiErrors,
    fileHashes: batchFolderState.fileHashes,
    modelFiles: batchFolderState.modelFiles,
    provenanceResultNamesByDir: batchFolderState.provenanceResultNamesByDir,
    sessionMode: $("batchSessionMode").value,
    runFilter: $("batchRunFilter").value,
    dataInputs: batchDataFallback,
    analysis: analysis(),
    model,
  });
  batchHasSessions = planned.hasSessions;
  const restoredPlanned = planned.jobs.map((job) => {
    if (!preserveCompleted || job.status === "blocked") return job;
    const prev = completedBySig.get(jobInputSignature(job, batchFolderState.fileHashes));
    if (!prev) return job;
    return {
      ...job,
      status: prev.status,
      artifact: prev.artifact,
      seconds: prev.seconds,
      outName: prev.outName,
      outputs: prev.outputs,
      losslessSha256: prev.losslessSha256,
      runConfig: prev.runConfig,
      error: null,
    };
  });
  const usedIds = new Set(restoredPlanned.map((job) => job.id));
  const preservedManual = manualJobs.map((job) => {
    if (!usedIds.has(job.id)) {
      usedIds.add(job.id);
      return job;
    }
    let suffix = 2;
    while (usedIds.has(`${job.id}-${suffix}`)) suffix += 1;
    const nextId = `${job.id}-${suffix}`;
    usedIds.add(nextId);
    return { ...job, id: nextId };
  });
  batchJobs = revalidateBatchJobs([...restoredPlanned, ...preservedManual], { analysis: analysis(), model, dataInputs: batchDataFallback });
  renderBatchQueue();
  return planned;
}

async function loadBatchFolderFiles(files, precomputed = null) {
  const seq = ++batchLoadSeq;
  batchStudyModelError = null;
  batchRunMeta = null;
  const { niftiInfo, niftiErrors } = precomputed?.niftiInfo
    ? { niftiInfo: precomputed.niftiInfo, niftiErrors: precomputed.niftiErrors ?? new Map() }
    : await sniffBatchNiftiFiles(files);
  if (seq !== batchLoadSeq || busy) return null;
  const provenanceResultNamesByDir = precomputed?.provenanceResultNamesByDir
    ?? await provenanceMapFileNamesByDir(files);
  if (seq !== batchLoadSeq || busy) return null;
  const [modelFiles, fileHashes] = await Promise.all([
    precomputed?.modelFiles ? Promise.resolve(precomputed.modelFiles) : detectBatchModelFiles(files, provenanceResultNamesByDir),
    precomputed?.fileHashes ? Promise.resolve(precomputed.fileHashes) : hashBatchAuxFiles(files, { niftiInfo, niftiErrors }),
  ]);
  if (seq !== batchLoadSeq || busy) return null;

  batchFolderState = { files, niftiInfo, niftiErrors, fileHashes, modelFiles, provenanceResultNamesByDir };
  const planned = rebuildFolderBatchJobs({ preserveCompleted: false });
  if (!planned) return null;
  if (planned.studyModelFile) {
    try {
      await loadModelFile(planned.studyModelFile);
      if (seq !== batchLoadSeq || busy) return null;
      batchStudyModelError = null;
    } catch (error) {
      if (seq !== batchLoadSeq || busy) return null;
      batchStudyModelError = `Study model ${planned.studyModelFile.name}: ${error.message}`;
      renderBatchQueue();
    }
  }
  let schemeError = null;
  if (planned.studySchemeFile) {
    try {
      await loadColourFile(planned.studySchemeFile);
    } catch (error) {
      schemeError = error.message;
    }
  }
  if (seq !== batchLoadSeq || busy) return null;
  const label = planned.root ? `${planned.root} (${planned.jobs.length} jobs)` : `${planned.jobs.length} batch jobs`;
  fields.batchFolder.setText(planned.jobs.length ? label : FIELD_TEXT.batchFolder);
  fields.batchFolder.setHasFiles(planned.jobs.length > 0);
  $("batchSection").open = true;
  if (batchStudyModelError) {
    status(batchStudyModelError, { error: true, channel: "analysis" });
  } else if (schemeError) {
    status(schemeError, { error: true, channel: "analysis" });
  } else if (planned.jobs.length) {
    status(`Found ${planned.jobs.length} batch job${planned.jobs.length === 1 ? "" : "s"} · review in Batch`, { channel: "analysis" });
  } else {
    status("No runnable participant folders found in that directory", { error: true, channel: "analysis" });
  }
  return planned;
}

async function viewBatchJob(job) {
  if (busy) return;
  const seq = ++batchViewSeq;
  resultsLoadSeq += 1;
  const isAborted = () => seq !== batchViewSeq || Boolean(busy);
  const jobFiles = await readBatchJobFiles(job);
  if (isAborted()) return;
  await setInputs(job.inputs, { fromBatchView: true, isAborted });
  if (isAborted()) return;
  await loadSavedResultsFiles(jobFiles, inputGeneration, { fromBatchView: true, isAborted });
  if (isAborted()) return;
  status(`Viewing batch job ${job.id}`, { channel: "analysis" });
}

async function downloadSingleBatchJob(job) {
  if (job.artifact?.kind === "zip" && job.artifact.blob) {
    downloadFile(new File([job.artifact.blob], `${job.id}_maps.zip`, { type: "application/zip" }));
    return;
  }
  const files = await readBatchJobFiles(job);
  const entries = {};
  for (const file of files) entries[assertSafeOutputFilename(file.name)] = new Uint8Array(await file.arrayBuffer());
  downloadFile(new File([zipSync(entries, { level: 6 })], `${job.id}_maps.zip`, { type: "application/zip" }));
}

fields.batchFolder.onFiles((filesPromise) => {
  void filesPromise
    .then((files) => loadBatchFolderFiles(files))
    .catch((error) => status(error.message, { error: true, channel: "analysis" }));
});

$("batchSessionMode").addEventListener("change", () => {
  rebuildFolderBatchJobs();
});

$("batchRunFilter").addEventListener("input", () => {
  clearTimeout(batchFilterTimer);
  batchFilterTimer = setTimeout(() => {
    batchFilterTimer = 0;
    rebuildFolderBatchJobs();
  }, 150);
});

$("batchRunFilter").addEventListener("change", () => {
  if (batchFilterTimer) {
    clearTimeout(batchFilterTimer);
    batchFilterTimer = 0;
  }
  rebuildFolderBatchJobs();
});

$("addCurrentToBatch").addEventListener("click", () => {
  if (busy) return;
  const existingIds = new Set(batchJobs.map((job) => job.id));
  const job = createManualBatchJob(inputs, { existingIds, analysis: analysis(), model });
  batchJobs = [...batchJobs, job];
  $("batchSection").open = true;
  renderBatchQueue();
  status(`Added ${job.id} to batch queue`, { channel: "analysis" });
});

$("chooseBatchOutputBtn").addEventListener("click", () => {
  if (busy || typeof window.showDirectoryPicker !== "function") return;
  void window.showDirectoryPicker({ mode: "readwrite" })
    .then(async (handle) => {
      batchOutputDirHandle = handle;
      batchSink = createFolderSink(handle);
      batchOutputDirName = handle.name || "selected folder";
      await localMounts.mountHandle(handle, { remember: false }).catch(() => {});
      renderBatchQueue();
      status(`Batch outputs will save to ${batchOutputDirName}/`, { channel: "analysis" });
    })
    .catch((error) => {
      if (error?.name !== "AbortError") status(`Could not select output folder: ${error.message}`, { error: true });
    });
});

$("downloadBatchBtn").addEventListener("click", () => {
  if (busy) return;
  const now = new Date().toISOString();
  const cancelled = Boolean(batchRunMeta?.cancelled || batchJobs.some((job) => job.status === "cancelled"));
  const summaryText = `${JSON.stringify(buildBatchSummary({
    appVersion: APP.version,
    analysis: analysis(),
    model,
    normalise: $("normalise").checked,
    average: $("combine").value === "average",
    sessionMode: $("batchSessionMode").value,
    runFilter: $("batchRunFilter").value,
    jobs: batchJobs,
    startedAt: batchRunMeta?.startedAt ?? now,
    finishedAt: batchRunMeta?.finishedAt ?? now,
    cancelled,
  }), null, 2)}\n`;
  void assembleBatchZip(batchJobs, summaryText, readBatchJobFiles)
    .then((blob) => {
      downloadFile(new File([blob], "samsrf_batch_results.zip", { type: "application/zip" }));
    })
    .catch((error) => status(`Could not build batch archive: ${error.message}`, { error: true }));
});

$("clearBatchBtn").addEventListener("click", () => {
  if (busy) return;
  batchLoadSeq += 1;
  batchViewSeq += 1;
  resultsLoadSeq += 1;
  clearTimeout(batchFilterTimer);
  batchFilterTimer = 0;
  batchFolderState = null;
  batchJobs = [];
  batchHasSessions = false;
  batchSink = createZipSink();
  batchOutputDirHandle = null;
  batchOutputDirName = null;
  batchStudyModelError = null;
  batchRunMeta = null;
  fields.batchFolder.setText(FIELD_TEXT.batchFolder);
  fields.batchFolder.setHasFiles(false);
  renderBatchQueue();
  status("Cleared batch queue");
});

/** Replace the slots the files fill. A whole folder fills them all. */
async function addFiles(filesPromise, only, generation = inputGeneration) {
  const slotKey = only ?? "__auto__";
  const token = nextImportToken(slotKey);
  const files = await filesPromise;
  if (!isCurrentImport(slotKey, token, generation)) return;
  if ((only === "area" || only === "white") && files.length !== 1) throw new Error("Choose one file.");
  if (!only && files.some((file) => relativePathOf(file).includes("/"))) {
    const { niftiInfo: batchNiftiInfo, niftiErrors } = await sniffBatchNiftiFiles(files);
    if (!isCurrentImport(slotKey, token, generation)) return;
    const provenanceByDir = await provenanceMapFileNamesByDir(files);
    if (!isCurrentImport(slotKey, token, generation)) return;
    const batchModelFiles = await detectBatchModelFiles(files, provenanceByDir);
    if (!isCurrentImport(slotKey, token, generation)) return;
    if (isMultiParticipantBatch(files, { niftiInfo: batchNiftiInfo, niftiErrors, modelFiles: batchModelFiles, provenanceResultNamesByDir: provenanceByDir })) {
      await loadBatchFolderFiles(files, { niftiInfo: batchNiftiInfo, niftiErrors, modelFiles: batchModelFiles, provenanceResultNamesByDir: provenanceByDir });
      return;
    }
  }
  const niftiInfo = await sniffNiftiFiles(files);
  if (!isCurrentImport(slotKey, token, generation)) return;
  if (only === "area") {
    if (classifyFile(files[0].name)?.role !== "area") throw new Error(`${files[0].name}: Choose a FreeSurfer surface area file (*.area).`);
    await setInputs(mergeInputs(inputs, { surfaces: { area: files[0] } }));
  } else if (only === "white") {
    if (classifyFile(files[0].name)?.role !== "white") throw new Error(`${files[0].name}: Choose the white surface (e.g. lh.white or lh.white.surf.gii).`);
    await setInputs(mergeInputs(inputs, { surfaces: { white: files[0] } }));
  } else if (only) {
    if (only === "subjectHrf" && classifyFile(files[0].name)?.slot !== "subjectHrf") throw new Error(`${files[0].name}: SamSrf reads a subject HRF fit from a file named hrf_*.mat.`);
    if (only === "roi" && isNiftiName(files[0].name) && niftiInfo.get(files[0])?.kind === "run") {
      throw new Error(`${files[0].name}: ROI mask must be a 3D NIfTI volume, not a 4D time series.`);
    }
    if (only === "apertures" && isNiftiName(files[0].name) && niftiInfo.get(files[0])?.kind === "run") {
      throw new Error(`${files[0].name}: Apertures NIfTI must be 3D (x × y × t), not a 4D volume.`);
    }
    await setInputs(mergeInputs(inputs, { [only]: only === "runs" ? [...files].sort(compareRunNames) : files[0] }));
  } else {
    const [runGrid, resultFileNames] = await Promise.all([
      currentRunGrid(),
      provenanceMapFileNames(files),
    ]);
    if (!isCurrentImport(slotKey, token, generation)) return;
    const { filled, ignored } = sortFiles(files, { niftiInfo, runGrid, resultFileNames });
    if (filled.results?.length) {
      const resultFiles = [...filled.results];
      const remaining = Object.fromEntries(Object.entries(filled).filter(([slot]) => slot !== "results" && slot !== "model"));
      const hasOtherInputs = Object.keys(remaining).length > 0 || Boolean(filled.model);
      if (hasOtherInputs) {
        if (filled.model) await loadModelFile(filled.model, generation);
        if (!isCurrentImport(slotKey, token, generation)) return;
        if (Object.keys(remaining).length) await setInputs(mergeInputs(inputs, remaining));
        if (!isCurrentImport(slotKey, token, generation)) return;
        try {
          await loadSavedResultsFiles(resultFiles, generation);
        } catch (error) {
          if (generation === inputGeneration) status(error.message, { error: true });
        }
      } else {
        await loadSavedResultsFiles(resultFiles, generation);
      }
      if (!isCurrentImport(slotKey, token, generation)) return;
      if (ignored.length) status(`Not used: ${ignored.join(", ")}`, { error: true });
      return;
    }
    if (filled.scheme) {
      await loadColourFile(filled.scheme, generation);
      if (!isCurrentImport(slotKey, token, generation)) return;
    }
    if (filled.model) await loadModelFile(filled.model, generation);
    if (!isCurrentImport(slotKey, token, generation)) return;
    await setInputs(mergeInputs(inputs, filled));
    if (ignored.length) status(`Not used: ${ignored.join(", ")}`, { error: true });
  }
}

function previewProblem() {
  if (!result) return null;
  if (result.space === "volume") {
    if (!viewer.hasVolume || !result.volume) return null;
    if (!sameNiftiGrid(viewer.volumeDescriptor, result.volume)) {
      return "The displayed volume grid does not match these volumetric maps.";
    }
    return null;
  }
  const committedMesh = viewer.surfaceFile;
  if (!committedMesh) return null;
  const committedPartner = viewer.partnerSurfaceFile;
  const hemiConflict = previewHemisphereConflict(result.hemisphere, committedMesh, committedPartner);
  if (hemiConflict) return hemiConflict;
  if (viewer.vertexCount !== result.vertexCount) {
    const meshName = committedPartner ? `${committedMesh.name} + ${committedPartner.name}` : committedMesh.name;
    return `The maps have ${result.vertexCount} vertices but ${meshName} has ${viewer.vertexCount}.`;
  }
  if (result.hemisphere === "bi" && result.nvertLh !== null && viewer.nvertLh !== null && result.nvertLh !== viewer.nvertLh) {
    return `The bilateral maps have ${result.nvertLh} LH + ${result.vertexCount - result.nvertLh} RH vertices, but the displayed surface has ${viewer.nvertLh} LH + ${viewer.vertexCount - viewer.nvertLh} RH.`;
  }
  return null;
}

function canViewResult() {
  if (!result) return false;
  if (result.space === "volume") return Boolean(viewer.hasVolume && result.volume && !previewProblem());
  return Boolean(viewer.surfaceFile && !previewProblem());
}

async function showVolumeBackground(bytes, name, descriptor) {
  shownSurface = { mesh: null, partnerMesh: null, curv: null, partnerCurv: null, role: null };
  const preferredView = VOLUME_VIEWS.has(view) ? view : "multiplanar";
  const ok = await viewer.showVolume(bytes, name, descriptor, preferredView);
  if (ok) {
    setToolbarMode("volume");
    updateEmptyState();
  }
  return ok;
}

async function syncDisplaySurface(preferHemisphere = null, isAborted = null) {
  const spec = displaySurfaceSpec(inputs, preferHemisphere);
  const unchanged = spec.mesh === shownSurface.mesh
    && spec.partnerMesh === shownSurface.partnerMesh
    && spec.curv === shownSurface.curv
    && spec.partnerCurv === shownSurface.partnerCurv
    && spec.role === shownSurface.role;
  if (unchanged) return { ok: !isAborted?.(), spec, error: null };
  shownSurface = {
    mesh: spec.mesh,
    partnerMesh: spec.partnerMesh,
    curv: spec.curv,
    partnerCurv: spec.partnerCurv,
    role: spec.role,
  };
  try {
    const committed = await viewer.showSurface(spec.mesh, spec.curv, {
      partnerMesh: spec.partnerMesh,
      partnerCurvature: spec.partnerCurv,
      role: spec.role ?? "mesh",
    });
    if (!committed || isAborted?.()) return { ok: false, spec, error: null };
    if (spec.mesh) setToolbarMode(spec.bilateral ? "bilateral" : "surface");
    viewer.setView(view, spec.bilateral ? "bi" : hemisphere());
    updateEmptyState();
    if (spec.mesh) {
      const label = spec.partnerMesh ? `${spec.mesh.name} + ${spec.partnerMesh.name}` : spec.mesh.name;
      const curvLabel = spec.curv && spec.partnerCurv
        ? `${spec.curv.name} + ${spec.partnerCurv.name}`
        : (spec.curv?.name ?? spec.partnerCurv?.name ?? null);
      log.log(`Showing ${label}${curvLabel ? ` shaded by ${curvLabel}` : ""}`, "info", "technical");
    }
    return { ok: true, spec, error: null };
  } catch (error) {
    if (isAborted?.()) return { ok: false, spec, error: null };
    shownSurface = { mesh: null, partnerMesh: null, curv: null, partnerCurv: null, role: null };
    updateEmptyState();
    return { ok: true, spec, error: `The surface could not be shown: ${error.message}` };
  }
}

async function setInputs(next, { fromBatchView = false, isAborted = null } = {}) {
  if (isAborted?.()) return;
  const previous = inputs;
  // A subject HRF fit that arrives is the HRF to use; the select can switch back.
  if (!fromBatchView && next.subjectHrf && next.subjectHrf !== inputs.subjectHrf && analysis() !== "cf") {
    model = reconcileHookeJeevesSteps({ ...model, Hrf: subjectHrfName(next.subjectHrf.name) });
  }
  inputs = next;
  if (!fromBatchView) batchDataFallback = snapshotInputsForFallback(next);
  const kind = analysis();
  const normalise = $("normalise").checked;
  const average = $("combine").value === "average";
  const keepResult = !fromBatchView
    && Boolean(result)
    && (result.source === "loaded"
      || (result.analysis === kind
        && result.normalise === normalise
        && result.average === average
        && JSON.stringify(result.model) === JSON.stringify(model)
        && sameScientificInputs(previous, next, kind, model)
        && scientificHemisphere(kind, model, next) !== null));
  if (!keepResult) clearResult();
  renderInputs();
  const volumeActive = inputSpace(next) === "volume" || (keepResult && result?.space === "volume");
  const preferHemi = keepResult && result && result.hemisphere !== "bi" && result.hemisphere !== "srf" && result.hemisphere !== "vol"
    ? result.hemisphere
    : null;
  let surfaceError = null;
  let activeSpec = { mesh: null, partnerMesh: null, curv: null, partnerCurv: null, role: null, bilateral: false };
  if (!volumeActive) {
    const sync = await syncDisplaySurface(preferHemi, isAborted);
    if (!sync.ok || isAborted?.()) return;
    activeSpec = sync.spec;
    surfaceError = sync.error;
  }
  const scientificChanged = result?.source === "loaded"
    ? !sameScientificInputs(previous, next, result.analysis, result.model ?? model)
    : !sameScientificInputs(previous, next, kind, model);
  if (keepResult && result) {
    renderResult();
    const mismatch = !surfaceError ? previewProblem() : null;
    if (mismatch) {
      $("location").textContent = "";
      $("colourLegend").hidden = true;
      surfaceError = mismatch;
    } else {
      const target = result.shown ?? [...result.mapOf].find(([, name]) => name === mapOrder([...result.mapOf.values()])[0])?.[0];
      if (canViewResult() && target && !surfaceError) {
        try {
          await showMap(target);
        } catch (error) {
          $("location").textContent = "";
          surfaceError = `The map could not be shown on ${activeSpec.mesh?.name ?? "the surface"}: ${error.message}`;
        }
        if (isAborted?.()) return;
      }
    }
    if (result.source === "loaded" && scientificChanged) {
      inspectPrepController?.abort();
      if (inputs.runs.length) {
        void attachTimeSeriesToLoadedResult();
      } else {
        void revertLoadedInspectorToMapsOnly(result);
      }
    }
  } else if (!surfaceError && activeSpec.mesh) {
    const hemi = scientificHemisphere(kind, model, inputs);
    surfaceError = previewHemisphereConflict(hemi, activeSpec.mesh, activeSpec.partnerMesh);
  }
  if (isAborted?.()) return;
  updateEmptyState();
  updateRunButton();
  if (surfaceError) status(surfaceError, { error: true });
  else status(missingInputs(kind, model, inputs).length ? "Add the remaining inputs" : "Ready");
}

function importInto(slot) {
  return (filesPromise) => {
    const generation = inputGeneration;
    exampleControl.cancel();
    void addFiles(filesPromise, slot, generation).catch((error) => {
      if (generation === inputGeneration) status(error.message, { error: true });
    });
  };
}
async function loadVertexHrfFromEntries(entries, seq, generation = inputGeneration) {
  if (!entries?.length || seq !== vertexHrfLoadSeq || generation !== inputGeneration || busy) return;
  const mapSet = await readMapSet(entries);
  if (seq !== vertexHrfLoadSeq || generation !== inputGeneration || busy) return;
  const extracted = extractVertexHrfMaps(mapSet);
  const nextModel = analysis() === "cf"
    ? model
    : reconcileHookeJeevesSteps({ ...model, Hrf: safeVertexHrfModelName(extracted.label) });
  model = nextModel;
  await setInputs({ ...inputs, vertexHrf: extracted });
  status(`Loaded vertex-wise HRF maps from ${extracted.label}`);
}

async function loadSeedMapsFromEntries(entries, seq, generation = inputGeneration) {
  if (!entries?.length || seq !== seedMapsLoadSeq || generation !== inputGeneration || busy) return;
  const mapSet = await readMapSet(entries);
  if (seq !== seedMapsLoadSeq || generation !== inputGeneration || busy) return;
  const mapping = reconcileSeedMapping(model, mapSet, {}, inputs.seedExtraMaps);
  $("seedSection").open = true;
  await setInputs({ ...inputs, seedSource: mapSet, seedMapping: mapping });
  status(`Loaded fine-fit seed maps from ${mapSet.label} (${mapSet.values.length} rows)`);
}

async function loadExtraSeedFiles(files, seq, generation = inputGeneration) {
  if (!files?.length || seq !== extraSeedLoadSeq || generation !== inputGeneration || busy) return;
  const entries = await Promise.all(files.map(named));
  if (seq !== extraSeedLoadSeq || generation !== inputGeneration || busy) return;
  const nextExtras = new Map();
  const sides = entries.map((entry) => hemisphereOf(entry.name));
  const isBilateralPair = entries.length === 2
    && ((sides[0] === "lh" && sides[1] === "rh") || (sides[0] === "rh" && sides[1] === "lh"))
    && hemisphereStem(entries[0].name) === hemisphereStem(entries[1].name);
  if (isBilateralPair) {
    const single = await readSingleScalarMap(entries);
    if (seq !== extraSeedLoadSeq || generation !== inputGeneration || busy) return;
    nextExtras.set(single.name, single);
  } else {
    for (const entry of entries) {
      const single = await readSingleScalarMap(entry);
      if (seq !== extraSeedLoadSeq || generation !== inputGeneration || busy) return;
      if (nextExtras.has(single.name)) throw new Error(`Duplicate extra seed map ${single.name}.`);
      nextExtras.set(single.name, single);
    }
  }
  const mapping = reconcileSeedMapping(model, inputs.seedSource, inputs.seedMapping, nextExtras);
  $("seedSection").open = true;
  await setInputs({ ...inputs, seedExtraMaps: nextExtras, seedMapping: mapping });
  status(`Loaded ${nextExtras.size} extra seed map${nextExtras.size === 1 ? "" : "s"}`);
}

fields.runs.onFiles(importInto(null));
for (const slot of ["apertures", "roi", "template", "seed", "area", "white", "subjectHrf"]) fields[slot].onFiles(importInto(slot));
fields.vertexHrf.onFiles((filesPromise) => {
  const generation = inputGeneration;
  const seq = ++vertexHrfLoadSeq;
  void filesPromise
    .then((files) => Promise.all(files.map(named)))
    .then((entries) => loadVertexHrfFromEntries(entries, seq, generation))
    .catch((error) => {
      if (seq === vertexHrfLoadSeq && generation === inputGeneration) status(error.message, { error: true });
    });
});
fields.seedMaps.onFiles((filesPromise) => {
  const generation = inputGeneration;
  const seq = ++seedMapsLoadSeq;
  void filesPromise
    .then((files) => Promise.all(files.map(named)))
    .then((entries) => loadSeedMapsFromEntries(entries, seq, generation))
    .catch((error) => {
      if (seq === seedMapsLoadSeq && generation === inputGeneration) status(error.message, { error: true });
    });
});
fields.extraSeed.onFiles((filesPromise) => {
  const generation = inputGeneration;
  const seq = ++extraSeedLoadSeq;
  void filesPromise
    .then((files) => loadExtraSeedFiles(files, seq, generation))
    .catch((error) => {
      if (seq === extraSeedLoadSeq && generation === inputGeneration) status(error.message, { error: true });
    });
});
$("useLastVertexHrf").addEventListener("click", () => {
  if (!lastCompleted || busy) return;
  try {
    const extracted = extractVertexHrfMaps(lastCompleted);
    if (analysis() !== "cf") model = reconcileHookeJeevesSteps({ ...model, Hrf: safeVertexHrfModelName(extracted.label) });
    void setInputs({ ...inputs, vertexHrf: extracted }).then(() => {
      status(`Using vertex-wise HRF maps from ${extracted.label}`);
    }).catch(report);
  } catch (error) {
    status(error.message, { error: true });
  }
});
$("clearVertexHrf").addEventListener("click", () => {
  if (busy) return;
  vertexHrfLoadSeq += 1;
  fields.vertexHrf.input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }));
  void setInputs({ ...inputs, vertexHrf: null }).catch(report);
});
$("useLastSeedBtn").addEventListener("click", () => {
  if (!lastCompleted || busy) return;
  const mapping = reconcileSeedMapping(model, lastCompleted, {}, inputs.seedExtraMaps);
  $("seedSection").open = true;
  void setInputs({ ...inputs, seedSource: lastCompleted, seedMapping: mapping }).then(() => {
    status(`Using ${lastCompleted.label} as fine-fit seeds`);
  }).catch(report);
});
$("clearSeedBtn").addEventListener("click", () => {
  if (busy) return;
  seedMapsLoadSeq += 1;
  extraSeedLoadSeq += 1;
  fields.seedMaps.input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }));
  fields.extraSeed.input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }));
  if ("Seed_Fine_Fit" in model) {
    const nextModel = { ...model };
    delete nextModel.Seed_Fine_Fit;
    model = nextModel;
  }
  void setInputs({ ...inputs, seedSource: null, seedExtraMaps: new Map(), seedMapping: {} }).catch(report);
});
fields.model.onFiles((filesPromise) => {
  const generation = inputGeneration;
  void filesPromise.then(([file]) => loadModelFile(file, generation)).catch((error) => {
    if (generation === inputGeneration) status(error.message, { error: true });
  });
});
fields.results.onFiles((filesPromise) => {
  const generation = inputGeneration;
  void filesPromise.then((files) => loadSavedResultsFiles(files, generation)).catch((error) => {
    if (generation === inputGeneration) status(error.message, { error: true });
  });
});
fields.compare.onFiles((filesPromise) => {
  const generation = inputGeneration;
  void filesPromise.then((files) => loadCompareResultsFiles(files, generation)).catch((error) => {
    if (generation === inputGeneration) status(error.message, { error: true });
  });
});
fields.scheme.onFiles((filesPromise) => {
  const generation = inputGeneration;
  void filesPromise.then(([file]) => loadColourFile(file, generation)).catch((error) => {
    if (generation === inputGeneration) status(error.message, { error: true });
  });
});
$("clearInputs").addEventListener("click", () => {
  inputGeneration += 1;
  batchViewSeq += 1;
  seedMapsLoadSeq += 1;
  extraSeedLoadSeq += 1;
  vertexHrfLoadSeq += 1;
  lastCompleted = null;
  exampleControl.reset();
  clearCompareInspector();
  clearResult();
  for (const field of Object.values(fields)) {
    field.input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending: true } }));
  }
  fields.results.setText(FIELD_TEXT.results);
  fields.results.setHasFiles(false);
  fields.compare.setText(FIELD_TEXT.compare);
  fields.compare.setHasFiles(false);
  void setInputs(emptyInputs()).catch(report);
});

// ---- Model ----

function fillPresets() {
  $("preset").replaceChildren(...presetsFor(analysis()).map(({ id, label }) => new Option(label, id)));
}
$("hrf").replaceChildren(...HRF_OPTIONS.map(({ value, label }) => new Option(label, value)));
$("arithmeticReference").replaceChildren(...Object.entries(ARITHMETIC_REFERENCES).map(([value, label]) => new Option(label, value)));
$("exportConvention").replaceChildren(...Object.entries(EXPORT_CONVENTIONS).map(([value, label]) => new Option(label, value)));

function settings() {
  const scalingFactor = $("scalingFactor").readOnly ? editableScalingFactor : Number($("scalingFactor").value);
  const tr = Number($("tr").value);
  return {
    scalingFactor: scalingFactor > 0 ? scalingFactor : DEFAULT_SETTINGS.scalingFactor,
    tr: tr > 0 ? tr : DEFAULT_SETTINGS.tr,
    exportConvention: $("exportConvention").value,
    dataPrecision: $("dataPrecision").value,
    arithmeticReference: $("arithmeticReference").value,
    cssConvention: $("cssConvention").value,
  };
}

function resetModel() {
  modelFromPreset = true;
  const kind = analysis();
  const next = buildModel(presetId(), settings());
  if (next.Data_Precision === "single" && singleUnsupportedReason(next, kind)) {
    delete next.Data_Precision;
  }
  model = withInputNames(next, kind, inputs);
  renderModel();
}

/** Write the model into the JSON view and the controls that mirror its fields. */
function renderModel() {
  batchStudyModelError = null;
  const kind = analysis();
  const fixedScale = modelFromPreset && PRESETS[presetId()]?.fixedScalingFactor !== undefined;
  $("modelJson").value = JSON.stringify(model, null, 2);
  $("modelJson").setCustomValidity("");
  if ("TR" in model) $("tr").value = String(model.TR);
  if ("Scaling_Factor" in model) {
    $("scalingFactor").value = String(model.Scaling_Factor);
    if (!fixedScale) editableScalingFactor = Number(model.Scaling_Factor);
  } else {
    $("scalingFactor").value = String(editableScalingFactor);
  }
  $("scalingFactor").readOnly = fixedScale;
  if ("Hrf" in model) {
    const value = hrfValue(model.Hrf);
    $("hrf").querySelector('option[value="custom"]')?.remove();
    $("hrf").querySelector('option[value="subject"]')?.remove();
    if (value === "custom") {
      const option = new Option("Custom HRF (model JSON)", "custom");
      option.disabled = true;
      $("hrf").append(option);
    }
    if (value === "subject" || inputs.subjectHrf) {
      const option = new Option(`Subject HRF (${inputs.subjectHrf?.name ?? `${model.Hrf}.mat`})`, "subject");
      option.disabled = !inputs.subjectHrf;
      $("hrf").append(option);
    }
    $("hrf").value = value;
  }
  $("subjectHrfField").hidden = kind === "cf" || !(isSubjectHrf(model.Hrf) || inputs.subjectHrf);
  $("fineFit").value = fineFit(model);
  $("fineFitThreshold").value = String(model.Fine_Fit_Threshold ?? 0.01);
  $("coarseOnly").checked = Boolean(model.Coarse_Fit_Only);
  $("dataPrecision").value = model.Data_Precision ?? "double";
  $("arithmeticReference").value = arithmeticReference(model.Arithmetic_Reference);
  $("cssConvention").value = model.Css_Convention ?? "nonnegative";
  $("cssConventionField").hidden = kind !== "prf" || !isFlagEnabled(model.Compressive_Nonlinearity);
  $("exportConvention").value = exportConvention(model.Export_Convention);
  $("revcorThreshold").value = String(model.R2_Threshold ?? 0);
  $("stimulusFields").hidden = kind === "cf";
  $("hrfField").hidden = kind === "cf";
  $("cfInputs").hidden = kind !== "cf";
  $("whiteField").hidden = kind !== "cf" || !(Number(model.Smoothing) > 0);
  for (const element of document.querySelectorAll("[data-analysis]")) element.hidden = element.dataset.analysis !== kind;
  renderSeedAndVertexHrfControls();
  $("runButton").textContent = ANALYSES[kind].runLabel;
  updateRunButton();
}

function editModel(change) {
  model = change(model);
  if (result?.source !== "loaded") clearResult();
  renderModel();
}

async function loadModelFile(file, generation = inputGeneration, { hrfOverride } = {}) {
  const seq = ++colourImportSeq;
  const text = await file.text();
  if (generation !== inputGeneration || busy) return;
  let maybeJson = null;
  try {
    maybeJson = JSON.parse(text);
    if (isColourJsonObject(maybeJson)) {
      if (seq !== colourImportSeq) return;
      if (file.size > MAX_SCHEME_FILE_BYTES) {
        throw new Error(`${file.name}: colour file is too large (max 2 MB).`);
      }
      await applyColourText(file.name, text);
      return;
    }
  } catch (error) {
    if (/colour file is too large|Unknown colour scheme|NiiVue colormap|no def_cmap_/i.test(error?.message ?? "")) throw error;
    // Let parseModel report invalid JSON.
  }
  const modelText = applyModelHrfOverride(text, maybeJson, analysis(), hrfOverride);
  const parsed = parseModel(modelText, analysis());
  modelFromPreset = false;
  editModel(() => withInputNames(parsed, analysis(), inputs));
  if (analysis() === "prf" && typeof parsed.Seed_Fine_Fit === "string" && parsed.Seed_Fine_Fit.trim() !== "") {
    $("seedSection").open = true;
  }
  status(`Model ${parsed.Name} loaded from ${file.name}`);
}

// ---- Colour schemes & legend ----

const SCHEME_GROUP_LABELS = Object.freeze({
  samsrf: "SamSrf",
  surfannotate: "SurfAnnotate",
  classic: "Classic",
  custom: "Custom",
});

function formatScaleNumber(value) {
  return Number.isFinite(value) ? String(Number(value.toPrecision(4))) : "";
}

function syncScaleControls(style = null) {
  const fieldEl = $("scaleField");
  const minInput = $("scaleMin");
  const maxInput = $("scaleMax");
  const autoBtn = $("scaleAuto");
  const hint = $("scaleHint");
  const nameEl = $("scaleMapName");
  const shownName = activeMapName();
  const key = shownName ? scaleKey(shownName) : null;
  if (!shownName || !key) {
    fieldEl.hidden = true;
    delete fieldEl.dataset.scaleKey;
    minInput.setCustomValidity("");
    maxInput.setCustomValidity("");
    hint.hidden = true;
    hint.textContent = "";
    return;
  }
  const sameKey = fieldEl.dataset.scaleKey === key;
  fieldEl.dataset.scaleKey = key;
  fieldEl.hidden = false;
  nameEl.textContent = mapLabel(shownName);
  const stored = colourState?.scaleBounds && Object.hasOwn(colourState.scaleBounds, key)
    ? colourState.scaleBounds[key]
    : null;
  const minVal = stored?.min ?? null;
  const maxVal = stored?.max ?? null;
  const autoWindow = style?.scaleKey === key && style?.autoWindow
    ? style.autoWindow
    : lastLegendSpec?.scaleKey === key && lastLegendSpec?.autoWindow
      ? lastLegendSpec.autoWindow
      : null;
  minInput.placeholder = autoWindow ? formatScaleNumber(autoWindow[0]) : "Auto";
  maxInput.placeholder = autoWindow ? formatScaleNumber(autoWindow[1]) : "Auto";
  autoBtn.disabled = minVal === null && maxVal === null;
  if (sameKey && (minInput.validity.customError || maxInput.validity.customError)) {
    return;
  }
  if (document.activeElement !== minInput) minInput.value = minVal === null ? "" : String(minVal);
  if (document.activeElement !== maxInput) maxInput.value = maxVal === null ? "" : String(maxVal);
  minInput.setCustomValidity("");
  maxInput.setCustomValidity("");
  const conflict = Boolean(style?.scaleKey === key ? style.conflict : lastLegendSpec?.scaleKey === key ? lastLegendSpec.conflict : false);
  if (conflict && autoWindow) {
    hint.textContent = `Bounds cross automatic range (${formatScaleNumber(autoWindow[0])}–${formatScaleNumber(autoWindow[1])}); using Auto`;
    hint.hidden = false;
  } else {
    hint.textContent = "";
    hint.hidden = true;
  }
}

function syncColourControls(style = null) {
  const kind = activeMapKind();
  const active = activeSchemeForKind(colourState, kind);
  const available = schemesForKind(colourState, kind);
  const byGroup = new Map();
  for (const scheme of available) {
    const key = scheme.group ?? "custom";
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(scheme);
  }
  const groups = [];
  for (const groupKey of ["samsrf", "surfannotate", "classic", "custom"]) {
    const items = byGroup.get(groupKey);
    if (!items?.length) continue;
    const optgroup = document.createElement("optgroup");
    optgroup.label = SCHEME_GROUP_LABELS[groupKey] ?? groupKey;
    for (const item of items) {
      optgroup.append(new Option(item.label, item.id, false, item.id === active.id));
    }
    groups.push(optgroup);
  }
  if (colormapSelect) {
    colormapSelect.replaceChildren(...groups);
    colormapSelect.value = active.id;
  }
  $("reverseScheme").checked = Boolean(active.reverse);
  $("mirrorPolar").checked = Boolean(colourState.mirrorPolar);
  syncScaleControls(style);
}

function updateLegendVisibility() {
  const el = $("colourLegend");
  el.hidden = !lastLegendSpec || activeTab === "inspect" || !result || !canViewResult();
}

function paintCanvas(canvas, imageData) {
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const img = ctx.createImageData(imageData.width, imageData.height);
  img.data.set(imageData.data);
  ctx.putImageData(img, 0, 0);
}

function formatTick(value, kind) {
  const rounded = Number(value.toPrecision(3));
  return kind === "eccentricity" || kind === "signed" ? `${rounded}°` : `${rounded}`;
}

function renderLegend(spec) {
  lastLegendSpec = spec;
  const el = $("colourLegend");
  el.replaceChildren();
  if (!spec) {
    el.hidden = true;
    return;
  }
  const header = document.createElement("div");
  header.className = "nd-viewer-legend-header";
  const title = document.createElement("span");
  title.className = "nd-viewer-legend-title";
  title.textContent = `${spec.label} — ${spec.scheme.label}${spec.scheme.reverse ? " (reversed)" : ""}`;
  const note = document.createElement("span");
  header.append(title, note);
  el.append(header);

  if (spec.kind === "polar") {
    const isBi = spec.hemisphere === "bi";
    const hasSplit = Number.isInteger(spec.nvertLh) && spec.nvertLh > 0;
    const mirrored = Boolean(colourState.mirrorPolar);
    note.textContent = !mirrored
      ? "Unmirrored"
      : isBi
        ? (hasSplit ? "Mirrored LH / RH" : "Bilateral (split unknown · unmirrored)")
        : spec.hemisphere === "rh"
          ? "Right hemisphere (mirrored)"
          : "Left hemisphere";
    const swatches = document.createElement("div");
    swatches.className = "nd-viewer-legend-swatches";
    const addWheel = (side, caption) => {
      const chip = document.createElement("span");
      chip.className = "nd-viewer-legend-chip";
      const canvas = document.createElement("canvas");
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", caption);
      paintCanvas(canvas, paintPolarWheel(spec.scheme.rgba, 52, { side }));
      const text = document.createElement("span");
      text.textContent = caption;
      chip.append(canvas, text);
      swatches.append(chip);
    };
    if (isBi && mirrored && hasSplit) {
      addWheel("lh", "LH (+90° up, 0° right)");
      addWheel("rh", "RH (+90° up, ±180° left)");
    } else if (mirrored && spec.hemisphere === "rh") {
      addWheel("rh", "RH (+90° up, ±180° left)");
    } else {
      addWheel("lh", "+90° up, 0° right, −90° down");
    }
    el.append(swatches);
  } else {
    const [low, high] = spec.window;
    const mid = (low + high) / 2;
    const hasCustom = spec.custom && (spec.custom.min !== null || spec.custom.max !== null);
    const notes = [];
    if (spec.scheme.cvdSafe) notes.push("CVD-friendly");
    if (spec.conflict) notes.push("Custom range ignored");
    else if (hasCustom) notes.push("Custom range");
    note.textContent = notes.join(" · ");
    const lowPrefix = !spec.conflict && spec.custom?.min !== null && (spec.clamped?.below ?? 0) > 0 ? "≤ " : "";
    const highPrefix = !spec.conflict && spec.custom?.max !== null && (spec.clamped?.above ?? 0) > 0 ? "≥ " : "";
    const lowTick = `${lowPrefix}${formatTick(low, spec.kind)}`;
    const midTick = formatTick(mid, spec.kind);
    const highTick = `${highPrefix}${formatTick(high, spec.kind)}`;
    const ramp = document.createElement("canvas");
    ramp.className = "nd-viewer-legend-ramp";
    ramp.setAttribute("role", "img");
    ramp.setAttribute("aria-label", `${spec.label} colour scale from ${lowTick} to ${highTick}`);
    paintCanvas(ramp, paintColorRamp(spec.scheme.rgba, 256, 10));
    const ticks = document.createElement("div");
    ticks.className = "nd-viewer-legend-ticks";
    for (const text of [lowTick, midTick, highTick]) {
      const span = document.createElement("span");
      span.textContent = text;
      ticks.append(span);
    }
    el.append(ramp, ticks);
  }
  updateLegendVisibility();
}

async function applyColourText(fileName, text) {
  const parsed = parseColourSchemeFile(fileName, text);
  if (parsed.kind === "defaults") {
    colourState = applyColourDefaults(colourState, parsed);
    savePersistedColourState(colourState);
    fields.scheme.setText(fileName);
    fields.scheme.setHasFiles(true);
    syncColourControls();
    if (result?.shown && canViewResult()) await showMap();
    status(`Loaded colour defaults from ${fileName}`);
    return;
  }
  const kind = activeMapKind();
  const nextCustom = Object.assign(Object.create(null), colourState.custom);
  nextCustom[parsed.scheme.id] = parsed.scheme;
  colourState = {
    ...colourState,
    custom: nextCustom,
    byKind: {
      ...colourState.byKind,
      [kind]: { id: parsed.scheme.id, reverse: false },
    },
  };
  savePersistedColourState(colourState);
  fields.scheme.setText(fileName);
  fields.scheme.setHasFiles(true);
  syncColourControls();
  if (result?.shown && canViewResult()) await showMap();
  const warn = kind === "polar" && parsed.seamDelta > 24 ? " · note: endpoints differ (non-cyclic seam)" : "";
  status(`Loaded colour scheme "${parsed.scheme.label}"${warn}`);
}

async function loadColourFile(file, generation = inputGeneration) {
  if (file.size > MAX_SCHEME_FILE_BYTES) {
    throw new Error(`${file.name}: colour file is too large (max 2 MB).`);
  }
  const seq = ++colourImportSeq;
  const text = await file.text();
  if (seq !== colourImportSeq || generation !== inputGeneration || busy) return;
  await applyColourText(file.name, text);
}

toolbar.addEventListener("nd-colormap-change", ({ detail }) => {
  colourImportSeq += 1;
  const kind = activeMapKind();
  colourState = {
    ...colourState,
    byKind: {
      ...colourState.byKind,
      [kind]: { id: detail.value, reverse: kind === "polar" && detail.value === "romao" },
    },
  };
  savePersistedColourState(colourState);
  syncColourControls();
  if (result?.shown && canViewResult()) void showMap().catch((error) => status(error.message, { error: true }));
});

function parseOptionalBound(input) {
  if (input.validity?.badInput) return { ok: false, value: null };
  const raw = input.value.trim();
  if (!raw) return { ok: true, value: null };
  const num = Number(raw);
  if (!Number.isFinite(num)) return { ok: false, value: null };
  return { ok: true, value: num };
}

function applyScaleInputs() {
  const shownName = activeMapName();
  const key = shownName ? scaleKey(shownName) : null;
  if (!key) return;
  const minInput = $("scaleMin");
  const maxInput = $("scaleMax");
  const hint = $("scaleHint");
  minInput.setCustomValidity("");
  maxInput.setCustomValidity("");
  const minParsed = parseOptionalBound(minInput);
  const maxParsed = parseOptionalBound(maxInput);
  if (!minParsed.ok) {
    minInput.setCustomValidity("Enter a finite lower bound or leave blank for Auto.");
    minInput.reportValidity();
    hint.textContent = "Enter a finite lower bound";
    hint.hidden = false;
    return;
  }
  if (!maxParsed.ok) {
    maxInput.setCustomValidity("Enter a finite upper bound or leave blank for Auto.");
    maxInput.reportValidity();
    hint.textContent = "Enter a finite upper bound";
    hint.hidden = false;
    return;
  }
  if (minParsed.value !== null && maxParsed.value !== null && (!(minParsed.value < maxParsed.value) || !Number.isFinite(maxParsed.value - minParsed.value))) {
    maxInput.setCustomValidity("Upper bound must be greater than lower bound.");
    maxInput.reportValidity();
    hint.textContent = "Upper bound must exceed lower bound";
    hint.hidden = false;
    return;
  }
  colourImportSeq += 1;
  colourState = setScaleBounds(colourState, key, { min: minParsed.value, max: maxParsed.value });
  savePersistedColourState(colourState);
  hint.textContent = "";
  hint.hidden = true;
  if (result?.shown && canViewResult()) void showMap().catch((error) => status(error.message, { error: true }));
  else syncColourControls();
}

for (const id of ["scaleMin", "scaleMax"]) {
  $(id).addEventListener("change", applyScaleInputs);
  $(id).addEventListener("input", () => {
    $("scaleMin").setCustomValidity("");
    $("scaleMax").setCustomValidity("");
  });
}

$("scaleAuto").addEventListener("click", () => {
  const shownName = activeMapName();
  const key = shownName ? scaleKey(shownName) : null;
  if (!key) return;
  colourImportSeq += 1;
  colourState = setScaleBounds(colourState, key, null);
  savePersistedColourState(colourState);
  $("scaleMin").setCustomValidity("");
  $("scaleMax").setCustomValidity("");
  $("scaleMin").value = "";
  $("scaleMax").value = "";
  if (result?.shown && canViewResult()) void showMap().catch((error) => status(error.message, { error: true }));
  else syncColourControls();
});

$("reverseScheme").addEventListener("change", () => {
  colourImportSeq += 1;
  const kind = activeMapKind();
  const current = activeSchemeForKind(colourState, kind);
  colourState = {
    ...colourState,
    byKind: {
      ...colourState.byKind,
      [kind]: { id: current.id, reverse: $("reverseScheme").checked },
    },
  };
  savePersistedColourState(colourState);
  syncColourControls();
  if (result?.shown && canViewResult()) void showMap().catch((error) => status(error.message, { error: true }));
});

$("mirrorPolar").addEventListener("change", () => {
  colourImportSeq += 1;
  colourState = { ...colourState, mirrorPolar: $("mirrorPolar").checked };
  savePersistedColourState(colourState);
  if (result?.shown && canViewResult()) void showMap().catch((error) => status(error.message, { error: true }));
});

$("saveColours").addEventListener("click", () => {
  downloadFile(new File([serializeColourSettings(colourState)], "SamSrf_defaults.json", { type: "application/json" }));
});

$("resetColours").addEventListener("click", () => {
  colourImportSeq += 1;
  colourState = defaultColourState();
  savePersistedColourState(colourState);
  $("scaleMin").setCustomValidity("");
  $("scaleMax").setCustomValidity("");
  fields.scheme.setText(FIELD_TEXT.scheme);
  fields.scheme.setHasFiles(false);
  syncColourControls();
  if (result?.shown && canViewResult()) void showMap().catch((error) => status(error.message, { error: true }));
  status("Colour schemes reset to SamSrf defaults");
});

$("analysis").addEventListener("change", () => {
  fillPresets();
  if (result?.source !== "loaded") clearResult();
  resetModel();
  status(`${ANALYSES[analysis()].label} selected`);
});
$("preset").addEventListener("change", () => {
  if (result?.source !== "loaded") clearResult();
  resetModel();
});
$("combine").addEventListener("change", () => {
  if (result?.source === "loaded") {
    if (inputs.runs.length && !result.provenance?.options?.combine) void attachTimeSeriesToLoadedResult();
  } else {
    clearResult();
  }
});
$("normalise").addEventListener("change", () => {
  if (result?.source === "loaded") {
    if (inputs.runs.length && !result.provenance?.options?.normalise) void attachTimeSeriesToLoadedResult();
  } else {
    clearResult();
  }
});
$("tr").addEventListener("change", () => editModel((current) => ({ ...current, TR: settings().tr })));
$("scalingFactor").addEventListener("change", () => editModel(current => changeScalingFactor(current, settings().scalingFactor, modelFromPreset ? presetId() : null)));
$("hrf").addEventListener("change", () => editModel((current) => {
  const chosen = $("hrf").value;
  let next;
  if (chosen === "subject") next = { ...current, Hrf: subjectHrfName(inputs.subjectHrf.name) };
  else if (chosen === "vertex") next = { ...current, Hrf: inputs.vertexHrf ? safeVertexHrfModelName(inputs.vertexHrf.label) : "vertex_hrf" };
  else next = { ...current, Hrf: hrfModel(chosen) };
  return reconcileHookeJeevesSteps(next);
}));
$("fineFit").addEventListener("change", () => {
  const chosen = $("fineFit").value;
  if (!$("modelJson").checkValidity()) {
    $("fineFit").value = fineFit(model);
    $("modelJson").reportValidity();
    status($("modelJson").validationMessage || "Fix the model JSON before changing the fine-fit optimizer.", { error: true });
    return;
  }
  const refusal = fineFitUnsupportedReason(model, analysis(), chosen);
  if (refusal) {
    $("fineFit").value = fineFit(model);
    status(refusal, { error: true });
    return;
  }
  editModel((current) => setFineFit(current, chosen, modelFromPreset ? PRESETS[presetId()] : null));
});
$("fineFitThreshold").addEventListener("change", () => editModel((current) => ({ ...current, Fine_Fit_Threshold: Number($("fineFitThreshold").value) })));
$("coarseOnly").addEventListener("change", () => editModel((current) => {
  const next = { ...current, Coarse_Fit_Only: true };
  if (!$("coarseOnly").checked) delete next.Coarse_Fit_Only;
  return next;
}));
$("revcorThreshold").addEventListener("change", () => editModel((current) => ({ ...current, R2_Threshold: Number($("revcorThreshold").value) })));
$("exportConvention").addEventListener("change", () => editModel(current => ({ ...current, Export_Convention: $("exportConvention").value })));
$("arithmeticReference").addEventListener("change", () => editModel(current => ({ ...current, Arithmetic_Reference: $("arithmeticReference").value })));
$("dataPrecision").addEventListener("change", () => {
  const chosen = $("dataPrecision").value;
  if (!$("modelJson").checkValidity()) {
    $("dataPrecision").value = model.Data_Precision ?? "double";
    $("modelJson").reportValidity();
    status($("modelJson").validationMessage || "Fix the model JSON before changing fit precision.", { error: true });
    return;
  }
  if (chosen === "single") {
    const refusal = singleUnsupportedReason(model, analysis());
    if (refusal) {
      $("dataPrecision").value = model.Data_Precision ?? "double";
      status(refusal, { error: true });
      return;
    }
  }
  editModel((current) => ({ ...current, Data_Precision: chosen }));
});
$("matlabSettingsBtn").addEventListener("click", () => {
  if (!$("modelJson").checkValidity()) {
    $("modelJson").reportValidity();
    status($("modelJson").validationMessage || "Fix the model JSON before applying MATLAB fit settings.", { error: true });
    return;
  }
  const applied = applyMatlabFitSettings(model, analysis(), { volumetric: inputSpace(inputs) === "volume" });
  if (applied.error) {
    status(applied.error, { error: true });
    return;
  }
  if (!applied.changed) {
    status(`MATLAB fit settings already active (${applied.notes.join(", ")})`);
    return;
  }
  editModel(() => applied.model);
  status(`MATLAB fit settings applied (${applied.notes.join(", ")})`);
});
$("cssConvention").addEventListener("change", () => {
  const chosen = $("cssConvention").value;
  if (!$("modelJson").checkValidity()) {
    $("cssConvention").value = model.Css_Convention ?? "nonnegative";
    $("modelJson").reportValidity();
    status($("modelJson").validationMessage || "Fix the model JSON before changing CSS convention.", { error: true });
    return;
  }
  const refusal = fineFitUnsupportedReason({ ...model, Css_Convention: chosen }, analysis());
  if (refusal) {
    $("cssConvention").value = model.Css_Convention ?? "nonnegative";
    status(refusal, { error: true });
    return;
  }
  editModel((current) => ({ ...current, Css_Convention: chosen }));
});
$("modelJson").addEventListener("change", () => {
  try {
    model = parseModel($("modelJson").value, analysis());
    modelFromPreset = false;
    clearResult();
    renderModel();
  } catch (error) {
    $("modelJson").setCustomValidity(error.message);
    $("modelJson").reportValidity();
    status(error.message, { error: true });
    updateRunButton();
  }
});
$("saveModel").addEventListener("click", () => {
  downloadFile(new File([serializeModelJson(model)], `${model.Name}.json`, { type: "application/json" }));
});

function updateRunButton() {
  const missing = missingInputs(analysis(), model, inputs);
  const invalid = !$("modelJson").checkValidity();
  $("runButton").disabled = Boolean(busy) || missing.length > 0 || invalid;
  $("runHint").textContent = invalid ? "Fix the model JSON" : missing.length ? `Needs ${missing.join(", ")}` : "";
  $("runHint").hidden = !$("runHint").textContent;
  if (batchJobs.length) {
    batchJobs = revalidateBatchJobs(batchJobs, { analysis: analysis(), model, dataInputs: batchDataFallback });
  }
  renderBatchQueue();
}

// ---- Results ----

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => void showMap(stage).catch((error) => status(error.message, { error: true })),
  onDownload: (stage) => {
    const file = result?.files.find((candidate) => candidate.name === stage);
    if (file) downloadFile(file);
  },
});

function clearInspector() {
  inspectGeneration += 1;
  inspectPrepController?.abort();
  inspectPrepController = null;
  inspector?.free();
  inspector = null;
  selectedVertex = null;
  lastTimecourse = null;
  $("vertexInput").value = "";
  $("vertexInput").disabled = true;
  $("peakVertexBtn").disabled = true;
  $("openInspectBtn").disabled = true;
  void viewer.showMarker(null);
  renderInspect();
}

function clearCompareInspector() {
  compareLoadSeq += 1;
  compareInspector?.free();
  compareInspector = null;
  compareLabel = null;
  if (inspectComparison === "compare-results") inspectComparison = "visual-field";
  syncThresholdControl();
  renderInspect();
}

function clearResult() {
  resultsLoadSeq += 1;
  if (!result && !inspector && !viewer.hasVolume) return;
  result = null;
  lastLegendSpec = null;
  $("colourLegend").hidden = true;
  $("colourLegend").replaceChildren();
  results.render({});
  $("downloadAll").disabled = true;
  $("location").textContent = "";
  clearInspector();
  if (viewer.hasVolume) {
    void viewer.showVolume(null);
    setToolbarMode("surface");
  }
  syncColourControls();
  syncThresholdControl();
  updateEmptyState();
  void viewer.showMap(null);
}

const inspectView = createInspectView($("inspectReport"), {
  onVertexChange: (vertex) => selectVertex(vertex),
  onPeakClick: () => selectPeakVertex(),
  onComparisonChange: (value) => {
    inspectComparison = value;
    syncThresholdControl();
    renderInspect();
  },
  onCompareMapChange: (value) => {
    inspectCompareMap = value;
    renderInspect();
  },
  onDownloadCsv: () => {
    if (!lastTimecourse?.observed || !result) return;
    const csv = formatTimecourseCsv(lastTimecourse);
    downloadFile(new File([csv], `${result.outName}_v${lastTimecourse.vertex}_timeseries.csv`, { type: "text/csv" }));
  },
});

function renderInspect({ force = false } = {}) {
  if (!force && activeTab !== "inspect") {
    inspectDirty = true;
    return;
  }
  inspectDirty = false;
  try {
    lastTimecourse = inspectView.render({
      inspector,
      compareInspector,
      compareLabel,
      outName: result?.outName ?? "",
      vertex: selectedVertex ?? 0,
      r2Threshold: Number(threshold.value),
      comparison: inspectComparison,
      compareMap: inspectCompareMap,
      nvertLh: activeNvertLh(),
    });
  } catch (error) {
    lastTimecourse = null;
    log.log(`Inspection render failed: ${error.message}`, "error", "technical");
  }
}

function selectVertex(vertex, { reportToLocation = false } = {}) {
  if (!inspector) return;
  const clamped = Math.max(0, Math.min(inspector.vertexCount - 1, Math.trunc(vertex)));
  selectedVertex = clamped;
  $("vertexInput").value = String(clamped);
  if (canViewResult()) void viewer.showMarker(clamped);
  if (reportToLocation) {
    const params = inspector.parameters(clamped);
    const r2Val = inspector.rawR2Name ? params.values[inspector.rawR2Name] : NaN;
    const r2Text = Number.isFinite(r2Val) ? r2Val.toFixed(3) : "—";
    const splitLh = activeNvertLh();
    const bilateralSide = inspector.space !== "volume" && Number.isInteger(splitLh) && splitLh > 0 && splitLh < inspector.vertexCount
      ? (clamped < splitLh ? `LH #${clamped + 1}` : `RH #${clamped - splitLh + 1}`)
      : null;
    const unitLabel = inspector.space === "volume" && params.ijk
      ? `Voxel ${clamped} (${params.ijk.join(", ")})`
      : bilateralSide
        ? `Vertex ${clamped} (${bilateralSide})`
        : `Vertex ${clamped} (MATLAB #${params.matlabIndex})`;
    $("location").textContent = `${unitLabel}${inspector.rawR2Name ? ` · R² = ${r2Text}` : ""}${Number.isFinite(params.values.Polar) ? ` · Polar ${params.values.Polar.toFixed(1)}°` : ""}${Number.isFinite(params.values.Eccentricity) ? ` · Ecc ${params.values.Eccentricity.toFixed(2)}°` : ""}`;
  }
  renderInspect();
}

function selectPeakVertex() {
  if (!inspector) return;
  const peak = inspector.peakVertex();
  selectVertex(peak ? peak.vertex : 0, { reportToLocation: activeTab !== "inspect" });
}

$("vertexInput").addEventListener("change", () => {
  const value = Number.parseInt($("vertexInput").value, 10);
  if (Number.isInteger(value) && value >= 0) selectVertex(value, { reportToLocation: activeTab !== "inspect" });
});
$("peakVertexBtn").addEventListener("click", () => selectPeakVertex());
$("openInspectBtn").addEventListener("click", () => {
  toolbar.querySelector('[data-view="inspect"]')?.click();
});
viewer.onVertexPick((vertex) => {
  if (!inspector || !canViewResult()) return;
  selectVertex(vertex, { reportToLocation: true });
});

async function activateInspector(spec, merged, meta) {
  const gen = ++inspectGeneration;
  let nextInspector;
  try {
    nextInspector = await createInspector(spec, merged, meta);
  } catch (error) {
    log.log(`Inspector could not be initialised: ${error.message}`, "error", "technical");
    return false;
  }
  if (gen !== inspectGeneration) {
    nextInspector.free();
    return false;
  }
  inspector?.free();
  inspector = nextInspector;
  $("vertexInput").disabled = false;
  $("vertexInput").max = String(inspector.vertexCount - 1);
  $("peakVertexBtn").disabled = false;
  $("openInspectBtn").disabled = false;
  const peak = inspector.peakVertex();
  const initialVertex = selectedVertex !== null && selectedVertex < inspector.vertexCount
    ? selectedVertex
    : (peak ? peak.vertex : 0);
  selectVertex(initialVertex);
  return true;
}

function loadedInspectorMeta(targetResult) {
  return {
    analysis: targetResult.analysis,
    model: targetResult.model,
    hemisphere: targetResult.hemisphere,
    nvertLh: targetResult.nvertLh ?? null,
    space: targetResult.space ?? "surface",
    volume: targetResult.volume ?? null,
    exportConvention: targetResult.exportConvention,
    precision: targetResult.precision,
    arithmeticReference: targetResult.arithmeticReference,
    subjectHrf: targetResult.provenance?.subjectHrf ?? null,
    mapsPrecision: targetResult.mapsPrecision,
  };
}

async function revertLoadedInspectorToMapsOnly(targetResult) {
  if (result !== targetResult) return;
  await activateInspector(null, targetResult.merged, loadedInspectorMeta(targetResult));
}

async function attachTimeSeriesToLoadedResult() {
  if (!result || result.source !== "loaded" || !inputs.runs.length) return;
  const targetResult = result;
  if (!targetResult.model) {
    await revertLoadedInspectorToMapsOnly(targetResult);
    status(`Loaded ${targetResult.outName} has no model JSON; cannot replay predicted time series.`, { error: true, channel: "analysis" });
    return;
  }
  inspectPrepController?.abort();
  const controller = new AbortController();
  inspectPrepController = controller;
  const kind = targetResult.analysis;
  const opts = targetResult.provenance?.options ?? {};
  const normalise = opts.normalise ? opts.normalise !== "none" : $("normalise").checked;
  const average = opts.combine ? opts.combine === "average" : $("combine").value === "average";
  if (!busy) {
    progress.begin("Attaching time series…");
    progress.setProgress(0.2, "Preprocessing runs for Inspect…");
  }
  try {
    const jobData = await jobInputs(kind, targetResult.model, {
      ...inputs,
      runs: [...inputs.runs],
      surfaces: { ...inputs.surfaces },
      partner: {
        runs: [...(inputs.partner?.runs ?? [])],
        roi: inputs.partner?.roi ?? null,
        surfaces: { ...(inputs.partner?.surfaces ?? {}) },
      },
    }, normalise, average, { includeSeeds: false, includeVertexHrf: !targetResult.merged?.vertexHrf });
    controller.signal.throwIfAborted();
    const { spec, hemisphere: runHemi, space: runSpace, volume: runVolume, backgroundBytes } = await prepareInspection(jobData, { signal: controller.signal });
    controller.signal.throwIfAborted();
    if (result !== targetResult) return;
    const targetSpace = targetResult.space ?? "surface";
    if ((runSpace ?? "surface") !== targetSpace) {
      await revertLoadedInspectorToMapsOnly(targetResult);
      if (!busy) progress.reset();
      status(`Runs are ${runSpace === "volume" ? "volumetric NIfTI" : "surface GIfTI"}, but ${targetResult.outName} is ${targetSpace === "volume" ? "volumetric" : "surface"}; time series not attached.`, { error: true, channel: "analysis" });
      return;
    }
    if (targetSpace === "volume" && targetResult.volume && runVolume && !sameNiftiGrid(runVolume, targetResult.volume)) {
      await revertLoadedInspectorToMapsOnly(targetResult);
      if (!busy) progress.reset();
      status(`Runs volume grid does not match ${targetResult.outName}; time series not attached.`, { error: true, channel: "analysis" });
      return;
    }
    if (spec.totalVertices !== targetResult.vertexCount) {
      await revertLoadedInspectorToMapsOnly(targetResult);
      if (!busy) progress.reset();
      const units = targetSpace === "volume" ? "voxels" : "vertices";
      status(`Runs have ${spec.totalVertices} ${units}, but ${targetResult.outName} has ${targetResult.vertexCount}.`, { error: true, channel: "analysis" });
      return;
    }
    if (targetSpace !== "volume" && runHemi && runHemi !== "srf" && targetResult.hemisphere && targetResult.hemisphere !== "srf" && runHemi !== targetResult.hemisphere) {
      await revertLoadedInspectorToMapsOnly(targetResult);
      if (!busy) progress.reset();
      status(`Runs are ${runHemi}, but ${targetResult.outName} is ${targetResult.hemisphere}; time series not attached.`, { error: true, channel: "analysis" });
      return;
    }
    if (targetSpace !== "volume" && targetResult.nvertLh !== null && Number.isInteger(spec.nvertLh) && spec.nvertLh !== targetResult.nvertLh) {
      await revertLoadedInspectorToMapsOnly(targetResult);
      if (!busy) progress.reset();
      status(`Runs have ${spec.nvertLh} LH + ${spec.totalVertices - spec.nvertLh} RH vertices, but ${targetResult.outName} has ${targetResult.nvertLh} LH + ${targetResult.vertexCount - targetResult.nvertLh} RH; time series not attached.`, { error: true, channel: "analysis" });
      return;
    }
    if (targetSpace === "volume" && backgroundBytes && runVolume) {
      await showVolumeBackground(backgroundBytes, `${targetResult.outName}_mean.nii`, runVolume);
      if (result !== targetResult) return;
      renderResult();
      if (targetResult.shown) await showMap(targetResult.shown);
    }
    await activateInspector(spec, targetResult.merged, loadedInspectorMeta(targetResult));
    if (result !== targetResult) return;
    if (!busy) progress.end(`Time series attached to ${targetResult.outName}`);
    status(`Attached time series to ${targetResult.outName} for inspection`, { channel: "analysis" });
  } catch (error) {
    if (!busy) progress.reset();
    if (error.name !== "AbortError") {
      if (result === targetResult) await revertLoadedInspectorToMapsOnly(targetResult);
      status(`Time-series attachment skipped: ${error.message}`, { error: true, channel: "analysis" });
    }
  } finally {
    if (inspectPrepController === controller) inspectPrepController = null;
  }
}

async function loadSavedResultsFiles(files, generation = inputGeneration, { fromBatchView = false, isAborted = null } = {}) {
  if (!files?.length || generation !== inputGeneration || busy || isAborted?.()) return;
  const seq = ++resultsLoadSeq;
  const stale = () => seq !== resultsLoadSeq || generation !== inputGeneration || Boolean(busy) || Boolean(isAborted?.());
  const entries = await Promise.all(files.map(named));
  if (stale()) return;
  const loaded = await loadSavedResultEntries(entries);
  if (stale()) return;
  // Clear prior state without invalidating this load's own sequence token.
  inspectPrepController?.abort();
  inspectPrepController = null;
  inspector?.free();
  inspector = null;
  selectedVertex = null;
  lastTimecourse = null;
  void viewer.showMarker(null);
  void viewer.showMap(null);
  const downloadableFiles = loaded.entries.map(({ name, bytes }) => new File([bytes], name, {
    type: name.endsWith(".json") ? "application/json" : "application/octet-stream",
  }));
  const committedResult = {
    analysis: loaded.analysis,
    hemisphere: loaded.hemisphere,
    nvertLh: loaded.nvertLh ?? null,
    space: loaded.space ?? "surface",
    volume: loaded.volume ?? null,
    normalise: loaded.provenance?.options?.normalise ? loaded.provenance.options.normalise !== "none" : true,
    average: loaded.provenance?.options?.combine ? loaded.provenance.options.combine === "average" : true,
    outName: loaded.outName,
    arithmeticReference: loaded.arithmeticReference,
    exportConvention: loaded.exportConvention,
    precision: loaded.precision,
    mapsPrecision: loaded.mapsPrecision,
    integrityVerified: loaded.integrityVerified,
    model: loaded.model,
    provenance: loaded.provenance,
    merged: loaded.merged,
    vertexCount: loaded.vertexCount,
    files: downloadableFiles,
    lossless: loaded.lossless ?? { file: null, sha256: null },
    modelFile: loaded.modelFile,
    provenanceFile: loaded.provenanceFile,
    maps: loaded.maps,
    mapOf: loaded.mapOf,
    r2: loaded.r2,
    thresholdRow: loaded.thresholdRow,
    shown: null,
    source: "loaded",
  };
  result = committedResult;
  lastCompleted = snapshotFromResult(committedResult) ?? lastCompleted;
  renderSeedAndVertexHrfControls();
  // Sync method selector so CF seed/template inputs are immediately visible when inspecting saved CF outputs.
  // Skip when viewing a batch job so global analysis settings and any batch study-model error stay intact.
  if (!fromBatchView && loaded.analysis && $("analysis").value !== loaded.analysis) {
    $("analysis").value = loaded.analysis;
    fillPresets();
    renderModel();
  }
  fields.results.setText(loaded.outName);
  fields.results.setHasFiles(true);
  if (committedResult.space === "volume" && committedResult.volume) {
    const rawBg = committedResult.maps.get(committedResult.r2) ?? [...committedResult.maps.values()][0];
    const bgData = new Float32Array(committedResult.vertexCount);
    if (rawBg) {
      for (let i = 0; i < bgData.length; i += 1) bgData[i] = Number.isFinite(rawBg[i]) ? rawBg[i] : 0;
    }
    try {
      await showVolumeBackground(writeFloat32Nifti(bgData, committedResult.volume, { viewerSafe: true }), `${committedResult.outName}_bg.nii`, committedResult.volume);
    } catch (error) {
      log.log(`Volume preview unavailable: ${error.message}`, "error", "technical");
    }
    if (stale() || result !== committedResult) return;
  } else {
    if (viewer.hasVolume) {
      await viewer.showVolume(null);
      if (stale() || result !== committedResult) return;
      setToolbarMode("surface");
    }
    const preferHemi = committedResult.hemisphere !== "bi" && committedResult.hemisphere !== "srf"
      ? committedResult.hemisphere
      : null;
    const sync = await syncDisplaySurface(preferHemi, () => stale() || result !== committedResult);
    if (!sync.ok || stale() || result !== committedResult) return;
  }
  renderResult();
  updateEmptyState();
  $("outputSection").open = true;
  $("inspectSection").open = true;
  const activated = await activateInspector(null, loaded.merged, loadedInspectorMeta(committedResult));
  if (!activated || stale() || result !== committedResult) return;
  const firstMap = mapOrder([...committedResult.mapOf.values()])[0];
  const first = [...committedResult.mapOf].find(([, name]) => name === firstMap)?.[0];
  if (canViewResult() && first) {
    try {
      await showMap(first);
    } catch (error) {
      log.log(`Preview unavailable: ${error.message}`, "error", "technical");
    }
  } else {
    toolbar.querySelector('[data-view="inspect"]')?.click();
  }
  if (stale() || result !== committedResult) return;
  const integrityNote = loaded.integrityVerified === false ? " · checksum unverified (Web Crypto unavailable)" : "";
  const mapFormat = loaded.mapsPrecision === "float64" ? "lossless" : committedResult.space === "volume" ? "NIfTI" : "GIfTI";
  status(`Loaded ${loaded.outName} (${mapFormat} results${integrityNote})`, { channel: "analysis" });
  if (inputs.runs.length) void attachTimeSeriesToLoadedResult();
}

async function loadCompareResultsFiles(files, generation = inputGeneration) {
  if (!files?.length || generation !== inputGeneration || busy) return;
  const seq = ++compareLoadSeq;
  const stale = () => seq !== compareLoadSeq || generation !== inputGeneration || Boolean(busy);
  const entries = await Promise.all(files.map(named));
  if (stale()) return;
  const loaded = await loadSavedResultEntries(entries);
  if (stale()) return;
  const nextCompare = await createInspector(null, loaded.merged, {
    analysis: loaded.analysis,
    model: loaded.model,
    hemisphere: loaded.hemisphere,
    nvertLh: loaded.nvertLh ?? null,
    space: loaded.space ?? "surface",
    volume: loaded.volume ?? null,
    exportConvention: loaded.exportConvention,
    precision: loaded.precision,
    arithmeticReference: loaded.arithmeticReference,
    mapsPrecision: loaded.mapsPrecision,
  });
  if (stale()) {
    nextCompare.free();
    return;
  }
  compareInspector?.free();
  compareInspector = nextCompare;
  compareLabel = loaded.outName;
  inspectComparison = "compare-results";
  fields.compare.setText(loaded.outName);
  fields.compare.setHasFiles(true);
  syncThresholdControl();
  renderInspect();
  if (activeTab !== "inspect") toolbar.querySelector('[data-view="inspect"]')?.click();
  status(`Loaded comparison results ${loaded.outName}`, { channel: "analysis" });
}

function syncThresholdControl(target = result) {
  if (!target) {
    thresholdControl.hidden = false;
    thresholdLabel.textContent = "R² >";
    threshold.setAttribute("aria-label", "R² threshold");
    return;
  }
  const primaryLabel = thresholdRowLabel(target.thresholdRow ?? null);
  const compareLabelText = activeTab === "inspect" && inspectComparison === "compare-results"
    ? thresholdRowLabel(compareInspector?.thresholdR2Name ?? compareInspector?.rawR2Name ?? null)
    : null;
  const label = primaryLabel && compareLabelText && primaryLabel !== compareLabelText
    ? `${primaryLabel} / ${compareLabelText}`
    : (primaryLabel ?? compareLabelText);
  if (!label) {
    thresholdControl.hidden = true;
    return;
  }
  thresholdControl.hidden = false;
  thresholdLabel.textContent = `${label} >`;
  threshold.setAttribute("aria-label", `${label} threshold`);
}

function thresholdValues(targetResult) {
  const row = targetResult?.thresholdRow ?? null;
  if (!row) return null;
  const mergedMaps = targetResult.merged?.maps;
  if (mergedMaps?.values && mergedMaps?.data && Number.isInteger(mergedMaps.vertices)) {
    const idx = mergedMaps.values.indexOf(row);
    if (idx >= 0) {
      return mergedMaps.data.subarray(idx * mergedMaps.vertices, (idx + 1) * mergedMaps.vertices);
    }
  }
  return targetResult.maps.get(row) ?? null;
}

function r2Values() {
  const r2 = result.maps.get(result.r2);
  return r2 ?? new Float32Array(result.vertexCount).fill(1);
}

let drawing = Promise.resolve();
/** Draw a result map on the surface with the current threshold. stage is the map's file name. */
function showMap(stage = result?.shown) {
  const draw = drawing.then(async () => {
    const targetResult = result;
    if (!targetResult || !stage) return;
    const name = targetResult.mapOf.get(stage);
    if (!name) return;
    targetResult.shown = stage;
    syncColourControls();
    syncThresholdControl(targetResult);
    const values = targetResult.maps.get(name);
    const thresholdName = targetResult.thresholdRow ?? null;
    const maskValues = thresholdValues(targetResult);
    const r2 = maskValues ?? new Float32Array(targetResult.vertexCount).fill(1);
    const level = maskValues ? Number(threshold.value) : 0;
    const style = mapStyle(name, values, {
      r2,
      threshold: level,
      scalingFactor: targetResult.model?.Scaling_Factor ?? model.Scaling_Factor,
      colourState,
    });
    const clamped = style.kind === "polar" ? { below: 0, above: 0 } : countClamped(values, r2, level, style.window);
    const effectiveHemi = targetResult.hemisphere === "srf" || !targetResult.hemisphere ? hemisphere() : targetResult.hemisphere;
    const splitLh = activeNvertLh();
    const encoded = style.kind === "polar"
      ? encodePolarOverlay(values, r2, level, {
        hemisphere: effectiveHemi,
        nvertLh: splitLh,
        mirror: colourState.mirrorPolar,
      })
      : encodeOverlay(values, r2, level, style.window);
    await viewer.showMap(encoded, style.colormap, Number(opacity.value), style.scheme.cmap);
    if (result !== targetResult || !result) return;
    if (selectedVertex !== null && canViewResult()) {
      await viewer.showMarker(selectedVertex);
      if (result !== targetResult || !result) return;
    }
    renderLegend({
      kind: style.kind,
      label: mapLabel(name),
      window: style.window,
      autoWindow: style.autoWindow,
      scaleKey: style.scaleKey,
      custom: style.custom,
      conflict: style.conflict,
      clamped,
      scheme: style.scheme,
      hemisphere: effectiveHemi,
      nvertLh: splitLh,
    });
    syncColourControls(style);
    const [low, high] = style.window.map((value) => Number(value.toPrecision(3)));
    const hasCustom = Boolean(style.custom && (style.custom.min !== null || style.custom.max !== null) && !style.conflict);
    const clampParts = [];
    if (hasCustom && clamped.below > 0) clampParts.push(`${clamped.below} below`);
    if (hasCustom && clamped.above > 0) clampParts.push(`${clamped.above} above`);
    const scaleTag = style.conflict
      ? " (auto)"
      : hasCustom
        ? ` (custom${clampParts.length ? ` · ${clampParts.join(", ")}` : ""})`
        : "";
    const unitWord = targetResult.space === "volume" ? "voxels" : "vertices";
    if (maskValues) {
      const label = thresholdRowLabel(thresholdName) ?? "R²";
      $("location").textContent = `${mapLabel(name)} · ${low} to ${high}${scaleTag} · ${countShown(maskValues, level)} ${unitWord} with ${label} > ${level.toFixed(2)}`;
    } else {
      let finite = 0;
      for (let i = 0; i < values.length; i += 1) {
        if (Number.isFinite(values[i])) finite += 1;
      }
      $("location").textContent = `${mapLabel(name)} · ${low} to ${high}${scaleTag} · ${finite} ${unitWord} (unfiltered)`;
    }
  });
  // A failed draw rejects its own caller but must not block the draws queued after it.
  drawing = draw.catch(() => {});
  return draw;
}

let pendingDraw = 0;
threshold.addEventListener("input", () => {
  thresholdValue.textContent = Number(threshold.value).toFixed(2);
  cancelAnimationFrame(pendingDraw);
  pendingDraw = requestAnimationFrame(() => {
    void showMap().catch((error) => status(error.message, { error: true }));
    if (activeTab === "inspect") renderInspect();
  });
});
opacity.addEventListener("input", () => void viewer.setOpacity(Number(opacity.value)));

// The lossless file keeps what the float32 GIfTIs cannot: double values and imaginary parts (index.html CSS tooltip, README).
const LOSSLESS_LABEL = "Lossless maps (float64)";
const MODEL_LABEL = "Analysis parameters (JSON)";
const PROVENANCE_LABEL = "Run provenance (JSON)";

function renderResult() {
  const rows = {};
  const order = mapOrder([...result.mapOf.values()]);
  const specialRank = (name) => {
    if (name === result.lossless.file) return order.length;
    if (name === result.modelFile) return order.length + 1;
    if (name === result.provenanceFile) return order.length + 2;
    return order.length + 3;
  };
  const files = [...result.files].sort((a, b) => {
    const rank = (file) => {
      const name = result.mapOf.get(file.name);
      return name ? order.indexOf(name) : specialRank(file.name);
    };
    return rank(a) - rank(b);
  });
  for (const file of files) {
    const name = result.mapOf.get(file.name);
    let description = file.name;
    if (name) {
      const side = result.hemisphere === "bi" ? hemisphereOf(file.name) : null;
      const sideTag = side === "lh" ? " (LH)" : side === "rh" ? " (RH)" : "";
      description = `${mapLabel(name)}${sideTag}`;
    } else if (file.name === result.lossless.file) description = LOSSLESS_LABEL;
    else if (file.name === result.modelFile) description = MODEL_LABEL;
    else if (file.name === result.provenanceFile) description = PROVENANCE_LABEL;
    rows[file.name] = { description, file, viewable: Boolean(name) && canViewResult() };
  }
  results.render(rows, files.map((file) => file.name));
  syncThresholdControl();
  $("downloadAll").disabled = false;
}

$("downloadAll").addEventListener("click", () => {
  if (!result) return;
  const completed = result;
  void Promise.all(completed.files.map(async (file) => [file.name, new Uint8Array(await file.arrayBuffer())]))
    .then((entries) => {
      downloadFile(new File([zipSync(Object.fromEntries(entries), { level: 6 })], `${completed.outName}_maps.zip`, { type: "application/zip" }));
    })
    .catch((error) => status(error.message, { error: true }));
});

// ---- Running ----

async function named(file) {
  return file ? { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : null;
}

async function jobInputs(kind, submittedModel, submittedInputs, normalise, average, { includeSeeds = true, includeVertexHrf = true } = {}) {
  const surfaces = {};
  if (kind === "cf") {
    if (submittedInputs.surfaces.area) surfaces.area = await named(submittedInputs.surfaces.area);
    if (Number(submittedModel.Smoothing) > 0 && submittedInputs.surfaces.white) surfaces.white = await named(submittedInputs.surfaces.white);
  }
  let seedFineFit = null;
  let seedMeta = null;
  if (includeSeeds && kind === "prf" && (submittedInputs.seedSource || submittedInputs.seedExtraMaps?.size)) {
    seedFineFit = buildSeedMatrix(
      submittedModel,
      submittedInputs.seedSource,
      submittedInputs.seedMapping,
      { extraMaps: submittedInputs.seedExtraMaps },
    );
    const pickGeom = (item) => item ? {
      label: item.label ?? item.name ?? "seed",
      space: item.space,
      hemisphere: item.hemisphere,
      nvertLh: item.nvertLh ?? null,
      vertices: item.vertices,
      volume: item.volume ?? null,
    } : null;
    const geometries = [
      pickGeom(submittedInputs.seedSource),
      ...[...(submittedInputs.seedExtraMaps?.values() ?? [])].map(pickGeom),
    ].filter(Boolean);
    seedMeta = {
      source: submittedInputs.seedSource?.label ?? null,
      geometry: geometries[0] ?? null,
      geometries,
      provenance: {
        source: submittedInputs.seedSource?.label ?? null,
        rows: [...seedFineFit.values],
        qualityRow: seedFineFit.qualityRow,
        mapping: structuredClone(submittedInputs.seedMapping),
      },
    };
  }
  const activeVertexHrf = includeVertexHrf && kind !== "cf" && isVertexHrf(submittedModel.Hrf) && submittedInputs.vertexHrf
    ? submittedInputs.vertexHrf
    : null;
  return {
    analysis: kind,
    model: structuredClone(submittedModel),
    runs: await Promise.all(submittedInputs.runs.map(named)),
    partnerRuns: await Promise.all((submittedInputs.partner?.runs ?? []).map(named)),
    apertures: kind === "cf" ? null : await named(submittedInputs.apertures),
    roi: await named(submittedInputs.roi),
    partnerRoi: await named(submittedInputs.partner?.roi ?? null),
    surfaces,
    template: kind === "cf" ? await named(submittedInputs.template) : null,
    seed: kind === "cf" ? await named(submittedInputs.seed) : null,
    subjectHrf: kind === "cf" ? null : await named(submittedInputs.subjectHrf),
    vertexHrf: activeVertexHrf,
    seedFineFit,
    seedMeta,
    normalise,
    average,
  };
}

function setBusy(controller) {
  busy = controller;
  if (controller) {
    batchViewSeq += 1;
    resultsLoadSeq += 1;
  }
  const locked = Boolean(controller);
  for (const element of Object.values(fields)) element.disabled = locked;
  for (const id of ["analysis", "preset", "tr", "scalingFactor", "hrf", "combine", "normalise", "fineFit", "fineFitThreshold", "coarseOnly", "revcorThreshold", "exportConvention", "dataPrecision", "arithmeticReference", "cssConvention", "matlabSettingsBtn", "modelJson", "clearInputs", "useLastVertexHrf", "clearVertexHrf", "useLastSeedBtn", "clearSeedBtn", "batchSessionMode", "batchRunFilter", "addCurrentToBatch", "chooseBatchOutputBtn", "runBatchBtn", "downloadBatchBtn", "clearBatchBtn"]) $(id).disabled = locked;
  for (const el of $("seedMappingRows").querySelectorAll("select, input")) el.disabled = locked;
  exampleControl.setDisabled(locked);
  updateRunButton();
}

async function executeSingleJob({ kind, submittedModel, submittedInputs, normalise, average, signal, onProgress, onLog }) {
  const started = performance.now();
  const output = await runAnalysis(await jobInputs(kind, submittedModel, submittedInputs, normalise, average), {
    signal,
    onProgress,
    onLog,
  });
  signal?.throwIfAborted();
  const files = output.files.map(({ name, bytes }) => new File([bytes], name, { type: "application/octet-stream" }));
  const losslessFile = new File([output.lossless.bytes], output.lossless.name, { type: "application/octet-stream" });
  // Web Crypto needs a secure context; on a plain HTTP host the result still shows, without a checksum.
  const digest = globalThis.crypto?.subtle ? await sha256(output.lossless.bytes, signal) : null;
  const lossless = { file: losslessFile.name, sha256: digest };
  const maps = new Map(output.maps.map(({ name, values }) => [name, values]));
  const mapOf = new Map(output.files.filter(({ map }) => maps.has(map)).map(({ name, map }) => [name, map]));
  const seconds = Number(((performance.now() - started) / 1000).toFixed(1));
  const modelFile = new File([serializeModelJson(submittedModel)], modelFileName(output.outName), { type: "application/json" });
  const provenanceRecord = buildAnalysisProvenance({
    interface: "web",
    version: APP.version,
    core: output.coreVersion,
    analysis: kind,
    prefix: output.outName,
    model: structuredClone(submittedModel),
    precision: output.precision,
    exportConvention: output.exportConvention,
    arithmeticReference: output.arithmeticReference,
    options: output.options,
    inputs: output.inputs,
    vertices: output.vertexCount,
    analysedVertices: output.analysedVertices,
    maps: output.rawMaps,
    mapFiles: output.mapFiles,
    outputs: output.files.map(({ name }) => name),
    lossless,
    subjectHrf: output.subjectHrf,
    vertexHrf: output.vertexHrf,
    seedFineFit: output.seedFineFit,
    fineFit: output.fineFit ?? null,
    wallTimeSeconds: seconds,
    space: output.space === "volume" ? "volume" : null,
    volume: output.volume ?? null,
  });
  const provenanceFile = new File([`${JSON.stringify(provenanceRecord, null, 2)}\n`], provenanceFileName(output.outName), { type: "application/json" });
  const allFiles = [...files, losslessFile, modelFile, provenanceFile];
  return {
    output,
    files,
    losslessFile,
    modelFile,
    provenanceFile,
    allFiles,
    lossless,
    maps,
    mapOf,
    seconds,
    provenanceRecord,
  };
}

async function runSelected(signal) {
  const kind = analysis();
  const submittedModel = structuredClone(model);
  const submittedInputs = {
    ...inputs,
    runs: [...inputs.runs],
    surfaces: { ...inputs.surfaces },
    seedExtraMaps: new Map(inputs.seedExtraMaps),
    seedMapping: structuredClone(inputs.seedMapping),
    partner: {
      runs: [...(inputs.partner?.runs ?? [])],
      roi: inputs.partner?.roi ?? null,
      surfaces: { ...(inputs.partner?.surfaces ?? {}) },
    },
  };
  const normalise = $("normalise").checked;
  const average = $("combine").value === "average";
  const missing = missingInputs(kind, submittedModel, submittedInputs);
  if (missing.length) throw new Error(`Add ${missing.join(", ")} before running.`);
  if (busy) throw new Error("An analysis is already running.");
  // Invalidate any pending folder drop / file import started before Run so it cannot race with submission.
  inputGeneration += 1;
  exampleControl.cancel();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  setBusy(controller);
  clearResult();
  progress.begin(`${ANALYSES[kind].label}…`);
  progress.setCancellable(true);
  const runDesc = submittedInputs.partner.runs.length
    ? `${submittedInputs.runs.length} LH + ${submittedInputs.partner.runs.length} RH runs (bilateral)`
    : `${submittedInputs.runs.length} runs`;
  log.log(`${ANALYSES[kind].label}: model ${submittedModel.Name}, ${runDesc} (${average ? "averaged" : "concatenated"}${normalise ? ", detrended and z-scored" : ""})`, "info", "analysis");
  log.log(`${ENGINE.name} on ${workerCount()} workers`, "info", "technical");
  try {
    const completed = await executeSingleJob({
      kind,
      submittedModel,
      submittedInputs,
      normalise,
      average,
      signal: controller.signal,
      onProgress: (fraction, message) => progress.setProgress(fraction, message),
      onLog: (line) => log.log(line, "info", "analysis"),
    });
    const { output, files, losslessFile, modelFile, provenanceFile, allFiles, lossless, maps, mapOf, seconds, provenanceRecord } = completed;
    result = {
      analysis: kind,
      hemisphere: output.hemisphere,
      nvertLh: output.nvertLh ?? null,
      space: output.space ?? "surface",
      volume: output.volume ?? null,
      backgroundBytes: output.backgroundBytes ?? null,
      normalise,
      average,
      outName: output.outName,
      arithmeticReference: output.arithmeticReference,
      exportConvention: output.exportConvention,
      precision: output.precision,
      mapsPrecision: "float64",
      model: structuredClone(submittedModel),
      provenance: provenanceRecord,
      merged: output.merged,
      vertexCount: output.vertexCount,
      files: allFiles,
      lossless,
      modelFile: modelFile.name,
      provenanceFile: provenanceFile.name,
      maps,
      mapOf,
      r2: output.maps.find(({ name }) => mapKind(name) === "r2")?.name ?? null,
      thresholdRow: thresholdRowName(output.maps.map(({ name }) => name)),
      shown: null,
      source: "run",
    };
    lastCompleted = snapshotFromResult(result) ?? lastCompleted;
    renderSeedAndVertexHrfControls();
    for (const line of output.summary) log.log(line, "info", "analysis");
    for (const file of result.files) log.log(`Saved ${file.name}`, "info", "analysis");
    let previewError = null;
    if (result.space === "volume" && result.volume) {
      try {
        const bgBytes = result.backgroundBytes ?? writeFloat32Nifti(r2Values(), result.volume, { viewerSafe: true });
        await showVolumeBackground(bgBytes, `${result.outName}_mean.nii`, result.volume);
      } catch (error) {
        previewError = error.message;
        log.log(`Volume preview unavailable: ${previewError}`, "error", "technical");
      }
    }
    renderResult();
    updateEmptyState();
    $("outputSection").open = true;
    await activateInspector(output.spec, output.merged, {
      analysis: kind,
      model: submittedModel,
      hemisphere: output.hemisphere,
      nvertLh: output.nvertLh ?? null,
      space: result.space,
      volume: result.volume,
      exportConvention: output.exportConvention,
      precision: output.precision,
      arithmeticReference: output.arithmeticReference,
      subjectHrf: output.subjectHrf,
      mapsPrecision: "float64",
    });
    const firstMap = mapOrder([...result.mapOf.values()])[0];
    const first = [...result.mapOf].find(([, name]) => name === firstMap)?.[0];
    if (!previewError) previewError = previewProblem();
    if (previewError) {
      $("location").textContent = "";
      log.log(`Preview unavailable: ${previewError}`, "error", "technical");
    } else if (canViewResult() && first) {
      try {
        await showMap(first);
      } catch (error) {
        $("location").textContent = "";
        previewError = error.message;
        log.log(`Preview unavailable: ${previewError}`, "error", "technical");
      }
    }
    const outcome = ANALYSES[kind].outcome;
    progress.end(outcome);
    if (previewError) status(`${outcome} (${seconds.toFixed(1)} s) · preview failed: ${previewError}`, { error: true, channel: "analysis" });
    else status(`${outcome} (${seconds.toFixed(1)} s)`, { channel: "analysis" });
    return {
      artifacts: [
        ...files.map((file) => ({ role: "maps", file })),
        { role: "lossless", file: losslessFile },
        { role: "model", file: modelFile },
        { role: "provenance", file: provenanceFile },
      ],
      provenance: {
        ...provenanceRecord,
        method: `samsrf-${kind}`,
        engine: ENGINE.name,
        normalise,
        average,
      },
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    setBusy(null);
  }
}

function report(error) {
  if (error.name === "AbortError") status("Cancelled");
  else status(error.message, { error: true, channel: "analysis" });
}

async function runBatchSelected() {
  if (busy) throw new Error("An analysis is already running.");
  if (batchStudyModelError) throw new Error(batchStudyModelError);
  if (!$("modelJson").checkValidity()) throw new Error($("modelJson").validationMessage || "Fix the model JSON before running.");
  const kind = analysis();
  const submittedModel = structuredClone(model);
  const normalise = $("normalise").checked;
  const average = $("combine").value === "average";
  batchJobs = revalidateBatchJobs(batchJobs, { analysis: kind, model: submittedModel, dataInputs: batchDataFallback });
  if (batchJobs.some((job) => job.status === "blocked")) {
    renderBatchQueue();
    throw new Error("Resolve or remove blocked batch jobs before running.");
  }
  const runnable = batchJobs.filter((job) => job.status === "queued" || job.status === "cancelled" || job.status === "failed");
  if (!runnable.length) throw new Error("No queued batch jobs to run.");

  // Reserve busy synchronously BEFORE awaiting permission so another run or queue
  // edit cannot re-enter while the permission prompt is open. Snapshot targets AFTER
  // setBusy() because setBusy() calls updateRunButton() -> revalidateBatchJobs(),
  // which replaces batchJobs with fresh job objects.
  const controller = new AbortController();
  setBusy(controller);
  const targetHandle = batchOutputDirHandle;
  const targetDirName = batchOutputDirName;
  const targetSink = batchSink;
  const targetJobs = batchJobs;

  try {
    // Revalidate write permission synchronously inside the click gesture before locking.
    if (targetHandle) {
      await requestHandlePermission(targetHandle, "readwrite", targetDirName || "batch output folder");
    }
  } catch (error) {
    setBusy(null);
    throw error;
  }
  if (controller.signal.aborted) {
    setBusy(null);
    throw new DOMException("Cancelled", "AbortError");
  }

  inputGeneration += 1;
  exampleControl.cancel();
  progress.begin(`Batch (${runnable.length} job${runnable.length === 1 ? "" : "s"})…`);
  progress.setCancellable(true);
  log.log(`Batch started: ${runnable.length} job${runnable.length === 1 ? "" : "s"}, ${ANALYSES[kind].label}, model ${submittedModel.Name}`, "info", "analysis");
  log.log(`${ENGINE.name} on ${workerCount()} workers`, "info", "technical");
  let exportLease = null;
  try {
    if (targetHandle) {
      exportLease = await localMounts.acquireExportLease(targetHandle, {
        signal: controller.signal,
        onWait: () => progress.setProgress(0, "Waiting for another tab to finish writing…"),
      });
    }
    const outcome = await runBatch(targetJobs, {
      sink: targetSink,
      signal: controller.signal,
      summaryMeta: {
        appVersion: APP.version,
        analysis: kind,
        model: submittedModel,
        normalise,
        average,
        sessionMode: $("batchSessionMode").value,
        runFilter: $("batchRunFilter").value,
      },
      expectedSpecForJob: (job) => {
        const jobModel = withInputNames(structuredClone(submittedModel), kind, job.inputs);
        const hasSeed = kind === "prf" && Boolean(job.inputs.seedSource || job.inputs.seedExtraMaps?.size);
        return {
          analysis: kind,
          jobModel,
          normalise,
          average,
          inputRecords: expectedJobInputRecords(job.inputs, kind, jobModel),
          seedFineFit: hasSeed
            ? { source: job.inputs.seedSource?.label ?? null, mapping: structuredClone(job.inputs.seedMapping) }
            : null,
        };
      },
      onProgress: (fraction, message) => progress.setProgress(fraction, message),
      onJob: () => renderBatchQueue(),
      onLog: (line, level) => log.log(line, level === "error" ? "error" : "info", "analysis"),
      runJob: async (job, { signal, onProgress, onLog }) => {
        const jobModel = withInputNames(structuredClone(submittedModel), kind, job.inputs);
        const completed = await executeSingleJob({
          kind,
          submittedModel: jobModel,
          submittedInputs: job.inputs,
          normalise,
          average,
          signal,
          onProgress,
          onLog,
        });
        for (const line of completed.output.summary) onLog?.(line);
        return {
          files: completed.allFiles,
          seconds: completed.seconds,
          outName: completed.output.outName,
          lossless: completed.lossless,
          model: jobModel,
        };
      },
    });
    batchRunMeta = {
      startedAt: batchRunMeta?.startedAt ?? outcome.summary.startedAt,
      finishedAt: outcome.summary.finishedAt,
      cancelled: outcome.cancelled,
    };
    const { completed, failed } = outcome.summary.counts;
    if (outcome.fatalError) {
      progress.reset();
      status(`Batch paused: ${outcome.fatalError.message}`, { error: true, channel: "analysis" });
    } else if (outcome.cancelled) {
      progress.reset();
      status(`Batch cancelled (${completed} completed)`, { channel: "analysis" });
    } else if (failed > 0) {
      progress.end(`Batch finished: ${completed} succeeded, ${failed} failed`);
      status(`Batch finished: ${completed} succeeded, ${failed} failed`, { error: true, channel: "analysis" });
    } else {
      progress.end(`Batch complete (${completed} job${completed === 1 ? "" : "s"})`);
      status(`Batch complete (${completed} job${completed === 1 ? "" : "s"})`, { channel: "analysis" });
    }
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    exportLease?.release();
    setBusy(null);
  }
}

$("runButton").addEventListener("click", () => void runSelected().catch(report));
$("runBatchBtn").addEventListener("click", () => void runBatchSelected().catch(report));
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  busy?.abort();
  inspectPrepController?.abort();
};

// ---- Example ----

const EXAMPLE_SLOTS = { run: "runs", apertures: "apertures", roi: "roi", seed: "seed", template: "template" };

const exampleControl = createExampleSelector({
  examples,
  scope: $("inputSection"),
  onStatus: (message, error) => status(message, { error }),
  onLoad: async (example, { fetchFiles, assertCurrent }) => {
    const files = await fetchFiles();
    assertCurrent();
    const next = emptyInputs();
    example.files.forEach(({ role }, index) => {
      const slot = EXAMPLE_SLOTS[role];
      if (slot === "runs") next.runs.push(files[index]);
      else if (slot) next[slot] = files[index];
      else next.surfaces[role] = files[index];
    });
    await setInputs(next);
    assertCurrent();
    status(`${example.label} loaded · ${ANALYSES[analysis()].runLabel} when ready`);
  },
});
$("exampleControl").append(exampleControl);

// ---- Automation ----

function automationOperation(kind) {
  return async ({ inputs: given, parameters, signal }) => {
    clearResult();
    $("analysis").value = kind;
    fillPresets();
    if (parameters.preset) $("preset").value = parameters.preset;
    if (parameters.tr) $("tr").value = String(parameters.tr);
    if (parameters.scalingFactor) {
      editableScalingFactor = parameters.scalingFactor;
      $("scalingFactor").value = String(parameters.scalingFactor);
    }
    resetModel();
    if (typeof parameters.normalise === "boolean") $("normalise").checked = parameters.normalise;
    if (typeof parameters.average === "boolean") $("combine").value = parameters.average ? "average" : "concatenate";
    if (given.model?.length) {
      await loadModelFile(given.model[0], inputGeneration, {
        hrfOverride: parameters.hrf ? hrfModel(parameters.hrf) : undefined,
      });
    } else if (parameters.hrf) {
      model = reconcileHookeJeevesSteps({ ...model, Hrf: hrfModel(parameters.hrf) });
    }
    const next = emptyInputs();
    const sortedRuns = sortFiles(given.runs ?? []).filled;
    if (sortedRuns.partner?.runs?.length) {
      next.runs = sortedRuns.runs ?? [];
      next.partner.runs = sortedRuns.partner.runs;
    } else {
      next.runs = [...given.runs];
    }
    const sortedRoi = sortFiles(given.roi ?? []).filled;
    next.roi = sortedRoi.roi ?? given.roi?.[0] ?? null;
    if (sortedRoi.partner?.roi) next.partner.roi = sortedRoi.partner.roi;
    for (const slot of ["apertures", "template", "seed"]) next[slot] = given[slot]?.[0] ?? null;
    if (kind !== "cf" && given.subjectHrf?.length && given.vertexHrf?.length) {
      throw new Error("Provide either subjectHrf or vertexHrf, not both.");
    }
    if (kind !== "cf") next.subjectHrf = given.subjectHrf?.[0] ?? null;
    if (next.subjectHrf && !isSubjectHrfFile(next.subjectHrf.name)) throw new Error(`${next.subjectHrf.name}: SamSrf reads a subject HRF fit from a file named hrf_*.mat.`);
    if (kind !== "cf" && given.vertexHrf?.length) {
      const entries = await Promise.all(given.vertexHrf.map(named));
      next.vertexHrf = extractVertexHrfMaps(await readMapSet(entries));
      model = reconcileHookeJeevesSteps({ ...model, Hrf: safeVertexHrfModelName(next.vertexHrf.label) });
    }
    if (kind === "prf" && (given.seedMaps?.length || parameters.seedMap?.length)) {
      if (!given.seedMaps?.length) {
        throw new Error("seedMap requires seedMaps.");
      }
      const entries = await Promise.all(given.seedMaps.map(named));
      next.seedSource = await readMapSet(entries);
      const mapping = reconcileSeedMapping(model, next.seedSource, {}, next.seedExtraMaps);
      const validParams = new Set(fineParamNames(model).all);
      for (const specText of parameters.seedMap ?? []) {
        const { param, entry } = parseSeedMapSpec(specText);
        if (!validParams.has(param)) {
          throw new Error(`seedMap ${param}: unknown parameter for ${model.Name ?? "model"} (expected one of ${[...validParams].join(", ")}).`);
        }
        if (entry.mode === "file") {
          throw new Error(`seedMap ${param}: @file paths are not supported in browser automation; pass maps via seedMaps.`);
        }
        mapping[param] = entry;
      }
      next.seedMapping = mapping;
    }
    const sortedSurfaces = sortFiles(given.surfaces ?? []).filled;
    next.surfaces = sortedSurfaces.surfaces ?? {};
    next.partner.surfaces = sortedSurfaces.partner?.surfaces ?? {};
    await setInputs(next);
    return runSelected(signal);
  };
}

registerAppAutomation({
  app: APP.id,
  operations: {
    prf: automationOperation("prf"),
    "prf-volume": automationOperation("prf"),
    rc: automationOperation("rc"),
    "rc-volume": automationOperation("rc"),
    cf: automationOperation("cf"),
  },
});

window.addEventListener("pagehide", (event) => {
  exampleControl.destroy();
  busy?.abort();
  inspectPrepController?.abort();
  // Keep WASM handles alive when the browser preserves this page in the back/forward cache.
  if (!event.persisted) {
    inspector?.free();
    inspector = null;
    compareInspector?.free();
    compareInspector = null;
  }
});

fillPresets();
syncColourControls();
renderInputs();
renderInspect({ force: true });
updateRunButton();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
