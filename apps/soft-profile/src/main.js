// Soft Profile: interactive lateral soft-tissue facial profile tracing and
// orthodontic analysis (Ricketts, Steiner, Holdaway, Merrifield) in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { formatCalibrationBadge } from "@neurodesk/dental-core/calibration";
import { cloneLandmarks } from "@neurodesk/dental-core/landmarks";
import { summarizeLandmarkReview } from "@neurodesk/dental-core/viewer2d";
import { generateSoftProfilePhantom } from "@neurodesk/dental-core/phantomsWave3";
import {
  createRadiographController,
  loadRadiographFile,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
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

const CLINICAL_AARIZ_FILE = examples.find((e) => e.id.startsWith("aariz-clinical-"))?.files?.[0] ?? null;
const CLINICAL_AARIZ_PX_PER_MM = 10;
const OVERLAY_CHECKBOX_IDS = [
  "showContour",
  "showELine",
  "showSLine",
  "showHLine",
  "showZLine",
];

function isVerifiedAarizClinical(file, digest) {
  return Boolean(
    CLINICAL_AARIZ_FILE
      && file?.name === CLINICAL_AARIZ_FILE.name
      && digest
      && digest === CLINICAL_AARIZ_FILE.sha256,
  );
}

function isVerifiedPhantom(file, digest) {
  return (
    typeof file?.name === "string"
    && file.name.toLowerCase() === PHANTOM_FILENAME
    && Boolean(PHANTOM_SHA256)
    && digest === PHANTOM_SHA256
  );
}

let cachedPhantomLandmarks = null;
function getPhantomLandmarks() {
  if (!cachedPhantomLandmarks) cachedPhantomLandmarks = generateSoftProfilePhantom().landmarks;
  return cachedPhantomLandmarks;
}

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded by newer image", "AbortError"), { superseded: true });
}

let input = null;
let loadSeq = 0;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Soft-tissue facial profile analysis (Holdaway, Ricketts, Steiner, Merrifield)",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  advancedFields: ["pixelsPerMm", "knownMm"],
  reportEmptyMessage: "Compute analysis to view the soft-tissue profile report",
  resultViewForStage: (stage) => (stage === "tracing" ? "overlay" : "report"),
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
      {
        message: `Loading ${example.label}…`,
        restoreOnError: true,
        rethrowSuperseded: true,
      },
    );
    assertCurrent();
  },
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) rad?.viewer.render();
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

function overlayOptions() {
  return {
    showContour: $("showContour").checked,
    showELine: $("showELine").checked,
    showSLine: $("showSLine").checked,
    showHLine: $("showHLine").checked,
    showZLine: $("showZLine").checked,
  };
}

const rad = createRadiographController(ws, {
  landmarkDefs: LANDMARK_DEFS.map((d) => ({
    ...d,
    selectLabel: `${d.symbol} (${d.id}) — ${d.name}`,
  })),
  landmarkIds: LANDMARK_IDS,
  initialActiveId: "Pn",
  workerUrl,
  resolveCalibrationFn: resolveCalibration,
  getInput: () => input,
  getViewerLandmarks: ({ landmarks, placedLandmarks, rulerP1, rulerP2, rulerPlacementStep }) =>
    viewerLandmarksList(landmarks, {
      rulerP1,
      rulerP2,
      showRuler: Boolean(rulerPlacementStep),
    }).map((item) => ({
      ...item,
      template: LANDMARK_IDS.includes(item.id) && !placedLandmarks.has(item.id),
    })),
  getViewerOverlays: ({ landmarks, rulerP1, rulerP2, knownMm }) =>
    buildSoftProfileOverlays(landmarks, {
      ...overlayOptions(),
      rulerP1,
      rulerP2,
      knownMm,
    }),
  onLandmarkMoved: (id) => {
    if (SKELETAL_IDS.includes(id) && $("omitSkeletal").checked) {
      $("omitSkeletal").checked = false;
    }
  },
  onResetLandmarks: () => initializeLandmarksForInput(input.isPhantom, input.isAarizClinical),
  onControlsSync: () => updateControls(),
});

const { viewer } = rad;

function formValues() {
  const { rulerP1, rulerP2 } = rad.getRuler();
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
  const currentMap = rad.getLandmarks();
  if (omitSkeletal) {
    for (const id of SKELETAL_IDS) delete currentMap[id];
  } else {
    const fallback = input.isPhantom
      ? getPhantomLandmarks()
      : input.isAarizClinical
        ? CLINICAL_AARIZ_LANDMARKS
        : defaultLandmarksForSize(input.width, input.height, { includeSkeletal: true });
    for (const id of SKELETAL_IDS) {
      if (!currentMap[id] && fallback[id]) {
        currentMap[id] = { x: Number(fallback[id].x), y: Number(fallback[id].y) };
      }
    }
  }
}

