// FRAP Kinetics browser workspace: 2D+T TIFF/OME-TIFF movie & CSV/TSV FRAP kinetics,
// Phair/Ellenberg/single normalization, 1-exp/2-exp/Soumpasis AICc fitting, interactive
// ROI viewer, atomic Undo, and WebMCP automation.

import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createFileField,
  createInfoDialog,
  createResultList,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { APP } from "./config.js";
import { mapCanvasClickToMoviePixel, renderMetricsReport, renderMovieView, renderRecoveryView, renderTablePreview } from "./render.js";
import { parsePreviewCircleRoi, resolveToolbarViewState } from "./view-state.js";
import contract from "../automation.json";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PARAM_IDS = Object.keys(contract.operations.analyze.parameters);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// Contextual viewer toolbar: frame scrubber for movie view
const frameSlider = document.createElement("input");
Object.assign(frameSlider, { id: "frameSlider", type: "range", min: "0", max: "0", step: "1", value: "0" });
frameSlider.setAttribute("aria-label", "Movie frame");
const frameLabel = document.createElement("span");
frameLabel.id = "frameValue";
const frameControl = document.createElement("label");
frameControl.className = "nd-opacity-control";
frameControl.hidden = true;
frameControl.append("Frame", frameSlider, frameLabel);

const toolbar = createViewerToolbar({
  views: [
    { id: "recovery", label: "Recovery", active: true },
    { id: "movie", label: "Movie & ROIs" },
    { id: "metrics", label: "Metrics" },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [frameControl],
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyTemplate"));
bindInfoTooltips(document);

const primaryField = createFileField({
  id: "primaryInput",
  label: "FRAP movie or table",
  text: "Drop TIFF movie or CSV table",
  kind: "dataset",
  accept: ".tif,.tiff,.ome.tif,.ome.tiff,.csv,.tsv,.txt",
  multiple: false,
});
$("primarySlot").append(primaryField);

const maskField = createFileField({
  id: "maskInput",
  label: "ROI label mask (TIFF)",
  text: "Drop optional ROI mask TIFF",
  kind: "mask",
  accept: ".tif,.tiff",
  multiple: false,
});
$("maskSlot").append(maskField);

// Application state
let currentPrimaryFile = null;
let currentMaskFile = null;
let currentMovieState = null; // { width, height, frames, framesData, timeSec, pixelSizeUm, vMin, vMax }
let currentTablePreview = null; // { timeSec, bleach, reference, background, columns, rowCount, durationSec }
let currentAnalysis = null;
let activeView = "recovery";
let lastMovieRect = null;
let activeController = null;
let activeMode = null; // "inspect" | "analyze" | null
let activeAutomationRun = false;
let loadGeneration = 0;
let activeExampleId = null;
let hasPresetParams = false;
let undoSnapshot = null;
let restoringUndo = false;
let jobCounter = 0;

function defaultParams() {
  const out = {};
  for (const key of PARAM_IDS) {
    out[key] = contract.operations.analyze.parameters[key].default;
  }
  return out;
}

function readParamsFromUi() {
  const out = {};
  for (const key of PARAM_IDS) {
    const el = $(key);
    if (!el) continue;
    const spec = contract.operations.analyze.parameters[key];
    if (spec.type === "number" || spec.type === "integer") {
      const val = Number(el.value);
      out[key] = Number.isFinite(val) ? val : spec.default;
    } else {
      out[key] = el.value;
    }
  }
  return out;
}

function applyParamsToUi(params) {
  const defs = defaultParams();
  for (const key of PARAM_IDS) {
    const el = $(key);
    if (!el) continue;
    const v = params && key in params && params[key] !== undefined ? params[key] : defs[key];
    el.value = v == null ? "" : String(v);
  }
}

function reportFieldFiles(inputId, files) {
  const input = $(inputId);
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { detail: { files }, bubbles: true }));
}

function syncUi() {
  if (currentPrimaryFile) {
    $("primaryFiles").textContent = currentPrimaryFile.name;
    $("primaryFiles").hidden = false;
    $("primaryClear").hidden = false;
  } else {
    $("primaryFiles").textContent = "";
    $("primaryFiles").hidden = true;
    $("primaryClear").hidden = true;
  }
  if (currentMaskFile) {
    $("maskFiles").textContent = currentMaskFile.name;
    $("maskFiles").hidden = false;
    $("maskClear").hidden = false;
  } else {
    $("maskFiles").textContent = "";
    $("maskFiles").hidden = true;
    $("maskClear").hidden = true;
  }
  $("runButton").disabled = restoringUndo || !currentPrimaryFile || activeMode === "analyze";
}

function callWorker(type, payload, { signal, onProgress } = {}) {
  signal?.throwIfAborted();
  const id = ++jobCounter;
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (e) => {
      cleanup();
      reject(new Error(e.message || "Worker could not start."));
    };
    worker.onmessage = ({ data }) => {
      if (data.id !== id) return;
      if (data.progress !== undefined) {
        onProgress?.(data.progress, data.message);
        return;
      }
      cleanup();
      if (!data.ok) reject(new Error(data.error || "Worker error"));
      else resolve(data.result);
    };
    worker.postMessage({ id, type, payload });
  });
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (stage === "curves") setView("recovery");
    else if (stage === "roi_mask") setView("movie");
    else setView("metrics");
    if (window.matchMedia("(max-width: 760px)").matches) $("viewer").scrollIntoView({ block: "start" });
  },
  onDownload: (_stage, item) => {
    if (item?.file) downloadFile(item.file, item.file.name);
  },
});

