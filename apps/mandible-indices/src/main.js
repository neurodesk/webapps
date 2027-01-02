// Mandible Indices: bilateral panoramic mandibular cortical & ramus asymmetry radiomorphometry
// in a browser Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import {
  calibrationFromPixelsPerMm,
  isCalibrated,
} from "@neurodesk/dental-core/calibration";
import {
  blockCanvasInteractionWhileBusy,
  cloneLandmarks,
} from "@neurodesk/dental-core/landmarks";
import { generatePanoramicPhantom } from "@neurodesk/dental-core/phantoms";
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

const PHANTOM_SHA256 = "905284549795aafdec2fcd7e9263b371e8e9ae3e99bd111f48027ad53c7302f8";

let input = null;
let landmarks = {};
let placedLandmarks = new Set();
let activeLandmarkId = LANDMARK_IDS[0];
let viewer = null;

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Panoramic mandibular cortical & Co–Go ramus height asymmetry indices",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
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
  advancedSectionId: "calibrationSection",
  advancedFields: ["pixelsPerMm"],
  SettingsError,
  reportEmptyMessage: "Compute indices to view the mandible report",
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
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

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

function invalidateRun() {
  if (!ws.getRun()) return;
  ws.clearRun();
  ws.progress.setProgress(0);
  ws.status("Inputs changed · compute indices to update results");
}

// ---------------------------------------------------------------------------------------------
// Interactive 2D radiograph viewer

const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy, {
  preventDefault: true,
  blockKeyboard: true,
}));

viewer = createRadiographViewer(canvas, {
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
      run: ws.getRun(),
      tokens: viewerTokens(),
    }),
  getActiveLandmarkId: () => (ws.isBusy() ? null : activeLandmarkId),
  onSelectLandmark: (id) => {
    if (ws.isBusy()) return;
    activeLandmarkId = id;
    refreshLandmarkSelectLabels();
    viewer.render();
  },
  onMoveLandmark: (id, pt) => {
    if (ws.isBusy()) return;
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
    if (ws.isBusy()) return;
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
ws.onDestroy(() => viewer.destroy());

// ---------------------------------------------------------------------------------------------
// Controls & presets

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
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  const hasLandmarks = Object.keys(landmarks).length > 0;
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
  $("runButton").disabled = busy || !hasInput || !hasLandmarks;
}

