// FLIM Phasor browser workspace: TCSPC TIFF & SimFCS .ref/.r64 harmonic phasors,
// IRF calibration, apparent & normal lifetimes, FRET trajectory mapping, interactive
// phasor-ROI cursor back-projection, atomic Undo, and WebMCP automation.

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
import {
  renderMetricsReport,
  renderPhasorPlot,
  renderPreviewIntensity,
  renderSpatialMap,
} from "./render.js";
import contract from "../automation.json";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PARAM_IDS = Object.keys(contract.operations.analyze.parameters);
const CURSOR_PARAM_IDS = new Set([
  "cursor1G",
  "cursor1S",
  "cursor1R",
  "cursor2G",
  "cursor2S",
  "cursor2R",
]);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// Contextual viewer toolbar: map channel selector for Lifetime Map view
const mapSelect = document.createElement("select");
mapSelect.id = "mapSelect";
mapSelect.setAttribute("aria-label", "Spatial map");
for (const [val, label] of [
  ["tau_phi", "τ_φ (phase, ns)"],
  ["tau_mod", "τ_m (mod, ns)"],
  ["tau_norm", "τ_N (normal, ns)"],
  ["fret", "FRET E (%)"],
]) {
  const opt = document.createElement("option");
  opt.value = val;
  opt.textContent = label;
  mapSelect.append(opt);
}
const mapControl = document.createElement("label");
mapControl.className = "nd-opacity-control";
mapControl.hidden = true;
mapControl.append("Map", mapSelect);

const toolbar = createViewerToolbar({
  views: [
    { id: "phasor", label: "Phasor", active: true },
    { id: "map", label: "Lifetime Map" },
    { id: "cursors", label: "Cursors" },
    { id: "metrics", label: "Metrics" },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [mapControl],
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
  label: "FLIM stack or SimFCS phasor",
  text: "Drop TCSPC TIFF or SimFCS .ref/.r64",
  kind: "dataset",
  accept: ".tif,.tiff,.ome.tif,.ome.tiff,.ref,.r64",
  multiple: false,
});
$("primarySlot").append(primaryField);

const referenceField = createFileField({
  id: "referenceInput",
  label: "IRF reference (TIFF or CSV)",
  text: "Drop optional IRF standard TIFF or CSV",
  kind: "dataset",
  accept: ".tif,.tiff,.csv,.tsv,.txt",
  multiple: false,
});
$("referenceSlot").append(referenceField);

// Application state
let currentPrimaryFile = null;
let currentReferenceFile = null;
let currentPreview = null; // { kind, format, width, height, bins, hasHarmonic1, hasHarmonic2, intensity }
let currentAnalysis = null;
let currentProvenanceBase = null;
let currentResultFiles = {};
let activeView = "phasor";
let lastPhasorBox = null;
let lastSpatialBox = null;
let activeController = null;
let activeCursorController = null;
let cursorGeneration = 0;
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
      const raw = String(el.value ?? "").trim();
      out[key] = raw === "" ? Number.NaN : Number(raw);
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

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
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
  if (currentReferenceFile) {
    $("referenceFiles").textContent = currentReferenceFile.name;
    $("referenceFiles").hidden = false;
    $("referenceClear").hidden = false;
  } else {
    $("referenceFiles").textContent = "";
    $("referenceFiles").hidden = true;
    $("referenceClear").hidden = true;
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
    if (stage === "phasor_gs") setView("phasor");
    else if (stage === "cursor_mask") setView("cursors");
    else if (stage === "tau_phi") {
      mapSelect.value = "tau_phi";
      setView("map");
    } else if (stage === "tau_mod") {
      mapSelect.value = "tau_mod";
      setView("map");
    } else if (stage === "fret_efficiency") {
      mapSelect.value = "fret";
      setView("map");
    } else {
      setView("metrics");
    }
    if (window.matchMedia("(max-width: 760px)").matches) $("viewer").scrollIntoView({ block: "start" });
  },
  onDownload: (_stage, item) => {
    if (item?.file) downloadFile(item.file, item.file.name);
  },
});

