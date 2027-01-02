// Canal Curvature: browser-native endodontic root canal curvature (Schneider 1971,
// Weine 1982), Pruett radius (Pruett et al. 1997), and Catmull-Rom working length.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import {
  blockCanvasInteractionWhileBusy,
  cloneLandmarks,
} from "@neurodesk/dental-core/landmarks";
import { generateCurvedCanalPhantom } from "@neurodesk/dental-core/phantoms";
import { encodeRgbaToPng } from "@neurodesk/dental-core/raster";
import {
  createRadiographViewer,
  summarizeLandmarkReview,
} from "@neurodesk/dental-core/viewer2d";
import {
  loadRadiographFile,
  makeToolbarButton,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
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

const PHANTOM_SHA256 = "fe18958f10f3fe1c72768cfedc8941bf6f85ea9a3134af282895c0a9bb12a844";
const CANAL_LANDMARK_IDS = ["orifice", "curveStart", "midCurve", "apex"];
const EXAMPLE_SYNTHETIC_ID = "synthetic-curved-canal";
let cachedPhantomTruth = null;

function getPhantomTruth() {
  if (!cachedPhantomTruth) {
    cachedPhantomTruth = generateCurvedCanalPhantom().truth;
  }
  return cachedPhantomTruth;
}

const invertViewBtn = makeToolbarButton("invertViewBtn", "Invert", { pressed: false });
const resetViewBtn = makeToolbarButton("resetViewBtn", "Reset view");

let input = null;
let landmarks = {};
let initialLandmarks = {};
let placedLandmarks = new Set();
let initialPlacedLandmarks = new Set();
let previewAnalysis = null;
let activeLandmarkId = "midCurve";
let invertedDisplay = false;
let viewer = null;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Endodontic root canal curvature, radius & working length",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  defaultView: "annotated",
  channels: true,
  SettingsError,
  advancedFields: ["pixelsPerMm", "notation", "toothId"],
  reportEmptyMessage: "Measure canal curvature to view the structured report",
  resultViewForStage: (stage) => (stage === "annotated" ? "annotated" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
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
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) viewer?.render();
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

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
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy, {
  preventDefault: true,
  blockPointerMove: true,
  blockKeyboard: true,
}));

viewer = createRadiographViewer(canvas, {
  getLandmarks: () => {
    if (!input || ws.getView() === "radiograph") return [];
    return buildViewerLandmarks(landmarks).map((item) => ({
      ...item,
      template: CANAL_LANDMARK_IDS.includes(item.id) && !placedLandmarks.has(item.id),
    }));
  },
  getOverlays: () => {
    if (!input) return [];
    const show = ws.getView() === "annotated";
    const knownFile = Number($("knownFileLengthMm").value);
    return buildViewerOverlays({
      landmarks,
      analysis: previewAnalysis,
      showAnnotations: show,
      knownFileLengthMm: Number.isFinite(knownFile) && knownFile > 0 ? knownFile : 21,
    });
  },
  getActiveLandmarkId: () => (ws.isBusy() ? null : activeLandmarkId),
  onSelectLandmark: (id) => {
    if (!input || ws.isBusy()) return;
    activeLandmarkId = id;
    $("activeLandmark").value = id;
  },
  onMoveLandmark: (id, pt) => {
    if (!input || ws.isBusy()) return;
    landmarks[id] = { x: pt.x, y: pt.y };
    placedLandmarks.add(id);
    onLandmarksEdited();
  },
  onPlacePoint: (id, pt) => {
    if (!input || ws.isBusy()) return;
    landmarks[id] = { x: pt.x, y: pt.y };
    placedLandmarks.add(id);
    onLandmarksEdited();
  },
  onHover: (hoverPt) => {
    formatLiveLocation(hoverPt);
  },
});
ws.onDestroy(() => viewer.destroy());

