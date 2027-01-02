// CVM Staging: interactive 13-landmark C2–C4 cervical vertebral maturation staging
// (Baccetti, Franchi & McNamara 2005 CS1–CS6; Mito, Sato & Mitani 2002 female CVBA)
// in a browser Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { formatCalibrationBadge } from "@neurodesk/dental-core/calibration";
import { cloneLandmarks } from "@neurodesk/dental-core/landmarks";
import { summarizeLandmarkReview } from "@neurodesk/dental-core/viewer2d";
import { generateCvmCephPhantom } from "@neurodesk/dental-core/phantomsWave3";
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
  PINNED_EXAMPLE,
  SettingsError,
  defaultLandmarksForSize,
  matchesPinnedExample,
  readSettings,
} from "./config.js";
import {
  buildCvmOverlays,
  resolveCalibration,
  viewerLandmarksList,
} from "./core/cvmStaging.js";
import { renderCvmReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const CLINICAL_AARIZ_FILE = examples.find((e) => e.id.startsWith("aariz-clinical-"))?.files?.[0] ?? null;
const CLINICAL_AARIZ_PX_PER_MM = 10;

function isVerifiedAarizClinical(file, digest) {
  return Boolean(
    CLINICAL_AARIZ_FILE
      && file?.name === CLINICAL_AARIZ_FILE.name
      && digest
      && digest === CLINICAL_AARIZ_FILE.sha256,
  );
}

let cachedPhantom = null;
function getPhantomReference() {
  if (!cachedPhantom) cachedPhantom = generateCvmCephPhantom();
  return cachedPhantom;
}

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded by newer load", "AbortError"), { superseded: true });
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
    subtitle: "Cervical vertebral maturation (Baccetti CS1–CS6 & Mito CVBA)",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "overlay", label: "Overlay", active: true },
      { id: "original", label: "Original" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "CVM view",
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
  advancedFields: [
    "pixelsPerMm",
    "knownMm",
    "concavityThresholdMm",
    "concavityThresholdPct",
  ],
  reportEmptyMessage: "Compute CVM stage to view the staging report",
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

const rad = createRadiographController(ws, {
  landmarkDefs: LANDMARK_DEFS,
  landmarkIds: LANDMARK_IDS,
  initialActiveId: "C2p",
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
    buildCvmOverlays(landmarks, {
      analysis: ws.getRun()?.analysis ?? null,
      rulerP1,
      rulerP2,
      knownMm,
    }),
  onResetLandmarks: () => initializeLandmarksForInput(input.isPhantom, input.isAarizClinical),
  onControlsSync: () => updateControls(),
});

const { viewer } = rad;

function formValues() {
  const { rulerP1, rulerP2 } = rad.getRuler();
  return {
    patientSex: $("patientSex").value,
    clinicianStage: $("clinicianStage").value,
    concavityThresholdMm: $("concavityThresholdMm").value,
    concavityThresholdPct: $("concavityThresholdPct").value,
    pixelsPerMm: $("pixelsPerMm").value,
    knownMm: $("knownMm").value,
    rulerP1: rulerP1 ? [rulerP1.x, rulerP1.y] : null,
    rulerP2: rulerP2 ? [rulerP2.x, rulerP2.y] : null,
  };
}

function applyFormSettings(settings) {
  $("patientSex").value = settings.patientSex;
  $("clinicianStage").value = settings.clinicianStage;
  $("concavityThresholdMm").value = String(settings.concavityThresholdMm);
  $("concavityThresholdPct").value = String(settings.concavityThresholdPct);
  $("pixelsPerMm").value = String(settings.pixelsPerMm);
  if (settings.knownMm > 0) $("knownMm").value = String(settings.knownMm);
  rad.setRuler({ p1: settings.rulerP1, p2: settings.rulerP2, step: null });
  rad.applyLandmarkOverrides(settings.landmarkOverrides);
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  for (const id of [
    "imageInput",
    "activeLandmark",
    "patientSex",
    "clinicianStage",
    "pixelsPerMm",
    "knownMm",
    "concavityThresholdMm",
    "concavityThresholdPct",
    "invertRadiograph",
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
  if (isPhantom) {
    const ref = getPhantomReference();
    rad.setLandmarks(cloneLandmarks(ref.landmarks, LANDMARK_IDS), LANDMARK_IDS);
    $("pixelsPerMm").value = String(PINNED_EXAMPLE.pixelsPerMm);
    $("knownMm").value = String(PINNED_EXAMPLE.knownMm);
  } else if (isAarizClinical) {
    rad.setLandmarks(cloneLandmarks(CLINICAL_AARIZ_LANDMARKS, LANDMARK_IDS), LANDMARK_IDS);
    $("pixelsPerMm").value = String(CLINICAL_AARIZ_PX_PER_MM);
  } else {
    rad.setLandmarks(defaultLandmarksForSize(input.width, input.height), []);
    $("pixelsPerMm").value = "0";
  }
  rad.setActiveLandmarkId("C2p");
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading radiograph…", restoreOnError = true, rethrowSuperseded = false } = {},
) {
  if (ws.isRunning()) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? [input.file] : [], { cancelPending: true });
    }
    throw new Error("Wait for the current operation to finish, or cancel it.");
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
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return true;
    }
    return false;
  };

  try {
    const rawFiles = typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (checkSuperseded()) return;
    const files = Array.from(rawFiles || []);
    if (files.length !== 1) {
      throw new Error(`Choose one lateral cephalogram; this selection has ${files.length} files.`);
    }
    const decoded = await loadRadiographFile(files[0], { signal: current });
    if (checkSuperseded()) return;

    const isPhantom = matchesPinnedExample(decoded.file.name, decoded.sha256);
    const isAarizClinical = !isPhantom && isVerifiedAarizClinical(decoded.file, decoded.sha256);
    input = { ...decoded, isPhantom, isAarizClinical };

    initializeLandmarksForInput(isPhantom, isAarizClinical);
    if (isAarizClinical && $("patientSex")) {
      $("patientSex").value = "unspecified";
    }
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
        ? "5.0 px/mm (synthetic truth)"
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
      ? `${input.file.name} loaded with ${LANDMARK_IDS.length} phantom C2–C4 landmarks (5.0 px/mm) · ready to stage`
      : `${input.file.name} loaded · adjust C2–C4 landmarks and compute CVM stage`;
    ws.status(readyMsg);
    ws.logLine(`Loaded ${input.file.name} (${input.width} × ${input.height}, ${input.format}, ${calBadge})`, "info", "technical");
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      if (signal?.aborted) throw error;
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

async function computeStaging(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a lateral cephalogram before running CVM staging.");
  const settings = readSettings(rawSettings);
  if (settings.landmarkOverrides) {
    rad.applyLandmarkOverrides(settings.landmarkOverrides);
    viewer.render();
  }

  const operation = ws.beginOperation("run", `Staging ${input.file.name}…`, signal);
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
        options: {
          patientSex: settings.patientSex,
          clinicianStage: settings.clinicianStage,
          concavityThresholdMm: settings.concavityThresholdMm,
          concavityThresholdPct: settings.concavityThresholdPct,
        },
      },
      {
        signal: current,
        errorLabel: "The CVM staging worker failed.",
        onProgress: (value, message) => {
          ws.progress.setProgress(value * 0.9, message);
          ws.logLine(message, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const landmarkReview = summarizeLandmarkReview(LANDMARK_IDS, rad.getPlacedLandmarks());
    if (landmarkReview.hasUntouched) {
      analysis.warnings.unshift(landmarkReview.warning);
    }

    const snapshotOverlays = buildCvmOverlays(landmarksSnapshot, {
      analysis,
      rulerP1: rulerP1Snapshot,
      rulerP2: rulerP2Snapshot,
      knownMm: knownMmSnapshot,
    });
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
    const { staging, mitoCvba } = analysis;
    const cvbaStr = Number.isFinite(mitoCvba.cvbaYears)
      ? `${mitoCvba.cvbaYears.toFixed(1)} y`
      : "—";
    const calLabel = analysis.calibrated
      ? `${analysis.calibration.pixelsPerMm.toFixed(2)} px/mm`
      : "uncalibrated px";
    const stageQualifier = staging.clinicianConfirmedStage
      ? ` (confirmed · rule ${staging.ruleStage})`
      : staging.ambiguous
        ? " (provisional · ambiguous)"
        : "";
    const done = `${landmarkReview.statusPrefix}CVM staging complete · ${staging.finalStage}${stageQualifier} · Mito CVBA ${cvbaStr} (${calLabel})`;

    const runData = { analysis, landmarks: landmarksSnapshot, landmarkReview, record, files, csvText };
    const result = ws.publishRun(runData, {
      files,
      provenance: record,
      renderReport: (el, data) => renderCvmReport(el, data, input.file.name),
      statusMessage: done,
      analysisLog: `${done} · ${staging.growthTiming}`,
      warnings: analysis.warnings,
      technicalLog: `Computed CVM staging in ${seconds.toFixed(2)} s (${analysis.calibration.note})`,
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

ws.bindSettingsClearOnChange([
  "patientSex",
  "clinicianStage",
  "concavityThresholdMm",
  "concavityThresholdPct",
]);
$("concavityThresholdMm").addEventListener("input", ws.clearStaleRun);
$("concavityThresholdPct").addEventListener("input", ws.clearStaleRun);

$("runButton").addEventListener("click", () => {
  void computeStaging(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
  analyze: async ({ inputs, parameters = {}, signal }) => {
    await loadFiles(Promise.resolve(inputs.image), signal, { rethrowSuperseded: true });
    const currentUi = formValues();
    const mergedRaw = {
      ...currentUi,
      ...(parameters.patientSex !== undefined ? { patientSex: parameters.patientSex } : {}),
      ...(parameters.clinicianStage !== undefined ? { clinicianStage: parameters.clinicianStage } : {}),
      ...(parameters.concavityThresholdMm !== undefined
        ? { concavityThresholdMm: parameters.concavityThresholdMm }
        : {}),
      ...(parameters.concavityThresholdPct !== undefined
        ? { concavityThresholdPct: parameters.concavityThresholdPct }
        : {}),
      ...(parameters.pixelsPerMm !== undefined ? { pixelsPerMm: parameters.pixelsPerMm } : {}),
      ...(parameters.knownMm !== undefined ? { knownMm: parameters.knownMm } : {}),
      ...(parameters.rulerP1 !== undefined ? { rulerP1: parameters.rulerP1 } : {}),
      ...(parameters.rulerP2 !== undefined ? { rulerP2: parameters.rulerP2 } : {}),
      ...(parameters.landmarksJson !== undefined ? { landmarksJson: parameters.landmarksJson } : {}),
    };
    const merged = readSettings(mergedRaw);
    applyFormSettings(merged);
    viewer.render();
    return computeStaging(signal, merged);
  },
});

updateControls();

export default ws.exports({ viewer });
