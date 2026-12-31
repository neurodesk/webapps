// Mandible Indices: bilateral panoramic mandibular cortical & ramus asymmetry radiomorphometry
// in a browser Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./mandible-indices.css";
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
} from "@neurodesk/dental-core/calibration";
import { generatePanoramicPhantom } from "@neurodesk/dental-core/phantoms";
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
  CLINICAL_STS2D_OPG,
  LANDMARKS,
  LANDMARK_IDS,
  LATERALITY,
  SettingsError,
  defaultLandmarksForSize,
  isVerifiedClinicalSts2dOpg,
  normalizeLandmarks,
  readSettings,
} from "./config.js";
import {
  buildViewerLandmarks,
  buildViewerOverlays,
  renderMandibleReport,
} from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PHANTOM_SHA256 = "905284549795aafdec2fcd7e9263b371e8e9ae3e99bd111f48027ad53c7302f8";
const CALIBRATION_FIELDS = new Set(["pixelsPerMm"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Panoramic mandibular cortical & Co–Go ramus height asymmetry indices",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "radiograph", label: "Radiograph", active: true },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Mandible view",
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

// Application state
let input = null;
let landmarks = {};
let placedLandmarks = new Set();
let activeLandmarkId = LANDMARK_IDS[0];
let run = null;
let loading = null;
let running = null;
let activeView = "radiograph";
let workerMessageId = 0;

function token(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function viewerTokens() {
  return {
    primary: token("--nd-color-primary") || "#22c55e",
    accent: token("--nd-color-accent") || "#38bdf8",
    warning: token("--nd-color-warning") || "#f59e0b",
    muted: token("--nd-color-text-muted") || "#94a3b8",
  };
}

function activeCalibration() {
  const scale = Number($("pixelsPerMm").value);
  if (Number.isFinite(scale) && scale > 0) {
    return calibrationFromPixelsPerMm(scale, {
      plane: "vertical panoramic calibration",
      note: `Vertical scale ${scale} px/mm`,
    });
  }
  return input?.calibration ?? null;
}

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function reportError(error) {
  if (error instanceof SettingsError) {
    if (CALIBRATION_FIELDS.has(error.field)) $("calibrationSection").open = true;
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

function refreshLandmarkSelectLabels() {
  const select = $("activeLandmark");
  for (const spec of LANDMARKS) {
    const opt = select.querySelector(`option[value="${spec.id}"]`);
    if (!opt) continue;
    const pt = landmarks[spec.id];
    opt.textContent = pt
      ? `✓ ${spec.id} — ${spec.name} (${pt.x.toFixed(0)}, ${pt.y.toFixed(0)})`
      : `${spec.id} — ${spec.name}`;
  }
  select.value = activeLandmarkId;
}

function nextUnplacedLandmarkId(afterId) {
  const start = LANDMARK_IDS.indexOf(afterId);
  for (let offset = 1; offset <= LANDMARK_IDS.length; offset++) {
    const candidate = LANDMARK_IDS[(start + offset) % LANDMARK_IDS.length];
    if (!landmarks[candidate]) return candidate;
  }
  return afterId;
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");
function blockCanvasEditsWhenBusy(event) {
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
canvas.addEventListener("pointerdown", blockCanvasEditsWhenBusy, true);
canvas.addEventListener("keydown", blockCanvasEditsWhenBusy, true);

const viewer = createRadiographViewer(canvas, {
  getLandmarks: () =>
    buildViewerLandmarks(landmarks, viewerTokens()).map((item) => ({
      ...item,
      template: !placedLandmarks.has(item.id),
    })),
  getOverlays: () =>
    buildViewerOverlays(landmarks, {
      width: input?.width ?? 0,
      height: input?.height ?? 0,
      calibration: activeCalibration(),
      run,
      tokens: viewerTokens(),
    }),
  getActiveLandmarkId: () => (loading || running ? null : activeLandmarkId),
  onSelectLandmark: (id) => {
    if (loading || running) return;
    activeLandmarkId = id;
    refreshLandmarkSelectLabels();
    viewer.render();
  },
  onMoveLandmark: (id, pt) => {
    if (loading || running) return;
    const nextX = Number(pt.x.toFixed(2));
    const nextY = Number(pt.y.toFixed(2));
    const prev = landmarks[id];
    if (prev && prev.x === nextX && prev.y === nextY) return;
    landmarks[id] = { x: nextX, y: nextY };
    placedLandmarks.add(id);
    invalidateRun();
    refreshLandmarkSelectLabels();
    updateControls();
  },
  onPlacePoint: (id, pt) => {
    if (loading || running) return;
    landmarks[id] = { x: Number(pt.x.toFixed(2)), y: Number(pt.y.toFixed(2)) };
    placedLandmarks.add(id);
    activeLandmarkId = nextUnplacedLandmarkId(id);
    invalidateRun();
    refreshLandmarkSelectLabels();
    updateControls();
  },
  onHover: ({ x, y, intensity }) => {
    if (!input) return;
    const side = x < input.width * 0.5 ? LATERALITY.R.label : LATERALITY.L.label;
    const valText = Number.isFinite(intensity) ? ` · I=${intensity.toFixed(0)}` : "";
    $("location").textContent = `x ${x.toFixed(1)} · y ${y.toFixed(1)}${valText} · ${side}`;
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
    status("Compute indices to view the mandible report");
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
    autoRefineCortex: $("autoRefineCortex").checked,
    pixelsPerMm: $("pixelsPerMm").value,
    mciRight: $("mciRight").value,
    mciLeft: $("mciLeft").value,
  };
}

function applyFormSettings(settings) {
  $("autoRefineCortex").checked = settings.autoRefineCortex;
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  $("mciRight").value = settings.mciRight;
  $("mciLeft").value = settings.mciLeft;
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  const hasLandmarks = Object.keys(landmarks).length > 0;
  results.inert = busy;
  canvas.setAttribute("aria-busy", String(busy));
  for (const id of [
    "imageInput",
    "activeLandmark",
    "autoRefineCortex",
    "mciRight",
    "mciLeft",
    "pixelsPerMm",
    "windowCenter",
    "windowWidth",
    "invertGray",
    "resetViewBtn",
  ]) {
    $(id).disabled = busy;
  }
  $("defaultLandmarksBtn").disabled = busy || !hasInput;
  $("clearLandmarksBtn").disabled = busy || !hasInput || !hasLandmarks;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput || !hasLandmarks;
}

function clearRun() {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView("radiograph");
}

function invalidateRun() {
  if (!run) return;
  clearRun();
  progress.setProgress(0);
  status("Inputs changed · compute indices to update results");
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

function applyInitialLandmarksForFile(isSyntheticOpg, width, height, isClinicalSts2d = false, examplePreset = null) {
  if (isSyntheticOpg) {
    const { truth } = generatePanoramicPhantom();
    landmarks = Object.fromEntries(
      Object.entries(truth.landmarks).map(([id, pt]) => [id, { x: pt.x, y: pt.y }]),
    );
    placedLandmarks = new Set(Object.keys(landmarks));
    $("pixelsPerMm").value = String(truth.pixelsPerMm);
    return true;
  }
  if (examplePreset?.automation?.parameters) {
    const preset = readSettings({ ...formValues(), ...examplePreset.automation.parameters });
    landmarks = preset.landmarksJson
      ? normalizeLandmarks(preset.landmarksJson, { width, height })
      : defaultLandmarksForSize(width, height);
    placedLandmarks = preset.landmarksJson ? new Set(Object.keys(landmarks)) : new Set();
    applyFormSettings(preset);
    return false;
  }
  if (isClinicalSts2d) {
    landmarks = Object.fromEntries(
      Object.entries(CLINICAL_STS2D_OPG.landmarks).map(([id, pt]) => [id, { x: pt.x, y: pt.y }]),
    );
    placedLandmarks = new Set(Object.keys(landmarks));
    return false;
  }
  landmarks = defaultLandmarksForSize(width, height);
  placedLandmarks = new Set();
  return false;
}

// ---------------------------------------------------------------------------------------------
// Radiograph loading

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading panoramic radiograph…", restoreOnError = true } = {},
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
      throw new Error(`Choose one panoramic radiograph; this selection has ${files.length} files.`);
    }
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);
    const bytes = await readImageFileChecked(file);
    current.throwIfAborted();
    const decoded = await decodeRadiographBytes(bytes, file.name);
    current.throwIfAborted();
    const digest = await sha256Hex(bytes);
    current.throwIfAborted();
    const isSyntheticOpg = Boolean(PHANTOM_SHA256 && digest === PHANTOM_SHA256);
    const examplePreset = !isSyntheticOpg
      ? examples.find(
          (item) => Boolean(item.automation?.parameters)
            && item.files?.some((f) => f.name === file.name && f.sha256 === digest),
        ) ?? null
      : null;
    const isClinicalSts2d = !isSyntheticOpg && !examplePreset && isVerifiedClinicalSts2dOpg(file.name, digest);

    input = { file, ...decoded, isSyntheticOpg, isClinicalSts2d, examplePreset };
    $("autoRefineCortex").checked = false;
    $("mciRight").value = "unscored";
    $("mciLeft").value = "unscored";
    $("windowCenter").value = "0.5";
    $("windowWidth").value = "1";
    $("invertGray").checked = false;

    if (isCalibrated(decoded.calibration)) {
      $("pixelsPerMm").value = String(Number(decoded.calibration.pixelsPerMm.toFixed(4)));
    } else {
      $("pixelsPerMm").value = "0";
    }

    const usedPhantomTruth = applyInitialLandmarksForFile(
      isSyntheticOpg,
      decoded.width,
      decoded.height,
      isClinicalSts2d,
      examplePreset,
    );
    activeLandmarkId = LANDMARK_IDS[0];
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
    refreshLandmarkSelectLabels();
    viewer.render();
    syncCommittedFiles(false);

    const fmt = (input.meta?.format || "image").toUpperCase();
    const scaleNote = Number($("pixelsPerMm").value) > 0 ? ` · ${$("pixelsPerMm").value} px/mm` : "";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${input.width} × ${input.height} · ${fmt}${scaleNote}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);
    status(
      usedPhantomTruth
        ? `${file.name} loaded with 10 synthetic phantom landmarks (3.0 px/mm) · ready`
        : `${file.name} loaded · adjust 10 bilateral landmarks and compute indices`,
    );
    log.log(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${fmt}${usedPhantomTruth ? ", synthetic OPG phantom truth pre-placed" : ""})`,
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
      reject(new Error(event.message || "The mandible indices worker failed."));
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
    const grayCopy = new Float32Array(payload.gray);
    worker.postMessage(
      {
        id,
        gray: grayCopy,
        width: payload.width,
        height: payload.height,
        landmarks: payload.landmarks,
        calibration: payload.calibration,
        settings: payload.settings,
      },
      [grayCopy.buffer],
    );
  });
}

function exportAnnotatedPngBytes(snapshotRun) {
  const tokens = viewerTokens();
  const snapshotLandmarks = buildViewerLandmarks(snapshotRun.landmarks, tokens);
  const snapshotOverlays = buildViewerOverlays(snapshotRun.landmarks, {
    width: snapshotRun.width,
    height: snapshotRun.height,
    calibration: snapshotRun.calibration,
    run: snapshotRun,
    tokens,
  });
  const annotatedCanvas = viewer.exportAnnotatedCanvas({
    landmarks: snapshotLandmarks,
    overlays: snapshotOverlays,
  });
  if (!annotatedCanvas) return null;
  const ctx = annotatedCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, annotatedCanvas.width, annotatedCanvas.height);
  return encodeRgbaToPng(imgData.data, annotatedCanvas.width, annotatedCanvas.height);
}

async function computeIndices(signal, rawSettings = formValues(), landmarkOverrides = null) {
  if (!input) throw new Error("Load a panoramic radiograph before computing indices.");
  const settings = readSettings(rawSettings);
  if (landmarkOverrides) {
    const parsed = normalizeLandmarks(landmarkOverrides, {
      width: input.width,
      height: input.height,
    });
    landmarks = { ...landmarks, ...parsed };
    for (const id of Object.keys(parsed)) placedLandmarks.add(id);
    refreshLandmarkSelectLabels();
  } else if (settings.landmarksJson) {
    const parsed = normalizeLandmarks(settings.landmarksJson, {
      width: input.width,
      height: input.height,
    });
    landmarks = { ...landmarks, ...parsed };
    for (const id of Object.keys(parsed)) placedLandmarks.add(id);
    refreshLandmarkSelectLabels();
  }

  if (Object.keys(landmarks).length === 0) {
    throw new Error("Place bilateral mandibular landmarks (or click Place defaults) before computing indices.");
  }

  const operation = beginOperation(`Computing mandible indices for ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun();

  const snapshotInputLandmarks = Object.fromEntries(
    Object.entries(landmarks).map(([id, pt]) => [id, { x: pt.x, y: pt.y }]),
  );

  try {
    const started = performance.now();
    const result = await runInWorker(
      {
        gray: input.gray,
        width: input.width,
        height: input.height,
        landmarks: snapshotInputLandmarks,
        calibration: input.calibration,
        settings,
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

    // Update displayed landmarks if auto-refinement adjusted MC_IN / MC_OUT (cloned from run snapshot)
    if (settings.autoRefineCortex) {
      landmarks = Object.fromEntries(
        Object.entries(result.landmarks).map(([id, pt]) => [id, { x: pt.x, y: pt.y }]),
      );
      refreshLandmarkSelectLabels();
    }

    const activeIds = LANDMARK_IDS.filter((id) => Boolean(snapshotInputLandmarks[id]));
    const landmarkReview = summarizeLandmarkReview(activeIds, placedLandmarks);
    if (landmarkReview.hasUntouched) {
      result.warnings.unshift(landmarkReview.warning);
    }

    const annotatedBytes = exportAnnotatedPngBytes(result);

    const { record, profilesPayload, csvText, files } = buildOutputFiles(
      result,
      {
        name: input.file.name,
        size: input.file.size,
        format: input.meta?.format || "image",
        landmarkReview,
      },
      annotatedBytes,
    );
    run = { ...result, landmarkReview, record, profilesPayload, csvText, files };

    renderMandibleReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    viewer.render();

    const seconds = (performance.now() - started) / 1000;
    const s = run.summary;
    const unit = s.unit;
    const rMi = Number.isFinite(s.right.mentalIndex) ? `${s.right.mentalIndex.toFixed(2)} ${unit}` : "—";
    const lMi = Number.isFinite(s.left.mentalIndex) ? `${s.left.mentalIndex.toFixed(2)} ${unit}` : "—";
    const habets = Number.isFinite(s.bilateral.habetsSignedPct)
      ? `${s.bilateral.habetsSignedPct >= 0 ? "+" : ""}${s.bilateral.habetsSignedPct.toFixed(2)}%`
      : "—";
    const done = `${landmarkReview.statusPrefix}Indices ready · Right MI ${rMi}, Left MI ${lMi}, Ramus height asymmetry (Co–Go, Habets-type index) ${habets}`;

    log.log(
      `${LATERALITY.R.label}: MI=${rMi}, PMI=${s.right.pmi?.toFixed(3) ?? "—"}, MCI=${s.right.mciClass} | ${LATERALITY.L.label}: MI=${lMi}, PMI=${s.left.pmi?.toFixed(3) ?? "—"}, MCI=${s.left.mciClass} | Ramus height asymmetry (Co–Go, Habets-type index)=${habets} (|${s.bilateral.habetsAbsPct?.toFixed(2) ?? "—"}%|)`,
      "info",
      "analysis",
    );
    for (const warningMsg of run.warnings ?? []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(
      `Computed ${run.measures.length} measures (autoRefineCortex=${settings.autoRefineCortex}, scale=${settings.pixelsPerMm} px/mm) in ${seconds.toFixed(2)} s`,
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

$("defaultLandmarksBtn").addEventListener("click", () => {
  if (!input || loading || running) return;
  applyInitialLandmarksForFile(
    Boolean(input.isSyntheticOpg),
    input.width,
    input.height,
    Boolean(input.isClinicalSts2d),
    input.examplePreset ?? null,
  );
  activeLandmarkId = LANDMARK_IDS[0];
  clearRun();
  refreshLandmarkSelectLabels();
  updateControls();
  viewer.render();
  status("Placed 10 default bilateral landmarks");
});

$("clearLandmarksBtn").addEventListener("click", () => {
  if (!input || loading || running) return;
  landmarks = {};
  placedLandmarks = new Set();
  activeLandmarkId = LANDMARK_IDS[0];
  clearRun();
  refreshLandmarkSelectLabels();
  updateControls();
  viewer.render();
  status("Cleared landmarks");
});

$("autoRefineCortex").addEventListener("change", () => invalidateRun());
$("mciRight").addEventListener("change", () => invalidateRun());
$("mciLeft").addEventListener("change", () => invalidateRun());

function updateDisplayWindow() {
  viewer.setWindowLevel({
    center: Number($("windowCenter").value),
    width: Number($("windowWidth").value),
    inverted: $("invertGray").checked,
  });
}

function handleCalibrationChange() {
  invalidateRun();
  viewer.render();
}

$("windowCenter").addEventListener("input", updateDisplayWindow);
$("windowWidth").addEventListener("input", updateDisplayWindow);
$("invertGray").addEventListener("change", updateDisplayWindow);
$("pixelsPerMm").addEventListener("input", handleCalibrationChange);
$("pixelsPerMm").addEventListener("change", handleCalibrationChange);

$("resetViewBtn").addEventListener("click", () => {
  $("windowCenter").value = "0.5";
  $("windowWidth").value = "1";
  $("invertGray").checked = false;
  viewer.setWindowLevel({ center: 0.5, width: 1.0, inverted: false });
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
  void computeIndices(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: async ({ inputs, parameters, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal, { restoreOnError: true });
      const currentForm = formValues();
      const merged = readSettings({
        ...currentForm,
        ...parameters,
        pixelsPerMm:
          parameters && parameters.pixelsPerMm !== undefined
            ? parameters.pixelsPerMm
            : currentForm.pixelsPerMm,
      });
      applyFormSettings(merged);
      return computeIndices(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockCanvasEditsWhenBusy, true);
  canvas.removeEventListener("keydown", blockCanvasEditsWhenBusy, true);
  exampleControl.destroy();
  loading?.abort();
  running?.abort();
  viewer.destroy();
});

refreshLandmarkSelectLabels();
updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
