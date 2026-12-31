// Canal Curvature: browser-native endodontic root canal curvature (Schneider 1971,
// Weine 1982), Pruett radius (Pruett et al. 1997), and Catmull-Rom working length.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./canal-curvature.css";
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
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { generateCurvedCanalPhantom } from "@neurodesk/dental-core/phantoms";
import {
  decodeRadiographBytes,
  encodeRgbaToPng,
  readImageFileChecked,
  sha256Hex,
} from "@neurodesk/dental-core/raster";
import {
  createRadiographViewer,
  summarizeLandmarkReview,
} from "@neurodesk/dental-core/viewer2d";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  CLINICAL_PERIAPICAL_101,
  DEFAULTS,
  LANDMARK_IDS,
  SettingsError,
  defaultLandmarksForImage,
  isVerifiedPeriapical101,
  readSettings,
  settingsForLoadedImage,
} from "./config.js";
import { analyzeCanalCurvature } from "./core/curvature.js";
import {
  buildViewerLandmarks,
  buildViewerOverlays,
  formatCanalLength,
  renderCurvatureReport,
} from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PHANTOM_SHA256 = "fe18958f10f3fe1c72768cfedc8941bf6f85ea9a3134af282895c0a9bb12a844";
const CANAL_LANDMARK_IDS = ["orifice", "curveStart", "midCurve", "apex"];
const ADVANCED_FIELDS = new Set(["pixelsPerMm", "notation", "toothId"]);
const EXAMPLE_SYNTHETIC_ID = "synthetic-curved-canal";
let cachedPhantomTruth = null;

function getPhantomTruth() {
  if (!cachedPhantomTruth) {
    cachedPhantomTruth = generateCurvedCanalPhantom().truth;
  }
  return cachedPhantomTruth;
}

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Endodontic root canal curvature, radius & working length",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const invertViewBtn = document.createElement("button");
invertViewBtn.id = "invertViewBtn";
invertViewBtn.type = "button";
invertViewBtn.className = "nd-btn nd-btn-secondary nd-btn-sm";
invertViewBtn.setAttribute("aria-pressed", "false");
invertViewBtn.textContent = "Invert";

const resetViewBtn = document.createElement("button");
resetViewBtn.id = "resetViewBtn";
resetViewBtn.type = "button";
resetViewBtn.className = "nd-btn nd-btn-secondary nd-btn-sm";
resetViewBtn.textContent = "Reset view";

