// Bitewing Contact Overlap: interactive interproximal contact overlap & crown-span
// quantification in a Web Worker using @neurodesk/dental-core and shared UI components.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./bitewing-overlap.css";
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
  formatTooth,
  isCalibrated,
  readImageFileChecked,
  sha256Hex,
  summarizeLandmarkReview,
  uncalibrated,
} from "@neurodesk/dental-core";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  PERMANENT_FDI_TEETH,
  SettingsError,
  buildDefaultContacts,
  buildDefaultRuler,
  buildPhantomPreset,
  formatPairLabel,
  parseContactsJson,
  readSettings,
} from "./config.js";
import { resolveCalibration } from "./core/overlap.js";
import {
  buildViewerLandmarks,
  buildViewerOverlays,
  renderOverlapReport,
} from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PHANTOM_SHA256 = "45ebc43372602196e457446735495eccbaaf48473828431969f9cdd37b7e6c5b";
const ADVANCED_FIELDS = new Set([
  "notation",
  "axisMode",
  "calibrationMode",
  "knownMm",
  "bandHalfPx",
]);
const HANDLE_SEQUENCE = ["aLeft", "aRight", "bLeft", "bRight"];

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Interproximal contact overlap & crown span QC",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

function makeToolbarButton(id, label, title) {
  const button = document.createElement("button");
  button.id = id;
  button.type = "button";
  button.className = "nd-btn nd-btn-secondary nd-btn-sm";
  button.textContent = label;
  button.title = title;
  button.disabled = true;
  return button;
}

const zoomInBtn = makeToolbarButton("zoomInBtn", "+", "Zoom in");
const zoomOutBtn = makeToolbarButton("zoomOutBtn", "−", "Zoom out");
const resetViewBtn = makeToolbarButton("resetViewBtn", "Reset", "Reset zoom and pan");
const invertBtn = makeToolbarButton("invertBtn", "Invert", "Invert radiograph grayscale");
invertBtn.setAttribute("aria-pressed", "false");

