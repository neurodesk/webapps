// Bone Level: interactive mesial & distal alveolar bone-level morphometry
// (Schei projection ratio, calibrated CEJ-to-crest mm, angular defect angle,
// and 2018 World Workshop RBL reference categories) in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import {
  calibrationFromPixelsPerMm,
  isCalibrated,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import {
  blockCanvasInteractionWhileBusy,
  cloneLandmarks,
  populateSelect,
} from "@neurodesk/dental-core/landmarks";
import { describeTooth, formatTooth, listPermanentFdi } from "@neurodesk/dental-core/notation";
import { generatePeriapicalBonePhantom } from "@neurodesk/dental-core/phantoms";
import { encodeRgbaToPng } from "@neurodesk/dental-core/raster";
import {
  createRadiographViewer,
  summarizeLandmarkReview,
} from "@neurodesk/dental-core/viewer2d";
import {
  loadRadiographFile,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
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

const PHANTOM_SHA256 = "863210f1cadbe334137b4cb8eaaf8f8cf421b36ca3ccf04fa9e17ddb3d0f27af";
const PERMANENT_FDI = listPermanentFdi();
const CORE_LANDMARK_IDS = LANDMARK_SPECS.filter((s) => s.required).map((s) => s.id);
let cachedPhantomTruth = null;

function getPhantomTruth() {
  if (!cachedPhantomTruth) {
    cachedPhantomTruth = generatePeriapicalBonePhantom().truth;
  }
  return cachedPhantomTruth;
}

let input = null;
let activeLandmarkId = "M_CREST";
let landmarks = {};
let placedLandmarks = new Set();
let baseCalibration = uncalibrated();
let manualScaleOverride = false;
let viewer = null;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Alveolar bone level & Schei % radiographic bone loss",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  defaultView: "radiograph",
  channels: true,
  SettingsError,
  advancedFields: ["physiologicAllowanceMm", "patientAgeYears"],
  reportEmptyMessage: "Run bone level measurement to view the report",
  resultViewForStage: (stage) => (stage === "annotated" ? "radiograph" : "report"),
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
  onClearRun: ({ resetView }) => {
    if (!resetView && ws.getView() !== "report") viewer?.render();
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

// Populate tooth & landmark selectors.
function populateToothSelect(notation, selectedFdi = DEFAULTS.toothFdi) {
  const select = $("toothFdi");
  const current = String(Number(selectedFdi || select.value || DEFAULTS.toothFdi));
  populateSelect(select, PERMANENT_FDI, {
    getValue: (fdi) => String(fdi),
    getLabel: (fdi) => {
      const label = formatTooth(fdi, notation);
      const infoTooth = describeTooth(fdi);
      return notation === "fdi"
        ? `${label} — ${infoTooth.name}`
        : `${label} (FDI ${fdi}) — ${infoTooth.name}`;
    },
    selectedValue: current,
  });
}

populateToothSelect(DEFAULTS.notation, DEFAULTS.toothFdi);
populateSelect($("activeLandmark"), LANDMARK_SPECS, {
  getValue: (spec) => spec.id,
  getLabel: (spec) => spec.label,
  selectedValue: "M_CREST",
});
activeLandmarkId = $("activeLandmark").value;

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
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy, { preventDefault: true }));