function clearResults() {
  cursorGeneration++;
  activeCursorController?.abort(new DOMException("Cleared", "AbortError"));
  activeCursorController = null;
  currentAnalysis = null;
  currentProvenanceBase = null;
  currentResultFiles = {};
  results.render({});
  $("outputSection").open = false;
  $("report").innerHTML = "";
  $("report").hidden = true;
  $("location").textContent = "";
  renderActiveView();
}

function syncToolbarControls() {
  const hasAnalysis = Boolean(currentAnalysis);
  for (const vid of ["map", "cursors", "metrics"]) {
    const btn = toolbar.querySelector(`[data-view="${vid}"]`);
    if (btn) btn.disabled = !hasAnalysis;
  }
  const fretOpt = mapSelect.querySelector('option[value="fret"]');
  if (fretOpt) {
    const hasFret = Boolean(currentAnalysis?.fretEfficiency);
    fretOpt.disabled = !hasFret;
    if (!hasFret && mapSelect.value === "fret") mapSelect.value = "tau_phi";
  }
  mapControl.hidden = !hasAnalysis || activeView !== "map";
  if (!hasAnalysis && activeView !== "phasor") {
    activeView = "phasor";
    toolbar.setActive("phasor");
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
    lastPhasorBox = null;
    lastSpatialBox = null;
    renderMetricsReport(report, currentAnalysis);
    return;
  }

  report.hidden = true;
  if (currentAnalysis) {
    canvas.hidden = false;
    empty.hidden = true;
    if (activeView === "map") {
      lastPhasorBox = null;
      lastSpatialBox = renderSpatialMap(canvas, currentAnalysis, mapSelect.value);
    } else if (activeView === "cursors") {
      lastPhasorBox = null;
      lastSpatialBox = renderSpatialMap(canvas, currentAnalysis, "cursors");
    } else {
      lastSpatialBox = null;
      lastPhasorBox = renderPhasorPlot(canvas, currentAnalysis);
    }
    return;
  }

  if (currentPreview?.intensity) {
    canvas.hidden = false;
    empty.hidden = true;
    lastPhasorBox = null;
    lastSpatialBox = renderPreviewIntensity(canvas, currentPreview);
    return;
  }

  canvas.hidden = true;
  empty.hidden = false;
  lastPhasorBox = null;
  lastSpatialBox = null;
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (!currentAnalysis && detail?.value !== "phasor") {
    toolbar.setActive("phasor");
    return;
  }
  if (detail?.value) setView(detail.value);
});
mapSelect.onchange = () => renderActiveView();

function buildResultFiles(out, provenanceObj) {
  const files = {
    metrics: {
      description: "Phasor & lifetime metrics (CSV)",
      file: new File([out.metricsCsv], `${APP.id}_metrics.csv`, { type: "text/csv" }),
      viewable: true,
    },
    tau_phi: {
      description: "Phase lifetime τ_φ map (TIFF)",
      file: new File([out.files.tauPhiTiff], `${APP.id}_tau_phi.tif`, { type: "image/tiff" }),
      viewable: true,
    },
    tau_mod: {
      description: "Modulation lifetime τ_m map (TIFF)",
      file: new File([out.files.tauModTiff], `${APP.id}_tau_mod.tif`, { type: "image/tiff" }),
      viewable: true,
    },
    phasor_gs: {
      description: "Phasor stack [I, g, s] (TIFF)",
      file: new File([out.files.phasorGsTiff], `${APP.id}_phasor_gs.tif`, { type: "image/tiff" }),
      viewable: true,
    },
  };
  if (out.files.fretTiff) {
    files.fret_efficiency = {
      description: "FRET efficiency E map (TIFF)",
      file: new File([out.files.fretTiff], `${APP.id}_fret_efficiency.tif`, { type: "image/tiff" }),
      viewable: true,
    };
  }
  files.cursor_mask = {
    description: "Cursor back-projection mask (TIFF)",
    file: new File([out.files.cursorMaskTiff], `${APP.id}_cursor_mask.tif`, { type: "image/tiff" }),
    viewable: true,
  };
  files.provenance = {
    description: "Provenance & summary (JSON)",
    file: new File([JSON.stringify(provenanceObj, null, 2) + "\n"], `${APP.id}_provenance.json`, {
      type: "application/json",
    }),
    viewable: false,
  };
  return files;
}

