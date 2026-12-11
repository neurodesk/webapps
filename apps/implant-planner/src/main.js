// Implant Site Planner: virtual dental implant placement, alveolar ridge dimensions,
// 3D canal/sinus clearance, relative CBCT grey-value summary, and STL export in CBCT.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./implant-planner.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { describeTooth } from "@neurodesk/dental-core/notation";
import {
  assertNiftiFileSize,
  extractOrthoSlice,
  sampleVolumeWorld,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  DEFAULTS,
  EXAMPLE_REFERENCE,
  PERMANENT_FDI_OPTIONS,
  SettingsError,
  matchesPinnedExample,
  readSettings,
} from "./config.js";
import {
  computeImplantPose,
  estimateLocalRidgeFrame,
  extractPlanningSlices,
} from "./core/implantPlanner.js";
import {
  axialSliceToWorld,
  crossSectionSliceToWorld,
  renderSnapshotPngBytes,
  renderWorkspaceCanvas,
} from "./render.js";
import { renderImplantReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const ADVANCED_FIELDS = new Set([
  "taperRatio",
  "subcrestalDepthMm",
  "buccolingualTiltDeg",
  "mesiodistalTiltDeg",
  "boneThreshold",
]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "CBCT virtual implant planning & 3D clearance",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "plan", label: "Plan", active: true },
    { id: "cross-section", label: "Cross-Section" },
    { id: "axial", label: "Axial" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "CBCT planning view",
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
$("viewer").prepend(toolbar);

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Populate FDI tooth selector using @neurodesk/dental-core/notation.
const toothSelect = $("toothFdi");
for (const optDef of PERMANENT_FDI_OPTIONS) {
  const opt = document.createElement("option");
  opt.value = optDef.fdi;
  opt.textContent = optDef.label;
  toothSelect.append(opt);
}
toothSelect.value = DEFAULTS.toothFdi;

// Application state
let input = null; // { file, rawBytes, sha256, isReferencePhantom, volume }
let crestMm = null;
let hazardMm = null;
let axialSliceIndex = 0;
let previewFrame = null;
let previewPose = null;
let previewAxialSlice = null;
let previewCrossSection = null;
let renderedPanels = [];

let zoom = 1;
let panX = 0;
let panY = 0;
let activeView = "plan";
let run = null;
let loading = null;
let running = null;
let workerMessageId = 0;

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function reportError(error) {
  if (error instanceof SettingsError) {
    if (ADVANCED_FIELDS.has(error.field)) $("advancedSettings").open = true;
    $(error.field)?.focus();
  }
  status(
    error.name === "AbortError" ? "Cancelled" : error.message,
    error.name !== "AbortError",
  );
}

function syncCommittedFiles(cancelPending = false) {
  $("imageInput").dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: {
        files: input ? [input.file] : [],
        ...(cancelPending ? { cancelPending: true } : {}),
      },
    }),
  );
}

function getWindowLevel() {
  const ww = Number($("windowWidth").value);
  const wc = Number($("windowCenter").value);
  return {
    windowWidth: Number.isFinite(ww) && ww >= 200 ? ww : DEFAULTS.windowWidth,
    windowCenter: Number.isFinite(wc) ? wc : DEFAULTS.windowCenter,
  };
}

function formValues() {
  return {
    toothFdi: $("toothFdi").value,
    diameterMm: $("diameterMm").value,
    lengthMm: $("lengthMm").value,
    taperRatio: $("taperRatio").value,
    buccolingualTiltDeg: $("buccolingualTiltDeg").value,
    mesiodistalTiltDeg: $("mesiodistalTiltDeg").value,
    subcrestalDepthMm: $("subcrestalDepthMm").value,
    boneThreshold: $("boneThreshold").value,
  };
}

function applyFormSettings(settings) {
  $("toothFdi").value = settings.toothFdi;
  $("diameterMm").value = String(settings.diameterMm);
  $("lengthMm").value = String(settings.lengthMm);
  $("taperRatio").value = String(settings.taperRatio);
  $("buccolingualTiltDeg").value = String(settings.buccolingualTiltDeg);
  $("mesiodistalTiltDeg").value = String(settings.mesiodistalTiltDeg);
  $("subcrestalDepthMm").value = String(settings.subcrestalDepthMm);
  $("boneThreshold").value = String(settings.boneThreshold);
  if (settings.crestOverrideMm) {
    crestMm = [...settings.crestOverrideMm];
    if (input) {
      const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
      axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
    }
  }
  if (settings.hazardOverrideMm) {
    hazardMm = [...settings.hazardOverrideMm];
  }
}

