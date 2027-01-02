// PA Ceph: interactive posteroanterior (PA) frontal cephalometric tracing and
// Grummons (1987) + Ricketts (1978, 1981) asymmetry analysis in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { formatCalibrationBadge } from "@neurodesk/dental-core/calibration";
import { cloneLandmarks } from "@neurodesk/dental-core/landmarks";
import {
  decodeRadiographBytes,
  grayFloatToRgba,
  readImageFileChecked,
  sha256Hex,
} from "@neurodesk/dental-core/raster";
import { summarizeLandmarkReview } from "@neurodesk/dental-core/viewer2d";
import { generatePaCephPhantom } from "@neurodesk/dental-core/phantomsWave3";
import {
  createRadiographController,
  loadRadiographFile,
  mountDentalWorkspace,
  receiveCbctCephProjection,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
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

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded by a newer load", "AbortError"), { superseded: true });
}

let input = null;
let loadSeq = 0;
let wasPlacingR2 = false;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "PA frontal cephalometry · Grummons & Ricketts asymmetry",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  advancedFields: ["calibrationMode", "pixelsPerMm", "knownMm"],
  reportEmptyMessage: "Compute PA analysis to view the asymmetry report",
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
  initialActiveId: "Cg",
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
    buildPaCephOverlays(landmarks, {
      msrMode: $("msrMode").value,
      viewerLeftIsPatientRight: $("viewerLeftIsPatientRight").checked,
      showTriangles: $("showTriangles").checked,
      width: input.width,
      height: input.height,
      rulerP1,
      rulerP2,
      knownMm,
    }),
  onResetLandmarks: () => initializeLandmarksForInput(input.isPhantom),
  onControlsSync: () => {
    const { rulerP1, rulerP2, rulerPlacementStep } = rad.getRuler();
    if (wasPlacingR2 && rulerP1 && rulerP2 && !rulerPlacementStep) {
      $("calibrationMode").value = "ruler";
    }
    wasPlacingR2 = rulerPlacementStep === "R2";
    updateControls();
  },
});

const { viewer } = rad;

function formValues() {
  const { rulerP1, rulerP2 } = rad.getRuler();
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
  if (settings.knownMm > 0) $("knownMm").value = String(settings.knownMm);
  $("showTriangles").checked = settings.showTriangles;
  rad.setRuler({ p1: settings.rulerP1, p2: settings.rulerP2, step: null });
  rad.applyLandmarkOverrides(settings.landmarkOverrides);
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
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
  $("clearRulerBtn").disabled = busy || !hasInput || !rad.hasActiveRuler();
  $("resetViewBtn").disabled = busy || !hasInput;
  $("runButton").disabled = busy || !hasInput;
}

function initializeLandmarksForInput(isPhantom) {
  if (!input) return;
  rad.setRuler({ p1: null, p2: null, step: null });
  wasPlacingR2 = false;
  if (input.exposure) {
    const preset = input.exposure.automation.parameters;
    rad.setLandmarks(cloneLandmarks(JSON.parse(preset.landmarksJson), LANDMARK_IDS), LANDMARK_IDS);
    $("msrMode").value = preset.msrMode ?? "grummons-z-perp";
    $("viewerLeftIsPatientRight").checked = preset.viewerLeftIsPatientRight;
    $("calibrationMode").value = preset.calibrationMode;
    $("pixelsPerMm").value = String(preset.pixelsPerMm);
  } else if (isPhantom) {
    const ref = getPhantomReference();
    rad.setLandmarks(cloneLandmarks(ref.landmarks, LANDMARK_IDS), LANDMARK_IDS);
    $("msrMode").value = "grummons-z-perp";
    $("viewerLeftIsPatientRight").checked = true;
    $("calibrationMode").value = "manual";
    $("pixelsPerMm").value = String(ref.pxPerMm);
    $("knownMm").value = String(ref.calibrationBarMm);
  } else {
    rad.setLandmarks(
      defaultLandmarksForSize(input.width, input.height, {
        viewerLeftIsPatientRight: $("viewerLeftIsPatientRight").checked,
      }),
      [],
    );
    $("msrMode").value = "grummons-z-perp";
    $("calibrationMode").value = "auto";
    $("pixelsPerMm").value = "0";
  }
  rad.setActiveLandmarkId("Cg");
}

