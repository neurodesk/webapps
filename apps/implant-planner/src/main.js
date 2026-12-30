// Implant Site Planner: virtual dental implant placement, alveolar ridge dimensions,
// 3D canal/sinus clearance, relative CBCT grey-value summary, and STL export in CBCT.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./implant-planner.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { imageFiles, registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { describeTooth } from "@neurodesk/dental-core/notation";
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  extractOrthoSlice,
  sampleVolumeWorld,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  CLINICAL_EXAMPLE_REFERENCE,
  DEFAULTS,
  EXAMPLE_REFERENCE,
  PERMANENT_FDI_OPTIONS,
  SettingsError,
  matchesClinicalExample,
  matchesPinnedExample,
  mergeAutomationParameters,
  readSettings,
  resolveLandmarksForToothChange,
} from "./config.js";
import {
  computeImplantPose,
  estimateLocalRidgeFrame,
  estimateStarterCrestMm,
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
  "hazardRadiusMm",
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
let input = null; // { file, sourceFiles, rawBytes, sha256, isReferencePhantom, volume }
let crestMm = null;
let hazardMm = null;
let crestIsExamplePreset = false;
let hazardIsExamplePreset = false;
let presetToothFdi = EXAMPLE_REFERENCE.toothFdi;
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
let loadSeq = 0;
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
        files: input ? input.sourceFiles : [],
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
    hazardRadiusMm: $("hazardRadiusMm").value,
  };
}

function applyToothLandmarkPolicy(toothFdi) {
  const resolved = resolveLandmarksForToothChange({
    toothFdi,
    crestMm,
    hazardMm,
    crestIsExamplePreset,
    hazardIsExamplePreset,
    presetToothFdi,
  });
  crestMm = resolved.crestMm;
  hazardMm = resolved.hazardMm;
  crestIsExamplePreset = resolved.crestIsExamplePreset;
  hazardIsExamplePreset = resolved.hazardIsExamplePreset;
  return resolved.cleared;
}

function matchExamplePreset(name, sha256) {
  return examples.find(
    (item) => Boolean(item.automation?.parameters)
      && item.files?.some((f) => f.name === name && f.sha256 === sha256),
  ) ?? null;
}