// ---------------------------------------------------------------------------------------------
// Preview geometry & Canvas rendering

const canvas = $("canvas");
const canvasWrapper = canvas.parentElement;

function resizeCanvasToWrapper() {
  if (!canvasWrapper) return;
  const rect = canvasWrapper.getBoundingClientRect();
  const w = Math.max(320, Math.floor(rect.width));
  const h = Math.max(260, Math.floor(rect.height));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
}

function updateAxialSliceControl() {
  const slider = $("axialSlice");
  const label = $("axialSliceLabel");
  if (!input) {
    slider.min = "0";
    slider.max = "0";
    slider.value = "0";
    label.textContent = "—";
    return;
  }
  const nz = input.volume.dims[2];
  slider.min = "0";
  slider.max = String(Math.max(0, nz - 1));
  slider.value = String(axialSliceIndex);
  const zMm = voxelToWorld(input.volume.affine, 0, 0, axialSliceIndex)[2];
  label.textContent = `${axialSliceIndex + 1}/${nz} (${zMm.toFixed(1)} mm)`;
}

function updateLocationSummary() {
  if (!input) {
    $("location").textContent = "";
    return;
  }
  const crestText = crestMm
    ? `Crest (${crestMm[0].toFixed(1)}, ${crestMm[1].toFixed(1)}, ${crestMm[2].toFixed(1)}) mm`
    : "Crest: not placed";
  const hazardText = hazardMm
    ? `Hazard (${hazardMm[0].toFixed(1)}, ${hazardMm[1].toFixed(1)}, ${hazardMm[2].toFixed(1)}) mm`
    : "Hazard: none";
  $("location").textContent = `${crestText} · ${hazardText}`;
}

function rebuildPreviewGeometry() {
  if (!input) {
    previewAxialSlice = null;
    previewCrossSection = null;
    previewFrame = null;
    previewPose = null;
    return;
  }
  const vol = input.volume;
  previewAxialSlice = extractOrthoSlice(vol, "axial", axialSliceIndex);
  updateAxialSliceControl();

  if (!crestMm) {
    previewFrame = null;
    previewPose = null;
    previewCrossSection = null;
    updateLocationSummary();
    return;
  }

  let settings;
  try {
    settings = readSettings(formValues());
  } catch {
    settings = { ...DEFAULTS };
  }
  const toothInfo = describeTooth(Number.parseInt(settings.toothFdi, 10));
  previewFrame = estimateLocalRidgeFrame(vol, crestMm, toothInfo, settings.boneThreshold);
  previewPose = computeImplantPose({
    crestMm,
    frame: previewFrame,
    diameterMm: settings.diameterMm,
    lengthMm: settings.lengthMm,
    taperRatio: settings.taperRatio,
    buccolingualTiltDeg: settings.buccolingualTiltDeg,
    mesiodistalTiltDeg: settings.mesiodistalTiltDeg,
    subcrestalDepthMm: settings.subcrestalDepthMm,
  });
  const slices = extractPlanningSlices(vol, crestMm, previewFrame, previewPose, {
    axialIndex: axialSliceIndex,
  });
  previewCrossSection = slices.crossSection;
  updateLocationSummary();
}