function clearResults() {
  currentAnalysis = null;
  results.render({});
  $("outputSection").open = false;
  $("report").innerHTML = "";
  $("report").hidden = true;
  $("location").textContent = "";
  renderActiveView();
}

function previewCircleRoi() {
  return parsePreviewCircleRoi({
    roiMode: $("roiMode")?.value,
    bleachX: $("bleachX")?.value,
    bleachY: $("bleachY")?.value,
    bleachRadiusPx: $("bleachRadiusPx")?.value,
  });
}

function syncToolbarControls() {
  const hasMovie = Boolean(currentMovieState?.framesData);
  const viewState = resolveToolbarViewState({
    activeView,
    hasMovie,
    hasTablePreview: Boolean(currentTablePreview),
    hasAnalysis: Boolean(currentAnalysis),
  });
  activeView = viewState.activeView;
  toolbar.setActive(activeView);
  const recoveryBtn = toolbar.querySelector('[data-view="recovery"]');
  const movieBtn = toolbar.querySelector('[data-view="movie"]');
  const metricsBtn = toolbar.querySelector('[data-view="metrics"]');
  if (recoveryBtn) recoveryBtn.disabled = viewState.recoveryDisabled;
  if (movieBtn) movieBtn.disabled = viewState.movieDisabled;
  if (metricsBtn) metricsBtn.disabled = viewState.metricsDisabled;
  if (hasMovie) {
    frameSlider.max = String(Math.max(0, currentMovieState.frames - 1));
    frameControl.hidden = !viewState.showFrameControl;
    const idx = Math.min(currentMovieState.frames - 1, Math.max(0, Number(frameSlider.value) || 0));
    frameLabel.textContent = `${idx + 1}/${currentMovieState.frames}`;
  } else {
    frameControl.hidden = true;
  }
}

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  renderActiveView();
}

