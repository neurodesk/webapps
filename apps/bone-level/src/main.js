// Bone Level: interactive mesial & distal alveolar bone-level morphometry
// (Schei projection ratio, calibrated CEJ-to-crest mm, angular defect angle,
// and 2018 World Workshop RBL reference categories) in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./bone-level.css";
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
  calibrationFromPixelsPerMm,
  isCalibrated,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import { describeTooth, formatTooth, listPermanentFdi } from "@neurodesk/dental-core/notation";
import { generatePeriapicalBonePhantom } from "@neurodesk/dental-core/phantoms";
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
  LANDMARK_SPECS,
  SettingsError,
  buildDefaultLandmarks,
  isVerifiedPeriapical101,
  readSettings,
} from "./config.js";
import { extractPhantomPreset, resolveCalibration } from "./core/boneLevel.js";
import {
  buildViewerLandmarks,
  buildViewerOverlays,
  renderBoneLevelReport,
} from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PHANTOM_SHA256 = "863210f1cadbe334137b4cb8eaaf8f8cf421b36ca3ccf04fa9e17ddb3d0f27af";
const ADVANCED_FIELDS = new Set(["physiologicAllowanceMm", "patientAgeYears"]);
const PERMANENT_FDI = listPermanentFdi();
const CORE_LANDMARK_IDS = LANDMARK_SPECS.filter((s) => s.required).map((s) => s.id);
let cachedPhantomTruth = null;

function getPhantomTruth() {
  if (!cachedPhantomTruth) {
    cachedPhantomTruth = generatePeriapicalBonePhantom().truth;
  }
  return cachedPhantomTruth;
}

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Alveolar bone level & Schei % radiographic bone loss",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "radiograph", label: "Radiograph", active: true },
    { id: "original", label: "Original" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Bone level view",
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

// Populate tooth & landmark selectors.
function populateToothSelect(notation, selectedFdi = DEFAULTS.toothFdi) {
  const select = $("toothFdi");
  const current = Number(selectedFdi || select.value || DEFAULTS.toothFdi);
  select.replaceChildren();
  for (const fdi of PERMANENT_FDI) {
    const opt = document.createElement("option");
    opt.value = String(fdi);
    const label = formatTooth(fdi, notation);
    const infoTooth = describeTooth(fdi);
    opt.textContent = notation === "fdi"
      ? `${label} — ${infoTooth.name}`
      : `${label} (FDI ${fdi}) — ${infoTooth.name}`;
    if (fdi === current) opt.selected = true;
    select.append(opt);
  }
}

function populateLandmarkSelect() {
  const select = $("activeLandmark");
  select.replaceChildren();
  for (const spec of LANDMARK_SPECS) {
    const opt = document.createElement("option");
    opt.value = spec.id;
    opt.textContent = spec.label;
    select.append(opt);
  }
  select.value = "M_CREST";
}

populateToothSelect(DEFAULTS.notation, DEFAULTS.toothFdi);
populateLandmarkSelect();

// Application state
let input = null;
let run = null;
let loading = null;
let running = null;
let activeView = "radiograph";
let activeLandmarkId = $("activeLandmark").value;
let landmarks = {};
let placedLandmarks = new Set();
let baseCalibration = uncalibrated();
let manualScaleOverride = false;
let workerMessageId = 0;

function cloneLandmarks(source) {
  const copy = {};
  for (const [id, pt] of Object.entries(source ?? {})) {
    if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      copy[id] = { x: pt.x, y: pt.y };
    }
  }
  return copy;
}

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

function currentCalibration() {
  const rawPxMm = Number($("pixelsPerMm").value);
  return resolveCalibration(
    Number.isFinite(rawPxMm) ? rawPxMm : 0,
    baseCalibration,
    { manualScaleOverride },
  );
}