function applyFormSettings(settings, { markAsExamplePreset = false } = {}) {
  $("toothFdi").value = settings.toothFdi;
  $("diameterMm").value = String(settings.diameterMm);
  $("lengthMm").value = String(settings.lengthMm);
  $("taperRatio").value = String(settings.taperRatio);
  $("buccolingualTiltDeg").value = String(settings.buccolingualTiltDeg);
  $("mesiodistalTiltDeg").value = String(settings.mesiodistalTiltDeg);
  $("subcrestalDepthMm").value = String(settings.subcrestalDepthMm);
  $("boneThreshold").value = String(settings.boneThreshold);
  $("hazardRadiusMm").value = String(settings.hazardRadiusMm);
  $("canalCenterlineMode").checked = settings.hazardRadiusMm > 0;
  if (markAsExamplePreset) {
    presetToothFdi = settings.toothFdi;
  } else {
    applyToothLandmarkPolicy(settings.toothFdi);
  }
  if (settings.crestOverrideMm) {
    crestMm = [...settings.crestOverrideMm];
    crestIsExamplePreset = markAsExamplePreset;
    if (input) {
      const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
      axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
    }
  }
  if (settings.hazardOverrideMm) {
    hazardMm = [...settings.hazardOverrideMm];
    hazardIsExamplePreset = markAsExamplePreset;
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
    ? `Wall (${hazardMm[0].toFixed(1)}, ${hazardMm[1].toFixed(1)}, ${hazardMm[2].toFixed(1)}) mm`
    : "Wall point: none";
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
    crestIsExamplePreset = false;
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
    hazardIsExamplePreset = false;
    clearStaleRun();
    updateLocationSummary();
    renderViewer();
    updateControls();
    status(
      `Superior canal wall / sinus floor placed at (${hazardMm[0].toFixed(1)}, ${hazardMm[1].toFixed(1)}, ${hazardMm[2].toFixed(1)}) mm`,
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
    "canalCenterlineMode",
    "hazardRadiusMm",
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
  $("runButton").disabled = busy || !hasInput || !crestMm;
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

function finishOperation(operation, stillCurrent = true) {
  operation.release();
  if (stillCurrent) {
    progress.stopTimer();
    progress.setCancellable(false);
    updateControls();
  }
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

function initializeLandmarksForVolume(isReferencePhantom, isClinicalExample, volume, examplePreset = null, resetDefaults = false) {
  if (isReferencePhantom) {
    if (resetDefaults) applyFormSettings(readSettings(DEFAULTS));
    presetToothFdi = EXAMPLE_REFERENCE.toothFdi;
    $("toothFdi").value = EXAMPLE_REFERENCE.toothFdi;
    $("hazardRadiusMm").value = "0";
    $("canalCenterlineMode").checked = false;
    crestMm = [...EXAMPLE_REFERENCE.crestMm];
    hazardMm = [...EXAMPLE_REFERENCE.hazardMm];
    crestIsExamplePreset = true;
    hazardIsExamplePreset = true;
    const vox = worldToVoxel(volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(volume.dims[2] - 1, Math.round(vox[2])));
  } else if (examplePreset?.automation?.parameters) {
    const preset = readSettings(mergeAutomationParameters(DEFAULTS, examplePreset.automation.parameters));
    crestMm = null;
    hazardMm = null;
    crestIsExamplePreset = false;
    hazardIsExamplePreset = false;
    applyFormSettings(preset, { markAsExamplePreset: true });
    if (!crestMm) {
      axialSliceIndex = Math.floor(volume.dims[2] * 0.5);
    }
  } else if (isClinicalExample) {
    if (resetDefaults) applyFormSettings(readSettings(DEFAULTS));
    presetToothFdi = CLINICAL_EXAMPLE_REFERENCE.toothFdi;
    $("toothFdi").value = CLINICAL_EXAMPLE_REFERENCE.toothFdi;
    $("hazardRadiusMm").value = "0";
    $("canalCenterlineMode").checked = false;
    crestMm = estimateStarterCrestMm(volume, DEFAULTS.boneThreshold);
    hazardMm = null;
    crestIsExamplePreset = true;
    hazardIsExamplePreset = false;
    const vox = worldToVoxel(volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(volume.dims[2] - 1, Math.round(vox[2])));
  } else {
    if (resetDefaults) applyFormSettings(readSettings(DEFAULTS));
    presetToothFdi = EXAMPLE_REFERENCE.toothFdi;
    crestMm = null;
    hazardMm = null;
    crestIsExamplePreset = false;
    hazardIsExamplePreset = false;
    axialSliceIndex = Math.floor(volume.dims[2] * 0.5);
  }
  zoom = 1;
  panX = 0;
  panY = 0;
}

// ---------------------------------------------------------------------------------------------
// CBCT NIfTI-1 / DICOM loading (supersedes in-flight loads via monotonic loadSeq)

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading CBCT volume…", restoreOnError = true } = {},
) {
  signal?.throwIfAborted();
  // Supersede any in-flight load or evaluation so Undo replays and new drops never fail as busy.
  const seq = ++loadSeq;
  const superseded = new DOMException("Superseded by a newer load.", "AbortError");
  loading?.abort(superseded);
  running?.abort(superseded);

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  const operation = {
    controller,
    release: () => signal?.removeEventListener("abort", onExternalAbort),
  };

  loading = controller;
  progress.begin(message);
  status(message, false, "technical");
  updateControls();
  progress.setCancellable(true);
  const current = controller.signal;
  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (seq !== loadSeq) throw superseded;

    const sourceFiles = Array.from(rawFiles || []);
    if (!sourceFiles.length) {
      throw new Error("Choose a 3D CBCT NIfTI volume (.nii/.nii.gz) or a DICOM series.");
    }
    assertTotalInputSize(sourceFiles);

    const images = await readImageFiles(sourceFiles, { signal: current });
    current.throwIfAborted();
    if (seq !== loadSeq) throw superseded;

    if (images.length !== 1) {
      throw new Error(
        `Choose one 3D CBCT NIfTI volume or one DICOM series; this selection produced ${images.length} volumes.`,
      );
    }
    const [file] = images;
    // Enforce pre-allocation byte budget BEFORE reading file bytes into memory.
    assertNiftiFileSize(file.size);
    const buffer = await file.arrayBuffer();
    current.throwIfAborted();
    if (seq !== loadSeq) throw superseded;

    const rawBytes = new Uint8Array(buffer);
    assertNiftiFileSize(rawBytes.byteLength);

    const workerCopy = rawBytes.slice();
    const decoded = await runWorkerTask(
      { action: "decode", buffer: workerCopy.buffer },
      [workerCopy.buffer],
      {
        signal: current,
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (seq !== loadSeq) throw superseded;

    const hadExamplePreset = Boolean(input?.examplePreset);
    const isReferencePhantom = matchesPinnedExample(file.name, decoded.sha256);
    const examplePreset = !isReferencePhantom ? matchExamplePreset(file.name, decoded.sha256) : null;
    const isClinicalExample = !isReferencePhantom && !examplePreset && matchesClinicalExample(file.name, decoded.sha256);
    input = {
      file,
      sourceFiles,
      rawBytes,
      sha256: decoded.sha256,
      isReferencePhantom,
      isClinicalExample,
      examplePreset,
      volume: decoded.volume,
    };

    initializeLandmarksForVolume(isReferencePhantom, isClinicalExample, decoded.volume, examplePreset, hadExamplePreset);
    clearRun();
    rebuildPreviewGeometry();
    $("emptyState").hidden = true;
    renderViewer();
    syncCommittedFiles(false);

    const [nx, ny, nz] = decoded.volume.dims;
    const [sx, sy, sz] = decoded.volume.spacing;
    const refTag = isReferencePhantom
      ? "Reference #46 landmarks loaded"
      : examplePreset && crestMm
        ? `Preset #${presetToothFdi} landmarks loaded`
        : isClinicalExample
          ? `Starter #${CLINICAL_EXAMPLE_REFERENCE.toothFdi} crest guide loaded`
          : "Place crest entry point";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${nx}×${ny}×${nz} · ${sx.toFixed(2)}×${sy.toFixed(2)}×${sz.toFixed(2)} mm · ${refTag}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = isReferencePhantom
      ? `${file.name} loaded with reference #46 crest & superior canal wall · ready to evaluate`
      : examplePreset && crestMm
        ? `${file.name} loaded with preset #${presetToothFdi} landmarks · evaluate or click Axial view to adjust`
        : isClinicalExample
          ? `${file.name} loaded with editable starter #${CLINICAL_EXAMPLE_REFERENCE.toothFdi} crest guide · evaluate or click Axial view to adjust`
          : `${file.name} loaded · click Axial view to place alveolar crest entry point`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${nx}×${ny}×${nz}, ${sx.toFixed(2)} mm, ${decoded.volume.affineSource}, sha256=${decoded.sha256.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      throw error;
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    if (loading === controller) {
      loading = null;
    }
    finishOperation(operation, seq === loadSeq);
  }
}

// ---------------------------------------------------------------------------------------------
// Plan evaluation in Web Worker

async function evaluatePlan(signal, rawSettings = formValues(), { automated = false } = {}) {
  if (!input) throw new Error("Load a 3D CBCT NIfTI volume or DICOM series before evaluating an implant plan.");
  const settings = readSettings(rawSettings);
  applyToothLandmarkPolicy(settings.toothFdi);
  if (settings.crestOverrideMm) {
    crestMm = [...settings.crestOverrideMm];
    crestIsExamplePreset = false;
    const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
  }
  if (settings.hazardOverrideMm) {
    hazardMm = [...settings.hazardOverrideMm];
    hazardIsExamplePreset = false;
  }
  if (!crestMm) {
    throw new Error(
      automated
        ? "Alveolar crest entry landmark is required. Click the CBCT viewer to place the crest entry point (or supply crestMmJson)."
        : "Alveolar crest entry landmark is required. Click the CBCT viewer to place the crest entry point.",
    );
  }

  const evalSeq = loadSeq;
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
          hazardRadiusMm: settings.hazardRadiusMm,
          crestMm: crestSnapshot,
          hazardMm: hazardSnapshot,
          axialIndex: axialSnapshot,
        },
      },
      [workerCopy.buffer],
      {
        signal: current,
        onProgress: (value, msg) => {
          if (evalSeq !== loadSeq) return;
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (evalSeq !== loadSeq) {
      throw new DOMException("Superseded by a newer input.", "AbortError");
    }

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
        ? `Clearance ${summary.clearanceMm.toFixed(2)} mm (${summary.clearanceLabel})`
        : "Wall point not marked";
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
    if (evalSeq === loadSeq) {
      run = null;
      results.render();
      $("outputSection").open = false;
      progress.reset(input ? "Ready" : "Drag and drop files");
    }
    throw error;
  } finally {
    if (running === operation.controller) {
      running = null;
    }
    finishOperation(operation, evalSeq === loadSeq);
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and WebMCP automation

function importFiles(files) {
  exampleControl.cancel();
  const expectedSeq = loadSeq + 1;
  return loadFiles(files, undefined, { restoreOnError: true }).catch((error) => {
    if (expectedSeq !== loadSeq && error?.name === "AbortError") return;
    reportError(error);
  });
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

function handleToothFdiChange() {
  const fdi = $("toothFdi").value;
  const cleared = applyToothLandmarkPolicy(fdi);
  clearStaleRun();
  if (input) {
    rebuildPreviewGeometry();
    renderViewer();
    updateControls();
    if (cleared) {
      const kindLabel = input.isReferencePhantom ? "reference" : "starter";
      status(
        `Switched to FDI #${fdi}; cleared #${presetToothFdi} ${kindLabel} landmarks — click Axial view to place crest entry`,
        false,
        "analysis",
      );
    }
  }
}

$("toothFdi").addEventListener("input", handleToothFdiChange);
$("toothFdi").addEventListener("change", handleToothFdiChange);

$("canalCenterlineMode").addEventListener("change", () => {
  $("hazardRadiusMm").value = $("canalCenterlineMode").checked
    ? String(EXAMPLE_REFERENCE.canalRadiusMm)
    : "0";
  handleGeometryParamChange();
});

const handleHazardRadiusChange = () => {
  const r = Number($("hazardRadiusMm").value);
  $("canalCenterlineMode").checked = Number.isFinite(r) && r > 0;
  handleGeometryParamChange();
};
$("hazardRadiusMm").addEventListener("input", handleHazardRadiusChange);
$("hazardRadiusMm").addEventListener("change", handleHazardRadiusChange);

for (const id of [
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
  hazardIsExamplePreset = false;
  clearStaleRun();
  updateLocationSummary();
  renderViewer();
  updateControls();
  status("Superior canal wall / sinus floor point cleared", false, "analysis");
});

$("resetLandmarksBtn").addEventListener("click", () => {
  if (!input) return;
  if (input.isReferencePhantom || input.isClinicalExample || input.examplePreset) {
    initializeLandmarksForVolume(
      input.isReferencePhantom,
      input.isClinicalExample,
      input.volume,
      input.examplePreset,
    );
  } else {
    crestMm = null;
    hazardMm = null;
    crestIsExamplePreset = false;
    hazardIsExamplePreset = false;
  }
  clearStaleRun();
  rebuildPreviewGeometry();
  renderViewer();
  updateControls();
  status(
    input.isReferencePhantom
      ? "Landmarks reset to synthetic #46 crest & superior canal wall positions"
      : input.examplePreset
        ? `Landmarks reset to preset #${presetToothFdi} crest & canal wall guides`
        : input.isClinicalExample
          ? `Landmarks reset to starter #${CLINICAL_EXAMPLE_REFERENCE.toothFdi} crest guide`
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
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    plan: async ({ inputs, inputDetails, parameters, signal }) => {
      await loadFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal);
      const rawMerged = mergeAutomationParameters(formValues(), parameters);
      const settings = readSettings(rawMerged);
      applyFormSettings(settings);
      rebuildPreviewGeometry();
      renderViewer();
      return evaluatePlan(signal, rawMerged, { automated: true });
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