function renderActiveView() {
  const canvas = $("gl1");
  const report = $("report");
  const empty = $("emptyState");
  syncToolbarControls();

  if (activeView === "metrics" && currentAnalysis) {
    canvas.hidden = true;
    empty.hidden = true;
    report.hidden = false;
    renderMetricsReport(report, currentAnalysis);
    return;
  }

  report.hidden = true;
  if (activeView === "movie" && currentMovieState?.framesData) {
    canvas.hidden = false;
    empty.hidden = true;
    const fIdx = Math.min(currentMovieState.frames - 1, Math.max(0, Number(frameSlider.value) || 0));
    lastMovieRect = renderMovieView(canvas, currentMovieState, fIdx, currentAnalysis, previewCircleRoi());
    return;
  }

  if (currentAnalysis) {
    canvas.hidden = false;
    empty.hidden = true;
    lastMovieRect = null;
    renderRecoveryView(canvas, currentAnalysis);
    return;
  }

  if (currentTablePreview) {
    canvas.hidden = false;
    empty.hidden = true;
    lastMovieRect = null;
    renderTablePreview(canvas, currentTablePreview);
    return;
  }

  if (currentMovieState?.framesData) {
    canvas.hidden = false;
    empty.hidden = true;
    const fIdx = Math.min(currentMovieState.frames - 1, Math.max(0, Number(frameSlider.value) || 0));
    lastMovieRect = renderMovieView(canvas, currentMovieState, fIdx, null, previewCircleRoi());
    return;
  }

  canvas.hidden = true;
  empty.hidden = false;
  lastMovieRect = null;
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail?.value === "movie" && !currentMovieState?.framesData) {
    toolbar.setActive(activeView);
    return;
  }
  if (detail?.value === "metrics" && !currentAnalysis) {
    toolbar.setActive(activeView);
    return;
  }
  if (detail?.value === "recovery" && !currentAnalysis && !currentTablePreview && currentMovieState?.framesData) {
    toolbar.setActive(activeView);
    return;
  }
  if (detail?.value) setView(detail.value);
});

frameSlider.oninput = () => {
  if (!currentMovieState) return;
  frameLabel.textContent = `${Number(frameSlider.value) + 1}/${currentMovieState.frames}`;
  renderActiveView();
};

// Click movie canvas in Movie & ROIs view to inspect pixel intensity or reposition circle bleach ROI
$("gl1").addEventListener("click", (e) => {
  if (activeView !== "movie" || !lastMovieRect || !currentMovieState) return;
  const rect = $("gl1").getBoundingClientRect();
  const mapped = mapCanvasClickToMoviePixel({
    clientX: e.clientX,
    clientY: e.clientY,
    rect,
    movieRect: lastMovieRect,
  });
  if (!mapped) return;
  const { px, py, ix, iy } = mapped;
  const fIdx = Math.min(currentMovieState.frames - 1, Math.max(0, Number(frameSlider.value) || 0));
  const val = currentMovieState.framesData[fIdx * lastMovieRect.iw * lastMovieRect.ih + iy * lastMovieRect.iw + ix];
  const locationText = `x=${ix}, y=${iy} · I=${Number(val).toFixed(1)}`;
  if ($("roiMode").value === "circle") {
    $("bleachX").value = px.toFixed(2);
    $("bleachY").value = py.toFixed(2);
    if (!$("bleachRadiusPx").value) $("bleachRadiusPx").value = "10";
    onTaskSettingChanged();
    renderActiveView();
    log.log(`Updated circle bleach center to (${px.toFixed(1)}, ${py.toFixed(1)}) px. Re-run analysis to refit.`);
  }
  $("location").textContent = locationText;
});

// Atomic Undo banner (for picker replacement; page-drop Undo also supported via snapshot)
function showUndoBanner(message) {
  let banner = document.getElementById("frapUndoBar");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "frapUndoBar";
    banner.className = "nd-file-info";
    const span = document.createElement("span");
    span.id = "frapUndoMsg";
    const btn = document.createElement("button");
    btn.id = "frapUndoBtn";
    btn.type = "button";
    btn.className = "nd-btn nd-btn-secondary nd-btn-sm";
    btn.textContent = "Undo";
    btn.onclick = () => restoreUndoSnapshot();
    banner.append(span, " ", btn);
    $("inputSection").querySelector(".nd-section-content").append(banner);
  }
  $("frapUndoMsg").textContent = message;
  banner.hidden = false;
}

function hideUndoBanner() {
  const banner = document.getElementById("frapUndoBar");
  if (banner) banner.hidden = true;
}

function captureUndoSnapshot() {
  if (!currentPrimaryFile) return;
  undoSnapshot = {
    primaryFile: currentPrimaryFile,
    maskFile: currentMaskFile,
    params: readParamsFromUi(),
    exampleId: activeExampleId,
    hasPresetParams,
  };
}