function updateLandmarkSummary() {
  if (!input) {
    $("landmarkSummary").textContent = "";
    return;
  }
  const coreCount = CORE_LANDMARK_IDS.filter((id) => landmarks[id]).length;
  const defectCount = ["M_DEFECT", "D_DEFECT"].filter((id) => landmarks[id]).length;
  const cal = currentCalibration();
  const calStr = isCalibrated(cal) ? `${cal.pixelsPerMm.toFixed(1)} px/mm` : "uncalibrated (px)";
  const toothStr = formatTooth(Number($("toothFdi").value), $("notation").value);
  $("landmarkSummary").textContent =
    `Tooth ${toothStr} · ${coreCount}/6 core${defectCount ? ` + ${defectCount} defect` : ""} · ${calStr}`;
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");
const blockCanvasInteractionWhileBusy = (event) => {
  if (running || loading) {
    event.stopImmediatePropagation();
    event.preventDefault();
  }
};
canvas.addEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);

const viewer = createRadiographViewer(canvas, {
  getLandmarks: () =>
    activeView === "radiograph"
      ? buildViewerLandmarks(landmarks, running ? null : activeLandmarkId).map((item) => ({
          ...item,
          template: !placedLandmarks.has(item.id),
        }))
      : [],
  getOverlays: () =>
    activeView === "radiograph"
      ? buildViewerOverlays(landmarks, run?.analysis ?? null, currentCalibration())
      : [],
  getActiveLandmarkId: () => (!running && !loading && activeView === "radiograph" ? activeLandmarkId : null),
  onSelectLandmark: (id) => {
    if (running || loading) return;
    activeLandmarkId = id;
    $("activeLandmark").value = id;
  },
  onMoveLandmark: (id, pt) => {
    if (running || loading) return;
    landmarks = { ...landmarks, [id]: { x: pt.x, y: pt.y } };
    placedLandmarks.add(id);
    if (run) clearRun(false);
    updateLandmarkSummary();
  },
  onPlacePoint: (id, pt) => {
    if (running || loading) return;
    landmarks = { ...landmarks, [id]: { x: pt.x, y: pt.y } };
    placedLandmarks.add(id);
    if (run) clearRun(false);
    const idx = CORE_LANDMARK_IDS.indexOf(id);
    if (idx >= 0 && idx < CORE_LANDMARK_IDS.length - 1 && !landmarks[CORE_LANDMARK_IDS[idx + 1]]) {
      activeLandmarkId = CORE_LANDMARK_IDS[idx + 1];
      $("activeLandmark").value = activeLandmarkId;
    }
    updateLandmarkSummary();
  },
  onHover: ({ x, y, intensity }) => {
    const cal = currentCalibration();
    const coord = isCalibrated(cal)
      ? `x ${x.toFixed(1)} px (${(x / cal.pixelsPerMm).toFixed(2)} mm) · y ${y.toFixed(1)} px (${(y / cal.pixelsPerMm).toFixed(2)} mm)`
      : `x ${x.toFixed(1)} px · y ${y.toFixed(1)} px`;
    $("location").textContent = Number.isFinite(intensity)
      ? `${coord} · I ${Math.round(intensity)}`
      : coord;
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

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Run bone level measurement to view the report");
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
    if (stage === "annotated") setView("radiograph");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function formValues() {
  return {
    toothFdi: Number($("toothFdi").value),
    notation: $("notation").value,
    pixelsPerMm: $("pixelsPerMm").value,
    physiologicAllowanceMm: $("physiologicAllowanceMm").value,
    patientAgeYears: $("patientAgeYears").value,
    landmarksJson: "",
  };
}

function applyFormSettings(settings, { preserveScaleDisplay = false } = {}) {
  $("notation").value = settings.notation;
  populateToothSelect(settings.notation, settings.toothFdi);
  $("toothFdi").value = String(settings.toothFdi);
  if (!preserveScaleDisplay) {
    $("pixelsPerMm").value = String(settings.pixelsPerMm);
  }
  $("physiologicAllowanceMm").value = String(settings.physiologicAllowanceMm);
  $("patientAgeYears").value = String(settings.patientAgeYears);
  updateLandmarkSummary();
}

function updateControls() {
  const busy = Boolean(loading || running);
  results.inert = busy;
  for (const id of [
    "imageInput",
    "notation",
    "toothFdi",
    "activeLandmark",
    "pixelsPerMm",
    "physiologicAllowanceMm",
    "patientAgeYears",
    "invertDisplay",
  ]) {
    $(id).disabled = busy;
  }
  $("resetLandmarksBtn").disabled = busy || !input;
  $("clearDefectsBtn").disabled = busy || !input;
  $("resetViewBtn").disabled = busy || !input;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !input;
}

function clearRun(switchView = true) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  if (switchView || activeView === "report") setView("radiograph");
  else viewer.render();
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

function matchExamplePreset(name, sha256) {
  return examples.find(
    (item) => Boolean(item.automation?.parameters)
      && item.files?.some((f) => f.name === name && f.sha256 === sha256),
  ) ?? null;
}

function resetLandmarksForCurrentInput() {
  if (!input) return;
  if (input.isSyntheticPhantom) {
    const preset = extractPhantomPreset(getPhantomTruth());
    landmarks = preset.landmarks;
    placedLandmarks = new Set(Object.keys(landmarks));
    populateToothSelect($("notation").value, preset.toothFdi);
    $("pixelsPerMm").value = String(preset.pixelsPerMm);
    baseCalibration = calibrationFromPixelsPerMm(preset.pixelsPerMm, {
      plane: "object plane",
      note: "Synthetic periapical molar phantom scale (10.0 px/mm)",
    });
    manualScaleOverride = false;
  } else if (input.examplePreset?.automation?.parameters) {
    const preset = readSettings({ ...DEFAULTS, ...input.examplePreset.automation.parameters });
    landmarks = buildDefaultLandmarks(input.width, input.height);
    if (preset.landmarksOverride) landmarks = { ...landmarks, ...preset.landmarksOverride };
    placedLandmarks = preset.landmarksOverride ? new Set(Object.keys(landmarks)) : new Set();
    applyFormSettings(preset);
    manualScaleOverride = false;
  } else if (input.isPeriapical101) {
    landmarks = cloneLandmarks(CLINICAL_PERIAPICAL_101.landmarks);
    placedLandmarks = new Set(Object.keys(landmarks));
    populateToothSelect($("notation").value, CLINICAL_PERIAPICAL_101.toothFdi);
  } else {
    landmarks = buildDefaultLandmarks(input.width, input.height);
    placedLandmarks = new Set();
  }
  if (run) clearRun(false);
  updateLandmarkSummary();
  viewer.render();
}

// ---------------------------------------------------------------------------------------------
// Radiograph loading

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading radiograph…", restoreOnError = false } = {},
) {
  let operation;
  try {
    operation = beginOperation(message, signal);
  } catch (error) {
    if (restoreOnError) queueMicrotask(() => syncCommittedFiles(true));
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
      throw new Error(`Choose one dental radiograph; this selection has ${files.length} files.`);
    }
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);
    const bytes = await readImageFileChecked(file);
    current.throwIfAborted();

    const decoded = await decodeRadiographBytes(bytes, file.name);
    current.throwIfAborted();

    const digest = await sha256Hex(bytes);
    current.throwIfAborted();
    const hadExamplePreset = Boolean(input?.examplePreset);
    const isSyntheticPhantom = Boolean(PHANTOM_SHA256 && digest === PHANTOM_SHA256);
    const examplePreset = !isSyntheticPhantom ? matchExamplePreset(file.name, digest) : null;
    const isPeriapical101 = !isSyntheticPhantom && !examplePreset && isVerifiedPeriapical101(file.name, digest);

    input = {
      file,
      ...decoded,
      isSyntheticPhantom,
      isPeriapical101,
      examplePreset,
    };

    $("invertDisplay").checked = false;
    manualScaleOverride = false;

    if (isSyntheticPhantom) {
      const preset = extractPhantomPreset(getPhantomTruth());
      landmarks = preset.landmarks;
      placedLandmarks = new Set(Object.keys(landmarks));
      baseCalibration = calibrationFromPixelsPerMm(preset.pixelsPerMm, {
        plane: "object plane",
        note: "Synthetic periapical molar phantom scale (10.0 px/mm)",
      });
      populateToothSelect($("notation").value, preset.toothFdi);
      $("pixelsPerMm").value = String(preset.pixelsPerMm);
    } else if (examplePreset?.automation?.parameters) {
      baseCalibration = decoded.calibration;
      landmarks = buildDefaultLandmarks(decoded.width, decoded.height);
      const preset = readSettings({ ...DEFAULTS, ...examplePreset.automation.parameters });
      if (preset.landmarksOverride) landmarks = { ...landmarks, ...preset.landmarksOverride };
      placedLandmarks = preset.landmarksOverride ? new Set(Object.keys(landmarks)) : new Set();
      applyFormSettings(preset);
    } else if (isPeriapical101) {
      landmarks = cloneLandmarks(CLINICAL_PERIAPICAL_101.landmarks);
      placedLandmarks = new Set(Object.keys(landmarks));
      baseCalibration = decoded.calibration;
      populateToothSelect($("notation").value, CLINICAL_PERIAPICAL_101.toothFdi);
      $("pixelsPerMm").value = isCalibrated(decoded.calibration)
        ? String(Number(decoded.calibration.pixelsPerMm.toFixed(4)))
        : "0";
    } else {
      if (hadExamplePreset) {
        applyFormSettings(readSettings(DEFAULTS));
      }
      landmarks = buildDefaultLandmarks(decoded.width, decoded.height);
      placedLandmarks = new Set();
      baseCalibration = decoded.calibration;
      $("pixelsPerMm").value = isCalibrated(decoded.calibration)
        ? String(Number(decoded.calibration.pixelsPerMm.toFixed(4)))
        : "0";
    }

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
    updateLandmarkSummary();
    viewer.render();
    syncCommittedFiles(false);

    const calText = isCalibrated(currentCalibration())
      ? `${currentCalibration().pixelsPerMm.toFixed(2)} px/mm`
      : "uncalibrated";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent =
      `${file.name} · ${decoded.width} × ${decoded.height} · ${decoded.meta.format.toUpperCase()} · ${calText}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);
    status(
      isSyntheticPhantom
        ? `${file.name} loaded · phantom markers placed (FDI 46, 10 px/mm)`
        : `${file.name} loaded · adjust markers and measure`,
    );
    log.log(
      `Loaded ${file.name} (${decoded.width} × ${decoded.height}, ${decoded.meta.format}, ${calText})`,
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
      reject(new Error(event.message || "The bone-level worker failed."));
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
      calibration: payload.calibration,
      manualScaleOverride: Boolean(payload.manualScaleOverride),
      settings: payload.settings,
      imageWidth: payload.imageWidth,
      imageHeight: payload.imageHeight,
    });
  });
}

function renderAnnotatedPngBytes(analysis) {
  const snapshotLandmarks = buildViewerLandmarks(analysis.landmarks, null);
  const snapshotOverlays = buildViewerOverlays(analysis.landmarks, analysis, analysis.calibration);
  const annotatedCanvas = viewer.exportAnnotatedCanvas({
    landmarks: snapshotLandmarks,
    overlays: snapshotOverlays,
  });
  if (!annotatedCanvas) {
    throw new Error("Unable to export annotated radiograph image.");
  }
  const ctx = annotatedCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, annotatedCanvas.width, annotatedCanvas.height);
  return encodeRgbaToPng(imgData.data, annotatedCanvas.width, annotatedCanvas.height);
}

async function measureBoneLevel(
  signal,
  rawSettings = formValues(),
  { manualScaleOverride: overrideScale = manualScaleOverride } = {},
) {
  if (!input) throw new Error("Load a dental radiograph before measuring bone level.");
  const settings = readSettings(rawSettings);
  const snapshotInput = input;
  const operation = beginOperation(`Measuring ${snapshotInput.file.name}…`, signal);
  if (settings.landmarksOverride) {
    landmarks = { ...landmarks, ...settings.landmarksOverride };
    for (const id of Object.keys(settings.landmarksOverride)) placedLandmarks.add(id);
    updateLandmarkSummary();
  }
  const snapshotLandmarks = cloneLandmarks(landmarks);
  const snapshotCalibration = baseCalibration;
  const snapshotManualScaleOverride = Boolean(overrideScale);

  running = operation.controller;
  updateControls();
  viewer.render();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun(false);
  try {
    const started = performance.now();
    const analysis = await runInWorker(
      {
        landmarks: snapshotLandmarks,
        calibration: snapshotCalibration,
        manualScaleOverride: snapshotManualScaleOverride,
        settings,
        imageWidth: snapshotInput.width,
        imageHeight: snapshotInput.height,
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

    const activeIds = CORE_LANDMARK_IDS.filter((id) => Boolean(snapshotLandmarks[id]));
    const landmarkReview = summarizeLandmarkReview(activeIds, placedLandmarks);
    if (landmarkReview.hasUntouched) {
      analysis.warnings.unshift(landmarkReview.warning);
    }

    const annotatedPngBytes = renderAnnotatedPngBytes(analysis);
    const { record, files } = buildOutputFiles(
      analysis,
      {
        name: snapshotInput.file.name,
        size: snapshotInput.file.size,
        format: snapshotInput.meta.format,
        landmarkReview,
      },
      annotatedPngBytes,
    );
    run = { analysis, landmarkReview, record, files };

    renderBoneLevelReport($("report"), analysis, snapshotInput.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    setView("radiograph");

    const seconds = (performance.now() - started) / 1000;
    const m = analysis.sites.mesial;
    const d = analysis.sites.distal;
    const mPart = m?.status === "complete" ? `M ${m.scheiPercent.toFixed(1)}%` : "M —";
    const dPart = d?.status === "complete" ? `D ${d.scheiPercent.toFixed(1)}%` : "D —";
    const done = `${landmarkReview.statusPrefix}Measurement complete · Tooth ${analysis.tooth.active} · ${mPart} · ${dPart}`;
    log.log(
      `${done} (${analysis.summary.rblBand.band}, ${isCalibrated(analysis.calibration) ? `${analysis.calibration.pixelsPerMm.toFixed(2)} px/mm` : "uncalibrated"})`,
      "info",
      "analysis",
    );
    for (const warningMsg of analysis.warnings ?? []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(`Completed bone-level worker analysis in ${seconds.toFixed(2)} s`, "info", "technical");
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
    viewer.render();
  }
}

// ---------------------------------------------------------------------------------------------
// User events, examples, and automation

function importFiles(files) {
  exampleControl.cancel();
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

$("notation").addEventListener("change", () => {
  const currentFdi = Number($("toothFdi").value || DEFAULTS.toothFdi);
  populateToothSelect($("notation").value, currentFdi);
  if (run) clearRun(false);
  updateLandmarkSummary();
});

$("toothFdi").addEventListener("change", () => {
  if (run) clearRun(false);
  updateLandmarkSummary();
});

$("activeLandmark").addEventListener("change", () => {
  activeLandmarkId = $("activeLandmark").value;
  viewer.render();
});

function handleManualScaleEdit() {
  manualScaleOverride = true;
  if (run) clearRun(false);
  updateLandmarkSummary();
  viewer.render();
}

$("pixelsPerMm").addEventListener("input", handleManualScaleEdit);
$("pixelsPerMm").addEventListener("change", handleManualScaleEdit);

function handleMeasurementSettingChange() {
  if (run) clearRun(false);
}

$("physiologicAllowanceMm").addEventListener("input", handleMeasurementSettingChange);
$("physiologicAllowanceMm").addEventListener("change", handleMeasurementSettingChange);
$("patientAgeYears").addEventListener("input", handleMeasurementSettingChange);
$("patientAgeYears").addEventListener("change", handleMeasurementSettingChange);

$("resetLandmarksBtn").addEventListener("click", () => {
  resetLandmarksForCurrentInput();
  status("Markers reset");
});

$("clearDefectsBtn").addEventListener("click", () => {
  const next = { ...landmarks };
  delete next.M_DEFECT;
  delete next.D_DEFECT;
  landmarks = next;
  if (run) clearRun(false);
  updateLandmarkSummary();
  viewer.render();
  status("Optional defect markers cleared");
});

$("invertDisplay").addEventListener("change", () => {
  viewer.setWindowLevel({ inverted: $("invertDisplay").checked });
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
      { message: `Loading ${example.label}…`, restoreOnError: true },
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void measureBoneLevel(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    measure: async ({ inputs, parameters, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal, { restoreOnError: true });
      const definedParams = Object.fromEntries(
        Object.entries(parameters ?? {}).filter(([, value]) => value !== undefined),
      );
      const hasExplicitScale = Object.hasOwn(definedParams, "pixelsPerMm");
      if (hasExplicitScale) {
        manualScaleOverride = true;
      }
      const merged = readSettings({ ...formValues(), ...definedParams });
      applyFormSettings(merged, { preserveScaleDisplay: !hasExplicitScale });
      return measureBoneLevel(signal, merged, { manualScaleOverride });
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