async function refreshCursorsAtomically() {
  if (!currentAnalysis || activeMode === "analyze") return;
  const gen = ++cursorGeneration;
  const targetAnalysis = currentAnalysis;
  const snapshotParams = readParamsFromUi();
  const cursors = [
    { id: "cursor_1", label: "Cursor 1", g: snapshotParams.cursor1G, s: snapshotParams.cursor1S, radius: snapshotParams.cursor1R },
    { id: "cursor_2", label: "Cursor 2", g: snapshotParams.cursor2G, s: snapshotParams.cursor2S, radius: snapshotParams.cursor2R },
  ];
  activeCursorController?.abort(new DOMException("Superseded cursor update", "AbortError"));
  const ctrl = new AbortController();
  activeCursorController = ctrl;
  try {
    const updated = await callWorker(
      "cursors",
      {
        analysis: {
          width: targetAnalysis.width,
          height: targetAnalysis.height,
          g: targetAnalysis.g,
          s: targetAnalysis.s,
          validMask: targetAnalysis.validMask,
          tauPhi: targetAnalysis.tauPhi,
          tauMod: targetAnalysis.tauMod,
          tauNorm: targetAnalysis.tauNorm,
          deltaTau: targetAnalysis.deltaTau,
          fretEfficiency: targetAnalysis.fretEfficiency,
          summary: targetAnalysis.summary,
        },
        cursors,
      },
      { signal: ctrl.signal },
    );
    if (gen !== cursorGeneration || currentAnalysis !== targetAnalysis) return;
    targetAnalysis.summary = updated.summary;
    targetAnalysis.metricsCsv = updated.metricsCsv;
    targetAnalysis.cursorMask = updated.cursorMask;
    targetAnalysis.files.cursorMaskTiff = updated.cursorMaskTiff;
    const provenanceObj = {
      ...(currentProvenanceBase ?? {}),
      parameters: snapshotParams,
      summary: updated.summary,
    };
    currentResultFiles = buildResultFiles(targetAnalysis, provenanceObj);
    results.render(currentResultFiles);
    renderActiveView();
    const c1 = updated.summary.cursors[0];
    const c2 = updated.summary.cursors[1];
    $("location").textContent = `C1 (${c1.centerG.toFixed(2)}, ${c1.centerS.toFixed(2)}): ${c1.pixelCount} px · C2 (${c2.centerG.toFixed(2)}, ${c2.centerS.toFixed(2)}): ${c2.pixelCount} px`;
  } catch (err) {
    if (err.name === "AbortError") return;
    if (gen !== cursorGeneration || currentAnalysis !== targetAnalysis) return;
    const msg = err?.message || String(err);
    clearResults();
    progress.setError(msg);
    log.log(`Cursor update failed: ${msg}`, "error");
  } finally {
    if (activeCursorController === ctrl) activeCursorController = null;
  }
}