async function restoreUndoSnapshot() {
  if (!undoSnapshot || activeMode === "analyze") return;
  const snap = undoSnapshot;
  undoSnapshot = null;
  hideUndoBanner();
  restoringUndo = true;
  $("runButton").disabled = true;
  progress.reset("Restoring previous input…");
  const myGen = loadGeneration + 1;
  try {
    applyParamsToUi(snap.params);
    activeExampleId = snap.exampleId;
    hasPresetParams = Boolean(snap.hasPresetParams);
    currentPrimaryFile = snap.primaryFile;
    currentMaskFile = snap.maskFile;
    currentMovieState = null;
    currentTablePreview = null;
    reportFieldFiles("primaryInput", snap.primaryFile ? [snap.primaryFile] : []);
    reportFieldFiles("maskInput", snap.maskFile ? [snap.maskFile] : []);
    syncUi();
    clearResults();
    if (snap.primaryFile) {
      await inspectFile(snap.primaryFile, { isUndo: true });
    }
    if (loadGeneration === myGen) {
      progress.reset("Restored previous input and settings");
    }
  } finally {
    if (loadGeneration === myGen) {
      restoringUndo = false;
      syncUi();
    }
  }
}

async function inspectFile(file, { signal: externalSignal, isUndo = false } = {}) {
  const gen = ++loadGeneration;
  const ctrl = new AbortController();
  const signal = externalSignal ? AbortSignal.any([ctrl.signal, externalSignal]) : ctrl.signal;
  activeController?.abort(new DOMException("Replaced", "AbortError"));
  activeController = ctrl;
  activeMode = "inspect";
  currentMovieState = null;
  currentTablePreview = null;
  $("fileInfo").hidden = true;
  $("fileInfo").textContent = "";
  renderActiveView();
  syncUi();

  try {
    const buf = await file.arrayBuffer();
    signal.throwIfAborted();
    if (gen !== loadGeneration) return;
    const infoRes = await callWorker(
      "inspect",
      { primaryName: file.name, primaryBuffer: buf, params: readParamsFromUi() },
      { signal },
    );
    signal.throwIfAborted();
    if (gen !== loadGeneration) return;

    if (infoRes.sourceKind === "movie") {
      currentTablePreview = null;
      currentMovieState = {
        width: infoRes.width,
        height: infoRes.height,
        frames: infoRes.frames,
        framesData: infoRes.previewFrames,
        timeSec: infoRes.timeSec,
        pixelSizeUm: infoRes.pixelSizeUm,
        vMin: null,
        vMax: null,
      };
      frameSlider.value = "0";
      activeView = "movie";
      toolbar.setActive("movie");
      const pxText = infoRes.pixelSizeUm != null ? `${infoRes.pixelSizeUm.toFixed(4)} µm/px` : "uncalibrated px";
      $("fileInfo").textContent = `${infoRes.width}×${infoRes.height} × ${infoRes.frames} frames · ${infoRes.durationSec.toFixed(1)} s · ${pxText}`;
      $("fileInfo").hidden = false;
    } else {
      currentMovieState = null;
      currentTablePreview = {
        timeSec: infoRes.timeSec,
        bleach: infoRes.bleach,
        reference: infoRes.reference,
        background: infoRes.background,
        columns: infoRes.columns,
        rowCount: infoRes.rowCount,
        durationSec: infoRes.durationSec,
      };
      activeView = "recovery";
      toolbar.setActive("recovery");
      const cols = infoRes.columns;
      const unitNote = infoRes.timeUnitExplicit ? infoRes.timeUnit : `${infoRes.timeUnit} assumed`;
      const roles = [
        `t=${cols.time.name} (${unitNote})`,
        `bleach=${cols.bleach.name}`,
        cols.reference ? `ref=${cols.reference.name}` : "no ref",
        cols.background ? `bg=${cols.background.name}` : "no bg",
      ].join(", ");
      $("fileInfo").textContent = `${infoRes.rowCount} rows · ${infoRes.durationSec.toFixed(1)} s (${roles})`;
      $("fileInfo").hidden = false;
      for (const w of infoRes.warnings ?? []) log.log(w, "warn");
    }
    if (!isUndo) {
      const assumedTime = infoRes.sourceKind === "table" && !infoRes.timeUnitExplicit;
      progress.reset(assumedTime ? "Ready to analyze · time unit assumed (s)" : "Ready to analyze");
    }
    renderActiveView();
  } catch (err) {
    if (err.name === "AbortError") {
      if (gen === loadGeneration && externalSignal?.aborted) {
        // Cancelled mid-inspection (e.g. cancelled example load): clear retained uninspected file
        currentPrimaryFile = null;
        currentMovieState = null;
        currentTablePreview = null;
        activeExampleId = null;
        hasPresetParams = false;
        reportFieldFiles("primaryInput", []);
        $("fileInfo").hidden = true;
        $("fileInfo").textContent = "";
        renderActiveView();
      }
      return;
    }
    if (gen !== loadGeneration) return;
    currentMovieState = null;
    currentTablePreview = null;
    $("fileInfo").textContent = err.message;
    $("fileInfo").hidden = false;
    renderActiveView();
    log.log(`Inspection error: ${err.message}`, "error");
  } finally {
    if (activeController === ctrl) {
      activeController = null;
      activeMode = null;
    }
    syncUi();
  }
}

