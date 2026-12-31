// Soft Profile: interactive lateral soft-tissue facial profile tracing and
// orthodontic analysis (Ricketts, Steiner, Holdaway, Merrifield) in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./soft-profile.css";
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
import { generateSoftProfilePhantom } from "@neurodesk/dental-core";
import {
  MAX_RASTER_FILE_BYTES,
  decodeRadiographBytes,
  encodeRgbaToPng,
  sha256Hex,
} from "@neurodesk/dental-core/raster";
import {
  createRadiographViewer,
  summarizeLandmarkReview,
} from "@neurodesk/dental-core/viewer2d";
import { isCalibrated } from "@neurodesk/dental-core/calibration";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  CLINICAL_AARIZ_LANDMARKS,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  PHANTOM_BAR_MM,
  PHANTOM_FILENAME,
  PHANTOM_PX_PER_MM,
  PHANTOM_SHA256,
  SKELETAL_IDS,
  SettingsError,
  defaultLandmarksForSize,
  readSettings,
} from "./config.js";
import {
  buildSoftProfileOverlays,
  resolveCalibration,
  viewerLandmarksList,
} from "./core/softProfile.js";
import { renderSoftProfileReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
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
const OVERLAY_CHECKBOX_IDS = [
  "showContour",
  "showELine",
  "showSLine",
  "showHLine",
  "showZLine",
];

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Soft-tissue facial profile analysis (Holdaway, Ricketts, Steiner, Merrifield)",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "overlay", label: "Overlay", active: true },
    { id: "original", label: "Original" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Profile view",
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

// Populate the 16 landmarks dropdown (12 soft-tissue + 4 optional skeletal).
const activeLandmarkSelect = $("activeLandmark");
for (const def of LANDMARK_DEFS) {
  const opt = document.createElement("option");
  opt.value = def.id;
  opt.textContent = `${def.symbol} (${def.id}) — ${def.name}`;
  activeLandmarkSelect.append(opt);
}
activeLandmarkSelect.value = "Pn";

// Cached synthetic phantom landmarks (generated lazily on demand).
let cachedPhantomLandmarks = null;
function getPhantomLandmarks() {
  if (!cachedPhantomLandmarks) {
    cachedPhantomLandmarks = generateSoftProfilePhantom().landmarks;
  }
  return cachedPhantomLandmarks;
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
let activeLandmarkId = "Pn";
let rulerP1 = null;
let rulerP2 = null;
let rulerPlacementStep = null; // null | "R1" | "R2"
let run = null;
let loading = null;
let running = null;
let loadSeq = 0;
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

function overlayOptions() {
  return {
    showContour: $("showContour").checked,
    showELine: $("showELine").checked,
    showSLine: $("showSLine").checked,
    showHLine: $("showHLine").checked,
    showZLine: $("showZLine").checked,
  };
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D profile viewer

const canvas = $("canvas");

function blockCanvasInteractionWhileBusy(event) {
  if (loading || running) {
    event.stopImmediatePropagation();
  }
}
canvas.addEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);

function updateLandmarkLocationBar(id, pt) {
  if (!pt) {
    $("location").textContent = `${id} (omitted — click image to place)`;
    return;
  }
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
    if (SKELETAL_IDS.includes(id) && $("omitSkeletal").checked) {
      $("omitSkeletal").checked = false;
    }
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
    return buildSoftProfileOverlays(landmarks, {
      ...overlayOptions(),
      rulerP1,
      rulerP2,
      knownMm,
    });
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
      : ` · Active ${activeLandmarkId} (omitted)`;
    $("location").textContent = `x ${x.toFixed(1)} · y ${y.toFixed(1)} px${valStr}${activeStr}`;
  },
});

function updateRulerCalibrationDisplay() {
  if (!rulerP1 || !rulerP2) return;
  const knownMm = Number($("knownMm").value);
  if (!Number.isFinite(knownMm) || knownMm <= 0) return;
  try {
    const cal = resolveCalibration({ rulerP1, rulerP2, knownMm });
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
    status("Compute analysis to view the soft-tissue profile report");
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
    if (stage === "tracing") setView("overlay");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function formValues() {
  return {
    pixelsPerMm: $("pixelsPerMm").value,
    knownMm: $("knownMm").value,
    rulerP1: rulerP1 ? [rulerP1.x, rulerP1.y] : null,
    rulerP2: rulerP2 ? [rulerP2.x, rulerP2.y] : null,
    omitSkeletal: $("omitSkeletal").checked,
  };
}

function applySkeletalMode(omitSkeletal) {
  if (!input) return;
  if (omitSkeletal) {
    for (const id of SKELETAL_IDS) {
      delete landmarks[id];
    }
  } else {
    const fallback = input.isPhantom
      ? getPhantomLandmarks()
      : input.isAarizClinical
        ? CLINICAL_AARIZ_LANDMARKS
        : defaultLandmarksForSize(input.width, input.height, { includeSkeletal: true });
    for (const id of SKELETAL_IDS) {
      if (!landmarks[id] && fallback[id]) {
        landmarks[id] = { x: Number(fallback[id].x), y: Number(fallback[id].y) };
      }
    }
  }
}

function applyFormSettings(settings) {
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  if (settings.knownMm > 0) {
    $("knownMm").value = String(settings.knownMm);
  }
  $("omitSkeletal").checked = Boolean(settings.omitSkeletal);
  applySkeletalMode(settings.omitSkeletal);
  rulerP1 = settings.rulerP1 ? { ...settings.rulerP1 } : null;
  rulerP2 = settings.rulerP2 ? { ...settings.rulerP2 } : null;
  if (settings.landmarkOverrides) {
    for (const [id, pt] of Object.entries(settings.landmarkOverrides)) {
      if (pt === null) {
        delete landmarks[id];
        placedLandmarks.delete(id);
      } else {
        landmarks[id] = { x: pt.x, y: pt.y };
        placedLandmarks.add(id);
      }
    }
  }
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  results.inert = busy;
  for (const id of [
    "imageInput",
    "activeLandmark",
    "omitSkeletal",
    "pixelsPerMm",
    "knownMm",
    "invertRadiograph",
    ...OVERLAY_CHECKBOX_IDS,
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

// Strict phantom guard: ONLY auto-apply reference landmarks & 3.0 px/mm calibration
// when BOTH filename AND SHA-256 digest match the pinned synthetic soft-profile phantom.
function isVerifiedPhantom(file, digest) {
  return (
    typeof file?.name === "string" &&
    file.name.toLowerCase() === PHANTOM_FILENAME &&
    Boolean(PHANTOM_SHA256) &&
    digest === PHANTOM_SHA256
  );
}

function initializeLandmarksForInput(isPhantom, isAarizClinical = false) {
  if (!input) return;
  rulerP1 = null;
  rulerP2 = null;
  rulerPlacementStep = null;
  const omitSkeletal = $("omitSkeletal").checked;
  if (isPhantom) {
    landmarks = cloneLandmarks(getPhantomLandmarks());
    if (omitSkeletal) {
      for (const id of SKELETAL_IDS) delete landmarks[id];
    }
    placedLandmarks = new Set(Object.keys(landmarks));
    $("pixelsPerMm").value = String(PHANTOM_PX_PER_MM);
    $("knownMm").value = String(PHANTOM_BAR_MM);
  } else if (isAarizClinical) {
    landmarks = cloneLandmarks(CLINICAL_AARIZ_LANDMARKS);
    if (omitSkeletal) {
      for (const id of SKELETAL_IDS) delete landmarks[id];
    }
    placedLandmarks = new Set(Object.keys(landmarks));
    $("pixelsPerMm").value = String(CLINICAL_AARIZ_PX_PER_MM);
  } else {
    landmarks = defaultLandmarksForSize(input.width, input.height, {
      includeSkeletal: !omitSkeletal,
    });
    placedLandmarks = new Set();
    $("pixelsPerMm").value = "0";
  }
  activeLandmarkId = "Pn";
  activeLandmarkSelect.value = "Pn";
}

// ---------------------------------------------------------------------------------------------
// Image loading with monotonic loadSeq superseding and pre-read MAX_RASTER_FILE_BYTES guard

async function loadFiles(
  filesSource,
  signal,
  {
    message = "Reading profile image…",
    restoreOnError = true,
    rethrowSuperseded = false,
  } = {},
) {
  if (running) {
    if (restoreOnError) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw new Error("Wait for the current analysis to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  // Supersede any in-flight load monotonically.
  const seq = ++loadSeq;
  const previousLoading = loading;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  previousLoading?.abort(new DOMException("Superseded by newer image", "AbortError"));

  progress.begin(message);
  status(message, false, "technical");
  updateControls();
  progress.setCancellable(true);

  const current = controller.signal;
  const checkSuperseded = () => {
    if (seq !== loadSeq) {
      throw new DOMException("Superseded by newer image", "AbortError");
    }
  };

  try {
    const files =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    checkSuperseded();
    current.throwIfAborted();
    if (files.length !== 1) {
      throw new Error(`Choose one lateral profile image; this selection has ${files.length} files.`);
    }
    const [file] = files;
    if (!file || typeof file.arrayBuffer !== "function") {
      throw new Error("Invalid image file input.");
    }
    if (!file.size) throw new Error(`${file.name} is empty.`);
    // Pre-allocation file size guard BEFORE reading file.arrayBuffer().
    if (Number.isFinite(file.size) && file.size > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `Input "${file.name}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const buffer = await file.arrayBuffer();
    checkSuperseded();
    current.throwIfAborted();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `Input "${file.name}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const decoded = await decodeRadiographBytes(bytes, file.name);
    checkSuperseded();
    current.throwIfAborted();

    const digest = await sha256Hex(bytes);
    checkSuperseded();
    current.throwIfAborted();

    const isPhantom = isVerifiedPhantom(file, digest);
    const isAarizClinical = !isPhantom && isVerifiedAarizClinical(file, digest);
    input = {
      file,
      ...decoded,
      sha256: digest,
      isPhantom,
      isAarizClinical,
      format: decoded.meta?.format || "image",
    };

    $("omitSkeletal").checked = false;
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
      ? `${PHANTOM_PX_PER_MM.toFixed(1)} px/mm (synthetic phantom)`
      : isAarizClinical
        ? "10.0 px/mm (Aariz clinical)"
        : isCalibrated(input.calibration)
          ? `${input.calibration.pixelsPerMm.toFixed(2)} px/mm (DICOM)`
          : "uncalibrated (px)";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${input.width} × ${input.height} · ${input.format.toUpperCase()} · ${calBadge}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = isPhantom
      ? `${file.name} loaded with ${LANDMARK_IDS.length} phantom landmarks (${PHANTOM_PX_PER_MM.toFixed(1)} px/mm) · ready to compute`
      : `${file.name} loaded · adjust landmarks and compute analysis`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${input.format}, ${calBadge})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) {
        throw error?.name === "AbortError"
          ? error
          : new DOMException("Superseded by newer image", "AbortError");
      }
      return;
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (seq === loadSeq) {
      if (loading === controller) {
        loading = null;
      }
      progress.stopTimer();
      progress.setCancellable(false);
      updateControls();
    }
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
      reject(new Error(event.message || "The soft-profile worker failed."));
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
    });
  });
}

function captureTracingPngBytes(snapshotLandmarks, snapshotOverlays) {
  const annotatedCanvas = viewer.exportAnnotatedCanvas({
    landmarks: snapshotLandmarks,
    overlays: snapshotOverlays,
  });
  if (!annotatedCanvas) return new Uint8Array();
  const ctx = annotatedCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, annotatedCanvas.width, annotatedCanvas.height);
  return encodeRgbaToPng(imgData.data, annotatedCanvas.width, annotatedCanvas.height);
}

async function computeAnalysis(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a lateral profile image before running analysis.");
  if (loading || running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  const settings = readSettings(rawSettings);
  if (settings.omitSkeletal) {
    applySkeletalMode(true);
  }
  if (settings.landmarkOverrides) {
    for (const [id, pt] of Object.entries(settings.landmarkOverrides)) {
      if (pt === null) {
        delete landmarks[id];
        placedLandmarks.delete(id);
      } else {
        landmarks[id] = { x: pt.x, y: pt.y };
        placedLandmarks.add(id);
      }
    }
    viewer.render();
  }

  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  running = controller;
  progress.begin(`Analyzing ${input.file.name}…`);
  status(`Analyzing ${input.file.name}…`, false, "technical");
  updateControls();
  progress.setCancellable(true);

  const current = controller.signal;
  clearRun({ resetView: false });
  try {
    const started = performance.now();
    // Frozen snapshot at Run time for tracing PNG, report JSON, and CSV consistency.
    const landmarksSnapshot = cloneLandmarks(landmarks);
    const rulerP1Snapshot = settings.rulerP1 ? { ...settings.rulerP1 } : null;
    const rulerP2Snapshot = settings.rulerP2 ? { ...settings.rulerP2 } : null;
    const knownMmSnapshot = settings.knownMm;
    const snapshotLandmarks = viewerLandmarksList(landmarksSnapshot, {
      rulerP1: rulerP1Snapshot,
      rulerP2: rulerP2Snapshot,
      showRuler: false,
    });
    const snapshotOverlays = buildSoftProfileOverlays(landmarksSnapshot, {
      showContour: true,
      showELine: true,
      showSLine: true,
      showHLine: true,
      showZLine: true,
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

    const activeIds = LANDMARK_IDS.filter((id) => Boolean(landmarksSnapshot[id]));
    const landmarkReview = summarizeLandmarkReview(activeIds, placedLandmarks);
    if (landmarkReview.hasUntouched) {
      analysis.warnings.unshift(landmarkReview.warning);
    }

    const tracingPngBytes = captureTracingPngBytes(snapshotLandmarks, snapshotOverlays);
    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      width: input.width,
      height: input.height,
      format: input.format,
      landmarks: landmarksSnapshot,
      landmarkReview,
      settings,
      tracingPngBytes,
    });

    run = { analysis, landmarks: landmarksSnapshot, landmarkReview, record, files, csvText };

    renderSoftProfileReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    viewer.render();

    const seconds = (performance.now() - started) / 1000;
    const { summary } = analysis;
    const hStr = Number.isFinite(summary.hAngle) ? `${summary.hAngle.toFixed(1)}°` : "—";
    const zStr = Number.isFinite(summary.zAngle)
      ? `${summary.zAngle.toFixed(1)}° (${summary.merrifieldTangentLip})`
      : "FH omitted";
    const calLabel = analysis.calibrated
      ? `${analysis.calibration.pixelsPerMm.toFixed(2)} px/mm`
      : "uncalibrated px";
    const done = `${landmarkReview.statusPrefix}Analysis complete · H-angle ${hStr} · Z-angle ${zStr} · facing ${analysis.facing} (${calLabel})`;

    log.log(`${done} · ${analysis.measures.length} measures`, "info", "analysis");
    for (const warningMsg of analysis.warnings ?? []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(
      `Computed ${analysis.measures.length} measures in ${seconds.toFixed(2)} s (${analysis.calibration.note})`,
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
    signal?.removeEventListener("abort", abort);
    if (running === controller) {
      running = null;
    }
    progress.stopTimer();
    progress.setCancellable(false);
    updateControls();
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and WebMCP automation

function importFiles(files) {
  if (!running) {
    exampleControl.cancel();
  }
  return loadFiles(files, undefined, {
    restoreOnError: true,
    rethrowSuperseded: false,
  }).catch(reportError);
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort(new DOMException("Cancelled", "AbortError"));
  running?.abort(new DOMException("Cancelled", "AbortError"));
};

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
});

activeLandmarkSelect.addEventListener("change", () => {
  activeLandmarkId = activeLandmarkSelect.value;
  rulerPlacementStep = null;
  updateLandmarkLocationBar(activeLandmarkId, landmarks[activeLandmarkId]);
  viewer.render();
});

$("omitSkeletal").addEventListener("change", () => {
  applySkeletalMode($("omitSkeletal").checked);
  clearStaleRun();
  viewer.render();
  status(
    $("omitSkeletal").checked
      ? "Skeletal landmarks omitted (profile photo mode)"
      : "Skeletal landmarks restored (FH enabled)",
    false,
    "analysis",
  );
});

for (const id of OVERLAY_CHECKBOX_IDS) {
  $(id).addEventListener("change", () => {
    viewer.render();
  });
}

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
        rethrowSuperseded: true,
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
    analyze: async ({ inputs, parameters = {}, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal, {
        rethrowSuperseded: true,
      });
      const currentForm = formValues();
      const mergedInput = {
        ...currentForm,
        ...(parameters.pixelsPerMm !== undefined ? { pixelsPerMm: parameters.pixelsPerMm } : {}),
        ...(parameters.knownMm !== undefined ? { knownMm: parameters.knownMm } : {}),
        ...(parameters.rulerP1 !== undefined ? { rulerP1: parameters.rulerP1 } : {}),
        ...(parameters.rulerP2 !== undefined ? { rulerP2: parameters.rulerP2 } : {}),
        ...(parameters.omitSkeletal !== undefined ? { omitSkeletal: parameters.omitSkeletal } : {}),
        ...(parameters.landmarksJson !== undefined
          ? { landmarksJson: parameters.landmarksJson }
          : {}),
      };
      const merged = readSettings(mergedInput);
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

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
