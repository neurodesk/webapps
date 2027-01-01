import { takeHandoff } from "@neurodesk/webapp-components/handoff";
// Ceph Tracer: interactive lateral cephalometric landmark tracing and multi-school
// orthodontic analysis in a browser Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./ceph-tracer.css";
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
import {
  decodeRadiographBytes,
  readImageFileChecked,
  sha256Hex,
} from "@neurodesk/dental-core/raster";
import {
  createRadiographViewer,
  summarizeLandmarkReview,
} from "@neurodesk/dental-core/viewer2d";
import { isCalibrated } from "@neurodesk/dental-core/calibration";
import { generateLateralCephPhantom } from "@neurodesk/dental-core/phantoms";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  CLINICAL_AARIZ_LANDMARKS,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  SettingsError,
  defaultLandmarksForSize,
  readSettings,
} from "./config.js";
import {
  buildCephalometricOverlays,
  resolveCalibration,
  viewerLandmarksList,
} from "./core/cephalometry.js";
import { renderCephReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PHANTOM_SHA256 = "79d6db09e4875e0a54865a174203b379ac453abc75268bd94f9acae92b972400";
const CLINICAL_AARIZ_FILE = examples.find((e) => e.id.startsWith("aariz-clinical-"))?.files?.[0] ?? null;
const CLINICAL_AARIZ_PX_PER_MM = 10;
const ADVANCED_FIELDS = new Set(["pixelsPerMm", "knownMm"]);

function isVerifiedAarizClinical(file, digest) {
  return Boolean(
    CLINICAL_AARIZ_FILE
      && file?.name === CLINICAL_AARIZ_FILE.name
      && digest
      && digest === CLINICAL_AARIZ_FILE.sha256,
  );
}

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Lateral cephalometric tracing & orthodontic analysis",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "overlay", label: "Overlay", active: true },
    { id: "original", label: "Original" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Cephalogram view",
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

// Populate the 21 cephalometric landmarks dropdown.
const activeLandmarkSelect = $("activeLandmark");
for (const def of LANDMARK_DEFS) {
  const opt = document.createElement("option");
  opt.value = def.id;
  opt.textContent = `${def.id} — ${def.name}`;
  activeLandmarkSelect.append(opt);
}
activeLandmarkSelect.value = "S";

// Cached synthetic phantom truth (generated lazily on demand).
let cachedPhantomTruth = null;
function getPhantomTruth() {
  if (!cachedPhantomTruth) {
    cachedPhantomTruth = generateLateralCephPhantom().truth;
  }
  return cachedPhantomTruth;
}

function cloneLandmarks(map) {
  const out = {};
  for (const id of LANDMARK_IDS) {
    const pt = map?.[id];
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      out[id] = { x: Number(pt.x), y: Number(pt.y) };
    }
  }
  return out;
}

// Application state
let input = null;
let landmarks = {};
let placedLandmarks = new Set();
let activeLandmarkId = "S";
let rulerP1 = null;
let rulerP2 = null;
let rulerPlacementStep = null; // null | "R1" | "R2"
let run = null;
let loading = null;
let running = null;
let activeView = "overlay";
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

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");

function blockCanvasInteractionWhileBusy(event) {
  if (loading || running) {
    event.stopImmediatePropagation();
  }
}
canvas.addEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);

function updateLandmarkLocationBar(id, pt) {
  if (!pt) return;
  $("location").textContent = `${id} (${pt.x.toFixed(1)}, ${pt.y.toFixed(1)} px)`;
}

function handlePointUpdate(id, pt) {
  if (loading || running) return;
  if (id === "R1") {
    rulerP1 = { x: pt.x, y: pt.y };
    clearStaleRun();
    updateRulerCalibrationDisplay();
    updateLandmarkLocationBar("R1", rulerP1);
    return;
  }
  if (id === "R2") {
    rulerP2 = { x: pt.x, y: pt.y };
    clearStaleRun();
    updateRulerCalibrationDisplay();
    updateLandmarkLocationBar("R2", rulerP2);
    return;
  }
  if (LANDMARK_IDS.includes(id)) {
    landmarks[id] = { x: pt.x, y: pt.y };
    placedLandmarks.add(id);
    activeLandmarkId = id;
    activeLandmarkSelect.value = id;
    clearStaleRun();
    updateLandmarkLocationBar(id, pt);
  }
}