viewer = createRadiographViewer(canvas, {
  getLandmarks: () =>
    ws.getView() === "radiograph"
      ? buildViewerLandmarks(landmarks, ws.isRunning() ? null : activeLandmarkId).map((item) => ({
          ...item,
          template: !placedLandmarks.has(item.id),
        }))
      : [],
  getOverlays: () =>
    ws.getView() === "radiograph"
      ? buildViewerOverlays(landmarks, ws.getRun()?.analysis ?? null, currentCalibration())
      : [],
  getActiveLandmarkId: () => (!ws.isBusy() && ws.getView() === "radiograph" ? activeLandmarkId : null),
  onSelectLandmark: (id) => {
    if (ws.isBusy()) return;
    activeLandmarkId = id;
    $("activeLandmark").value = id;
  },
  onMoveLandmark: (id, pt) => {
    if (ws.isBusy()) return;
    landmarks = { ...landmarks, [id]: { x: pt.x, y: pt.y } };
    placedLandmarks.add(id);
    ws.clearStaleRun();
    updateLandmarkSummary();
  },
  onPlacePoint: (id, pt) => {
    if (ws.isBusy()) return;
    landmarks = { ...landmarks, [id]: { x: pt.x, y: pt.y } };
    placedLandmarks.add(id);
    ws.clearStaleRun();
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
ws.onDestroy(() => viewer.destroy());

// ---------------------------------------------------------------------------------------------
// Controls & presets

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
  const busy = ws.isBusy();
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
  $("runButton").disabled = busy || !input;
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
  ws.clearStaleRun();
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
      throw new Error(`Choose one dental radiograph; this selection has ${files.length} files.`);
    }
    const decoded = await loadRadiographFile(files[0], { signal: current });
    const file = decoded.file;
    const hadExamplePreset = Boolean(input?.examplePreset);
    const isSyntheticPhantom = Boolean(PHANTOM_SHA256 && decoded.sha256 === PHANTOM_SHA256);
    const examplePreset = !isSyntheticPhantom ? matchExamplePreset(file.name, decoded.sha256) : null;
    const isPeriapical101 = !isSyntheticPhantom && !examplePreset && isVerifiedPeriapical101(file.name, decoded.sha256);

    input = { ...decoded, isSyntheticPhantom, isPeriapical101, examplePreset };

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

    ws.clearRun();
    viewer.setImage({
      width: decoded.width,
      height: decoded.height,
      gray: decoded.gray,
      rgba: decoded.rgba,
      min: decoded.min,
      max: decoded.max,
    });
    ws.setEmptyStateHidden(true);
    updateLandmarkSummary();
    viewer.render();
    ws.syncCommittedFiles("imageInput", [input.file]);

    const calText = isCalibrated(currentCalibration())
      ? `${currentCalibration().pixelsPerMm.toFixed(2)} px/mm`
      : "uncalibrated";
    ws.setFileInfo(
      "fileInfo",
      "dropZone",
      `${file.name} · ${decoded.width} × ${decoded.height} · ${decoded.format.toUpperCase()} · ${calText}`,
    );
    ws.progress.setProgress(0);
    ws.status(
      isSyntheticPhantom
        ? `${file.name} loaded · phantom markers placed (FDI 46, 10 px/mm)`
        : `${file.name} loaded · adjust markers and measure`,
    );
    ws.logLine(
      `Loaded ${file.name} (${decoded.width} × ${decoded.height}, ${decoded.format}, ${calText})`,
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
  const operation = ws.beginOperation("run", `Measuring ${snapshotInput.file.name}…`, signal);
  if (settings.landmarksOverride) {
    landmarks = { ...landmarks, ...settings.landmarksOverride };
    for (const id of Object.keys(settings.landmarksOverride)) placedLandmarks.add(id);
    updateLandmarkSummary();
  }
  const snapshotLandmarks = cloneLandmarks(landmarks);
  const snapshotCalibration = baseCalibration;
  const snapshotManualScaleOverride = Boolean(overrideScale);

  viewer.render();
  const current = operation.signal;
  ws.clearRun({ resetView: false });
  try {
    const started = performance.now();
    const analysis = await runInWorker(
      workerUrl,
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
        errorLabel: "The bone-level worker failed.",
        onProgress: (value, message) => {
          ws.progress.setProgress(value * 0.85, message);
          ws.logLine(message, "info", "technical");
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
        format: snapshotInput.format,
        landmarkReview,
      },
      annotatedPngBytes,
    );

    const seconds = (performance.now() - started) / 1000;
    const m = analysis.sites.mesial;
    const d = analysis.sites.distal;
    const mPart = m?.status === "complete" ? `M ${m.scheiPercent.toFixed(1)}%` : "M —";
    const dPart = d?.status === "complete" ? `D ${d.scheiPercent.toFixed(1)}%` : "D —";
    const done = `${landmarkReview.statusPrefix}Measurement complete · Tooth ${analysis.tooth.active} · ${mPart} · ${dPart}`;

    const nextRun = { analysis, landmarkReview, record, files };
    const result = ws.publishRun(nextRun, {
      files,
      provenance: record,
      renderReport: (el, data) => renderBoneLevelReport(el, data.analysis, snapshotInput.file.name),
      statusMessage: done,
      analysisLog: `${done} (${analysis.summary.rblBand.band}, ${isCalibrated(analysis.calibration) ? `${analysis.calibration.pixelsPerMm.toFixed(2)} px/mm` : "uncalibrated"})`,
      warnings: analysis.warnings,
      technicalLog: `Completed bone-level worker analysis in ${seconds.toFixed(2)} s`,
    });
    ws.setView("radiograph");
    return result;
  } catch (error) {
    ws.clearRun({ resetView: false });
    ws.progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    ws.finishOperation(operation);
    viewer.render();
  }
}

// ---------------------------------------------------------------------------------------------
// User events and automation

ws.bindFileInput("imageInput", (files) => loadFiles(files, undefined, { restoreOnError: true }));

$("notation").addEventListener("change", () => {
  const currentFdi = Number($("toothFdi").value || DEFAULTS.toothFdi);
  populateToothSelect($("notation").value, currentFdi);
  ws.clearStaleRun();
  updateLandmarkSummary();
});

$("toothFdi").addEventListener("change", () => {
  ws.clearStaleRun();
  updateLandmarkSummary();
});

$("activeLandmark").addEventListener("change", () => {
  activeLandmarkId = $("activeLandmark").value;
  viewer.render();
});

function handleManualScaleEdit() {
  manualScaleOverride = true;
  ws.clearStaleRun();
  updateLandmarkSummary();
  viewer.render();
}

$("pixelsPerMm").addEventListener("input", handleManualScaleEdit);
$("pixelsPerMm").addEventListener("change", handleManualScaleEdit);

for (const id of ["physiologicAllowanceMm", "patientAgeYears"]) {
  $(id).addEventListener("input", () => ws.clearStaleRun());
  $(id).addEventListener("change", () => ws.clearStaleRun());
}

$("resetLandmarksBtn").addEventListener("click", () => {
  resetLandmarksForCurrentInput();
  ws.status("Markers reset");
});

$("clearDefectsBtn").addEventListener("click", () => {
  const next = { ...landmarks };
  delete next.M_DEFECT;
  delete next.D_DEFECT;
  landmarks = next;
  ws.clearStaleRun();
  updateLandmarkSummary();
  viewer.render();
  ws.status("Optional defect markers cleared");
});

$("invertDisplay").addEventListener("change", () => {
  viewer.setWindowLevel({ inverted: $("invertDisplay").checked });
});

$("resetViewBtn").addEventListener("click", () => {
  viewer.resetView();
});

$("runButton").addEventListener("click", () => {
  void measureBoneLevel(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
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
});

updateControls();

export default ws.exports({ viewer });