// Interactive canvas clicks: move active phasor cursor OR inspect spatial pixel readout
$("gl1").addEventListener("click", (e) => {
  const rect = $("gl1").getBoundingClientRect();
  const cx = e.clientX - rect.left;
  const cy = e.clientY - rect.top;

  if (activeView === "phasor" && lastPhasorBox && currentAnalysis && activeMode !== "analyze") {
    const b = lastPhasorBox;
    if (cx >= b.x0 && cx <= b.x0 + b.plotW && cy >= b.y0 && cy <= b.y0 + b.plotH) {
      const gv = b.gMin + (cx - b.x0) / b.pxPerUnit;
      const sv = b.sMax - (cy - b.y0) / b.pxPerUnit;
      const which = $("activeCursor").value === "2" ? "2" : "1";
      $(`cursor${which}G`).value = gv.toFixed(3);
      $(`cursor${which}S`).value = sv.toFixed(3);
      refreshCursorsAtomically();
      return;
    }
  }

  if (lastSpatialBox && currentAnalysis) {
    const b = lastSpatialBox;
    const ix = Math.floor((cx - b.dx) / b.scale);
    const iy = Math.floor((cy - b.dy) / b.scale);
    if (ix >= 0 && iy >= 0 && ix < b.iw && iy < b.ih) {
      const idx = iy * b.iw + ix;
      const inten = currentAnalysis.intensity[idx];
      const gv = currentAnalysis.g[idx];
      const sv = currentAnalysis.s[idx];
      const tp = currentAnalysis.tauPhi[idx];
      const tm = currentAnalysis.tauMod[idx];
      const fe = currentAnalysis.fretEfficiency ? currentAnalysis.fretEfficiency[idx] : Number.NaN;
      const parts = [
        `(${ix}, ${iy})`,
        `I=${Number.isFinite(inten) ? inten.toFixed(1) : "—"}`,
        `g=${Number.isFinite(gv) ? gv.toFixed(3) : "—"}`,
        `s=${Number.isFinite(sv) ? sv.toFixed(3) : "—"}`,
      ];
      if (Number.isFinite(tp)) parts.push(`τ_φ=${tp.toFixed(2)} ns`);
      if (Number.isFinite(tm)) parts.push(`τ_m=${tm.toFixed(2)} ns`);
      if (Number.isFinite(fe)) parts.push(`E=${(fe * 100).toFixed(1)}%`);
      $("location").textContent = parts.join(" · ");
    }
  }
});

// Atomic Undo banner
function showUndoBanner(message) {
  let banner = document.getElementById("flimUndoBar");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "flimUndoBar";
    banner.className = "nd-file-info";
    const span = document.createElement("span");
    span.id = "flimUndoMsg";
    const btn = document.createElement("button");
    btn.id = "flimUndoBtn";
    btn.type = "button";
    btn.className = "nd-btn nd-btn-secondary nd-btn-sm";
    btn.textContent = "Undo";
    btn.onclick = () => restoreUndoSnapshot();
    banner.append(span, " ", btn);
    $("inputSection").querySelector(".nd-section-content").append(banner);
  }
  $("flimUndoMsg").textContent = message;
  banner.hidden = false;
}

function hideUndoBanner() {
  const banner = document.getElementById("flimUndoBar");
  if (banner) banner.hidden = true;
}

