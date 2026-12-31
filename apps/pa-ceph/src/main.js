import { takeHandoff } from "@neurodesk/webapp-components/handoff";
// PA Ceph: interactive posteroanterior (PA) frontal cephalometric tracing and
// Grummons (1987) + Ricketts (1978, 1981) asymmetry analysis in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./pa-ceph.css";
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
  MAX_RASTER_FILE_BYTES,
  decodeRadiographBytes,
  encodeRgbaToPng,
  generatePaCephPhantom,
  grayFloatToRgba,
  isCalibrated,
  sha256Hex,
} from "@neurodesk/dental-core";
import {
  createRadiographViewer,
  summarizeLandmarkReview,
} from "@neurodesk/dental-core/viewer2d";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  SettingsError,
  defaultLandmarksForSize,
  isVerifiedSyntheticPaPhantom,
  readSettings,
} from "./config.js";
import {
  buildPaCephOverlays,
  resolveCalibration,
  viewerLandmarksList,
} from "./core/paCeph.js";
import { renderPaCephReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const ADVANCED_FIELDS = new Set(["calibrationMode", "pixelsPerMm", "knownMm"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "PA frontal cephalometry · Grummons & Ricketts asymmetry",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "overlay", label: "Overlay", active: true },
    { id: "original", label: "Original" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "PA cephalogram view",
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

// Populate the 19 PA frontal landmarks dropdown.
const activeLandmarkSelect = $("activeLandmark");
for (const def of LANDMARK_DEFS) {
  const opt = document.createElement("option");
  opt.value = def.id;
  opt.textContent = `${def.id} — ${def.name}`;
  activeLandmarkSelect.append(opt);
}
activeLandmarkSelect.value = "Cg";

// Cached synthetic phantom truth (generated lazily only when verified phantom loads).
let cachedPhantom = null;
function getPhantomReference() {
  if (!cachedPhantom) {
    const built = generatePaCephPhantom();
    cachedPhantom = {
      landmarks: built.landmarks,
      pxPerMm: built.pxPerMm,
      calibrationBarMm: built.calibrationBarMm,
    };
  }
  return cachedPhantom;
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

function makeSupersededError() {
  return new DOMException("Superseded by a newer load", "AbortError");
}

// Application state
let input = null;
let landmarks = {};
let placedLandmarks = new Set();
let activeLandmarkId = "Cg";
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
    return buildPaCephOverlays(landmarks, {
      msrMode: $("msrMode").value,
      viewerLeftIsPatientRight: $("viewerLeftIsPatientRight").checked,
      showTriangles: $("showTriangles").checked,
      width: input.width,
      height: input.height,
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
      status(
        "Ruler R1 placed — click end point (R2) on the calibration bar",
        false,
        "technical",
      );
      updateControls();
      return;
    }
    if (rulerPlacementStep === "R2") {
      rulerP2 = { x: pt.x, y: pt.y };
      rulerPlacementStep = null;
      $("calibrationMode").value = "ruler";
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
      calibrationMode: "ruler",
      rulerP1,
      rulerP2,
      knownMm,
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
    status("Compute PA analysis to view the asymmetry report");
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
    msrMode: $("msrMode").value,
    viewerLeftIsPatientRight: $("viewerLeftIsPatientRight").checked,
    calibrationMode: $("calibrationMode").value,
    pixelsPerMm: $("pixelsPerMm").value,
    knownMm: $("knownMm").value,
    rulerP1: rulerP1 ? [rulerP1.x, rulerP1.y] : null,
    rulerP2: rulerP2 ? [rulerP2.x, rulerP2.y] : null,
    showTriangles: $("showTriangles").checked,
  };
}

function applyFormSettings(settings) {
  $("msrMode").value = settings.msrMode;
  $("viewerLeftIsPatientRight").checked = settings.viewerLeftIsPatientRight;
  $("calibrationMode").value = settings.calibrationMode;
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  if (settings.knownMm > 0) {
    $("knownMm").value = String(settings.knownMm);
  }
  $("showTriangles").checked = settings.showTriangles;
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
    "msrMode",
    "viewerLeftIsPatientRight",
    "activeLandmark",
    "calibrationMode",
    "pixelsPerMm",
    "knownMm",
    "showTriangles",
    "invertRadiograph",
  ]) {
    $(id).disabled = busy;
  }
  $("resetLandmarksBtn").disabled = busy || !hasInput;
  $("placeRulerBtn").disabled = busy || !hasInput;
  $("clearRulerBtn").disabled =
    busy || !hasInput || (!rulerP1 && !rulerP2 && !rulerPlacementStep);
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

function initializeLandmarksForInput(isPhantom) {
  if (!input) return;
  rulerP1 = null;
  rulerP2 = null;
  rulerPlacementStep = null;
  if (input.exposure) {
    const preset = input.exposure.automation.parameters;
    landmarks = cloneLandmarks(JSON.parse(preset.landmarksJson));
    placedLandmarks = new Set(LANDMARK_IDS);
    $("msrMode").value = preset.msrMode ?? "grummons-z-perp";
    $("viewerLeftIsPatientRight").checked = preset.viewerLeftIsPatientRight;
    $("calibrationMode").value = preset.calibrationMode;
    $("pixelsPerMm").value = String(preset.pixelsPerMm);
  } else if (isPhantom) {
    const ref = getPhantomReference();
    landmarks = cloneLandmarks(ref.landmarks);
    placedLandmarks = new Set(LANDMARK_IDS);
    $("msrMode").value = "grummons-z-perp";
    $("viewerLeftIsPatientRight").checked = true;
    $("calibrationMode").value = "manual";
    $("pixelsPerMm").value = String(ref.pxPerMm);
    $("knownMm").value = String(ref.calibrationBarMm);
  } else {
    landmarks = defaultLandmarksForSize(input.width, input.height, {
      viewerLeftIsPatientRight: $("viewerLeftIsPatientRight").checked,
    });
    placedLandmarks = new Set();
    $("msrMode").value = "grummons-z-perp";
    $("calibrationMode").value = "auto";
    $("pixelsPerMm").value = "0";
  }
  activeLandmarkId = "Cg";
  activeLandmarkSelect.value = "Cg";
}

// ---------------------------------------------------------------------------------------------
// Radiograph loading (size guard BEFORE arrayBuffer; monotonic loadSeq superseding)

// The pinned exposure stores transmitted intensity. Apply a logarithmic
// display window to the measured pixels without resampling the detector.
async function readHalleExposure(buffer, signal) {
  const { readTiffStack } = await import("@neurodesk/webapp-components/file-io/tiff");
  const { data, width, height, pages } = await readTiffStack(buffer, { signal });
  if (width !== 1750 || height !== 2000 || pages !== 1) throw new Error("Unexpected detector grid");
  const gray = Float32Array.from(data, value => Math.log(65535 / Math.max(value, 1)));
  const rgba = grayFloatToRgba(gray, width, height, null, null, 0, 2.2);
  return { width, height, gray, rgba, min: 0, max: 2.2, meta: { format: "tiff" } };
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading PA radiograph…", restoreOnError = true, rethrowSuperseded = false } = {},
) {
  if (running) {
    if (restoreOnError) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw new Error("Wait for the current analysis to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  // Supersede any in-flight load via monotonic sequence token.
  const seq = ++loadSeq;
  if (loading) {
    loading.abort(makeSupersededError());
  }

  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const release = () => signal?.removeEventListener("abort", abort);

  loading = controller;
  progress.begin(message);
  status(message, false, "technical");
  updateControls();
  progress.setCancellable(true);
  const current = controller.signal;

  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    const files = Array.from(rawFiles || []);
    if (files.length !== 1) {
      throw new Error(
        `Choose one PA frontal cephalogram; this selection has ${files.length} files.`,
      );
    }
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);
    // Pre-allocation size guard BEFORE reading file bytes into memory.
    if (Number.isFinite(file.size) && file.size > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `Input "${file.name || "image"}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const buffer = await file.arrayBuffer();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `Input "${file.name || "image"}" exceeds maximum supported file size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const digest = await sha256Hex(bytes);
    current.throwIfAborted();
    const exposure = examples.find(({ files, automation }) =>
      Boolean(automation?.parameters?.landmarksJson)
      && files[0].name === file.name
      && files[0].sha256 === digest
    );
    const isHalleExposure = exposure?.id === "halle-skull-pa";
    const decoded = isHalleExposure
      ? await readHalleExposure(buffer, current)
      : await decodeRadiographBytes(bytes, file.name);
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    // Strict phantom guard: requires BOTH exact filename AND exact pinned SHA-256.
    const isPhantom = isVerifiedSyntheticPaPhantom(file.name, digest);
    input = {
      file,
      ...decoded,
      sha256: digest,
      isPhantom,
      exposure,
      format: decoded.meta?.format || "image",
    };

    initializeLandmarksForInput(isPhantom);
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

    const calBadge = isHalleExposure
      ? "isocenter scale · estimated guides · no mandible"
      : exposure
        ? `${Number(exposure.automation.parameters.pixelsPerMm || 0).toFixed(1)} px/mm · estimated guides`
      : isPhantom
      ? "4.0 px/mm (synthetic phantom)"
      : isCalibrated(input.calibration)
        ? `${input.calibration.pixelsPerMm.toFixed(2)} px/mm (DICOM)`
        : "uncalibrated (px)";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${input.width} × ${input.height} · ${input.format.toUpperCase()} · ${calBadge}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = isPhantom
      ? `${file.name} loaded with ${LANDMARK_IDS.length} verified phantom landmarks (4.0 px/mm) · ready to compute`
      : `${file.name} loaded · adjust landmarks and compute PA analysis`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${input.format}, ${calBadge}, sha256 ${digest.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    release();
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
// Worker execution & frozen snapshot export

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
      reject(new Error(event.message || "The PA cephalometry worker failed."));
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
      msrMode: payload.msrMode,
      viewerLeftIsPatientRight: payload.viewerLeftIsPatientRight,
    });
  });
}

function captureAnnotatedPngBytes(snapshotLandmarks, snapshotOverlays) {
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
  if (!input) throw new Error("Load a PA frontal cephalogram before running analysis.");
  if (loading || running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  signal?.throwIfAborted();
  const settings = readSettings(rawSettings);
  if (settings.landmarkOverrides) {
    for (const [id, pt] of Object.entries(settings.landmarkOverrides)) {
      landmarks[id] = { x: pt.x, y: pt.y };
      placedLandmarks.add(id);
    }
    viewer.render();
  }

  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const release = () => signal?.removeEventListener("abort", abort);

  running = controller;
  progress.begin(`Analyzing ${input.file.name}…`);
  status(`Analyzing ${input.file.name}…`, false, "technical");
  updateControls();
  progress.setCancellable(true);
  const current = controller.signal;
  clearRun({ resetView: false });

  try {
    const started = performance.now();
    // Freeze immutable run snapshot prior to worker execution.
    const landmarksSnapshot = cloneLandmarks(landmarks);
    const rulerP1Snapshot = settings.rulerP1 ? { ...settings.rulerP1 } : null;
    const rulerP2Snapshot = settings.rulerP2 ? { ...settings.rulerP2 } : null;
    const knownMmSnapshot = settings.knownMm;
    const frozenInput = {
      name: input.file.name,
      width: input.width,
      height: input.height,
      format: input.format,
      isPhantom: input.isPhantom,
      dicomCalibration: input.calibration,
    };

    const snapshotLandmarks = viewerLandmarksList(landmarksSnapshot, {
      rulerP1: rulerP1Snapshot,
      rulerP2: rulerP2Snapshot,
      showRuler: false,
    });
    const snapshotOverlays = buildPaCephOverlays(landmarksSnapshot, {
      msrMode: settings.msrMode,
      viewerLeftIsPatientRight: settings.viewerLeftIsPatientRight,
      showTriangles: true,
      width: frozenInput.width,
      height: frozenInput.height,
      rulerP1: rulerP1Snapshot,
      rulerP2: rulerP2Snapshot,
      knownMm: knownMmSnapshot,
    });

    const manualNote =
      frozenInput.isPhantom && settings.pixelsPerMm === 4
        ? "Verified synthetic PA phantom scale (4.0 px/mm)"
        : null;

    const analysis = await runInWorker(
      {
        landmarks: landmarksSnapshot,
        calibrationInput: {
          calibrationMode: settings.calibrationMode,
          pixelsPerMm: settings.pixelsPerMm,
          rulerP1: rulerP1Snapshot,
          rulerP2: rulerP2Snapshot,
          knownMm: knownMmSnapshot,
          dicomCalibration: frozenInput.dicomCalibration,
          manualNote,
        },
        msrMode: settings.msrMode,
        viewerLeftIsPatientRight: settings.viewerLeftIsPatientRight,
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

    if (input.exposure?.id === "halle-skull-pa") {
      analysis.warnings.push("Halle detector exposure 1251. Initial guides are estimates. Original scale applies only at scanner isocenter. No mandible is present.");
    } else if (input.exposure) {
      analysis.warnings.push("Initial landmark guides are estimates on the bundled example. Review placement before interpreting asymmetry.");
    }
    const annotatedPngBytes = captureAnnotatedPngBytes(snapshotLandmarks, snapshotOverlays);
    const { record, files, csvText, landmarksPayload } = buildOutputFiles(analysis, {
      inputName: frozenInput.name,
      exposure: input.exposure,
      width: frozenInput.width,
      height: frozenInput.height,
      format: frozenInput.format,
      landmarks: landmarksSnapshot,
      landmarkReview,
      settings,
      annotatedPngBytes,
    });

    run = { analysis, landmarks: landmarksSnapshot, landmarkReview, record, files, csvText, landmarksPayload };

    renderPaCephReport($("report"), run, frozenInput.name);
    results.render(run.files);
    $("outputSection").open = true;
    viewer.render();

    const seconds = (performance.now() - started) / 1000;
    const { summary } = analysis;
    const meStr = Number.isFinite(summary.mentonDeviation)
      ? `${summary.mentonDeviation > 0 ? "+" : ""}${summary.mentonDeviation.toFixed(2)} ${summary.mentonUnit}`
      : "—";
    const occStr = Number.isFinite(summary.occlusalCantDeg)
      ? `${summary.occlusalCantDeg > 0 ? "+" : ""}${summary.occlusalCantDeg.toFixed(2)}°`
      : "—";
    const calLabel = analysis.calibrated
      ? `${analysis.calibration.pixelsPerMm.toFixed(2)} px/mm`
      : "uncalibrated px";
    const done = `${landmarkReview.statusPrefix}PA analysis complete · Me ${meStr} · Occlusal cant ${occStr} (${calLabel})`;

    log.log(
      `${done} · ${analysis.measures.length} measures (${analysis.msrMode})`,
      "info",
      "analysis",
    );
    for (const warningMsg of analysis.warnings ?? []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(
      `Computed ${analysis.measures.length} PA measures in ${seconds.toFixed(2)} s (${analysis.calibration.note})`,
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
    release();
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

$("msrMode").addEventListener("change", () => {
  clearStaleRun();
  viewer.render();
});

$("viewerLeftIsPatientRight").addEventListener("change", () => {
  clearStaleRun();
  viewer.render();
});

$("showTriangles").addEventListener("change", () => {
  viewer.render();
});

activeLandmarkSelect.addEventListener("change", () => {
  activeLandmarkId = activeLandmarkSelect.value;
  rulerPlacementStep = null;
  updateLandmarkLocationBar(activeLandmarkId, landmarks[activeLandmarkId]);
  viewer.render();
});

$("resetLandmarksBtn").addEventListener("click", () => {
  if (!input) return;
  initializeLandmarksForInput(input.isPhantom);
  clearStaleRun();
  viewer.render();
  updateControls();
  status("Landmarks reset to initial positions", false, "analysis");
});

$("calibrationMode").addEventListener("change", () => {
  clearStaleRun();
  if ($("calibrationMode").value === "none") {
    rulerP1 = null;
    rulerP2 = null;
    rulerPlacementStep = null;
  }
  viewer.render();
  updateControls();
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
  if ($("calibrationMode").value === "ruler") {
    $("calibrationMode").value = "auto";
  }
  clearStaleRun();
  viewer.render();
  updateControls();
  status("2-point ruler cleared", false, "technical");
});

function handlePixelsPerMmChange() {
  clearStaleRun();
  const val = Number($("pixelsPerMm").value);
  if (Number.isFinite(val) && val > 0) {
    $("calibrationMode").value = "manual";
  } else if ($("calibrationMode").value === "manual") {
    $("calibrationMode").value = "auto";
  }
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

      // Only overlay parameters explicitly supplied by the WebMCP caller so
      // omitted optional calibration fields never clobber DICOM or phantom calibration.
      const definedParams = {};
      for (const [key, value] of Object.entries(parameters ?? {})) {
        if (value !== undefined && value !== null && value !== "") {
          definedParams[key] = value;
        }
      }

      const base = formValues();
      const rawMerged = { ...base, ...definedParams };
      if (definedParams.calibrationMode === undefined) {
        if (definedParams.rulerP1 !== undefined && definedParams.rulerP2 !== undefined) {
          rawMerged.calibrationMode = "ruler";
        } else if (definedParams.pixelsPerMm !== undefined) {
          rawMerged.calibrationMode = Number(definedParams.pixelsPerMm) > 0 ? "manual" : "none";
        }
      }

      const merged = readSettings(rawMerged);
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
  if (!Number.isFinite(scale.midplaneMmPerPx) || scale.midplaneMmPerPx <= 0 || (scale.view === "pa") !== true) {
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