const toolbar = createViewerToolbar({
  views: [
    { id: "overlay", label: "Contacts", active: true },
    { id: "original", label: "Radiograph" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Bitewing view",
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [zoomOutBtn, zoomInBtn, resetViewBtn, invertBtn],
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

// ---------------------------------------------------------------------------------------------
// Application state

let input = null;
let contacts = buildDefaultContacts(640, 480);
let placedHandles = new Set();
let placedRulerHandles = new Set();
let ruler = buildDefaultRuler(640, 480);
let activeContactId = "c1";
let activeHandle = "aLeft";
let run = null;
let loading = null;
let running = null;
let activeView = "overlay";
let zoomLevel = 1;
let inverted = false;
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

function getActiveContact() {
  return contacts.find((c) => c.id === activeContactId) || contacts[0];
}

function currentActiveLandmarkId() {
  if (activeHandle.startsWith("ruler:")) {
    return activeHandle;
  }
  return `${activeContactId}:${activeHandle}`;
}

function isRulerPlaced() {
  return placedRulerHandles.has("ruler:p1") && placedRulerHandles.has("ruler:p2");
}

function currentCalibrationSafe() {
  try {
    const settings = readSettings(formValues());
    return resolveCalibration({
      calibrationMode: settings.calibrationMode,
      pixelsPerMm: settings.pixelsPerMm,
      knownMm: settings.knownMm,
      ruler,
      rulerPlaced: isRulerPlaced(),
      dicomCalibration: input?.calibration ?? null,
    });
  } catch {
    return uncalibrated();
  }
}

function updateCalibrationBadge() {
  const badge = $("calibrationBadge");
  if (!input) {
    badge.textContent = "";
    return;
  }
  const cal = currentCalibrationSafe();
  badge.textContent = isCalibrated(cal)
    ? `${cal.pixelsPerMm.toFixed(2)} px/mm (${cal.kind})`
    : "Uncalibrated (px)";
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");

function showRulerHandles() {
  return $("calibrationMode").value === "ruler" || activeHandle.startsWith("ruler:");
}

function cloneContacts(list) {
  return list.map((c) => ({
    ...c,
    aLeft: { x: c.aLeft.x, y: c.aLeft.y },
    aRight: { x: c.aRight.x, y: c.aRight.y },
    bLeft: { x: c.bLeft.x, y: c.bLeft.y },
    bRight: { x: c.bRight.x, y: c.bRight.y },
  }));
}

function cloneRuler(r) {
  return r
    ? {
        p1: { x: r.p1.x, y: r.p1.y },
        p2: { x: r.p2.x, y: r.p2.y },
        knownMm: r.knownMm,
      }
    : null;
}

function allContactHandleIds(list) {
  return list.flatMap((c) => HANDLE_SEQUENCE.map((h) => `${c.id}:${h}`));
}

function updateLandmarkPosition(landmarkId, pt) {
  if (loading || running) return;
  const [group, key] = landmarkId.split(":");
  if (group === "ruler" && (key === "p1" || key === "p2")) {
    ruler[key] = { x: pt.x, y: pt.y };
    placedRulerHandles.add(landmarkId);
  } else {
    const contact = contacts.find((c) => c.id === group);
    if (contact && HANDLE_SEQUENCE.includes(key)) {
      contact[key] = { x: pt.x, y: pt.y };
      placedHandles.add(landmarkId);
    }
  }
  if (run) {
    clearRun();
  }
  updateCalibrationBadge();
}

const viewer = createRadiographViewer(canvas, {
  getLandmarks: () => {
    if (!input || activeView !== "overlay") return [];
    return buildViewerLandmarks(contacts, {
      activeContactId,
      showRuler: showRulerHandles(),
      ruler,
      notation: $("notation").value || "fdi",
    }).map((item) => ({
      ...item,
      template: item.id.startsWith("ruler:")
        ? !placedRulerHandles.has(item.id)
        : !placedHandles.has(item.id),
    }));
  },
  getOverlays: () => {
    if (!input || activeView !== "overlay") return [];
    return buildViewerOverlays(contacts, run, {
      activeContactId,
      showRuler: showRulerHandles(),
      ruler,
      rulerPlaced: isRulerPlaced(),
      calibration: currentCalibrationSafe(),
      axisMode: $("axisMode").value || "local",
      notation: $("notation").value || "fdi",
      bandHalfPx: Math.max(2, Math.min(48, Math.round(Number($("bandHalfPx").value) || 12))),
    });
  },
  getActiveLandmarkId: () =>
    input && activeView === "overlay" && !loading && !running ? currentActiveLandmarkId() : null,
  onSelectLandmark: (landmarkId) => {
    if (loading || running) return;
    const [group, key] = landmarkId.split(":");
    if (group === "ruler") {
      activeHandle = landmarkId;
      $("activeLandmark").value = landmarkId;
    } else if (contacts.some((c) => c.id === group) && HANDLE_SEQUENCE.includes(key)) {
      activeContactId = group;
      activeHandle = key;
      $("activeContact").value = group;
      $("activeLandmark").value = key;
      syncContactToothSelects();
    }
    viewer.render();
  },
  onMoveLandmark: (landmarkId, pt) => {
    if (loading || running) return;
    updateLandmarkPosition(landmarkId, pt);
  },
  onPlacePoint: (landmarkId, pt) => {
    if (loading || running) return;
    updateLandmarkPosition(landmarkId, pt);
    // Advance to next handle in the active contact for rapid sequential placement.
    if (!landmarkId.startsWith("ruler:")) {
      const idx = HANDLE_SEQUENCE.indexOf(activeHandle);
      if (idx >= 0 && idx < HANDLE_SEQUENCE.length - 1) {
        activeHandle = HANDLE_SEQUENCE[idx + 1];
        $("activeLandmark").value = activeHandle;
      }
    } else if (landmarkId === "ruler:p1") {
      activeHandle = "ruler:p2";
      $("activeLandmark").value = activeHandle;
    }
  },
  onHover: ({ x, y, intensity }) => {
    if (!input) {
      $("location").textContent = "";
      return;
    }
    const cal = currentCalibrationSafe();
    const coord = isCalibrated(cal)
      ? `x ${x.toFixed(1)} px (${(x / cal.pixelsPerMm).toFixed(2)} mm) · y ${y.toFixed(1)} px (${(y / cal.pixelsPerMm).toFixed(2)} mm)`
      : `x ${x.toFixed(1)} px · y ${y.toFixed(1)} px`;
    const val = Number.isFinite(intensity) ? ` · I ${intensity.toFixed(1)}` : "";
    $("location").textContent = `${coord}${val}`;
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
    status("Quantify overlap to view the contact report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

zoomInBtn.addEventListener("click", () => {
  zoomLevel = Math.min(12, zoomLevel * 1.25);
  viewer.setZoom(zoomLevel);
});
zoomOutBtn.addEventListener("click", () => {
  zoomLevel = Math.max(0.4, zoomLevel / 1.25);
  viewer.setZoom(zoomLevel);
});
resetViewBtn.addEventListener("click", () => {
  zoomLevel = 1;
  viewer.resetView();
});
invertBtn.addEventListener("click", () => {
  inverted = !inverted;
  invertBtn.setAttribute("aria-pressed", String(inverted));
  viewer.setWindowLevel({ inverted });
});

// ---------------------------------------------------------------------------------------------
// Tooth selectors, form state, and results

function populateToothSelects() {
  const notation = $("notation").value || "fdi";
  for (const id of ["toothAFdi", "toothBFdi"]) {
    const select = $(id);
    const prev = select.value;
    select.replaceChildren();
    for (const fdi of PERMANENT_FDI_TEETH) {
      const opt = document.createElement("option");
      opt.value = String(fdi);
      opt.textContent = notation === "fdi"
        ? String(fdi)
        : `${formatTooth(fdi, notation)} (FDI ${fdi})`;
      select.append(opt);
    }
    if (prev) select.value = prev;
  }
}

function refreshContactOptions() {
  const notation = $("notation").value || "fdi";
  const select = $("activeContact");
  select.replaceChildren();
  contacts.forEach((c, index) => {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent = `Contact ${index + 1} (${formatPairLabel(c.toothAFdi, c.toothBFdi, notation)})`;
    select.append(opt);
  });
  select.value = activeContactId;
}

function syncContactToothSelects() {
  const contact = getActiveContact();
  if (!contact) return;
  $("toothAFdi").value = String(contact.toothAFdi);
  $("toothBFdi").value = String(contact.toothBFdi);
}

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
    notation: $("notation").value,
    axisMode: $("axisMode").value,
    calibrationMode: $("calibrationMode").value,
    pixelsPerMm: $("pixelsPerMm").value,
    knownMm: $("knownMm").value,
    bandHalfPx: $("bandHalfPx").value,
  };
}

function applyFormSettings(settings) {
  $("notation").value = settings.notation;
  $("axisMode").value = settings.axisMode;
  $("calibrationMode").value = settings.calibrationMode;
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  $("knownMm").value = String(settings.knownMm);
  $("bandHalfPx").value = String(settings.bandHalfPx);
  populateToothSelects();
  refreshContactOptions();
  syncContactToothSelects();
  updateCalibrationBadge();
  viewer.render();
}

function updateControls() {
  const busy = Boolean(loading || running);
  results.inert = busy;
  canvas.inert = busy;
  for (const id of [
    "imageInput",
    "activeContact",
    "toothAFdi",
    "toothBFdi",
    "activeLandmark",
    "pixelsPerMm",
    "notation",
    "axisMode",
    "calibrationMode",
    "knownMm",
    "bandHalfPx",
  ]) {
    $(id).disabled = busy;
  }
  $("resetContactsButton").disabled = busy || !input;
  for (const btn of [zoomInBtn, zoomOutBtn, resetViewBtn, invertBtn]) {
    btn.disabled = busy || !input;
  }
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !input;
}

function clearRun() {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  if (activeView === "report") {
    setView("overlay");
  }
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

function applyInitialPresetForImage(isSyntheticPhantom, width, height) {
  if (isSyntheticPhantom) {
    const preset = buildPhantomPreset();
    contacts = preset.contacts;
    placedHandles = new Set(allContactHandleIds(contacts));
    placedRulerHandles = new Set(["ruler:p1", "ruler:p2"]);
    ruler = preset.ruler;
    $("pixelsPerMm").value = String(preset.pixelsPerMm);
    $("knownMm").value = String(preset.ruler.knownMm);
    $("calibrationMode").value = "auto";
  } else {
    contacts = buildDefaultContacts(width, height);
    placedHandles = new Set();
    placedRulerHandles = new Set();
    ruler = buildDefaultRuler(width, height);
    $("pixelsPerMm").value = "0";
    $("calibrationMode").value = "auto";
  }
  activeContactId = contacts[0].id;
  activeHandle = "aLeft";
  $("activeLandmark").value = activeHandle;
  refreshContactOptions();
  syncContactToothSelects();
}

// ---------------------------------------------------------------------------------------------
// Image loading

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading bitewing radiograph…", restoreOnError = false } = {},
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
      throw new Error(`Choose one bitewing radiograph; this selection has ${files.length} files.`);
    }
    const [file] = files;
    if (!file.size) throw new Error(`${file.name} is empty.`);
    const bytes = await readImageFileChecked(file);
    current.throwIfAborted();
    const decoded = await decodeRadiographBytes(bytes, file.name);
    current.throwIfAborted();
    const digest = PHANTOM_SHA256 ? await sha256Hex(bytes) : "";
    current.throwIfAborted();
    const isSyntheticPhantom = Boolean(PHANTOM_SHA256 && digest === PHANTOM_SHA256);

    input = { file, ...decoded, isSyntheticPhantom };
    zoomLevel = 1;
    inverted = false;
    invertBtn.setAttribute("aria-pressed", "false");
    applyInitialPresetForImage(isSyntheticPhantom, decoded.width, decoded.height);
    clearRun();
    setView("overlay");
    viewer.setImage(decoded);
    $("emptyState").hidden = true;
    syncCommittedFiles(false);
    $("fileInfo").hidden = false;
    const formatLabel = String(decoded.meta?.format || "image").toUpperCase();
    $("fileInfo").textContent = `${file.name} · ${decoded.width} × ${decoded.height} · ${formatLabel}`;
    $("dropZone").classList.add("has-files");
    updateCalibrationBadge();
    viewer.render();
    progress.setProgress(0);
    status(`${file.name} loaded · ready for overlap quantification`);
    log.log(
      `Loaded ${file.name} (${decoded.width} × ${decoded.height}, ${formatLabel}, calibration: ${currentCalibrationSafe().kind})`,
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
      reject(new Error(event.message || "The bitewing overlap worker failed."));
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
        contacts: payload.contacts,
        calibration: payload.calibration,
        settings: payload.settings,
      },
      [grayCopy.buffer],
    );
  });
}

function renderAnnotatedPngBytes(
  result,
  {
    contacts: snapshotContacts,
    ruler: snapshotRuler,
    rulerPlaced: snapshotRulerPlaced = true,
    showRuler: snapshotShowRuler,
    activeContactId: snapshotActiveContactId,
  },
) {
  const snapshotLandmarks = buildViewerLandmarks(snapshotContacts, {
    activeContactId: snapshotActiveContactId,
    showRuler: snapshotShowRuler,
    ruler: snapshotRuler,
    notation: result.notation,
  });
  const snapshotOverlays = buildViewerOverlays(snapshotContacts, result, {
    activeContactId: snapshotActiveContactId,
    showRuler: snapshotShowRuler,
    ruler: snapshotRuler,
    rulerPlaced: snapshotRulerPlaced,
    calibration: result.calibration,
    axisMode: result.axisMode,
    notation: result.notation,
    bandHalfPx: result.bandHalfPx,
  });
  const annotatedCanvas = viewer.exportAnnotatedCanvas({
    landmarks: snapshotLandmarks,
    overlays: snapshotOverlays,
  });
  if (!annotatedCanvas) {
    return encodeRgbaToPng(input.rgba, input.width, input.height);
  }
  const ctx = annotatedCanvas.getContext("2d");
  const imgData = ctx.getImageData(0, 0, annotatedCanvas.width, annotatedCanvas.height);
  return encodeRgbaToPng(imgData.data, annotatedCanvas.width, annotatedCanvas.height);
}

async function quantifyOverlap(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a bitewing radiograph before quantifying overlap.");
  const settings = readSettings(rawSettings);
  const snapshotContacts = cloneContacts(contacts);
  const snapshotRuler = cloneRuler(ruler);
  const snapshotShowRuler = settings.calibrationMode === "ruler" || showRulerHandles();
  const snapshotActiveContactId = activeContactId;
  const calibration = resolveCalibration({
    calibrationMode: settings.calibrationMode,
    pixelsPerMm: settings.pixelsPerMm,
    knownMm: settings.knownMm,
    ruler: snapshotRuler,
    rulerPlaced: isRulerPlaced(),
    dicomCalibration: input.calibration ?? null,
  });

  const operation = beginOperation(`Quantifying overlap on ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun();
  try {
    const started = performance.now();
    const result = await runInWorker(
      {
        gray: input.gray,
        width: input.width,
        height: input.height,
        contacts: snapshotContacts,
        calibration,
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

    const landmarkReview = summarizeLandmarkReview(
      allContactHandleIds(snapshotContacts),
      placedHandles,
      { itemLabel: "contact handle", itemPlural: "contact handles" },
    );

    const annotatedPngBytes = renderAnnotatedPngBytes(result, {
      contacts: snapshotContacts,
      ruler: snapshotRuler,
      rulerPlaced: isRulerPlaced(),
      showRuler: snapshotShowRuler,
      activeContactId: snapshotActiveContactId,
    });
    const { record, files } = buildOutputFiles(
      result,
      {
        name: input.file.name,
        size: input.file.size,
        format: input.meta?.format || "unknown",
      },
      { annotatedPngBytes, contacts: snapshotContacts, ruler: snapshotRuler, landmarkReview },
    );
    run = { ...result, landmarkReview, warnings: record.warnings, record, files };

    renderOverlapReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    setView("overlay");
    updateCalibrationBadge();

    const seconds = (performance.now() - started) / 1000;
    const { summary } = run;
    const maxLabel = run.calibrated && summary.maxOverlapMm !== null
      ? `${summary.maxOverlapMm.toFixed(2)} mm`
      : `${summary.maxOverlapPx.toFixed(1)} px`;
    const invalidLabel = summary.invalidCount > 0 ? `, ${summary.invalidCount} invalid` : "";
    const done =
      `${landmarkReview.statusPrefix}Overlap quantified · ${summary.openCount} open, ${summary.moderateCount} moderate, ` +
      `${summary.severeCount} severe${invalidLabel} (max ${maxLabel})`;

    if (landmarkReview.hasUntouched) {
      log.log(landmarkReview.warning, "warning", "analysis");
    }

    for (const c of run.contacts) {
      if (c.grade === "invalid") {
        log.log(`${c.pairLabel}: Invalid · ${c.qcNote}`, "warn", "analysis");
        continue;
      }
      const ov = run.calibrated && c.overlapMm !== null
        ? `${c.overlapMm.toFixed(2)} mm`
        : `${c.overlapPx.toFixed(1)} px`;
      const boost = c.intensityBoostRatio !== null ? ` · boost ${c.intensityBoostRatio.toFixed(2)}×` : "";
      log.log(
        `${c.pairLabel}: ${c.gradeLabel} · overlap ${ov} (${c.normalizedByMinPct.toFixed(1)}% min)${boost}`,
        "info",
        "analysis",
      );
    }
    log.log(
      `Quantified ${summary.contactCount} contacts (${run.width} × ${run.height}, ${run.calibration.kind}) in ${seconds.toFixed(2)} s`,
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

$("activeContact").addEventListener("change", (event) => {
  activeContactId = event.target.value;
  if (activeHandle.startsWith("ruler:")) {
    activeHandle = "aLeft";
    $("activeLandmark").value = activeHandle;
  }
  syncContactToothSelects();
  viewer.render();
});

$("toothAFdi").addEventListener("change", (event) => {
  const contact = getActiveContact();
  if (!contact) return;
  contact.toothAFdi = Number.parseInt(event.target.value, 10);
  if (run) clearRun();
  refreshContactOptions();
  viewer.render();
});

$("toothBFdi").addEventListener("change", (event) => {
  const contact = getActiveContact();
  if (!contact) return;
  contact.toothBFdi = Number.parseInt(event.target.value, 10);
  if (run) clearRun();
  refreshContactOptions();
  viewer.render();
});

$("activeLandmark").addEventListener("change", (event) => {
  activeHandle = event.target.value;
  viewer.render();
});

$("notation").addEventListener("change", () => {
  populateToothSelects();
  refreshContactOptions();
  syncContactToothSelects();
  if (run) clearRun();
  viewer.render();
});

for (const id of ["axisMode", "calibrationMode", "pixelsPerMm", "knownMm", "bandHalfPx"]) {
  const onParameterChange = () => {
    if (id === "knownMm") {
      const mm = Number($("knownMm").value);
      if (Number.isFinite(mm) && mm > 0) ruler.knownMm = mm;
    }
    if (run) clearRun();
    updateCalibrationBadge();
    viewer.render();
  };
  $(id).addEventListener("change", onParameterChange);
  if (id === "pixelsPerMm" || id === "knownMm" || id === "bandHalfPx") {
    $(id).addEventListener("input", onParameterChange);
  }
}

$("resetContactsButton").addEventListener("click", () => {
  if (!input) return;
  applyInitialPresetForImage(Boolean(input.isSyntheticPhantom), input.width, input.height);
  clearRun();
  updateCalibrationBadge();
  viewer.render();
  status("Contact endpoints reset to defaults");
});

$("runButton").addEventListener("click", () => {
  void quantifyOverlap(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: async ({ inputs, parameters, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal);
      const currentForm = formValues();
      const nextRaw = { ...currentForm, ...parameters };
      if (!Object.hasOwn(parameters, "pixelsPerMm") || parameters.pixelsPerMm === undefined) {
        nextRaw.pixelsPerMm = currentForm.pixelsPerMm;
      }
      const merged = readSettings(nextRaw);
      if (merged.contactsJson) {
        const parsed = parseContactsJson(merged.contactsJson, {
          width: input.width,
          height: input.height,
        });
        contacts = cloneContacts(parsed);
        placedHandles = new Set(allContactHandleIds(contacts));
        activeContactId = contacts[0].id;
        activeHandle = "aLeft";
        $("activeLandmark").value = activeHandle;
      }
      applyFormSettings(merged);
      return quantifyOverlap(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  running?.abort();
});

populateToothSelects();
refreshContactOptions();
syncContactToothSelects();
updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