function renderViewer() {
  if (activeView === "report") return;
  resizeCanvasToWrapper();
  if (!input) {
    const ctx = canvas.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    renderedPanels = [];
    return;
  }
  const { windowWidth, windowCenter } = getWindowLevel();
  const state = {
    volumeMeta: input.volume,
    axialSlice: previewAxialSlice,
    crossSection: run ? run.plan.slices.crossSection : previewCrossSection,
    crestMm,
    hazardMm,
    frame: run ? run.plan.frame : previewFrame,
    pose: run ? run.plan.pose : previewPose,
    ridge: run ? run.plan.ridge : null,
    clearance: run ? run.plan.clearance : null,
    toothFdi: $("toothFdi").value || DEFAULTS.toothFdi,
    windowWidth,
    windowCenter,
    zoom,
    panX,
    panY,
    viewMode: activeView,
  };
  const rendered = renderWorkspaceCanvas(canvas, state);
  renderedPanels = rendered.panels;
}

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) renderViewer();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Evaluate the implant plan to view the report");
    toolbar.setActive(activeView);
    return;
  }
  if (detail.value === "cross-section" && input && !crestMm) {
    status("Place the alveolar crest entry point on the Axial view first");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

// ---------------------------------------------------------------------------------------------
// Interactive canvas pointer handling (click landmark placement, pan, wheel zoom)

let draggingPan = false;
let dragStartX = 0;
let dragStartY = 0;
let dragOrigPanX = 0;
let dragOrigPanY = 0;

function canvasCoordsFromEvent(event) {
  const rect = canvas.getBoundingClientRect();
  return [
    ((event.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
    ((event.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
  ];
}

function hitTestPanel(cx, cy) {
  for (const panel of renderedPanels) {
    const r = panel.rect;
    if (cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h) {
      return panel;
    }
  }
  return null;
}

function worldPointFromPanelClick(panel, cx, cy) {
  if (!input || !panel) return null;
  const [col, row] = panel.transform.toSlice(cx, cy);
  if (panel.id === "axial") {
    const slice = previewAxialSlice;
    if (!slice || col < 0 || row < 0 || col > slice.width - 1 || row > slice.height - 1) return null;
    return axialSliceToWorld(input.volume, col, row, slice.index);
  }
  if (panel.id === "cross-section") {
    const xs = run ? run.plan.slices.crossSection : previewCrossSection;
    if (!xs || col < 0 || row < 0 || col > xs.width - 1 || row > xs.height - 1) return null;
    return crossSectionSliceToWorld(xs, col, row);
  }
  return null;
}

canvas.addEventListener("pointerdown", (event) => {
  if (loading || running || !input) return;
  const [cx, cy] = canvasCoordsFromEvent(event);
  const mode = $("clickMode").value;
  if (mode === "pan" || event.button === 1 || event.shiftKey) {
    draggingPan = true;
    dragStartX = cx;
    dragStartY = cy;
    dragOrigPanX = panX;
    dragOrigPanY = panY;
    canvas.setPointerCapture?.(event.pointerId);
    return;
  }
  const panel = hitTestPanel(cx, cy);
  const worldPt = worldPointFromPanelClick(panel, cx, cy);
  if (!worldPt) return;

  if (mode === "crest") {
    crestMm = worldPt;
    const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
    clearStaleRun();
    rebuildPreviewGeometry();
    renderViewer();
    updateControls();
    status(
      `Crest entry placed at (${crestMm[0].toFixed(1)}, ${crestMm[1].toFixed(1)}, ${crestMm[2].toFixed(1)}) mm`,
      false,
      "analysis",
    );
  } else if (mode === "hazard") {
    hazardMm = worldPt;
    clearStaleRun();
    updateLocationSummary();
    renderViewer();
    updateControls();
    status(
      `Canal/sinus hazard placed at (${hazardMm[0].toFixed(1)}, ${hazardMm[1].toFixed(1)}, ${hazardMm[2].toFixed(1)}) mm`,
      false,
      "analysis",
    );
  }
});

canvas.addEventListener("pointermove", (event) => {
  if (!input) return;
  const [cx, cy] = canvasCoordsFromEvent(event);
  if (draggingPan) {
    panX = dragOrigPanX + (cx - dragStartX);
    panY = dragOrigPanY + (cy - dragStartY);
    renderViewer();
    return;
  }
  const panel = hitTestPanel(cx, cy);
  const worldPt = worldPointFromPanelClick(panel, cx, cy);
  if (worldPt) {
    const val = sampleVolumeWorld(input.volume, worldPt[0], worldPt[1], worldPt[2], Number.NaN);
    const valStr = Number.isFinite(val) ? ` · GV ${val.toFixed(0)}` : "";
    $("location").textContent = `(${worldPt[0].toFixed(1)}, ${worldPt[1].toFixed(1)}, ${worldPt[2].toFixed(1)}) mm${valStr}`;
  }
});

canvas.addEventListener("pointerup", (event) => {
  if (draggingPan) {
    draggingPan = false;
    canvas.releasePointerCapture?.(event.pointerId);
  }
});

canvas.addEventListener("pointerleave", () => {
  draggingPan = false;
  updateLocationSummary();
});

canvas.addEventListener(
  "wheel",
  (event) => {
    if (loading || running || !input) return;
    event.preventDefault();
    const [cx, cy] = canvasCoordsFromEvent(event);
    const panel = hitTestPanel(cx, cy);
    if (event.ctrlKey || event.metaKey || panel?.id === "cross-section") {
      const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoom = Math.max(0.5, Math.min(6, zoom * factor));
      renderViewer();
    } else {
      const step = event.deltaY < 0 ? 1 : -1;
      axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, axialSliceIndex + step));
      previewAxialSlice = extractOrthoSlice(input.volume, "axial", axialSliceIndex);
      updateAxialSliceControl();
      renderViewer();
    }
  },
  { passive: false },
);

const resizeObserver = new ResizeObserver(() => renderViewer());
if (canvasWrapper) resizeObserver.observe(canvasWrapper);

const themeObserver = new MutationObserver(() => renderViewer());
themeObserver.observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-neurodesk-theme", "data-theme"],
});

// ---------------------------------------------------------------------------------------------
// Controls, results, and operations

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "annotated") setView("plan");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  results.inert = busy;
  for (const id of [
    "imageInput",
    "toothFdi",
    "clickMode",
    "diameterMm",
    "lengthMm",
    "taperRatio",
    "subcrestalDepthMm",
    "buccolingualTiltDeg",
    "mesiodistalTiltDeg",
    "boneThreshold",
    "windowWidth",
    "windowCenter",
  ]) {
    $(id).disabled = busy;
  }
  $("axialSlice").disabled = busy || !hasInput;
  $("clearHazardBtn").disabled = busy || !hasInput || !hazardMm;
  $("resetLandmarksBtn").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
}