const viewer = createRadiographViewer(canvas, {
  getLandmarks: () => {
    if (!input) return [];
    if (activeView === "original") return [];
    return viewerLandmarksList(landmarks, {
      rulerP1,
      rulerP2,
      showRuler: Boolean(rulerPlacementStep),
    }).map((item) => ({
      ...item,
      template: LANDMARK_IDS.includes(item.id) && !placedLandmarks.has(item.id),
    }));
  },
  getOverlays: () => {
    if (!input) return [];
    if (activeView === "original") return [];
    const knownMm = Number($("knownMm").value) || 0;
    return buildCephalometricOverlays(landmarks, { rulerP1, rulerP2, knownMm });
  },
  getActiveLandmarkId: () => {
    if (loading || running) return null;
    if (rulerPlacementStep) return rulerPlacementStep;
    return activeLandmarkId;
  },
  onSelectLandmark: (id) => {
    if (loading || running) return;
    if (LANDMARK_IDS.includes(id)) {
      activeLandmarkId = id;
      activeLandmarkSelect.value = id;
      updateLandmarkLocationBar(id, landmarks[id]);
    }
  },
  onMoveLandmark: (id, pt) => {
    if (loading || running) return;
    handlePointUpdate(id, pt);
  },
  onPlacePoint: (id, pt) => {
    if (loading || running) return;
    if (rulerPlacementStep === "R1") {
      rulerP1 = { x: pt.x, y: pt.y };
      rulerP2 = null;
      rulerPlacementStep = "R2";
      clearStaleRun();
      status("Ruler R1 placed — click end point (R2) on the calibration bar", false, "technical");
      updateControls();
      return;
    }
    if (rulerPlacementStep === "R2") {
      rulerP2 = { x: pt.x, y: pt.y };
      rulerPlacementStep = null;
      clearStaleRun();
      updateRulerCalibrationDisplay();
      updateControls();
      return;
    }
    handlePointUpdate(id, pt);
  },
  onHover: ({ x, y, intensity }) => {
    if (!input) return;
    const valStr = Number.isFinite(intensity) ? ` · I ${intensity.toFixed(0)}` : "";
    const activePt = landmarks[activeLandmarkId];
    const activeStr = activePt
      ? ` · Active ${activeLandmarkId} (${activePt.x.toFixed(1)}, ${activePt.y.toFixed(1)})`
      : "";
    $("location").textContent = `x ${x.toFixed(1)} · y ${y.toFixed(1)} px${valStr}${activeStr}`;
  },
});

function updateRulerCalibrationDisplay() {
  if (!rulerP1 || !rulerP2) return;
  const knownMm = Number($("knownMm").value);
  if (!Number.isFinite(knownMm) || knownMm <= 0) return;
  try {
    const cal = resolveCalibration({
      rulerP1,
      rulerP2,
      knownMm,
      dicomCalibration: input?.calibration ?? null,
    });
    if (isCalibrated(cal)) {
      $("pixelsPerMm").value = cal.pixelsPerMm.toFixed(3);
      status(
        `Ruler calibrated: ${knownMm} mm → ${cal.pixelsPerMm.toFixed(2)} px/mm`,
        false,
        "technical",
      );
    }
  } catch (error) {
    status(error.message, true, "technical");
  }
}

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) viewer.render();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Compute analysis to view the cephalometric report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

// ---------------------------------------------------------------------------------------------
// Controls and results

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "annotated") setView("overlay");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function formValues() {
  return {
    preset: $("preset").value,
    pixelsPerMm: $("pixelsPerMm").value,
    knownMm: $("knownMm").value,
    rulerP1: rulerP1 ? [rulerP1.x, rulerP1.y] : null,
    rulerP2: rulerP2 ? [rulerP2.x, rulerP2.y] : null,
  };
}