const toolbar = createViewerToolbar({
  views: [
    { id: "annotated", label: "Annotated", active: true },
    { id: "radiograph", label: "Radiograph" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Canal curvature view",
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [invertViewBtn, resetViewBtn],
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

// Application state
let input = null;
let landmarks = {};
let initialLandmarks = {};
let placedLandmarks = new Set();
let initialPlacedLandmarks = new Set();
let previewAnalysis = null;
let run = null;
let loading = null;
let running = null;
let activeView = "annotated";
let activeLandmarkId = "midCurve";
let invertedDisplay = false;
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

function cloneLandmarks(src) {
  const out = {};
  for (const id of LANDMARK_IDS) {
    out[id] = src?.[id] ? { x: src[id].x, y: src[id].y } : null;
  }
  return out;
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

function formValues() {
  return {
    knownFileLengthMm: $("knownFileLengthMm").value,
    pixelsPerMm: $("pixelsPerMm").value,
    notation: $("notation").value,
    toothId: $("toothId").value,
  };
}

function applyFormSettings(settings) {
  $("knownFileLengthMm").value = String(settings.knownFileLengthMm);
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  $("notation").value = settings.notation;
  $("toothId").value = settings.toothId || "";
}

function recomputePreview() {
  if (!input) {
    previewAnalysis = null;
    return;
  }
  try {
    const raw = formValues();
    const knownFileLengthMm = Number(raw.knownFileLengthMm);
    const pixelsPerMm = Number(raw.pixelsPerMm);
    previewAnalysis = analyzeCanalCurvature({
      landmarks,
      settings: {
        knownFileLengthMm: Number.isFinite(knownFileLengthMm) && knownFileLengthMm > 0
          ? knownFileLengthMm
          : 21.0,
        pixelsPerMm: Number.isFinite(pixelsPerMm) && pixelsPerMm >= 0 ? pixelsPerMm : 0,
      },
      imageCalibration: input.calibration,
      imageWidth: input.width,
      imageHeight: input.height,
    });
  } catch {
    previewAnalysis = null;
  }
}

function formatLiveLocation(hoverPt = null) {
  if (!input) {
    $("location").textContent = "";
    return;
  }
  const parts = [];
  if (hoverPt) {
    const intensity = Number.isFinite(hoverPt.intensity) ? ` · I ${Math.round(hoverPt.intensity)}` : "";
    parts.push(`x ${hoverPt.x.toFixed(1)} · y ${hoverPt.y.toFixed(1)}${intensity}`);
  }
  if (previewAnalysis) {
    const rText = previewAnalysis.pruett.isInfinite
      ? "R ∞"
      : `R ${formatCanalLength(previewAnalysis.pruett.radiusMm, previewAnalysis.pruett.radiusPx, previewAnalysis.calibration, 1)}`;
    const wlText = `WL ${formatCanalLength(previewAnalysis.lengths.workingLengthMm, previewAnalysis.lengths.workingLengthPx, previewAnalysis.calibration, 1)}`;
    parts.push(`Schneider ${previewAnalysis.schneider.angleDeg.toFixed(1)}° · Weine ${previewAnalysis.weine.angleDeg.toFixed(1)}° · ${rText} · ${wlText}`);
  }
  $("location").textContent = parts.join(" · ");
}

function hasRequiredLandmarks() {
  return Boolean(
    landmarks.orifice &&
    landmarks.curveStart &&
    landmarks.midCurve &&
    landmarks.apex,
  );
}

function hasFileRefLandmarks() {
  return Boolean(landmarks.fileStart || landmarks.fileEnd);
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");

function blockLandmarkInteractionWhenBusy(event) {
  if (!loading && !running) return;
  if (event.type === "keydown") {
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
}
canvas.addEventListener("pointerdown", blockLandmarkInteractionWhenBusy, true);
canvas.addEventListener("pointermove", blockLandmarkInteractionWhenBusy, true);
canvas.addEventListener("keydown", blockLandmarkInteractionWhenBusy, true);

const viewer = createRadiographViewer(canvas, {
  getLandmarks: () => {
    if (!input || activeView === "radiograph") return [];
    return buildViewerLandmarks(landmarks).map((item) => ({
      ...item,
      template: CANAL_LANDMARK_IDS.includes(item.id) && !placedLandmarks.has(item.id),
    }));
  },
  getOverlays: () => {
    if (!input) return [];
    const show = activeView === "annotated";
    const knownFile = Number($("knownFileLengthMm").value);
    return buildViewerOverlays({
      landmarks,
      analysis: previewAnalysis,
      showAnnotations: show,
      knownFileLengthMm: Number.isFinite(knownFile) && knownFile > 0 ? knownFile : 21,
    });
  },
  getActiveLandmarkId: () => (loading || running ? null : activeLandmarkId),
  onSelectLandmark: (id) => {
    if (!input || loading || running) return;
    activeLandmarkId = id;
    $("activeLandmark").value = id;
  },
  onMoveLandmark: (id, pt) => {
    if (!input || loading || running) return;
    landmarks[id] = { x: pt.x, y: pt.y };
    placedLandmarks.add(id);
    onLandmarksEdited();
  },
  onPlacePoint: (id, pt) => {
    if (!input || loading || running) return;
    landmarks[id] = { x: pt.x, y: pt.y };
    placedLandmarks.add(id);
    onLandmarksEdited();
  },
  onHover: (hoverPt) => {
    formatLiveLocation(hoverPt);
  },
});

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) viewer.render();
}

function clearRun({ keepView = false } = {}) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  if (!keepView || activeView === "report") {
    setView("annotated");
  }
}

function onLandmarksEdited() {
  recomputePreview();
  if (run) {
    clearRun({ keepView: true });
    status("Landmarks updated · click Measure curvature to refresh exports", false, "technical");
  } else {
    $("outputSection").open = false;
  }
  updateControls();
  formatLiveLocation();
  viewer.render();
}

function onCalibrationEdited() {
  if (!input) return;
  recomputePreview();
  if (run) {
    clearRun({ keepView: true });
    status("Calibration settings updated · click Measure curvature to refresh exports", false, "technical");
  } else {
    $("outputSection").open = false;
  }
  updateControls();
  formatLiveLocation();
  viewer.render();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Measure canal curvature to view the structured report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

invertViewBtn.addEventListener("click", () => {
  if (!input) return;
  invertedDisplay = !invertedDisplay;
  invertViewBtn.setAttribute("aria-pressed", String(invertedDisplay));
  viewer.setWindowLevel({ inverted: invertedDisplay });
});

resetViewBtn.addEventListener("click", () => {
  if (!input) return;
  invertedDisplay = false;
  invertViewBtn.setAttribute("aria-pressed", "false");
  viewer.setWindowLevel({ center: 0.5, width: 1.0, inverted: false });
  viewer.resetView();
});

// ---------------------------------------------------------------------------------------------
// Controls and results

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "annotated") setView("annotated");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function updateControls() {
  const busy = Boolean(loading || running);
  results.inert = busy;
  canvas.setAttribute("aria-busy", String(busy));
  for (const id of [
    "imageInput",
    "activeLandmark",
    "knownFileLengthMm",
    "pixelsPerMm",
    "notation",
    "toothId",
  ]) {
    $(id).disabled = busy;
  }
  exampleControl?.setDisabled(busy);
  invertViewBtn.disabled = busy || !input;
  resetViewBtn.disabled = busy || !input;
  $("resetLandmarksBtn").disabled = busy || !input;
  $("clearFileRefBtn").disabled = busy || !input || !hasFileRefLandmarks();
  $("runButton").disabled = busy || !input || !hasRequiredLandmarks();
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

function buildAnnotatedPngBytes({ landmarks: snapshotLandmarks, overlays: snapshotOverlays }) {
  const outCanvas = viewer.exportAnnotatedCanvas({
    landmarks: snapshotLandmarks,
    overlays: snapshotOverlays,
  });
  if (!outCanvas) {
    throw new Error("Could not export annotated radiograph canvas.");
  }
  const octx = outCanvas.getContext("2d");
  const imgData = octx.getImageData(0, 0, outCanvas.width, outCanvas.height);
  return encodeRgbaToPng(imgData.data, outCanvas.width, outCanvas.height);
}

// ---------------------------------------------------------------------------------------------
// Radiograph loading

async function loadFiles(
  filesSource,
  signal,
  {
    message = "Reading radiograph…",
    restoreOnError = false,
    presetLandmarks = null,
    presetKnownFileLengthMm = null,
  } = {},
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
      throw new Error(`Choose one periapical radiograph; this selection has ${files.length} files.`);
    }
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);
    const bytes = await readImageFileChecked(file);
    current.throwIfAborted();
    const decoded = await decodeRadiographBytes(bytes, file.name);
    current.throwIfAborted();
    const digest = await sha256Hex(bytes);
    current.throwIfAborted();
    const isPhantomBytes = Boolean(PHANTOM_SHA256 && digest === PHANTOM_SHA256);
    const examplePreset = !isPhantomBytes
      ? examples.find(
          (item) => Boolean(item.automation?.parameters)
            && item.files?.some((f) => f.name === file.name && f.sha256 === digest),
        ) ?? null
      : null;
    const isPeriapical101 = !isPhantomBytes && !examplePreset && isVerifiedPeriapical101(file.name, digest);
    const toPt = (raw) => (Array.isArray(raw) ? { x: Number(raw[0]), y: Number(raw[1]) } : raw);
    if (!presetLandmarks && isPhantomBytes) {
      const truth = getPhantomTruth();
      presetLandmarks = {
        orifice: truth.points.orifice,
        curveStart: truth.points.curveStart,
        midCurve: truth.points.midCurve,
        apex: truth.points.apex,
        fileStart: truth.fileRef.p1,
        fileEnd: truth.fileRef.p2,
      };
      if (presetKnownFileLengthMm == null) {
        presetKnownFileLengthMm = truth.fileRef.knownMm;
      }
    } else if (!presetLandmarks && examplePreset?.automation?.parameters) {
      const params = examplePreset.automation.parameters;
      if (params.orifice && params.curveStart && params.midCurve && params.apex) {
        presetLandmarks = {
          orifice: toPt(params.orifice),
          curveStart: toPt(params.curveStart),
          midCurve: toPt(params.midCurve),
          apex: toPt(params.apex),
          fileStart: params.fileStart ? toPt(params.fileStart) : null,
          fileEnd: params.fileEnd ? toPt(params.fileEnd) : null,
        };
      }
    }

    input = { file, ...decoded, isPeriapical101, examplePreset };
    invertedDisplay = false;
    invertViewBtn.setAttribute("aria-pressed", "false");

    if (presetLandmarks) {
      landmarks = cloneLandmarks(presetLandmarks);
      placedLandmarks = new Set(CANAL_LANDMARK_IDS);
    } else if (isPeriapical101) {
      landmarks = cloneLandmarks(CLINICAL_PERIAPICAL_101.landmarks);
      placedLandmarks = new Set(CANAL_LANDMARK_IDS);
    } else {
      landmarks = cloneLandmarks(defaultLandmarksForImage(input.width, input.height));
      placedLandmarks = new Set();
    }
    initialLandmarks = cloneLandmarks(landmarks);
    initialPlacedLandmarks = new Set(placedLandmarks);

    applyFormSettings(
      settingsForLoadedImage({
        currentNotation: $("notation").value || DEFAULTS.notation,
        exampleParameters: examplePreset?.automation?.parameters ?? null,
        presetKnownFileLengthMm,
      }),
    );

    clearRun();
    viewer.setImage({
      width: input.width,
      height: input.height,
      gray: input.gray,
      rgba: input.rgba,
      min: input.min,
      max: input.max,
    });
    recomputePreview();
    $("emptyState").hidden = true;
    viewer.render();
    formatLiveLocation();
    syncCommittedFiles(false);

    const fmt = (input.meta?.format || "image").toUpperCase();
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${input.width} × ${input.height} · ${fmt}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const hasFileRef = Boolean(landmarks.fileStart && landmarks.fileEnd);
    const calNote = presetLandmarks
      ? hasFileRef
        ? "example landmarks & 21 mm file pre-placed"
        : "example landmarks pre-placed"
      : "default landmarks placed — drag A, B, M, C to canal";
    status(`${file.name} loaded · ${calNote}`);
    log.log(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${fmt}) · ${calNote}`,
      "info",
      "technical",
    );
  } catch (error) {
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    loading = null;
    finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// Worker execution

function runInWorker(payload, { signal, onProgress } = {}) {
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
      reject(new Error(event.message || "The canal curvature worker failed."));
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
    worker.postMessage({
      id,
      landmarks: payload.landmarks,
      settings: payload.settings,
      imageCalibration: payload.imageCalibration,
      imageWidth: payload.imageWidth,
      imageHeight: payload.imageHeight,
    });
  });
}

async function measureCurvature(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a periapical radiograph before measuring curvature.");
  const settings = readSettings(rawSettings);
  const operation = beginOperation(`Measuring ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  for (const [id, pt] of Object.entries(settings.landmarkOverrides)) {
    landmarks[id] = { x: pt.x, y: pt.y };
    placedLandmarks.add(id);
  }
  const snapshotInputLandmarks = cloneLandmarks(landmarks);
  clearRun({ keepView: true });
  try {
    const started = performance.now();
    const analysis = await runInWorker(
      {
        landmarks: snapshotInputLandmarks,
        settings: {
          knownFileLengthMm: settings.knownFileLengthMm,
          pixelsPerMm: settings.pixelsPerMm,
          notation: settings.notation,
          toothId: settings.toothId,
          toothFdi: settings.toothFdi,
        },
        imageCalibration: input.calibration,
        imageWidth: input.width,
        imageHeight: input.height,
      },
      {
        signal: current,
        onProgress: (value, message) => {
          progress.setProgress(value * 0.85, message);
          log.log(message, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    previewAnalysis = analysis;
    viewer.render();

    const snapshotLandmarks = Object.freeze(buildViewerLandmarks(analysis.landmarks));
    const snapshotOverlays = Object.freeze(
      buildViewerOverlays({
        landmarks: analysis.landmarks,
        analysis,
        showAnnotations: true,
        knownFileLengthMm: settings.knownFileLengthMm,
      }),
    );

    progress.setProgress(0.92, "Rendering annotated radiograph PNG…");
    const annotatedPngBytes = buildAnnotatedPngBytes({
      landmarks: snapshotLandmarks,
      overlays: snapshotOverlays,
    });
    current.throwIfAborted();

    const landmarkReview = summarizeLandmarkReview(CANAL_LANDMARK_IDS, placedLandmarks);
    if (landmarkReview.hasUntouched) {
      analysis.warnings.unshift(landmarkReview.warning);
    }

    const { record, files } = buildOutputFiles(analysis, annotatedPngBytes, {
      inputName: input.file.name,
      settings,
      landmarkReview,
    });
    run = Object.freeze({
      analysis,
      landmarkReview,
      settings,
      landmarks: snapshotLandmarks,
      overlays: snapshotOverlays,
      record,
      files,
    });

    renderCurvatureReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    setView("annotated");
    formatLiveLocation();

    const seconds = (performance.now() - started) / 1000;
    const rSummary = analysis.pruett.isInfinite
      ? "R ∞"
      : `R ${formatCanalLength(analysis.pruett.radiusMm, analysis.pruett.radiusPx, analysis.calibration, 1)}`;
    const wlSummary = `WL ${formatCanalLength(analysis.lengths.workingLengthMm, analysis.lengths.workingLengthPx, analysis.calibration, 1)}`;
    const done = `${landmarkReview.statusPrefix}Measurement complete · Schneider ${analysis.schneider.angleDeg.toFixed(1)}° · ${rSummary} · ${wlSummary}`;

    log.log(
      `Schneider ${analysis.schneider.angleDeg.toFixed(2)}° (${analysis.schneider.category.label}) · Weine ${analysis.weine.angleDeg.toFixed(2)}° · ${rSummary} · ${wlSummary}`,
      "info",
      "analysis",
    );
    for (const warning of analysis.warnings) {
      log.log(warning, "warning", "analysis");
    }
    log.log(
      `Measured ${input.file.name} (${analysis.calibration.kind}) in ${seconds.toFixed(2)} s`,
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
    running = null;
    finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and automation

function importFiles(files) {
  if (!loading && !running) exampleControl.cancel();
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

$("activeLandmark").addEventListener("change", (event) => {
  activeLandmarkId = event.target.value;
  viewer.render();
});

$("resetLandmarksBtn").addEventListener("click", () => {
  if (!input || loading || running) return;
  landmarks = cloneLandmarks(initialLandmarks);
  placedLandmarks = new Set(initialPlacedLandmarks);
  onLandmarksEdited();
  status("Landmarks reset to initial positions", false, "technical");
});

$("clearFileRefBtn").addEventListener("click", () => {
  if (!input || loading || running) return;
  landmarks.fileStart = null;
  landmarks.fileEnd = null;
  onLandmarksEdited();
  status("Reference file landmarks cleared", false, "technical");
});

for (const id of ["knownFileLengthMm", "pixelsPerMm", "toothId"]) {
  $(id).addEventListener("input", onCalibrationEdited);
  $(id).addEventListener("change", onCalibrationEdited);
}
$("notation").addEventListener("change", onCalibrationEdited);

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const isPhantom = example.id === EXAMPLE_SYNTHETIC_ID;
    const truth = isPhantom ? getPhantomTruth() : null;
    const presetLandmarks = truth
      ? {
          orifice: truth.points.orifice,
          curveStart: truth.points.curveStart,
          midCurve: truth.points.midCurve,
          apex: truth.points.apex,
          fileStart: truth.fileRef.p1,
          fileEnd: truth.fileRef.p2,
        }
      : null;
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
        presetLandmarks,
        presetKnownFileLengthMm: truth ? truth.fileRef.knownMm : null,
      },
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void measureCurvature(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    measure: async ({ inputs, parameters, signal }) => {
      const incoming = inputs.image;
      await loadFiles(Promise.resolve(incoming), signal, {
        restoreOnError: true,
      });
      const merged = readSettings({ ...formValues(), ...parameters });
      applyFormSettings(merged);
      return measureCurvature(signal, { ...formValues(), ...parameters });
    },
  },
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockLandmarkInteractionWhenBusy, true);
  canvas.removeEventListener("pointermove", blockLandmarkInteractionWhenBusy, true);
  canvas.removeEventListener("keydown", blockLandmarkInteractionWhenBusy, true);
  exampleControl.destroy();
  viewer.destroy();
  loading?.abort();
  running?.abort();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