function clearRun({ resetView = true } = {}) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView(resetView || activeView === "report" ? "plan" : activeView);
}

function clearStaleRun() {
  if (!run) return;
  clearRun({ resetView: false });
}

function beginOperation(message, signal) {
  if (loading || running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  progress.begin(message);
  status(message, false, "technical");
  return { controller, release: () => signal?.removeEventListener("abort", abort) };
}

function finishOperation(operation) {
  operation.release();
  progress.stopTimer();
  progress.setCancellable(false);
  updateControls();
}

function runWorkerTask(message, transfer, { signal, onProgress } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: "module" });
    const id = ++workerMessageId;
    const stop = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      stop();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (event) => {
      stop();
      reject(new Error(event.message || "The CBCT implant planning worker failed."));
    };
    worker.onmessage = ({ data }) => {
      if (data.id !== id) return;
      if (data.type === "progress") {
        onProgress?.(data.value, data.message);
        return;
      }
      stop();
      if (data.type === "error") reject(new Error(data.message));
      else resolve(data.result);
    };
    worker.postMessage({ id, ...message }, transfer);
  });
}

function initializeLandmarksForVolume(isReferencePhantom, volume) {
  if (isReferencePhantom) {
    $("toothFdi").value = EXAMPLE_REFERENCE.toothFdi;
    crestMm = [...EXAMPLE_REFERENCE.crestMm];
    hazardMm = [...EXAMPLE_REFERENCE.hazardMm];
    const vox = worldToVoxel(volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(volume.dims[2] - 1, Math.round(vox[2])));
  } else {
    crestMm = null;
    hazardMm = null;
    axialSliceIndex = Math.floor(volume.dims[2] * 0.5);
  }
  zoom = 1;
  panX = 0;
  panY = 0;
}