function applyLandmarkOverrides(overrides) {
  if (!overrides) return;
  const currentMap = rad.getLandmarks();
  const placed = rad.getPlacedLandmarks();
  const toSet = {};
  for (const [id, pt] of Object.entries(overrides)) {
    if (pt === null) {
      delete currentMap[id];
      placed.delete(id);
    } else {
      toSet[id] = pt;
    }
  }
  rad.applyLandmarkOverrides(toSet);
}

function applyFormSettings(settings) {
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  if (settings.knownMm > 0) $("knownMm").value = String(settings.knownMm);
  $("omitSkeletal").checked = Boolean(settings.omitSkeletal);
  applySkeletalMode(settings.omitSkeletal);
  rad.setRuler({ p1: settings.rulerP1, p2: settings.rulerP2, step: null });
  applyLandmarkOverrides(settings.landmarkOverrides);
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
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
  $("clearRulerBtn").disabled = busy || !hasInput || !rad.hasActiveRuler();
  $("resetViewBtn").disabled = busy || !hasInput;
  $("runButton").disabled = busy || !hasInput;
}

function initializeLandmarksForInput(isPhantom, isAarizClinical = false) {
  if (!input) return;
  rad.setRuler({ p1: null, p2: null, step: null });
  const omitSkeletal = $("omitSkeletal").checked;
  if (isPhantom) {
    const map = cloneLandmarks(getPhantomLandmarks(), LANDMARK_IDS);
    if (omitSkeletal) {
      for (const id of SKELETAL_IDS) delete map[id];
    }
    rad.setLandmarks(map, Object.keys(map));
    $("pixelsPerMm").value = String(PHANTOM_PX_PER_MM);
    $("knownMm").value = String(PHANTOM_BAR_MM);
  } else if (isAarizClinical) {
    const map = cloneLandmarks(CLINICAL_AARIZ_LANDMARKS, LANDMARK_IDS);
    if (omitSkeletal) {
      for (const id of SKELETAL_IDS) delete map[id];
    }
    rad.setLandmarks(map, Object.keys(map));
    $("pixelsPerMm").value = String(CLINICAL_AARIZ_PX_PER_MM);
  } else {
    rad.setLandmarks(
      defaultLandmarksForSize(input.width, input.height, { includeSkeletal: !omitSkeletal }),
      [],
    );
    $("pixelsPerMm").value = "0";
  }
  rad.setActiveLandmarkId("Pn");
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading profile image…", restoreOnError = true, rethrowSuperseded = false } = {},
) {
  if (ws.isRunning()) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw new Error("Wait for the current analysis to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  const seq = ++loadSeq;
  if (ws.isLoading()) {
    ws.abortLoading(makeSupersededError());
  }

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

  const checkSuperseded = () => {
    if (seq !== loadSeq) throw makeSupersededError();
    current.throwIfAborted();
  };

  try {
    const rawFiles = typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    checkSuperseded();
    const files = Array.from(rawFiles || []);
    if (files.length !== 1) {
      throw new Error(`Choose one lateral profile image; this selection has ${files.length} files.`);
    }
    const decoded = await loadRadiographFile(files[0], { signal: current });
    checkSuperseded();

    const isPhantom = isVerifiedPhantom(decoded.file, decoded.sha256);
    const isAarizClinical = !isPhantom && isVerifiedAarizClinical(decoded.file, decoded.sha256);
    input = { ...decoded, isPhantom, isAarizClinical };

    $("omitSkeletal").checked = false;
    initializeLandmarksForInput(isPhantom, isAarizClinical);
    $("invertRadiograph").checked = false;
    ws.clearRun();
    viewer.setImage({
      width: input.width,
      height: input.height,
      gray: input.gray,
      rgba: input.rgba,
      min: input.min,
      max: input.max,
    });
    ws.setEmptyStateHidden(true);
    ws.syncCommittedFiles("imageInput", [input.file]);

    const calBadge = formatCalibrationBadge(input.calibration, {
      customLabel: isPhantom
        ? `${PHANTOM_PX_PER_MM.toFixed(1)} px/mm (synthetic phantom)`
        : isAarizClinical
          ? "10.0 px/mm (Aariz clinical)"
          : null,
    });
    ws.setFileInfo(
      "fileInfo",
      "dropZone",
      `${input.file.name} · ${input.width} × ${input.height} · ${input.format.toUpperCase()} · ${calBadge}`,
    );
    ws.progress.setProgress(0);

    const readyMsg = isPhantom
      ? `${input.file.name} loaded with ${LANDMARK_IDS.length} phantom landmarks (${PHANTOM_PX_PER_MM.toFixed(1)} px/mm) · ready to compute`
      : `${input.file.name} loaded · adjust landmarks and compute analysis`;
    ws.status(readyMsg);
    ws.logLine(`Loaded ${input.file.name} (${input.width} × ${input.height}, ${input.format}, ${calBadge})`, "info", "technical");
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) {
        throw error?.name === "AbortError" ? error : makeSupersededError();
      }
      return;
    }
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    throw error;
  } finally {
    if (seq === loadSeq) ws.finishOperation(operation);
    else operation.release();
  }
}