// The pinned exposure stores transmitted intensity. Apply a logarithmic
// display window to the measured pixels without resampling the detector.
async function readHalleExposure(buffer, signal) {
  const { readTiffStack } = await import("@neurodesk/webapp-components/file-io/tiff");
  const { data, width, height, pages } = await readTiffStack(buffer, { signal });
  if (width !== 1750 || height !== 2000 || pages !== 1) throw new Error("Unexpected detector grid");
  const gray = Float32Array.from(data, (value) => Math.log(65535 / Math.max(value, 1)));
  const rgba = grayFloatToRgba(gray, width, height, null, null, 0, 2.2);
  return { width, height, gray, rgba, min: 0, max: 2.2, meta: { format: "tiff" } };
}

async function decodePaFile(file, signal) {
  const halleExample = examples.find(
    (ex) => ex.id === "halle-skull-pa" && ex.files?.[0]?.name === file.name,
  );
  if (!halleExample) {
    return loadRadiographFile(file, { signal });
  }
  signal?.throwIfAborted();
  if (!file.size) throw new Error(`${file.name} is empty.`);
  const bytes = await readImageFileChecked(file);
  signal?.throwIfAborted();
  const sha256 = await sha256Hex(bytes);
  signal?.throwIfAborted();
  const decoded = sha256 === halleExample.files[0].sha256
    ? await readHalleExposure(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), signal)
    : await decodeRadiographBytes(bytes, file.name);
  signal?.throwIfAborted();
  return {
    file,
    bytes,
    sha256,
    ...decoded,
    format: decoded.meta?.format || "image",
  };
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading PA radiograph…", restoreOnError = true, rethrowSuperseded = false } = {},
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

  try {
    const rawFiles = typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    const files = Array.from(rawFiles || []);
    if (files.length !== 1) {
      throw new Error(`Choose one PA frontal cephalogram; this selection has ${files.length} files.`);
    }
    const decoded = await decodePaFile(files[0], current);
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
      return;
    }
    current.throwIfAborted();

    const digest = decoded.sha256;
    const exposure = examples.find(
      ({ files: exFiles, automation }) =>
        Boolean(automation?.parameters?.landmarksJson)
        && exFiles[0].name === decoded.file.name
        && exFiles[0].sha256 === digest,
    );
    const isHalleExposure = exposure?.id === "halle-skull-pa";
    const isPhantom = isVerifiedSyntheticPaPhantom(decoded.file.name, digest);
    input = { ...decoded, isPhantom, exposure };

    initializeLandmarksForInput(isPhantom);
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
      customLabel: isHalleExposure
        ? "isocenter scale · estimated guides · no mandible"
        : exposure
          ? `${Number(exposure.automation.parameters.pixelsPerMm || 0).toFixed(1)} px/mm · estimated guides`
          : isPhantom
            ? "4.0 px/mm (synthetic phantom)"
            : null,
    });
    ws.setFileInfo(
      "fileInfo",
      "dropZone",
      `${input.file.name} · ${input.width} × ${input.height} · ${input.format.toUpperCase()} · ${calBadge}`,
    );
    ws.progress.setProgress(0);

    const readyMsg = isPhantom
      ? `${input.file.name} loaded with ${LANDMARK_IDS.length} verified phantom landmarks (4.0 px/mm) · ready to compute`
      : `${input.file.name} loaded · adjust landmarks and compute PA analysis`;
    ws.status(readyMsg);
    ws.logLine(
      `Loaded ${input.file.name} (${input.width} × ${input.height}, ${input.format}, ${calBadge}, sha256 ${digest.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw makeSupersededError();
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
  if (!input) throw new Error("Load a PA frontal cephalogram before running analysis.");
  const settings = readSettings(rawSettings);
  if (settings.landmarkOverrides) {
    rad.applyLandmarkOverrides(settings.landmarkOverrides);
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
    const frozenInput = {
      name: input.file.name,
      width: input.width,
      height: input.height,
      format: input.format,
      isPhantom: input.isPhantom,
      exposure: input.exposure,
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
      workerUrl,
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
        errorLabel: "The PA cephalometry worker failed.",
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

    if (frozenInput.exposure?.id === "halle-skull-pa") {
      analysis.warnings.push(
        "Halle detector exposure 1251. Initial guides are estimates. Original scale applies only at scanner isocenter. No mandible is present.",
      );
    } else if (frozenInput.exposure) {
      analysis.warnings.push(
        "Initial landmark guides are estimates on the bundled example. Review placement before interpreting asymmetry.",
      );
    }

    const annotatedPngBytes = await rad.captureAnnotatedPngBytes(snapshotLandmarks, snapshotOverlays, {
      signal: current,
    });
    current.throwIfAborted();

    const { record, files, csvText, landmarksPayload } = buildOutputFiles(analysis, {
      inputName: frozenInput.name,
      exposure: frozenInput.exposure,
      width: frozenInput.width,
      height: frozenInput.height,
      format: frozenInput.format,
      landmarks: landmarksSnapshot,
      landmarkReview,
      settings,
      annotatedPngBytes,
    });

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

    const runData = { analysis, landmarks: landmarksSnapshot, landmarkReview, record, files, csvText, landmarksPayload };
    const result = ws.publishRun(runData, {
      files,
      provenance: record,
      renderReport: (el, data) => renderPaCephReport(el, data, frozenInput.name),
      statusMessage: done,
      analysisLog: `${done} · ${analysis.measures.length} measures (${analysis.msrMode})`,
      warnings: analysis.warnings,
      technicalLog: `Computed ${analysis.measures.length} PA measures in ${seconds.toFixed(2)} s (${analysis.calibration.note})`,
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

function syncCalibrationModeFromPixelsPerMm() {
  const val = Number($("pixelsPerMm").value);
  if (Number.isFinite(val) && val > 0) {
    $("calibrationMode").value = "manual";
  } else if ($("calibrationMode").value === "manual") {
    $("calibrationMode").value = "auto";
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

ws.bindSettingsClearOnChange(["msrMode", "viewerLeftIsPatientRight"], () => viewer.render());
$("showTriangles").addEventListener("change", () => viewer.render());
$("calibrationMode").addEventListener("change", () => {
  ws.clearStaleRun();
  if ($("calibrationMode").value === "none") {
    rad.setRuler({ p1: null, p2: null, step: null });
    wasPlacingR2 = false;
  }
  viewer.render();
  updateControls();
});
$("clearRulerBtn").addEventListener("click", () => {
  if ($("calibrationMode").value === "ruler") {
    $("calibrationMode").value = "auto";
  }
});
$("pixelsPerMm").addEventListener("input", syncCalibrationModeFromPixelsPerMm);
$("pixelsPerMm").addEventListener("change", syncCalibrationModeFromPixelsPerMm);

$("runButton").addEventListener("click", () => {
  void computeAnalysis(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
  analyze: async ({ inputs, parameters = {}, signal }) => {
    await loadFiles(Promise.resolve(inputs.image), signal, { rethrowSuperseded: true });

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
});

updateControls();

receiveCbctCephProjection({
  expectedView: "pa",
  isBusy: ws.isBusy,
  hasInput: () => Boolean(input),
  loadFiles: (files) => loadFiles(files),
  getInput: () => input,
  onApplyScale: ({ file, pixelsPerMm }) => {
    $("pixelsPerMm").value = String(pixelsPerMm);
    rad.handlePixelsPerMmChange();
    syncCalibrationModeFromPixelsPerMm();
    $("fileInfo").textContent = `${file.name} · ${pixelsPerMm.toFixed(3)} px/mm (midplane)`;
  },
  onStatus: (msg) => ws.status(msg),
}).catch((error) => ws.status(error.message, true));

export default ws.exports({ viewer });