// ---------------------------------------------------------------------------------------------
// CBCT NIfTI-1 loading (size-checked before arrayBuffer, decoded in Web Worker)

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading CBCT volume…", restoreOnError = true } = {},
) {
  let operation;
  try {
    operation = beginOperation(message, signal);
  } catch (error) {
    if (restoreOnError) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw error;
  }
  loading = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  try {
    const files =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (files.length !== 1) {
      throw new Error(`Choose one 3D CBCT NIfTI volume; this selection has ${files.length} files.`);
    }
    const [file] = files;
    // Enforce pre-allocation byte budget BEFORE reading file bytes into memory.
    assertNiftiFileSize(file.size);
    const buffer = await file.arrayBuffer();
    current.throwIfAborted();
    const rawBytes = new Uint8Array(buffer);
    assertNiftiFileSize(rawBytes.byteLength);

    const workerCopy = rawBytes.slice();
    const decoded = await runWorkerTask(
      { action: "decode", buffer: workerCopy.buffer },
      [workerCopy.buffer],
      {
        signal: current,
        onProgress: (value, msg) => {
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const isReferencePhantom = matchesPinnedExample(file.name, decoded.sha256);
    input = {
      file,
      rawBytes,
      sha256: decoded.sha256,
      isReferencePhantom,
      volume: decoded.volume,
    };

    initializeLandmarksForVolume(isReferencePhantom, decoded.volume);
    clearRun();
    rebuildPreviewGeometry();
    $("emptyState").hidden = true;
    renderViewer();
    syncCommittedFiles(false);

    const [nx, ny, nz] = decoded.volume.dims;
    const [sx, sy, sz] = decoded.volume.spacing;
    const refTag = isReferencePhantom ? "Reference #46 landmarks loaded" : "Place crest entry point";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${nx}×${ny}×${nz} · ${sx.toFixed(2)}×${sy.toFixed(2)}×${sz.toFixed(2)} mm · ${refTag}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = isReferencePhantom
      ? `${file.name} loaded with reference #46 crest & canal landmarks · ready to evaluate`
      : `${file.name} loaded · click Axial view to place alveolar crest entry point`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${nx}×${ny}×${nz}, ${sx.toFixed(2)} mm, ${decoded.volume.affineSource}, sha256=${decoded.sha256.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    if (loading === operation.controller) {
      loading = null;
    }
    finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// Plan evaluation in Web Worker

async function evaluatePlan(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a 3D CBCT NIfTI volume before evaluating an implant plan.");
  const settings = readSettings(rawSettings);
  if (settings.crestOverrideMm) {
    crestMm = [...settings.crestOverrideMm];
    const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
  }
  if (settings.hazardOverrideMm) {
    hazardMm = [...settings.hazardOverrideMm];
  }
  if (!crestMm) {
    throw new Error(
      "Alveolar crest entry landmark is required. Click the CBCT viewer to place the crest entry point (or supply crestMmJson).",
    );
  }

  const operation = beginOperation(`Evaluating implant plan on ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });
  try {
    const started = performance.now();
    const crestSnapshot = [...crestMm];
    const hazardSnapshot = hazardMm ? [...hazardMm] : null;
    const axialSnapshot = axialSliceIndex;
    const workerCopy = input.rawBytes.slice();

    const plan = await runWorkerTask(
      {
        action: "evaluate",
        buffer: workerCopy.buffer,
        params: {
          toothFdi: settings.toothFdi,
          diameterMm: settings.diameterMm,
          lengthMm: settings.lengthMm,
          taperRatio: settings.taperRatio,
          buccolingualTiltDeg: settings.buccolingualTiltDeg,
          mesiodistalTiltDeg: settings.mesiodistalTiltDeg,
          subcrestalDepthMm: settings.subcrestalDepthMm,
          boneThreshold: settings.boneThreshold,
          crestMm: crestSnapshot,
          hazardMm: hazardSnapshot,
          axialIndex: axialSnapshot,
        },
      },
      [workerCopy.buffer],
      {
        signal: current,
        onProgress: (value, msg) => {
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const { windowWidth, windowCenter } = getWindowLevel();
    const annotatedPngBytes = renderSnapshotPngBytes(plan, { windowWidth, windowCenter });
    const { record, files, csvText } = buildOutputFiles(plan, {
      inputName: input.file.name,
      inputSha256: input.sha256,
      settings,
      annotatedPngBytes,
    });

    run = { plan, record, files, csvText };
    previewFrame = plan.frame;
    previewPose = plan.pose;
    previewCrossSection = plan.slices.crossSection;
    previewAxialSlice = plan.slices.axial;
    axialSliceIndex = plan.slices.axial.index;
    updateAxialSliceControl();

    renderImplantReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    renderViewer();

    const seconds = (performance.now() - started) / 1000;
    const { summary } = plan;
    const clrStr =
      summary.clearanceMm !== null
        ? `Clearance ${summary.clearanceMm.toFixed(2)} mm (${summary.clearanceStatus})`
        : "Hazard not marked";
    const done = `Plan ready · FDI #${summary.toothFdi} (${summary.diameterMm.toFixed(1)}×${summary.lengthMm.toFixed(1)} mm) · ${clrStr} · Ridge W3 ${summary.width3Mm.toFixed(1)} mm`;

    log.log(
      `${done} · Min walls B ${summary.minBuccalWallMm.toFixed(2)} / L ${summary.minLingualWallMm.toFixed(2)} mm`,
      "info",
      "analysis",
    );
    log.log(
      `Evaluated plan and generated ${summary.stlTriangleCount}-triangle STL in ${seconds.toFixed(2)} s`,
      "info",
      "technical",
    );
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(run.files).map(([role, { file }]) => ({ role, file })),
      provenance: run.record,
    };
  } catch (error) {
    run = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    if (running === operation.controller) {
      running = null;
    }
    finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and WebMCP automation

function importFiles(files) {
  if (!loading && !running) {
    exampleControl.cancel();
  }
  return loadFiles(files, undefined, { restoreOnError: true }).catch(reportError);
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  running?.abort();
};

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
});

function handleGeometryParamChange() {
  clearStaleRun();
  if (input) {
    rebuildPreviewGeometry();
    renderViewer();
  }
}

for (const id of [
  "toothFdi",
  "diameterMm",
  "lengthMm",
  "taperRatio",
  "subcrestalDepthMm",
  "buccolingualTiltDeg",
  "mesiodistalTiltDeg",
  "boneThreshold",
]) {
  $(id).addEventListener("input", handleGeometryParamChange);
  $(id).addEventListener("change", handleGeometryParamChange);
}

for (const id of ["windowWidth", "windowCenter"]) {
  $(id).addEventListener("input", () => renderViewer());
  $(id).addEventListener("change", () => renderViewer());
}

$("axialSlice").addEventListener("input", () => {
  if (!input) return;
  axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Number($("axialSlice").value) || 0));
  previewAxialSlice = extractOrthoSlice(input.volume, "axial", axialSliceIndex);
  updateAxialSliceControl();
  renderViewer();
});

$("clearHazardBtn").addEventListener("click", () => {
  if (!input || !hazardMm) return;
  hazardMm = null;
  clearStaleRun();
  updateLocationSummary();
  renderViewer();
  updateControls();
  status("Canal/sinus hazard landmark cleared", false, "analysis");
});

$("resetLandmarksBtn").addEventListener("click", () => {
  if (!input) return;
  initializeLandmarksForVolume(input.isReferencePhantom, input.volume);
  clearStaleRun();
  rebuildPreviewGeometry();
  renderViewer();
  updateControls();
  status(
    input.isReferencePhantom
      ? "Landmarks reset to synthetic #46 reference positions"
      : "Landmarks cleared; click Axial view to place crest entry",
    false,
    "analysis",
  );
});

$("zoomInBtn").addEventListener("click", () => {
  zoom = Math.min(6, zoom * 1.25);
  renderViewer();
});

$("zoomOutBtn").addEventListener("click", () => {
  zoom = Math.max(0.5, zoom / 1.25);
  renderViewer();
});

$("resetViewBtn").addEventListener("click", () => {
  zoom = 1;
  panX = 0;
  panY = 0;
  renderViewer();
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    await loadFiles(
      async (loadSignal) => {
        const files = await fetchFiles();
        assertCurrent();
        loadSignal.throwIfAborted();
        return files;
      },
      signal,
      {
        message: `Loading ${example.label}…`,
        restoreOnError: true,
      },
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void evaluatePlan(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    plan: async ({ inputs, parameters, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal);
      const merged = readSettings({ ...formValues(), ...parameters });
      applyFormSettings(merged);
      rebuildPreviewGeometry();
      renderViewer();
      return evaluatePlan(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  resizeObserver.disconnect();
  themeObserver.disconnect();
  exampleControl.destroy();
  loading?.abort();
  running?.abort();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results });