async function loadPrimaryFile(
  file,
  { signal, fromExample = false, exampleId = null, presetParams = null, isUndo = false, forceReplace = false } = {},
) {
  if (!forceReplace && (activeMode === "analyze" || activeAutomationRun)) {
    log.log("Ignored input replacement while analysis is running.", "warn");
    return false;
  }

  if (currentPrimaryFile && !fromExample && !isUndo && !forceReplace) {
    captureUndoSnapshot();
    showUndoBanner(`Replaced ${currentPrimaryFile.name}.`);
  } else if (!isUndo) {
    undoSnapshot = null;
    hideUndoBanner();
  }

  // Always clear stale companion mask on ANY primary replacement so masks never leak across movies.
  if (!isUndo) {
    currentMaskFile = null;
    reportFieldFiles("maskInput", []);
    if ($("roiMode").value === "mask") $("roiMode").value = "auto";
  }

  if (fromExample) {
    activeExampleId = exampleId;
    hasPresetParams = true;
    applyParamsToUi({ ...defaultParams(), ...(presetParams ?? {}) });
  } else if (!isUndo && (activeExampleId || hasPresetParams)) {
    // Switching from an example or preset automation run to a personal file resets example-specific overrides
    applyParamsToUi(defaultParams());
    activeExampleId = null;
    hasPresetParams = false;
  }

  currentPrimaryFile = file;
  currentMovieState = null;
  currentTablePreview = null;
  reportFieldFiles("primaryInput", file ? [file] : []);
  clearResults();
  syncUi();
  if (file) {
    await inspectFile(file, { signal, isUndo });
  }
  return true;
}

function clearWorkspace({ fromUndo = false } = {}) {
  if (activeMode === "analyze") return;
  if (!fromUndo) exampleControl.cancel();
  activeController?.abort(new DOMException("Cleared", "AbortError"));
  currentPrimaryFile = null;
  currentMaskFile = null;
  currentMovieState = null;
  currentTablePreview = null;
  activeExampleId = null;
  hasPresetParams = false;
  undoSnapshot = null;
  hideUndoBanner();
  applyParamsToUi(defaultParams());
  reportFieldFiles("primaryInput", []);
  reportFieldFiles("maskInput", []);
  $("fileInfo").hidden = true;
  $("fileInfo").textContent = "";
  clearResults();
  syncUi();
  progress.reset("Drag and drop files");
}

function buildResultFiles(analysis, out, provenanceObj) {
  const files = {
    metrics: {
      description: "Kinetic metrics (CSV)",
      file: new File([out.metricsCsv], `${APP.id}_metrics.csv`, { type: "text/csv" }),
      viewable: true,
    },
    curves: {
      description: "Recovery curves (CSV)",
      file: new File([out.curvesCsv], `${APP.id}_curves.csv`, { type: "text/csv" }),
      viewable: true,
    },
  };
  if (out.maskTiffBytes) {
    files.roi_mask = {
      description: "ROI bitmask (TIFF)",
      file: new File([out.maskTiffBytes], `${APP.id}_roi_mask.tif`, { type: "image/tiff" }),
      viewable: true,
    };
  }
  files.provenance = {
    description: "Provenance & summary (JSON)",
    file: new File([JSON.stringify(provenanceObj, null, 2) + "\n"], `${APP.id}_provenance.json`, {
      type: "application/json",
    }),
    viewable: false,
  };
  return files;
}