function captureUndoSnapshot() {
  if (!currentPrimaryFile) return;
  undoSnapshot = {
    primaryFile: currentPrimaryFile,
    referenceFile: currentReferenceFile,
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
    currentReferenceFile = snap.referenceFile;
    reportFieldFiles("primaryInput", snap.primaryFile ? [snap.primaryFile] : []);
    reportFieldFiles("referenceInput", snap.referenceFile ? [snap.referenceFile] : []);
    syncUi();
    clearResults();
    if (snap.primaryFile) {
      await inspectFile(snap.primaryFile, { isUndo: true });
    }
    if (loadGeneration === myGen) {
      for (const btn of $("status").querySelectorAll("button")) {
        if (btn.id !== "cancelButton" && btn.textContent?.trim() === "Undo") btn.remove();
      }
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
  currentPreview = null;
  $("fileInfo").hidden = true;
  $("fileInfo").textContent = "";
  syncToolbarControls();
  syncUi();

  try {
    const buf = await file.arrayBuffer();
    signal.throwIfAborted();
    if (gen !== loadGeneration) return;
    const infoRes = await callWorker(
      "inspect",
      { primaryName: file.name, primaryBuffer: buf },
      { signal },
    );
    signal.throwIfAborted();
    if (gen !== loadGeneration) return;

    currentPreview = {
      kind: infoRes.kind,
      format: infoRes.format,
      width: infoRes.width,
      height: infoRes.height,
      bins: infoRes.bins,
      hasHarmonic1: infoRes.hasHarmonic1,
      hasHarmonic2: infoRes.hasHarmonic2,
      intensity: infoRes.previewIntensity,
    };

    const h2Opt = $("harmonic").querySelector('option[value="2"]');
    if (h2Opt) {
      h2Opt.disabled = !infoRes.hasHarmonic2;
      if (!infoRes.hasHarmonic2 && $("harmonic").value === "2") {
        $("harmonic").value = "1";
        log.log("Harmonic 2 is empty in this SimFCS file; switched to 1st harmonic.", "warn");
      }
    }

    if (infoRes.kind === "tcspc") {
      $("fileInfo").textContent = `${infoRes.width}×${infoRes.height} × ${infoRes.bins} bins · mean ${infoRes.meanIntensity.toFixed(1)} photons/px (max ${Math.round(infoRes.maxIntensity)})`;
    } else {
      const hNote = infoRes.hasHarmonic2 ? "h1+h2" : "h1 only";
      $("fileInfo").textContent = `SimFCS ${infoRes.width}×${infoRes.height} (${hNote}) · mean I=${infoRes.meanIntensity.toFixed(0)} (max ${Math.round(infoRes.maxIntensity)})`;
    }
    $("fileInfo").hidden = false;
    if (!isUndo) progress.reset("Ready to analyze");
    renderActiveView();
  } catch (err) {
    if (err.name === "AbortError") {
      if (gen === loadGeneration && externalSignal?.aborted) {
        currentPrimaryFile = null;
        currentReferenceFile = null;
        currentPreview = null;
        activeExampleId = null;
        hasPresetParams = false;
        reportFieldFiles("primaryInput", []);
        reportFieldFiles("referenceInput", []);
        $("fileInfo").hidden = true;
        $("fileInfo").textContent = "";
        renderActiveView();
      }
      return;
    }
    if (gen !== loadGeneration) return;
    $("fileInfo").textContent = err.message;
    $("fileInfo").hidden = false;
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
  {
    signal,
    referenceFile = null,
    fromExample = false,
    exampleId = null,
    presetParams = null,
    isUndo = false,
    forceReplace = false,
  } = {},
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

  // Always clear stale companion IRF reference on ANY primary replacement
  if (!isUndo) {
    currentReferenceFile = referenceFile;
    reportFieldFiles("referenceInput", referenceFile ? [referenceFile] : []);
  }

  if (fromExample) {
    activeExampleId = exampleId;
    hasPresetParams = true;
    applyParamsToUi({ ...defaultParams(), ...(presetParams ?? {}) });
  } else if (!isUndo && (activeExampleId || hasPresetParams)) {
    applyParamsToUi(defaultParams());
    activeExampleId = null;
    hasPresetParams = false;
  }

  currentPrimaryFile = file;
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
  currentReferenceFile = null;
  currentPreview = null;
  activeExampleId = null;
  hasPresetParams = false;
  undoSnapshot = null;
  hideUndoBanner();
  applyParamsToUi(defaultParams());
  reportFieldFiles("primaryInput", []);
  reportFieldFiles("referenceInput", []);
  $("fileInfo").hidden = true;
  $("fileInfo").textContent = "";
  clearResults();
  syncUi();
  progress.reset("Drag and drop files");
}

async function runAnalysis(request = {}) {
  const isAutomation = Boolean(request.inputs || request.parameters);
  if (restoringUndo && !isAutomation) return null;

  if (isAutomation) {
    restoringUndo = false;
    activeController?.abort(new DOMException("Superseded by automation", "AbortError"));
    activeController = null;
    activeAutomationRun = true;
    activeMode = "analyze";
    syncUi();
  }

  const runPrimaryFile = request.inputs?.input?.[0] ?? currentPrimaryFile;
  const runRefFile = isAutomation
    ? request.inputs?.reference?.[0] ?? null
    : currentReferenceFile;

  if (!runPrimaryFile) {
    if (isAutomation) {
      activeAutomationRun = false;
      activeMode = null;
      syncUi();
    }
    throw new Error("Choose a TCSPC TIFF stack or SimFCS .ref/.r64 file first.");
  }

  if (isAutomation) {
    if (request.inputs?.input?.length) {
      currentPrimaryFile = runPrimaryFile;
      currentPreview = null;
      reportFieldFiles("primaryInput", [runPrimaryFile]);
    }
    currentReferenceFile = runRefFile;
    reportFieldFiles("referenceInput", runRefFile ? [runRefFile] : []);
    if (request.parameters) {
      applyParamsToUi({ ...defaultParams(), ...request.parameters });
      hasPresetParams = true;
    }
    undoSnapshot = null;
    hideUndoBanner();
  }

  const params = readParamsFromUi();
  const ctrl = new AbortController();
  const signal = request.signal ? AbortSignal.any([ctrl.signal, request.signal]) : ctrl.signal;
  activeController?.abort(new DOMException("Superseded", "AbortError"));
  activeController = ctrl;
  activeMode = "analyze";
  clearResults();
  syncUi();
  progress.begin("Analyzing FLIM phasors…");
  progress.setCancellable(true);

  const onCancel = () => ctrl.abort(new DOMException("Cancelled by user", "AbortError"));
  $("cancelButton").onclick = onCancel;

  try {
    signal.throwIfAborted();
    const primaryBuffer = await runPrimaryFile.arrayBuffer();
    signal.throwIfAborted();
    const primarySha256 = await sha256Hex(primaryBuffer);
    let referenceBuffer = null;
    let referenceSha256 = null;
    if (runRefFile) {
      referenceBuffer = await runRefFile.arrayBuffer();
      signal.throwIfAborted();
      referenceSha256 = await sha256Hex(referenceBuffer);
    }

    const out = await callWorker(
      "analyze",
      {
        primaryName: runPrimaryFile.name,
        primaryBuffer,
        referenceName: runRefFile?.name ?? null,
        referenceBuffer,
        params,
      },
      {
        signal,
        onProgress: (p, msg) => {
          if (activeController === ctrl) progress.setProgress(p, msg);
        },
      },
    );
    signal.throwIfAborted();
    if (activeController !== ctrl) return null;

    currentAnalysis = out;

    // Refresh sidebar inspection summary and harmonic 2 availability (important for WebMCP runs)
    const h2Opt = $("harmonic").querySelector('option[value="2"]');
    if (h2Opt) h2Opt.disabled = !out.hasHarmonic2;
    if (out.summary.sourceKind === "tcspc") {
      $("fileInfo").textContent = `${out.width}×${out.height} × ${out.summary.bins} bins · mean ${out.meanIntensity.toFixed(1)} photons/px (max ${Math.round(out.maxIntensity)})`;
    } else {
      const hNote = out.hasHarmonic2 ? "h1+h2" : "h1 only";
      $("fileInfo").textContent = `SimFCS ${out.width}×${out.height} (${hNote}) · mean I=${out.meanIntensity.toFixed(0)} (max ${Math.round(out.maxIntensity)})`;
    }
    $("fileInfo").hidden = false;

    currentProvenanceBase = {
      app: APP.id,
      version: APP.version,
      timestamp: new Date().toISOString(),
      inputs: {
        primary: { name: runPrimaryFile.name, bytes: runPrimaryFile.size, sha256: primarySha256 },
        reference: runRefFile
          ? { name: runRefFile.name, bytes: runRefFile.size, sha256: referenceSha256 }
          : null,
      },
    };
    const provenanceObj = {
      ...currentProvenanceBase,
      parameters: params,
      summary: out.summary,
    };

    currentResultFiles = buildResultFiles(out, provenanceObj);
    results.render(currentResultFiles);
    $("outputSection").open = true;

    for (const w of out.summary.warnings) log.log(w, "warn");
    const w = out.summary.whole;
    log.log(
      `Analyzed ${out.width}×${out.height} (${out.summary.qc.validPixels.toLocaleString()} valid px): ` +
        `g=${w.g.median?.toFixed(4) ?? "—"}, s=${w.s.median?.toFixed(4) ?? "—"}, ` +
        `τ_φ=${w.tauPhiNs.median?.toFixed(3) ?? "—"} ns, τ_m=${w.tauModNs.median?.toFixed(3) ?? "—"} ns` +
        (out.summary.fret.enabled ? `, FRET E=${((w.fretEfficiency?.median ?? 0) * 100).toFixed(1)}%` : ""),
    );

    setView("phasor");
    progress.end("Analysis complete");

    const artifacts = Object.entries(currentResultFiles).map(([role, item]) => ({
      role,
      file: item.file,
    }));
    return { artifacts, provenance: provenanceObj };
  } catch (err) {
    if (err.name === "AbortError") {
      if (activeController === ctrl) {
        progress.end("Cancelled", { success: false });
        log.log("Analysis cancelled.", "warn");
      }
      return null;
    }
    const msg = err?.message || String(err);
    if (activeController === ctrl) {
      progress.end(msg, { success: false });
      progress.setError(msg);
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
    if (restoringUndo) {
      restoringUndo = false;
      activeController?.abort(new DOMException("Superseded by example", "AbortError"));
      activeController = null;
      activeMode = null;
    }
    if (activeMode === "analyze") {
      activeController?.abort(new DOMException("Switched example", "AbortError"));
      activeController = null;
      activeMode = null;
      activeAutomationRun = false;
      progress.setCancellable(false);
    }
    const files = await fetchFiles();
    assertCurrent();
    if (!files.length) throw new Error("Example bundle contained no FLIM file.");
    const primaryFile = files[0];
    const refFile = files.length > 1 ? files[1] : null;
    await loadPrimaryFile(primaryFile, {
      signal,
      referenceFile: refFile,
      fromExample: true,
      exampleId: example.id,
      presetParams: example.parameters,
      forceReplace: true,
    });
    assertCurrent();
    reportFieldFiles("primaryInput", [primaryFile]);
    reportFieldFiles("referenceInput", refFile ? [refFile] : []);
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

// Single-shot footer Undo (never consumes Undo during active analysis)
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

$("primaryInput").addEventListener(
  "change",
  (event) => {
    if (event.target?.files?.length && activeMode !== "analyze" && !activeAutomationRun) {
      loadGeneration++;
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
    restoringUndo = false;
    activeController?.abort(new DOMException("Superseded by picker", "AbortError"));
  }
  try {
    const files = await pending;
    if (!files?.length) return;
    // Bump loadGeneration before cancelling any in-flight example load so its AbortError
    // cleanup cannot wipe currentPrimaryFile before captureUndoSnapshot() runs.
    loadGeneration++;
    exampleControl.cancel();
    await loadPrimaryFile(files[0], { fromExample: false });
  } catch {
    // Reported by loadPrimaryFile
  }
});

referenceField.onFiles(async (pending) => {
  if (restoringUndo || activeMode === "analyze" || activeAutomationRun) return;
  try {
    const files = await pending;
    if (!files?.length) return;
    currentReferenceFile = files[0];
    reportFieldFiles("referenceInput", [files[0]]);
    if (currentPrimaryFile && /\.(?:ref|r64)$/i.test(currentPrimaryFile.name)) {
      log.log("SimFCS .ref/.r64 files are already IRF-referenced; attached reference will be ignored.", "warn");
    }
    clearResults();
    syncUi();
  } catch {
    // Ignore
  }
});

$("primaryClear").onclick = () => clearWorkspace({ fromUndo: false });
$("referenceClear").onclick = () => {
  if (activeMode === "analyze") return;
  currentReferenceFile = null;
  reportFieldFiles("referenceInput", []);
  clearResults();
  syncUi();
};

const onSettingChanged = (event) => {
  const id = event?.target?.id;
  if (CURSOR_PARAM_IDS.has(id) && currentAnalysis && activeMode !== "analyze") {
    refreshCursorsAtomically();
    return;
  }
  if (activeMode === "analyze") {
    activeController?.abort(new DOMException("Settings changed", "AbortError"));
  }
  if (currentAnalysis) clearResults();
};

for (const id of PARAM_IDS) {
  const el = $(id);
  if (!el) continue;
  el.addEventListener("change", onSettingChanged);
}

$("runButton").onclick = () => {
  runAnalysis().catch(() => {});
};

window.addEventListener("resize", () => renderActiveView());
new MutationObserver(() => renderActiveView()).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-neurodesk-theme"],
});

registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: (req) => runAnalysis(req),
  },
});

syncUi();
renderActiveView();
