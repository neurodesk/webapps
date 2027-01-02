// Bitewing Contact Overlap: interactive interproximal contact overlap & crown-span
// quantification in a Web Worker using @neurodesk/dental-core and shared UI components.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import {
  blockCanvasInteractionWhileBusy,
  createRadiographViewer,
  encodeRgbaToPng,
  formatCalibrationBadge,
  formatTooth,
  isCalibrated,
  populateSelect,
  summarizeLandmarkReview,
  uncalibrated,
} from "@neurodesk/dental-core";
import {
  loadRadiographFile,
  makeToolbarButton,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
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

const PHANTOM_SHA256 = "45ebc43372602196e457446735495eccbaaf48473828431969f9cdd37b7e6c5b";
const HANDLE_SEQUENCE = ["aLeft", "aRight", "bLeft", "bRight"];

const zoomInBtn = makeToolbarButton("zoomInBtn", "+", { title: "Zoom in", disabled: true });
const zoomOutBtn = makeToolbarButton("zoomOutBtn", "−", { title: "Zoom out", disabled: true });
const resetViewBtn = makeToolbarButton("resetViewBtn", "Reset", { title: "Reset zoom and pan", disabled: true });
const invertBtn = makeToolbarButton("invertBtn", "Invert", {
  title: "Invert radiograph grayscale",
  disabled: true,
  pressed: false,
});

// ---------------------------------------------------------------------------------------------
// Application state

let input = null;
let contacts = buildDefaultContacts(640, 480);
let placedHandles = new Set();
let placedRulerHandles = new Set();
let ruler = buildDefaultRuler(640, 480);
let activeContactId = "c1";
let activeHandle = "aLeft";
let zoomLevel = 1;
let inverted = false;
let viewer = null;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Interproximal contact overlap & crown span QC",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  }),
  log: createConsole({
    id: "technicalLog",
    resizable: true,
    channels: [
      { id: "analysis", label: "Analysis" },
      { id: "technical", label: "Technical" },
    ],
  }),
  info: createInfoDialog(),
  defaultView: "overlay",
  channels: true,
  SettingsError,
  advancedFields: ["notation", "axisMode", "calibrationMode", "knownMm", "bandHalfPx"],
  reportEmptyMessage: "Quantify overlap to view the contact report",
  resultViewForStage: (stage) => (stage === "annotated" ? "overlay" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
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
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) viewer?.render();
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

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
  badge.textContent = formatCalibrationBadge(currentCalibrationSafe(), {
    uncalibratedLabel: "Uncalibrated (px)",
  });
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy, { preventDefault: true }));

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
  if (ws.isBusy()) return;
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
  ws.clearStaleRun();
  updateCalibrationBadge();
}