async function runAnalysis(request = {}) {
  const isAutomation = Boolean(request.inputs || request.parameters);
  if (restoringUndo && !isAutomation) return null;

  // Claim activeMode/activeAutomationRun synchronously BEFORE any await so concurrent picker
  // uploads or UI runs cannot swap the file underneath an automation run.
  if (isAutomation) {
    restoringUndo = false;
    activeController?.abort(new DOMException("Superseded by automation", "AbortError"));
    activeController = null;
    activeAutomationRun = true;
    activeMode = "analyze";
    syncUi();
  }

  const runPrimaryFile = request.inputs?.input?.[0] ?? currentPrimaryFile;
  const runMaskFile = isAutomation
    ? request.inputs?.roi_mask?.[0] ?? null
    : currentMaskFile;

  if (!runPrimaryFile) {
    if (isAutomation) {
      activeAutomationRun = false;
      activeMode = null;
      syncUi();
    }
    throw new Error("Choose a FRAP movie (.tif) or curve table (.csv) first.");
  }

  if (isAutomation) {
    if (request.inputs?.input?.length) {
      currentPrimaryFile = runPrimaryFile;
      currentMovieState = null;
      currentTablePreview = null;
      reportFieldFiles("primaryInput", [runPrimaryFile]);
    }
    currentMaskFile = runMaskFile;
    reportFieldFiles("maskInput", runMaskFile ? [runMaskFile] : []);
    if (request.parameters) {
      applyParamsToUi({ ...defaultParams(), ...request.parameters });
      hasPresetParams = true;
    }
    if (runMaskFile && !request.parameters?.roiMode) {
      $("roiMode").value = "mask";
    }
  }

  const params = readParamsFromUi();
  hideUndoBanner();
  undoSnapshot = null;

  const gen = ++loadGeneration;
  const ctrl = new AbortController();
  const signal = request.signal ? AbortSignal.any([ctrl.signal, request.signal]) : ctrl.signal;
  activeController?.abort(new DOMException("Superseded", "AbortError"));
  activeController = ctrl;
  activeMode = "analyze";
  activeAutomationRun = isAutomation;
  clearResults();
  syncUi();
  progress.begin("Analyzing FRAP kinetics…");
  progress.setCancellable(true);

  try {
    const primaryBuffer = await runPrimaryFile.arrayBuffer();
    const maskBuffer = runMaskFile ? await runMaskFile.arrayBuffer() : null;
    signal.throwIfAborted();

    const out = await callWorker(
      "analyze",
      { primaryName: runPrimaryFile.name, primaryBuffer, maskBuffer, params },
      { signal, onProgress: (frac, msg) => progress.setProgress(frac, msg) },
    );
    signal.throwIfAborted();
    if (gen !== loadGeneration) return null;

    const analysis = out.analysis;
    currentAnalysis = analysis;
    if (out.movieFrames && analysis.movieMeta) {
      currentMovieState = {
        width: analysis.movieMeta.width,
        height: analysis.movieMeta.height,
        frames: analysis.movieMeta.frames,
        framesData: out.movieFrames,
        timeSec: analysis.curves.timeSec,
        pixelSizeUm: analysis.movieMeta.pixelSizeUm,
        vMin: null,
        vMax: null,
      };
      frameSlider.value = String(analysis.bleachFrame);
    }

    const provenanceObj = {
      app: APP,
      input: runPrimaryFile.name,
      maskInput: runMaskFile ? runMaskFile.name : null,
      parameters: params,
      selectedModel: analysis.selectedModel,
      bleachFrame: analysis.bleachFrame,
      bleachDelaySec: analysis.bleachDelaySec,
      bleachRadiusUm: analysis.bleachRadiusUm,
      geometryValidForSoumpasis: analysis.geometryValidForSoumpasis,
      normalization: analysis.normalization,
      qc: analysis.qc,
      roiSummary: analysis.roiSummary
        ? {
            ...analysis.roiSummary,
            bitmaskLegend: { 1: "Bleach", 2: "Reference", 3: "Bleach and Reference overlap", 4: "Background" },
          }
        : null,
      models: Object.fromEntries(
        ["single_exp", "double_exp", "soumpasis"].map((k) => {
          const m = analysis.models[k];
          return [
            k,
            {
              identifiable: m.identifiable,
              identifiabilityNotes: m.identifiabilityNotes,
              params: m.params,
              se: m.se,
              halfTimeSec: m.halfTimeSec,
              halfTimeSeSec: m.halfTimeSeSec,
              mobileFraction: m.mobileFraction,
              mobileFractionSe: m.mobileFractionSe,
              immobileFraction: m.immobileFraction,
              diffusionUm2PerSec: m.diffusionUm2PerSec,
              diffusionSeUm2PerSec: m.diffusionSeUm2PerSec,
              r2: m.r2,
              rmse: m.rmse,
              aicc: m.aicc,
              deltaAicc: m.deltaAicc,
              lag1Autocorr: m.lag1Autocorr,
            },
          ];
        }),
      ),
      warnings: analysis.warnings,
    };

    const filesMap = buildResultFiles(analysis, out, provenanceObj);
    results.render(filesMap);
    $("outputSection").open = true;
    setView("recovery");

    const assumedTime = analysis.sourceKind === "table" && analysis.tableMeta && !analysis.tableMeta.timeUnitExplicit;
    progress.end(assumedTime ? "Analysis complete · time unit assumed (s)" : "Analysis complete");
    const sel = analysis.selectedModel !== "none" ? analysis.models[analysis.selectedModel] : null;
    log.log(
      `Analysis complete (${analysis.normalization.effectiveMode}): selected=${analysis.selectedModel}` +
        (sel?.halfTimeSec != null
          ? `, t½=${sel.halfTimeSec.toFixed(2)} s, Mf=${(sel.mobileFraction * 100).toFixed(1)}%, R²=${sel.r2.toFixed(4)}`
          : ""),
    );
    for (const w of analysis.warnings) log.log(w, "warn");

    return {
      artifacts: Object.entries(filesMap).map(([role, item]) => ({ role, file: item.file })),
      provenance: provenanceObj,
    };
  } catch (err) {
    if (gen === loadGeneration) {
      const msg = err.name === "AbortError" ? "Cancelled" : err.message;
      progress.end(msg, { success: false });
      if (err.name !== "AbortError") progress.setError(msg);
      log.log(msg, "error");
    }
    throw err;
  } finally {
    if (activeController === ctrl) {
      activeController = null;
      activeMode = null;
      activeAutomationRun = false;
      progress.setCancellable(false);
    }
    syncUi();
  }
}