function applyInitialLandmarksForFile(isSyntheticOpg, width, height, isClinicalSts2d = false, examplePreset = null) {
  if (isSyntheticOpg) {
    const { truth } = generatePanoramicPhantom();
    landmarks = cloneLandmarks(truth.landmarks, LANDMARK_IDS);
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
    landmarks = cloneLandmarks(CLINICAL_STS2D_OPG.landmarks, LANDMARK_IDS);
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
      throw new Error(`Choose one panoramic radiograph; this selection has ${files.length} files.`);
    }
    const decoded = await loadRadiographFile(files[0], { signal: current });
    const file = decoded.file;
    const isSyntheticOpg = Boolean(PHANTOM_SHA256 && decoded.sha256 === PHANTOM_SHA256);
    const examplePreset = !isSyntheticOpg
      ? examples.find(
          (item) => Boolean(item.automation?.parameters)
            && item.files?.some((f) => f.name === file.name && f.sha256 === decoded.sha256),
        ) ?? null
      : null;
    const isClinicalSts2d = !isSyntheticOpg && !examplePreset && isVerifiedClinicalSts2dOpg(file.name, decoded.sha256);

    input = { ...decoded, isSyntheticOpg, isClinicalSts2d, examplePreset };
    $("autoRefineCortex").checked = false;
    $("mciRight").value = "unscored";
    $("mciLeft").value = "unscored";
    $("windowCenter").value = "0.5";
    $("windowWidth").value = "1";
    $("invertGray").checked = false;
    $("pixelsPerMm").value = isCalibrated(decoded.calibration)
      ? String(Number(decoded.calibration.pixelsPerMm.toFixed(4)))
      : "0";

    const usedPhantomTruth = applyInitialLandmarksForFile(
      isSyntheticOpg,
      decoded.width,
      decoded.height,
      isClinicalSts2d,
      examplePreset,
    );
    activeLandmarkId = LANDMARK_IDS[0];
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
    refreshLandmarkSelectLabels();
    viewer.render();
    ws.syncCommittedFiles("imageInput", [input.file]);

    const fmt = input.format.toUpperCase();
    const scaleNote = Number($("pixelsPerMm").value) > 0 ? ` · ${$("pixelsPerMm").value} px/mm` : "";
    ws.setFileInfo("fileInfo", "dropZone", `${file.name} · ${input.width} × ${input.height} · ${fmt}${scaleNote}`);
    ws.progress.setProgress(0);
    ws.status(
      usedPhantomTruth
        ? `${file.name} loaded with 10 synthetic phantom landmarks (3.0 px/mm) · ready`
        : `${file.name} loaded · adjust 10 bilateral landmarks and compute indices`,
    );
    ws.logLine(
      `Loaded ${file.name} (${input.width} × ${input.height}, ${fmt}${usedPhantomTruth ? ", synthetic OPG phantom truth pre-placed" : ""})`,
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
  if (landmarkOverrides || settings.landmarksJson) {
    const parsed = normalizeLandmarks(landmarkOverrides ?? settings.landmarksJson, {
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

  const operation = ws.beginOperation("run", `Computing mandible indices for ${input.file.name}…`, signal);
  const current = operation.signal;
  ws.clearRun();

  const snapshotInputLandmarks = cloneLandmarks(landmarks, LANDMARK_IDS);

  try {
    const started = performance.now();
    const grayCopy = new Float32Array(input.gray);
    const result = await runInWorker(
      workerUrl,
      {
        gray: grayCopy,
        width: input.width,
        height: input.height,
        landmarks: snapshotInputLandmarks,
        calibration: input.calibration,
        settings,
      },
      {
        signal: current,
        transfer: [grayCopy.buffer],
        errorLabel: "The mandible indices worker failed.",
        onProgress: (value, message) => {
          ws.progress.setProgress(value * 0.9, message);
          ws.logLine(message, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    // Update displayed landmarks if auto-refinement adjusted MC_IN / MC_OUT (cloned from run snapshot)
    if (settings.autoRefineCortex) {
      landmarks = cloneLandmarks(result.landmarks, LANDMARK_IDS);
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
        format: input.format,
        landmarkReview,
      },
      annotatedBytes,
    );

    const seconds = (performance.now() - started) / 1000;
    const s = result.summary;
    const unit = s.unit;
    const rMi = Number.isFinite(s.right.mentalIndex) ? `${s.right.mentalIndex.toFixed(2)} ${unit}` : "—";
    const lMi = Number.isFinite(s.left.mentalIndex) ? `${s.left.mentalIndex.toFixed(2)} ${unit}` : "—";
    const habets = Number.isFinite(s.bilateral.habetsSignedPct)
      ? `${s.bilateral.habetsSignedPct >= 0 ? "+" : ""}${s.bilateral.habetsSignedPct.toFixed(2)}%`
      : "—";
    const done = `${landmarkReview.statusPrefix}Indices ready · Right MI ${rMi}, Left MI ${lMi}, Ramus height asymmetry (Co–Go, Habets-type index) ${habets}`;

    const nextRun = { ...result, landmarkReview, record, profilesPayload, csvText, files };
    const output = ws.publishRun(nextRun, {
      files,
      provenance: record,
      renderReport: (el, data) => renderMandibleReport(el, data, input.file.name),
      statusMessage: done,
      analysisLog: `${LATERALITY.R.label}: MI=${rMi}, PMI=${s.right.pmi?.toFixed(3) ?? "—"}, MCI=${s.right.mciClass} | ${LATERALITY.L.label}: MI=${lMi}, PMI=${s.left.pmi?.toFixed(3) ?? "—"}, MCI=${s.left.mciClass} | Ramus height asymmetry (Co–Go, Habets-type index)=${habets} (|${s.bilateral.habetsAbsPct?.toFixed(2) ?? "—"}%|)`,
      warnings: nextRun.warnings,
      technicalLog: `Computed ${nextRun.measures.length} measures (autoRefineCortex=${settings.autoRefineCortex}, scale=${settings.pixelsPerMm} px/mm) in ${seconds.toFixed(2)} s`,
    });
    viewer.render();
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

$("activeLandmark").addEventListener("change", (event) => {
  activeLandmarkId = event.target.value;
  viewer.render();
});

$("defaultLandmarksBtn").addEventListener("click", () => {
  if (!input || ws.isBusy()) return;
  applyInitialLandmarksForFile(
    Boolean(input.isSyntheticOpg),
    input.width,
    input.height,
    Boolean(input.isClinicalSts2d),
    input.examplePreset ?? null,
  );
  activeLandmarkId = LANDMARK_IDS[0];
  ws.clearRun();
  refreshLandmarkSelectLabels();
  updateControls();
  viewer.render();
  ws.status("Placed 10 default bilateral landmarks");
});

$("clearLandmarksBtn").addEventListener("click", () => {
  if (!input || ws.isBusy()) return;
  landmarks = {};
  placedLandmarks = new Set();
  activeLandmarkId = LANDMARK_IDS[0];
  ws.clearRun();
  refreshLandmarkSelectLabels();
  updateControls();
  viewer.render();
  ws.status("Cleared landmarks");
});

for (const id of ["autoRefineCortex", "mciRight", "mciLeft"]) {
  $(id).addEventListener("change", invalidateRun);
}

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

$("runButton").addEventListener("click", () => {
  void computeIndices(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation({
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
});

refreshLandmarkSelectLabels();
updateControls();

export default ws.exports({ viewer });