function onLandmarksEdited() {
  recomputePreview();
  if (ws.getRun()) {
    ws.clearRun({ resetView: false });
    ws.status("Landmarks updated · click Measure curvature to refresh exports", false, "technical");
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
  if (ws.getRun()) {
    ws.clearRun({ resetView: false });
    ws.status("Calibration settings updated · click Measure curvature to refresh exports", false, "technical");
  } else {
    $("outputSection").open = false;
  }
  updateControls();
  formatLiveLocation();
  viewer.render();
}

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

function updateControls() {
  const busy = ws.isBusy();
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
  invertViewBtn.disabled = busy || !input;
  resetViewBtn.disabled = busy || !input;
  $("resetLandmarksBtn").disabled = busy || !input;
  $("clearFileRefBtn").disabled = busy || !input || !hasFileRefLandmarks();
  $("runButton").disabled = busy || !input || !hasRequiredLandmarks();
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
      throw new Error(`Choose one periapical radiograph; this selection has ${files.length} files.`);
    }
    const decoded = await loadRadiographFile(files[0], { signal: current });
    const file = decoded.file;
    const isPhantomBytes = Boolean(PHANTOM_SHA256 && decoded.sha256 === PHANTOM_SHA256);
    const examplePreset = !isPhantomBytes
      ? examples.find(
          (item) => Boolean(item.automation?.parameters)
            && item.files?.some((f) => f.name === file.name && f.sha256 === decoded.sha256),
        ) ?? null
      : null;
    const isPeriapical101 = !isPhantomBytes && !examplePreset && isVerifiedPeriapical101(file.name, decoded.sha256);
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

    input = { ...decoded, isPeriapical101, examplePreset };
    invertedDisplay = false;
    invertViewBtn.setAttribute("aria-pressed", "false");

    if (presetLandmarks) {
      landmarks = cloneLandmarks(presetLandmarks, LANDMARK_IDS);
      placedLandmarks = new Set(CANAL_LANDMARK_IDS);
    } else if (isPeriapical101) {
      landmarks = cloneLandmarks(CLINICAL_PERIAPICAL_101.landmarks, LANDMARK_IDS);
      placedLandmarks = new Set(CANAL_LANDMARK_IDS);
    } else {
      landmarks = cloneLandmarks(defaultLandmarksForImage(input.width, input.height), LANDMARK_IDS);
      placedLandmarks = new Set();
    }
    initialLandmarks = cloneLandmarks(landmarks, LANDMARK_IDS);
    initialPlacedLandmarks = new Set(placedLandmarks);

    applyFormSettings(
      settingsForLoadedImage({
        currentNotation: $("notation").value || DEFAULTS.notation,
        exampleParameters: examplePreset?.automation?.parameters ?? null,
        presetKnownFileLengthMm,
      }),
    );

    ws.clearRun();
    viewer.setImage({
      width: input.width,
      height: input.height,
      gray: input.gray,
      rgba: input.rgba,
      min: input.min,
      max: input.max,
    });
    recomputePreview();
    ws.setEmptyStateHidden(true);
    viewer.render();
    formatLiveLocation();
    ws.syncCommittedFiles("imageInput", [input.file]);

    const fmt = input.format.toUpperCase();
    ws.setFileInfo("fileInfo", "dropZone", `${file.name} · ${input.width} × ${input.height} · ${fmt}`);
    ws.progress.setProgress(0);

    const hasFileRef = Boolean(landmarks.fileStart && landmarks.fileEnd);
    const calNote = presetLandmarks
      ? hasFileRef
        ? "example landmarks & 21 mm file pre-placed"
        : "example landmarks pre-placed"
      : "default landmarks placed — drag A, B, M, C to canal";
    ws.status(`${file.name} loaded · ${calNote}`);
    ws.logLine(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${fmt}) · ${calNote}`,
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

async function measureCurvature(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a periapical radiograph before measuring curvature.");
  const settings = readSettings(rawSettings);
  const operation = ws.beginOperation("run", `Measuring ${input.file.name}…`, signal);
  const current = operation.signal;
  for (const [id, pt] of Object.entries(settings.landmarkOverrides)) {
    landmarks[id] = { x: pt.x, y: pt.y };
    placedLandmarks.add(id);
  }
  const snapshotInputLandmarks = cloneLandmarks(landmarks, LANDMARK_IDS);
  ws.clearRun({ resetView: false });
  try {
    const started = performance.now();
    const analysis = await runInWorker(
      workerUrl,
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
        errorLabel: "The canal curvature worker failed.",
        onProgress: (value, message) => {
          ws.progress.setProgress(value * 0.85, message);
          ws.logLine(message, "info", "technical");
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

    ws.progress.setProgress(0.92, "Rendering annotated radiograph PNG…");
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

    const seconds = (performance.now() - started) / 1000;
    const rSummary = analysis.pruett.isInfinite
      ? "R ∞"
      : `R ${formatCanalLength(analysis.pruett.radiusMm, analysis.pruett.radiusPx, analysis.calibration, 1)}`;
    const wlSummary = `WL ${formatCanalLength(analysis.lengths.workingLengthMm, analysis.lengths.workingLengthPx, analysis.calibration, 1)}`;
    const done = `${landmarkReview.statusPrefix}Measurement complete · Schneider ${analysis.schneider.angleDeg.toFixed(1)}° · ${rSummary} · ${wlSummary}`;

    const nextRun = Object.freeze({
      analysis,
      landmarkReview,
      settings,
      landmarks: snapshotLandmarks,
      overlays: snapshotOverlays,
      record,
      files,
    });
    const result = ws.publishRun(nextRun, {
      files,
      provenance: record,
      renderReport: (el, data) => renderCurvatureReport(el, data, input.file.name),
      statusMessage: done,
      analysisLog: `Schneider ${analysis.schneider.angleDeg.toFixed(2)}° (${analysis.schneider.category.label}) · Weine ${analysis.weine.angleDeg.toFixed(2)}° · ${rSummary} · ${wlSummary}`,
      warnings: analysis.warnings,
      technicalLog: `Measured ${input.file.name} (${analysis.calibration.kind}) in ${seconds.toFixed(2)} s`,
    });
    ws.setView("annotated");
    formatLiveLocation();
    return result;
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

$("activeLandmark").addEventListener("change", (event) => {
  activeLandmarkId = event.target.value;
  viewer.render();
});

$("resetLandmarksBtn").addEventListener("click", () => {
  if (!input || ws.isBusy()) return;
  landmarks = cloneLandmarks(initialLandmarks, LANDMARK_IDS);
  placedLandmarks = new Set(initialPlacedLandmarks);
  onLandmarksEdited();
  ws.status("Landmarks reset to initial positions", false, "technical");
});

$("clearFileRefBtn").addEventListener("click", () => {
  if (!input || ws.isBusy()) return;
  landmarks.fileStart = null;
  landmarks.fileEnd = null;
  onLandmarksEdited();
  ws.status("Reference file landmarks cleared", false, "technical");
});

for (const id of ["knownFileLengthMm", "pixelsPerMm", "toothId"]) {
  $(id).addEventListener("input", onCalibrationEdited);
  $(id).addEventListener("change", onCalibrationEdited);
}
$("notation").addEventListener("change", onCalibrationEdited);

$("runButton").addEventListener("click", () => {
  void measureCurvature(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
  measure: async ({ inputs, parameters, signal }) => {
    await loadFiles(Promise.resolve(inputs.image), signal, { restoreOnError: true });
    const merged = readSettings({ ...formValues(), ...parameters });
    applyFormSettings(merged);
    return measureCurvature(signal, { ...formValues(), ...parameters });
  },
});

updateControls();

export default ws.exports({ viewer });