function applyFormSettings(settings) {
  $("preset").value = settings.preset;
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  if (settings.knownMm > 0) {
    $("knownMm").value = String(settings.knownMm);
  }
  rulerP1 = settings.rulerP1 ? { ...settings.rulerP1 } : null;
  rulerP2 = settings.rulerP2 ? { ...settings.rulerP2 } : null;
  if (settings.landmarkOverrides) {
    for (const [id, pt] of Object.entries(settings.landmarkOverrides)) {
      landmarks[id] = { x: pt.x, y: pt.y };
      placedLandmarks.add(id);
    }
  }
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  results.inert = busy;
  for (const id of [
    "imageInput",
    "preset",
    "activeLandmark",
    "pixelsPerMm",
    "knownMm",
    "invertRadiograph",
  ]) {
    $(id).disabled = busy;
  }
  $("resetLandmarksBtn").disabled = busy || !hasInput;
  $("placeRulerBtn").disabled = busy || !hasInput;
  $("clearRulerBtn").disabled = busy || !hasInput || (!rulerP1 && !rulerP2 && !rulerPlacementStep);
  $("resetViewBtn").disabled = busy || !hasInput;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
}

function clearRun({ resetView = true } = {}) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView(resetView || activeView === "report" ? "overlay" : activeView);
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

function isSyntheticPhantomBytes(digest, exampleId = null) {
  if (exampleId === "synthetic-lateral-ceph") return true;
  return Boolean(PHANTOM_SHA256 && digest === PHANTOM_SHA256);
}

function initializeLandmarksForInput(isPhantom, isAarizClinical = false) {
  if (!input) return;
  rulerP1 = null;
  rulerP2 = null;
  rulerPlacementStep = null;
  if (isPhantom) {
    const truth = getPhantomTruth();
    landmarks = cloneLandmarks(truth.landmarks);
    placedLandmarks = new Set(LANDMARK_IDS);
    $("pixelsPerMm").value = String(truth.pixelsPerMm);
    $("knownMm").value = String(truth.ruler.knownMm);
  } else if (isAarizClinical) {
    landmarks = cloneLandmarks(CLINICAL_AARIZ_LANDMARKS);
    placedLandmarks = new Set(LANDMARK_IDS);
    $("pixelsPerMm").value = String(CLINICAL_AARIZ_PX_PER_MM);
  } else {
    landmarks = defaultLandmarksForSize(input.width, input.height);
    placedLandmarks = new Set();
    $("pixelsPerMm").value = "0";
  }
  activeLandmarkId = "S";
  activeLandmarkSelect.value = "S";
}