// Shared example selector
const exampleControl = createExampleSelector({
  examples,
  scope: $("controls"),
  fileActions: false,
  footerStatus: true,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    // Abort any running analysis before loading the newly selected example so status and active data stay synchronized.
    if (activeMode === "analyze") {
      activeController?.abort(new DOMException("Switched example", "AbortError"));
      activeController = null;
      activeMode = null;
      activeAutomationRun = false;
      progress.setCancellable(false);
    }
    const files = await fetchFiles();
    assertCurrent();
    if (!files.length) throw new Error("Example bundle contained no FRAP file.");
    await loadPrimaryFile(files[0], {
      signal,
      fromExample: true,
      exampleId: example.id,
      presetParams: example.parameters,
      forceReplace: true,
    });
    assertCurrent();
    reportFieldFiles("primaryInput", [files[0]]);
    syncUi();
  },
});
exampleControl.addEventListener("nd-example-status", ({ detail }) => {
  if (detail.state === "loading") {
    if (progress.isRunActive?.()) progress.setProgress(0, detail.message || "Loading example…");
    else progress.begin(detail.message || "Loading example…");
    progress.setCancellable(true);
  } else if (detail.state === "cancelled") {
    progress.end(detail.message || "Cancelled", { success: false });
    progress.setCancellable(false);
  } else if (detail.state === "error") {
    progress.end(detail.message || "Example failed to load.", { success: false });
    progress.setError(detail.message || "Example failed to load.");
    progress.setCancellable(false);
  } else if (detail.state === "ready") {
    progress.reset(detail.message || "Example loaded.");
    progress.setCancellable(false);
  }
});
$("exampleControl").append(exampleControl);