viewer = createRadiographViewer(canvas, {
  getLandmarks: () => {
    if (!input || ws.getView() !== "overlay") return [];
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
    if (!input || ws.getView() !== "overlay") return [];
    return buildViewerOverlays(contacts, ws.getRun(), {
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
    input && ws.getView() === "overlay" && !ws.isBusy() ? currentActiveLandmarkId() : null,
  onSelectLandmark: (landmarkId) => {
    if (ws.isBusy()) return;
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
    if (!ws.isBusy()) updateLandmarkPosition(landmarkId, pt);
  },
  onPlacePoint: (landmarkId, pt) => {
    if (ws.isBusy()) return;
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
ws.onDestroy(() => viewer.destroy());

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
// Tooth selectors and form state

function populateToothSelects() {
  const notation = $("notation").value || "fdi";
  for (const id of ["toothAFdi", "toothBFdi"]) {
    populateSelect($(id), PERMANENT_FDI_TEETH, {
      getValue: (fdi) => String(fdi),
      getLabel: (fdi) => (notation === "fdi" ? String(fdi) : `${formatTooth(fdi, notation)} (FDI ${fdi})`),
      preserveValue: true,
    });
  }
}

function refreshContactOptions() {
  const notation = $("notation").value || "fdi";
  populateSelect($("activeContact"), contacts, {
    getValue: (c) => c.id,
    getLabel: (c) => `Contact ${contacts.indexOf(c) + 1} (${formatPairLabel(c.toothAFdi, c.toothBFdi, notation)})`,
    selectedValue: activeContactId,
  });
}

function syncContactToothSelects() {
  const contact = getActiveContact();
  if (!contact) return;
  $("toothAFdi").value = String(contact.toothAFdi);
  $("toothBFdi").value = String(contact.toothBFdi);
}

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
  const busy = ws.isBusy();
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
  $("runButton").disabled = busy || !input;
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
    operation = ws.beginOperation("load", message, signal);
  } catch (error) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw error;
  }
  const current = operation.signal;
  try {
    const files =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (files.length !== 1) {
      throw new Error(`Choose one bitewing radiograph; this selection has ${files.length} files.`);
    }
    const decoded = await loadRadiographFile(files[0], { signal: current });
    const file = decoded.file;
    const isSyntheticPhantom = Boolean(PHANTOM_SHA256 && decoded.sha256 === PHANTOM_SHA256);

    input = { ...decoded, isSyntheticPhantom };
    zoomLevel = 1;
    inverted = false;
    invertBtn.setAttribute("aria-pressed", "false");
    applyInitialPresetForImage(isSyntheticPhantom, decoded.width, decoded.height);
    ws.clearRun({ resetView: false });
    ws.setView("overlay");
    viewer.setImage(decoded);
    ws.setEmptyStateHidden(true);
    ws.syncCommittedFiles("imageInput", [input.file]);

    const formatLabel = decoded.format.toUpperCase();
    ws.setFileInfo("fileInfo", "dropZone", `${file.name} · ${decoded.width} × ${decoded.height} · ${formatLabel}`);
    updateCalibrationBadge();
    viewer.render();
    ws.progress.setProgress(0);
    ws.status(`${file.name} loaded · ready for overlap quantification`);
    ws.logLine(
      `Loaded ${file.name} (${decoded.width} × ${decoded.height}, ${formatLabel}, calibration: ${currentCalibrationSafe().kind})`,
      "info",
      "technical",
    );
  } catch (error) {
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// Worker execution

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

  const operation = ws.beginOperation("run", `Quantifying overlap on ${input.file.name}…`, signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });
  try {
    const started = performance.now();
    const grayCopy = new Float32Array(input.gray);
    const result = await runInWorker(
      workerUrl,
      {
        gray: grayCopy,
        width: input.width,
        height: input.height,
        contacts: snapshotContacts,
        calibration,
        settings,
      },
      {
        signal: current,
        transfer: [grayCopy.buffer],
        errorLabel: "The bitewing overlap worker failed.",
        onProgress: (value, message) => {
          ws.progress.setProgress(value * 0.9, message);
          ws.logLine(message, "info", "technical");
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

    const seconds = (performance.now() - started) / 1000;
    const { summary } = result;
    const maxLabel = result.calibrated && summary.maxOverlapMm !== null
      ? `${summary.maxOverlapMm.toFixed(2)} mm`
      : `${summary.maxOverlapPx.toFixed(1)} px`;
    const invalidLabel = summary.invalidCount > 0 ? `, ${summary.invalidCount} invalid` : "";
    const done =
      `${landmarkReview.statusPrefix}Overlap quantified · ${summary.openCount} open, ${summary.moderateCount} moderate, ` +
      `${summary.severeCount} severe${invalidLabel} (max ${maxLabel})`;

    const nextRun = { ...result, landmarkReview, warnings: record.warnings, record, files };
    if (landmarkReview.hasUntouched) {
      ws.logLine(landmarkReview.warning, "warning", "analysis");
    }
    for (const c of nextRun.contacts) {
      if (c.grade === "invalid") {
        ws.logLine(`${c.pairLabel}: Invalid · ${c.qcNote}`, "warn", "analysis");
        continue;
      }
      const ov = nextRun.calibrated && c.overlapMm !== null
        ? `${c.overlapMm.toFixed(2)} mm`
        : `${c.overlapPx.toFixed(1)} px`;
      const boost = c.intensityBoostRatio !== null ? ` · boost ${c.intensityBoostRatio.toFixed(2)}×` : "";
      ws.logLine(
        `${c.pairLabel}: ${c.gradeLabel} · overlap ${ov} (${c.normalizedByMinPct.toFixed(1)}% min)${boost}`,
        "info",
        "analysis",
      );
    }

    const output = ws.publishRun(nextRun, {
      files,
      provenance: record,
      renderReport: (el, data) => renderOverlapReport(el, data, input.file.name),
      statusMessage: done,
      technicalLog: `Quantified ${summary.contactCount} contacts (${nextRun.width} × ${nextRun.height}, ${nextRun.calibration.kind}) in ${seconds.toFixed(2)} s`,
    });
    ws.setView("overlay");
    updateCalibrationBadge();
    return output;
  } catch (error) {
    ws.clearRun({ resetView: false });
    ws.progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// User events and automation

ws.bindFileInput("imageInput", (files) => loadFiles(files, undefined, { restoreOnError: true }));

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
  ws.clearStaleRun();
  refreshContactOptions();
  viewer.render();
});

$("toothBFdi").addEventListener("change", (event) => {
  const contact = getActiveContact();
  if (!contact) return;
  contact.toothBFdi = Number.parseInt(event.target.value, 10);
  ws.clearStaleRun();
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
  ws.clearStaleRun();
  viewer.render();
});

for (const id of ["axisMode", "calibrationMode", "pixelsPerMm", "knownMm", "bandHalfPx"]) {
  const onParameterChange = () => {
    if (id === "knownMm") {
      const mm = Number($("knownMm").value);
      if (Number.isFinite(mm) && mm > 0) ruler.knownMm = mm;
    }
    ws.clearStaleRun();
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
  ws.clearRun({ resetView: false });
  updateCalibrationBadge();
  viewer.render();
  ws.status("Contact endpoints reset to defaults");
});

$("runButton").addEventListener("click", () => {
  void quantifyOverlap(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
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
});

populateToothSelects();
refreshContactOptions();
syncContactToothSelects();
updateControls();

export default ws.exports({ viewer });