async function computeAnalysis(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a lateral profile image before running analysis.");
  const settings = readSettings(rawSettings);
  if (settings.omitSkeletal) applySkeletalMode(true);
  if (settings.landmarkOverrides) {
    applyLandmarkOverrides(settings.landmarkOverrides);
    viewer.render();
  }

  const operation = ws.beginOperation("run", `Analyzing ${input.file.name}…`, signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    const landmarksSnapshot = cloneLandmarks(rad.getLandmarks(), LANDMARK_IDS);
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
      workerUrl,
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
        errorLabel: "The soft-profile worker failed.",
        onProgress: (value, message) => {
          ws.progress.setProgress(value * 0.9, message);
          ws.logLine(message, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const activeIds = LANDMARK_IDS.filter((id) => Boolean(landmarksSnapshot[id]));
    const landmarkReview = summarizeLandmarkReview(activeIds, rad.getPlacedLandmarks());
    if (landmarkReview.hasUntouched) {
      analysis.warnings.unshift(landmarkReview.warning);
    }

    const tracingPngBytes = await rad.captureAnnotatedPngBytes(snapshotLandmarks, snapshotOverlays, {
      signal: current,
    });
    current.throwIfAborted();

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

    const runData = { analysis, landmarks: landmarksSnapshot, landmarkReview, record, files, csvText };
    const result = ws.publishRun(runData, {
      files,
      provenance: record,
      renderReport: (el, data) => renderSoftProfileReport(el, data, input.file.name),
      statusMessage: done,
      analysisLog: `${done} · ${analysis.measures.length} measures`,
      warnings: analysis.warnings,
      technicalLog: `Computed ${analysis.measures.length} measures in ${seconds.toFixed(2)} s (${analysis.calibration.note})`,
    });
    viewer.render();
    return result;
  } catch (error) {
    ws.clearRun({ resetView: false });
    ws.progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

ws.bindFileInput(
  "imageInput",
  (files) => {
    if (!ws.isRunning()) ws.exampleControl?.cancel();
    return loadFiles(files, undefined, { restoreOnError: true, rethrowSuperseded: false });
  },
  { cancelExample: false },
);

$("omitSkeletal").addEventListener("change", () => {
  applySkeletalMode($("omitSkeletal").checked);
  ws.clearStaleRun();
  viewer.render();
  ws.status(
    $("omitSkeletal").checked
      ? "Skeletal landmarks omitted (profile photo mode)"
      : "Skeletal landmarks restored (FH enabled)",
    false,
    "analysis",
  );
});

for (const id of OVERLAY_CHECKBOX_IDS) {
  $(id).addEventListener("change", () => viewer.render());
}

$("runButton").addEventListener("click", () => {
  void computeAnalysis(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
  analyze: async ({ inputs, parameters = {}, signal }) => {
    await loadFiles(Promise.resolve(inputs.image), signal, { rethrowSuperseded: true });
    const currentForm = formValues();
    const mergedInput = {
      ...currentForm,
      ...(parameters.pixelsPerMm !== undefined ? { pixelsPerMm: parameters.pixelsPerMm } : {}),
      ...(parameters.knownMm !== undefined ? { knownMm: parameters.knownMm } : {}),
      ...(parameters.rulerP1 !== undefined ? { rulerP1: parameters.rulerP1 } : {}),
      ...(parameters.rulerP2 !== undefined ? { rulerP2: parameters.rulerP2 } : {}),
      ...(parameters.omitSkeletal !== undefined ? { omitSkeletal: parameters.omitSkeletal } : {}),
      ...(parameters.landmarksJson !== undefined ? { landmarksJson: parameters.landmarksJson } : {}),
    };
    const merged = readSettings(mergedInput);
    applyFormSettings(merged);
    viewer.render();
    return computeAnalysis(signal, merged);
  },
});

updateControls();

export default ws.exports({ viewer });