// ---------------------------------------------------------------------------------------------
// Radiograph loading

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading radiograph…", restoreOnError = true, exampleId = null } = {},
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
      throw new Error(`Choose one lateral cephalogram; this selection has ${files.length} files.`);
    }
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);
    const bytes = await readImageFileChecked(file);
    current.throwIfAborted();
    const decoded = await decodeRadiographBytes(bytes, file.name);
    current.throwIfAborted();
    const digest = PHANTOM_SHA256 ? await sha256Hex(bytes) : "";
    current.throwIfAborted();

    const isPhantom = isSyntheticPhantomBytes(digest, exampleId);
    const isAarizClinical = !isPhantom && isVerifiedAarizClinical(file, digest);
    input = {
      file,
      ...decoded,
      isPhantom,
      isAarizClinical,
      format: decoded.meta?.format || "image",
    };

    initializeLandmarksForInput(isPhantom, isAarizClinical);
    $("invertRadiograph").checked = false;
    clearRun();
    viewer.setImage({
      width: input.width,
      height: input.height,
      gray: input.gray,
      rgba: input.rgba,
      min: input.min,
      max: input.max,
    });
    $("emptyState").hidden = true;
    syncCommittedFiles(false);

    const calBadge = isPhantom
      ? "2.0 px/mm (synthetic truth)"
      : isAarizClinical
        ? "10.0 px/mm (Aariz clinical)"
        : isCalibrated(input.calibration)
          ? `${input.calibration.pixelsPerMm.toFixed(2)} px/mm (DICOM)`
          : input.calibration?.anisotropic
            ? `anisotropic ${input.calibration.rowMmPerPx.toFixed(3)}×${input.calibration.colMmPerPx.toFixed(3)} mm/px (DICOM)`
            : "uncalibrated (px)";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${input.width} × ${input.height} · ${input.format.toUpperCase()} · ${calBadge}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = isPhantom
      ? `${file.name} loaded with ${LANDMARK_IDS.length} phantom landmarks (2.0 px/mm) · ready to compute`
      : `${file.name} loaded · adjust landmarks and compute analysis`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${input.format}, ${calBadge})`,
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
      reject(new Error(event.message || "The cephalometry worker failed."));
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
      calibrationInput: payload.calibrationInput,
      preset: payload.preset,
    });
  });
}

function encodePngInWorker(rgba, width, height, { signal } = {}) {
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
      reject(new Error(event.message || "The PNG encoder worker failed."));
    };
    worker.onmessage = ({ data }) => {
      if (data.id !== id) return;
      stop();
      if (data.type === "error") reject(new Error(data.message));
      else resolve(new Uint8Array(data.pngBuffer));
    };
    const owned = rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength
      ? rgba
      : rgba.slice();
    worker.postMessage(
      {
        id,
        action: "encodePng",
        rgbaBuffer: owned.buffer,
        byteOffset: 0,
        byteLength: owned.byteLength,
        width,
        height,
      },
      [owned.buffer],
    );
  });
}

async function captureAnnotatedPngBytes(snapshotLandmarks, snapshotOverlays, { signal } = {}) {
  const annotatedCanvas = viewer.exportAnnotatedCanvas({
    landmarks: snapshotLandmarks,
    overlays: snapshotOverlays,
  });
  if (!annotatedCanvas) return new Uint8Array();
  const ctx = annotatedCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, annotatedCanvas.width, annotatedCanvas.height);
  return encodePngInWorker(imgData.data, annotatedCanvas.width, annotatedCanvas.height, { signal });
}

async function computeAnalysis(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a lateral cephalogram before running analysis.");
  const settings = readSettings(rawSettings);
  if (settings.landmarkOverrides) {
    for (const [id, pt] of Object.entries(settings.landmarkOverrides)) {
      landmarks[id] = { x: pt.x, y: pt.y };
      placedLandmarks.add(id);
    }
    viewer.render();
  }

  const operation = beginOperation(`Analyzing ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });
  try {
    const started = performance.now();
    const landmarksSnapshot = cloneLandmarks(landmarks);
    const rulerP1Snapshot = settings.rulerP1 ? { ...settings.rulerP1 } : null;
    const rulerP2Snapshot = settings.rulerP2 ? { ...settings.rulerP2 } : null;
    const knownMmSnapshot = settings.knownMm;
    const snapshotLandmarks = viewerLandmarksList(landmarksSnapshot, {
      rulerP1: rulerP1Snapshot,
      rulerP2: rulerP2Snapshot,
      showRuler: false,
    });
    const snapshotOverlays = buildCephalometricOverlays(landmarksSnapshot, {
      rulerP1: rulerP1Snapshot,
      rulerP2: rulerP2Snapshot,
      knownMm: knownMmSnapshot,
    });

    const analysis = await runInWorker(
      {
        landmarks: landmarksSnapshot,
        calibrationInput: {
          pixelsPerMm: settings.pixelsPerMm,
          rulerP1: rulerP1Snapshot,
          rulerP2: rulerP2Snapshot,
          knownMm: knownMmSnapshot,
          dicomCalibration: input.calibration,
        },
        preset: settings.preset,
      },
      {
        signal: current,
        onProgress: (value, message) => {
          progress.setProgress(value * 0.9, message);
          log.log(message, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const landmarkReview = summarizeLandmarkReview(LANDMARK_IDS, placedLandmarks);
    if (landmarkReview.hasUntouched) {
      analysis.warnings.unshift(landmarkReview.warning);
    }

    const annotatedPngBytes = await captureAnnotatedPngBytes(snapshotLandmarks, snapshotOverlays, { signal: current });
    current.throwIfAborted();
    const { record, files, csvText, landmarksPayload } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      width: input.width,
      height: input.height,
      format: input.format,
      landmarks: landmarksSnapshot,
      landmarkReview,
      settings,
      annotatedPngBytes,
    });

    run = { analysis, landmarks: landmarksSnapshot, landmarkReview, record, files, csvText, landmarksPayload };

    renderCephReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    viewer.render();

    const seconds = (performance.now() - started) / 1000;
    const { summary } = analysis;
    const snaStr = Number.isFinite(summary.sna) ? summary.sna.toFixed(1) : "—";
    const snbStr = Number.isFinite(summary.snb) ? summary.snb.toFixed(1) : "—";
    const anbStr = Number.isFinite(summary.anb) ? summary.anb.toFixed(1) : "—";
    const calLabel = analysis.calibration?.anisotropic
      ? `anisotropic ${analysis.calibration.rowMmPerPx.toFixed(3)}×${analysis.calibration.colMmPerPx.toFixed(3)} mm/px`
      : analysis.calibrated
        ? `${analysis.calibration.pixelsPerMm.toFixed(2)} px/mm`
        : "uncalibrated px";
    const done = `${landmarkReview.statusPrefix}Analysis complete · SNA ${snaStr}° · SNB ${snbStr}° · ANB ${anbStr}° (${summary.skeletalClass}, ${calLabel})`;

    log.log(
      `${done} · ${analysis.measures.length} measures (${analysis.preset})`,
      "info",
      "analysis",
    );
    for (const warningMsg of analysis.warnings ?? []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(
      `Computed ${analysis.allMeasures.length} measures in ${seconds.toFixed(2)} s (${analysis.calibration.note})`,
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

$("preset").addEventListener("change", () => {
  clearStaleRun();
});

activeLandmarkSelect.addEventListener("change", () => {
  activeLandmarkId = activeLandmarkSelect.value;
  rulerPlacementStep = null;
  updateLandmarkLocationBar(activeLandmarkId, landmarks[activeLandmarkId]);
  viewer.render();
});

$("resetLandmarksBtn").addEventListener("click", () => {
  if (!input) return;
  initializeLandmarksForInput(input.isPhantom, input.isAarizClinical);
  clearStaleRun();
  viewer.render();
  updateControls();
  status("Landmarks reset to initial positions", false, "analysis");
});

$("placeRulerBtn").addEventListener("click", () => {
  if (!input) return;
  rulerPlacementStep = "R1";
  setView("overlay");
  status("Click start point (R1) on the calibration ruler bar", false, "technical");
  updateControls();
});

$("clearRulerBtn").addEventListener("click", () => {
  rulerP1 = null;
  rulerP2 = null;
  rulerPlacementStep = null;
  clearStaleRun();
  viewer.render();
  updateControls();
  status("2-point ruler cleared", false, "technical");
});

function handlePixelsPerMmChange() {
  clearStaleRun();
  // Manual scale edit supersedes an active 2-point ruler.
  if (rulerP1 || rulerP2) {
    rulerP1 = null;
    rulerP2 = null;
    rulerPlacementStep = null;
    viewer.render();
    updateControls();
  }
}

$("pixelsPerMm").addEventListener("input", handlePixelsPerMmChange);
$("pixelsPerMm").addEventListener("change", handlePixelsPerMmChange);

function handleKnownMmChange() {
  clearStaleRun();
  if (rulerP1 && rulerP2) {
    updateRulerCalibrationDisplay();
    viewer.render();
  }
}

$("knownMm").addEventListener("input", handleKnownMmChange);
$("knownMm").addEventListener("change", handleKnownMmChange);

$("invertRadiograph").addEventListener("change", () => {
  viewer.setWindowLevel({ inverted: $("invertRadiograph").checked });
});

$("resetViewBtn").addEventListener("click", () => {
  viewer.resetView();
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
        exampleId: example.id,
      },
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void computeAnalysis(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: async ({ inputs, parameters, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal);
      const merged = readSettings({ ...formValues(), ...parameters });
      applyFormSettings(merged);
      viewer.render();
      return computeAnalysis(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);
  exampleControl.destroy();
  viewer.destroy();
  loading?.abort();
  running?.abort();
});

updateControls();

async function receiveProjection() {
  const transfer = await takeHandoff();
  if (!transfer || input || loading || running) return;
  if (transfer.source.app !== "cbct-ceph") {
    await loadFiles(transfer.files);
    return;
  }
  const [file, metadata] = transfer.files;
  const scale = JSON.parse(await metadata.text());
  if (!Number.isFinite(scale.midplaneMmPerPx) || scale.midplaneMmPerPx <= 0 || (scale.view === "pa") !== false) {
    throw new Error("Check the projection and midplane scale.");
  }
  if (input || loading || running) return;
  await loadFiles([file]);
  if (input?.file !== file) return;
  if (input.width !== scale.width || input.height !== scale.height) throw new Error("Projection size differs from its calibration.");
  $("pixelsPerMm").value = String(1 / scale.midplaneMmPerPx);
  handlePixelsPerMmChange();
  $("fileInfo").textContent = file.name + " · " + (1 / scale.midplaneMmPerPx).toFixed(3) + " px/mm (midplane)";
  status("CBCT projection loaded. Verify the midplane scale and place landmarks.");
}

receiveProjection().catch(error => status(error.message, true));

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
