// Dental Film Ruler: calibrated linear distance, polyline perimeter, and 3-point angle
// measurement on 2D dental radiographs with explicit spatial calibration provenance.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./film-ruler.css";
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
  createRadiographViewer,
  decodeRadiographBytes,
  encodeRgbaToPng,
  isCalibrated,
  readImageFileChecked,
  sha256Hex,
  summarizeLandmarkReview,
  uncalibrated,
} from "@neurodesk/dental-core";
import { APP, SettingsError, readSettings } from "./config.js";
import {
  MAX_EXTRA_POINTS,
  activeReviewPointIds,
  buildOutputArtifacts,
  buildOverlays,
  defaultLandmarksForImage,
  measureFilmRuler,
  nextExtraPointPosition,
  resolveCalibration,
} from "./core.js";
import { renderMeasurementReport } from "./display.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PHANTOM_SHA256 = "91dee92dd0ed7d515ade4c596bdeceeee1a1fba5a67c53a1de92ecd25ad0d498";
const ADVANCED_FIELDS = new Set(["referencePlane", "manualPixelsPerMm", "magnificationFactor"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Calibrated distances & angles on dental radiographs",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

function makeToolbarButton(id, text, title) {
  const btn = document.createElement("button");
  btn.id = id;
  btn.type = "button";
  btn.className = "nd-btn nd-btn-secondary nd-btn-sm";
  btn.textContent = text;
  btn.title = title;
  btn.disabled = true;
  return btn;
}

const zoomOutBtn = makeToolbarButton("zoomOutBtn", "Zoom −", "Zoom out");
const zoomInBtn = makeToolbarButton("zoomInBtn", "Zoom +", "Zoom in");
const resetViewBtn = makeToolbarButton("resetViewBtn", "Reset view", "Reset zoom and pan");

const toolbar = createViewerToolbar({
  views: [
    { id: "viewer", label: "Radiograph", active: true },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Radiograph view",
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [zoomOutBtn, zoomInBtn, resetViewBtn],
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
let landmarks = null;
let placedPoints = new Set();
let extraPoints = [];
let run = null;
let loading = null;
let computing = false;
let loadSeq = 0;
let activeView = "viewer";
let currentZoom = 1;
let isSyntheticInput = false;

const isBusy = () => Boolean(loading || computing);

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
// Calibration preview & landmarks

function formValues() {
  return {
    calibrationMode: $("calibrationMode").value,
    referenceMm: $("referenceMm").value,
    referencePlane: $("referencePlane").value,
    manualPixelsPerMm: $("manualPixelsPerMm").value,
    magnificationFactor: $("magnificationFactor").value,
  };
}

function applyFormSettings(settings) {
  $("calibrationMode").value = settings.calibrationMode;
  $("referenceMm").value = String(settings.referenceMm);
  $("referencePlane").value = settings.referencePlane;
  $("manualPixelsPerMm").value = String(settings.manualPixelsPerMm);
  $("magnificationFactor").value = String(settings.magnificationFactor);
}

function tryLiveCalibration() {
  if (!input || !landmarks) {
    return { calibration: uncalibrated(), error: null };
  }
  try {
    const settings = readSettings(formValues());
    const calibration = resolveCalibration({
      mode: settings.calibrationMode,
      referenceMm: settings.referenceMm,
      referencePlane: settings.referencePlane,
      manualPixelsPerMm: settings.manualPixelsPerMm,
      magnificationFactor: settings.magnificationFactor,
      ref1: landmarks.REF_1,
      ref2: landmarks.REF_2,
      dicomMeta: input.meta,
    });
    return { calibration, error: null };
  } catch (error) {
    return { calibration: uncalibrated(error.message), error };
  }
}

function updateCalibrationBadge() {
  const badge = $("calibrationBadge");
  if (!input || !landmarks) {
    badge.textContent = "";
    return;
  }
  const { calibration, error } = tryLiveCalibration();
  if (error) {
    badge.textContent = `Calibration invalid: ${error.message}`;
    return;
  }
  if (isCalibrated(calibration)) {
    const mag = Number(calibration.magnificationFactor ?? 1);
    const magSuffix = Math.abs(mag - 1) > 1e-6 ? ` · mag ×${mag.toFixed(2)}` : "";
    badge.textContent = `${calibration.pixelsPerMm.toFixed(2)} px/mm (${calibration.kind}${magSuffix})`;
  } else {
    badge.textContent = "Uncalibrated (px only)";
  }
}

function rebuildActivePointOptions(selected = "") {
  const select = $("activePoint");
  const baseOptions = [
    { value: "", label: "Drag markers / pan view" },
    { value: "REF_1", label: "REF_1 (calibration start)" },
    { value: "REF_2", label: "REF_2 (calibration end)" },
    { value: "P1", label: "P1 (measurement vertex 1)" },
    { value: "P2", label: "P2 (angle vertex 2)" },
    { value: "P3", label: "P3 (measurement vertex 3)" },
  ];
  for (const pt of extraPoints) {
    baseOptions.push({ value: pt.id, label: `${pt.id} (extra polyline point)` });
  }
  select.replaceChildren(
    ...baseOptions.map(({ value, label }) => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      return opt;
    }),
  );
  select.value = baseOptions.some((o) => o.value === selected) ? selected : "";
}

function buildViewerLandmarks(lmMap, extras, mode) {
  if (!lmMap) return [];
  const list = [];
  if (mode === "ruler" || lmMap.REF_1 || lmMap.REF_2) {
    if (lmMap.REF_1) {
      list.push({ id: "REF_1", label: "REF_1", x: lmMap.REF_1.x, y: lmMap.REF_1.y, color: "#f59e0b" });
    }
    if (lmMap.REF_2) {
      list.push({ id: "REF_2", label: "REF_2", x: lmMap.REF_2.x, y: lmMap.REF_2.y, color: "#f59e0b" });
    }
  }
  for (const id of ["P1", "P2", "P3"]) {
    const pt = lmMap[id];
    if (pt) {
      list.push({ id, label: id, x: pt.x, y: pt.y, color: "#22c55e" });
    }
  }
  for (const pt of extras) {
    list.push({ id: pt.id, label: pt.id, x: pt.x, y: pt.y, color: "#a78bfa" });
  }
  return list;
}

function buildViewerOverlays(lmMap, extras, calibration, mode) {
  if (!lmMap) return [];
  return buildOverlays({
    landmarks: lmMap,
    extraPoints: extras,
    calibration,
    showReference: mode === "ruler" || Boolean(lmMap.REF_1 && lmMap.REF_2),
  });
}

function getViewerLandmarks() {
  return buildViewerLandmarks(landmarks, extraPoints, $("calibrationMode").value).map((item) => ({
    ...item,
    template: !placedPoints.has(item.id),
  }));
}

function getViewerOverlays() {
  if (!landmarks) return [];
  const { calibration } = tryLiveCalibration();
  return buildViewerOverlays(landmarks, extraPoints, calibration, $("calibrationMode").value);
}

function invalidateRun() {
  if (run) clearRun();
}

function updateLandmarkPosition(id, pt) {
  if (!landmarks || isBusy()) return;
  const next = { x: pt.x, y: pt.y };
  if (id in landmarks) {
    landmarks[id] = next;
    placedPoints.add(id);
  } else {
    const found = extraPoints.find((item) => item.id === id);
    if (found) {
      found.x = next.x;
      found.y = next.y;
      placedPoints.add(id);
    }
  }
  invalidateRun();
  updateCalibrationBadge();
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");
const viewer = createRadiographViewer(canvas, {
  getLandmarks: getViewerLandmarks,
  getOverlays: getViewerOverlays,
  getActiveLandmarkId: () => (isBusy() ? null : ($("activePoint").value || null)),
  onSelectLandmark: () => {
    if (isBusy()) return;
    updateCalibrationBadge();
  },
  onMoveLandmark: (id, pt) => {
    if (isBusy()) return;
    updateLandmarkPosition(id, pt);
  },
  onPlacePoint: (id, pt) => {
    if (isBusy()) return;
    updateLandmarkPosition(id, pt);
  },
  onHover: ({ x, y, intensity }) => {
    const intensityText = Number.isFinite(intensity) ? ` · I ${Math.round(intensity)}` : "";
    $("location").textContent = `x ${x.toFixed(1)} · y ${y.toFixed(1)}${intensityText}`;
  },
});

canvas.addEventListener("wheel", (event) => {
  if (!input) return;
  const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
  currentZoom = Math.max(0.4, Math.min(12, currentZoom * factor));
});

zoomInBtn.addEventListener("click", () => {
  if (!input) return;
  currentZoom = Math.min(12, currentZoom * 1.25);
  viewer.setZoom(currentZoom);
});

zoomOutBtn.addEventListener("click", () => {
  if (!input) return;
  currentZoom = Math.max(0.4, currentZoom / 1.25);
  viewer.setZoom(currentZoom);
});

resetViewBtn.addEventListener("click", () => {
  if (!input) return;
  currentZoom = 1;
  viewer.resetView();
});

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
    status("Compute measurements to view the report");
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
    if (stage === "annotated") setView("viewer");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function updateControls() {
  const busy = isBusy();
  const hasInput = Boolean(input);
  results.inert = busy;
  canvas.inert = busy;
  for (const id of [
    "imageInput",
    "calibrationMode",
    "referenceMm",
    "referencePlane",
    "activePoint",
    "manualPixelsPerMm",
    "magnificationFactor",
    "invertGray",
  ]) {
    $(id).disabled = busy;
  }
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
  $("addPointButton").disabled = busy || !hasInput || extraPoints.length >= MAX_EXTRA_POINTS;
  $("resetPointsButton").disabled = busy || !hasInput;
  zoomInBtn.disabled = busy || !hasInput;
  zoomOutBtn.disabled = busy || !hasInput;
  resetViewBtn.disabled = busy || !hasInput;
}

function clearRun() {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView("viewer");
}

function beginOperation(message, signal) {
  if (isBusy()) {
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

// ---------------------------------------------------------------------------------------------
// Image loading

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading radiograph…", restoreOnError = false, syntheticHint = false, replaceInFlight = false } = {},
) {
  if (loading && replaceInFlight) {
    const prev = loading;
    loading = null;
    prev.abort();
  }
  let operation;
  try {
    operation = beginOperation(message, signal);
  } catch (error) {
    if (restoreOnError) queueMicrotask(() => syncCommittedFiles(true));
    throw error;
  }
  const token = ++loadSeq;
  loading = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  try {
    const files =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (files.length !== 1) {
      throw new Error(`Choose one dental radiograph; this selection has ${files.length} files.`);
    }
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);

    const bytes = await readImageFileChecked(file);
    current.throwIfAborted();

    const decoded = await decodeRadiographBytes(bytes, file.name);
    current.throwIfAborted();

    const digest = PHANTOM_SHA256 ? await sha256Hex(bytes) : "";
    current.throwIfAborted();
    const synthetic = Boolean(
      syntheticHint ||
        (file.name.toLowerCase() === "synthetic-calibration-film.png" &&
          PHANTOM_SHA256 &&
          digest === PHANTOM_SHA256),
    );
    const hasPixelSpacing =
      Array.isArray(decoded.meta?.pixelSpacing) &&
      decoded.meta.pixelSpacing.length >= 2 &&
      decoded.meta.pixelSpacing[0] > 0 &&
      decoded.meta.pixelSpacing[1] > 0;
    const hasImagerSpacing =
      Array.isArray(decoded.meta?.imagerPixelSpacing) &&
      decoded.meta.imagerPixelSpacing.length >= 2 &&
      decoded.meta.imagerPixelSpacing[0] > 0 &&
      decoded.meta.imagerPixelSpacing[1] > 0;

    const examplePreset = !synthetic
      ? examples.find(
          (item) => Boolean(item.automation?.parameters)
            && item.files?.some((f) => f.name === file.name && f.sha256 === digest),
        ) ?? null
      : null;

    input = { file, ...decoded, examplePreset };
    isSyntheticInput = synthetic;
    extraPoints = [];
    landmarks = defaultLandmarksForImage(decoded.width, decoded.height, { synthetic });
    placedPoints = synthetic || examplePreset?.automation?.parameters
      ? new Set(["REF_1", "REF_2", "P1", "P2", "P3"])
      : new Set();
    currentZoom = 1;

    if (synthetic) {
      $("calibrationMode").value = "ruler";
      $("referenceMm").value = "10";
      $("referencePlane").value = "object";
      $("manualPixelsPerMm").value = "0";
      $("magnificationFactor").value = "1";
    } else if (examplePreset?.automation?.parameters) {
      $("calibrationMode").value = "none";
      $("referenceMm").value = "10";
      $("referencePlane").value = "object";
      $("manualPixelsPerMm").value = "0";
      $("magnificationFactor").value = "1";
      const preset = readSettings({ ...formValues(), ...examplePreset.automation.parameters });
      applyFormSettings(preset);
      if (preset.ref1) landmarks.REF_1 = { ...preset.ref1 };
      if (preset.ref2) landmarks.REF_2 = { ...preset.ref2 };
      if (preset.p1) landmarks.P1 = { ...preset.p1 };
      if (preset.p2) landmarks.P2 = { ...preset.p2 };
      if (preset.p3) landmarks.P3 = { ...preset.p3 };
    } else if (decoded.meta?.format === "dicom" && (hasPixelSpacing || hasImagerSpacing)) {
      $("calibrationMode").value = "dicom";
      $("referenceMm").value = "10";
      $("referencePlane").value = "object";
      $("manualPixelsPerMm").value = "0";
      const dicomMag = decoded.meta.magnificationFactor;
      if (!hasPixelSpacing && hasImagerSpacing && Number.isFinite(dicomMag) && dicomMag >= 1.0 && dicomMag <= 2.0) {
        $("magnificationFactor").value = String(dicomMag);
      } else {
        $("magnificationFactor").value = "1";
      }
    } else {
      $("calibrationMode").value = "none";
      $("referenceMm").value = "10";
      $("referencePlane").value = "object";
      $("manualPixelsPerMm").value = "0";
      $("magnificationFactor").value = "1";
    }

    $("invertGray").checked = false;
    rebuildActivePointOptions("");
    clearRun();

    viewer.setImage({
      width: decoded.width,
      height: decoded.height,
      gray: decoded.gray,
      rgba: decoded.rgba,
      min: decoded.min,
      max: decoded.max,
    });
    $("emptyState").hidden = true;
    updateCalibrationBadge();
    syncCommittedFiles(false);

    const fmtLabel = (decoded.meta?.format || "image").toUpperCase();
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${decoded.width} × ${decoded.height} · ${fmtLabel}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);
    status(`${file.name} loaded · ready to measure`);
    log.log(`Loaded ${file.name} (${decoded.width} × ${decoded.height}, ${fmtLabel})`, "info", "technical");
  } catch (error) {
    if (token === loadSeq) {
      progress.stopTimer(true);
      progress.setProgress(0);
      if (restoreOnError) syncCommittedFiles(true);
    }
    throw error;
  } finally {
    operation.release();
    if (loading === operation.controller) {
      loading = null;
      finishOperation(operation);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Measurement & export

function exportAnnotatedPngBytes(snapshot) {
  const exported = viewer.exportAnnotatedCanvas(snapshot);
  if (!exported) {
    throw new Error("Could not render annotated radiograph.");
  }
  const ctx = exported.getContext("2d");
  const { data, width, height } = ctx.getImageData(0, 0, exported.width, exported.height);
  return encodeRgbaToPng(data, width, height);
}

function computeAndExport(signal, rawSettings = formValues()) {
  signal?.throwIfAborted();
  if (!input || !landmarks) {
    throw new Error("Load a dental radiograph before computing measurements.");
  }
  if (isBusy()) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }

  computing = true;
  updateControls();
  try {
    let settings;
    let snapshotLandmarks;
    let snapshotExtraPoints;
    let calibration;
    let measurement;
    try {
      settings = readSettings(rawSettings);
      snapshotLandmarks = Object.freeze({
        REF_1: settings.ref1
          ? Object.freeze({ ...settings.ref1 })
          : landmarks.REF_1
            ? Object.freeze({ ...landmarks.REF_1 })
            : null,
        REF_2: settings.ref2
          ? Object.freeze({ ...settings.ref2 })
          : landmarks.REF_2
            ? Object.freeze({ ...landmarks.REF_2 })
            : null,
        P1: settings.p1
          ? Object.freeze({ ...settings.p1 })
          : landmarks.P1
            ? Object.freeze({ ...landmarks.P1 })
            : null,
        P2: settings.p2
          ? Object.freeze({ ...settings.p2 })
          : landmarks.P2
            ? Object.freeze({ ...landmarks.P2 })
            : null,
        P3: settings.p3
          ? Object.freeze({ ...settings.p3 })
          : landmarks.P3
            ? Object.freeze({ ...landmarks.P3 })
            : null,
      });
      snapshotExtraPoints = Object.freeze(
        extraPoints.map((pt) => Object.freeze({ id: pt.id, x: pt.x, y: pt.y })),
      );

      calibration = resolveCalibration({
        mode: settings.calibrationMode,
        referenceMm: settings.referenceMm,
        referencePlane: settings.referencePlane,
        manualPixelsPerMm: settings.manualPixelsPerMm,
        magnificationFactor: settings.magnificationFactor,
        ref1: snapshotLandmarks.REF_1,
        ref2: snapshotLandmarks.REF_2,
        dicomMeta: input.meta,
      });

      measurement = measureFilmRuler({
        landmarks: snapshotLandmarks,
        extraPoints: snapshotExtraPoints,
        calibration,
        magnificationFactor: settings.magnificationFactor,
      });
    } catch (error) {
      clearRun();
      updateCalibrationBadge();
      viewer.render();
      progress.reset(input ? "Ready" : "Drag and drop files");
      throw error;
    }

    if (settings.ref1) {
      landmarks.REF_1 = { ...settings.ref1 };
      placedPoints.add("REF_1");
    }
    if (settings.ref2) {
      landmarks.REF_2 = { ...settings.ref2 };
      placedPoints.add("REF_2");
    }
    if (settings.p1) {
      landmarks.P1 = { ...settings.p1 };
      placedPoints.add("P1");
    }
    if (settings.p2) {
      landmarks.P2 = { ...settings.p2 };
      placedPoints.add("P2");
    }
    if (settings.p3) {
      landmarks.P3 = { ...settings.p3 };
      placedPoints.add("P3");
    }

    const activePointIds = activeReviewPointIds({
      calibrationMode: settings.calibrationMode,
      extraPoints: snapshotExtraPoints,
    });
    const landmarkReview = summarizeLandmarkReview(activePointIds, placedPoints, {
      itemLabel: "point",
      itemPlural: "points",
    });
    if (landmarkReview.hasUntouched) {
      measurement.warnings.unshift(landmarkReview.warning);
    }

    const viewerLandmarks = Object.freeze(
      buildViewerLandmarks(snapshotLandmarks, snapshotExtraPoints, settings.calibrationMode),
    );
    const viewerOverlays = Object.freeze(
      buildViewerOverlays(snapshotLandmarks, snapshotExtraPoints, calibration, settings.calibrationMode),
    );
    const exportSnapshot = Object.freeze({
      landmarks: viewerLandmarks,
      overlays: viewerOverlays,
      calibration,
      settings,
    });

    viewer.render();
    const annotatedPngBytes = exportAnnotatedPngBytes(exportSnapshot);
    const { record, files } = buildOutputArtifacts({
      measurement,
      calibration,
      settings,
      landmarks: snapshotLandmarks,
      extraPoints: snapshotExtraPoints,
      landmarkReview,
      inputMeta: {
        name: input.file.name,
        width: input.width,
        height: input.height,
      },
      annotatedPngBytes,
    });

    run = {
      measurement,
      landmarkReview,
      calibration,
      settings,
      landmarks: snapshotLandmarks,
      extraPoints: snapshotExtraPoints,
      snapshot: exportSnapshot,
      record,
      files,
    };

    renderMeasurementReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    updateCalibrationBadge();

    const seg12 = measurement.calibrated
      ? `${measurement.segments.p1p2.mm.toFixed(2)} mm`
      : `${measurement.segments.p1p2.px.toFixed(1)} px`;
    const seg23 = measurement.calibrated
      ? `${measurement.segments.p2p3.mm.toFixed(2)} mm`
      : `${measurement.segments.p2p3.px.toFixed(1)} px`;
    const ang = measurement.angles.p1p2p3.deg !== null
      ? `${measurement.angles.p1p2p3.deg.toFixed(1)}°`
      : "—";
    const done = `${landmarkReview.statusPrefix}Measured · |P1-P2| ${seg12} · |P2-P3| ${seg23} · ∠P1-P2-P3 ${ang}`;
    const effectiveMag = Number(calibration.magnificationFactor ?? 1);

    log.log(
      `${done} · calibration=${calibration.kind}${measurement.calibrated ? ` (${calibration.pixelsPerMm.toFixed(3)} px/mm, mag ×${effectiveMag.toFixed(2)})` : ""}`,
      "info",
      "analysis",
    );
    for (const warn of measurement.warnings) {
      log.log(warn, "warning", "analysis");
    }
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(run.files).map(([role, { file }]) => ({ role, file })),
      provenance: run.record,
    };
  } finally {
    computing = false;
    updateControls();
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and automation

function importFiles(files) {
  exampleControl.cancel();
  return loadFiles(files, undefined, { restoreOnError: true, replaceInFlight: true }).catch(reportError);
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
};

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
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
        syntheticHint: example.id === "synthetic-calibration-film",
      },
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

for (const id of [
  "calibrationMode",
  "referenceMm",
  "referencePlane",
  "manualPixelsPerMm",
  "magnificationFactor",
]) {
  $(id).addEventListener("input", () => {
    invalidateRun();
    updateCalibrationBadge();
    viewer.render();
  });
  $(id).addEventListener("change", () => {
    invalidateRun();
    updateCalibrationBadge();
    viewer.render();
  });
}

$("activePoint").addEventListener("change", () => {
  viewer.render();
});

$("invertGray").addEventListener("change", (event) => {
  if (!input) return;
  viewer.setWindowLevel({ inverted: event.target.checked });
});

$("addPointButton").addEventListener("click", () => {
  if (!input || !landmarks || extraPoints.length >= MAX_EXTRA_POINTS) return;
  const chain = [landmarks.P1, landmarks.P2, landmarks.P3, ...extraPoints];
  const nextId = `P${4 + extraPoints.length}`;
  const pos = nextExtraPointPosition(chain, input.width, input.height);
  extraPoints.push({ id: nextId, x: pos.x, y: pos.y });
  invalidateRun();
  rebuildActivePointOptions(nextId);
  updateControls();
  viewer.render();
  status(`Added ${nextId} at (${pos.x.toFixed(0)}, ${pos.y.toFixed(0)}) px`);
});

$("resetPointsButton").addEventListener("click", () => {
  if (!input) return;
  extraPoints = [];
  landmarks = defaultLandmarksForImage(input.width, input.height, { synthetic: isSyntheticInput });
  placedPoints = isSyntheticInput || input.examplePreset?.automation?.parameters
    ? new Set(["REF_1", "REF_2", "P1", "P2", "P3"])
    : new Set();
  if (input.examplePreset?.automation?.parameters) {
    const preset = readSettings({ ...formValues(), ...input.examplePreset.automation.parameters });
    applyFormSettings(preset);
    if (preset.ref1) landmarks.REF_1 = { ...preset.ref1 };
    if (preset.ref2) landmarks.REF_2 = { ...preset.ref2 };
    if (preset.p1) landmarks.P1 = { ...preset.p1 };
    if (preset.p2) landmarks.P2 = { ...preset.p2 };
    if (preset.p3) landmarks.P3 = { ...preset.p3 };
  }
  invalidateRun();
  rebuildActivePointOptions("");
  updateControls();
  updateCalibrationBadge();
  viewer.render();
  status("Reset calibration and measurement points");
});

$("runButton").addEventListener("click", () => {
  try {
    computeAndExport(undefined, formValues());
  } catch (error) {
    reportError(error);
  }
});

registerAppAutomation({
  app: APP.id,
  operations: {
    measure: async ({ inputs, parameters = {}, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal);
      const explicit = Object.fromEntries(
        Object.entries(parameters).filter(([, value]) => value !== undefined),
      );
      const merged = readSettings({ ...formValues(), ...explicit });
      applyFormSettings(merged);
      return computeAndExport(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  viewer.destroy();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