// Page-drop Undo interoperability (single-shot atomic rollback; never consumes Undo during analysis)
$("status").addEventListener(
  "click",
  (event) => {
    const btn = event.target?.closest?.("button");
    if (btn && btn.textContent?.trim() === "Undo") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (activeMode === "analyze") return;
      if (undoSnapshot) {
        restoreUndoSnapshot();
      } else {
        progress.reset("Nothing to undo");
      }
    }
  },
  true,
);

primaryField.onFiles(async (pending) => {
  if (activeMode === "analyze" || activeAutomationRun) {
    log.log("Ignored input replacement while analysis is running.", "warn");
    return;
  }
  if (restoringUndo) {
    // Allow a new picker upload to supersede an in-flight Undo inspection cleanly
    restoringUndo = false;
    activeController?.abort(new DOMException("Superseded by picker", "AbortError"));
  }
  exampleControl.cancel();
  try {
    const files = await pending;
    if (!files?.length) return;
    await loadPrimaryFile(files[0], { fromExample: false });
  } catch {
    // Reported by loadPrimaryFile
  }
});

maskField.onFiles(async (pending) => {
  if (restoringUndo || activeMode === "analyze" || activeAutomationRun) return;
  try {
    const files = await pending;
    if (!files?.length) return;
    currentMaskFile = files[0];
    reportFieldFiles("maskInput", [files[0]]);
    if (currentPrimaryFile && !/\.(?:tif|tiff)$/i.test(currentPrimaryFile.name)) {
      log.log("ROI mask TIFF applies only to 2D+T TIFF movies and will be ignored for tabular CSV/TSV inputs.", "warn");
    } else {
      $("roiMode").value = "mask";
    }
    clearResults();
    syncUi();
  } catch {
    // Ignore
  }
});

$("primaryClear").onclick = () => clearWorkspace({ fromUndo: false });
$("maskClear").onclick = () => {
  if (activeMode === "analyze") return;
  currentMaskFile = null;
  reportFieldFiles("maskInput", []);
  if ($("roiMode").value === "mask") $("roiMode").value = "auto";
  clearResults();
  syncUi();
};

const onTaskSettingChanged = (event) => {
  if (activeMode === "analyze") {
    activeController?.abort(new DOMException("Settings changed", "AbortError"));
    log.log("Cancelled in-flight analysis because settings changed.", "warn");
    return;
  }
  if (currentAnalysis) {
    clearResults();
    progress.reset("Settings changed");
  }
  const targetId = event?.target?.id;
  if ((targetId === "frameIntervalSec" || targetId === "pixelSizeUm") && currentPrimaryFile && /\.(?:tif|tiff)$/i.test(currentPrimaryFile.name)) {
    inspectFile(currentPrimaryFile).catch(() => {});
  } else if (["roiMode", "bleachX", "bleachY", "bleachRadiusPx"].includes(targetId) && activeView === "movie" && currentMovieState) {
    renderActiveView();
  }
};
$("taskSection").addEventListener("input", onTaskSettingChanged);
$("taskSection").addEventListener("change", onTaskSettingChanged);

const automation = registerAppAutomation({
  app: APP.id,
  operations: { analyze: runAnalysis },
});

$("runButton").onclick = () => runAnalysis().catch(() => {});
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  if (activeAutomationRun) {
    automation.dispatch("cancel").catch(() => {});
  }
  activeController?.abort(new DOMException("Cancelled", "AbortError"));
};
window.addEventListener("resize", () => renderActiveView());
new MutationObserver(() => renderActiveView()).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-neurodesk-theme"],
});
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  if (activeAutomationRun) {
    automation.dispatch("cancel").catch(() => {});
  }
  activeController?.abort(new DOMException("Cancelled", "AbortError"));
});

applyParamsToUi(defaultParams());
clearResults();
syncUi();
renderActiveView();
