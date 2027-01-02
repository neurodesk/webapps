// Implant Site Planner: virtual dental implant placement, alveolar ridge dimensions,
// 3D canal/sinus clearance, relative CBCT grey-value summary, and STL export in CBCT.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { imageFiles } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { describeTooth } from "@neurodesk/dental-core/notation";
import {
  assertTotalInputSize,
  extractOrthoSlice,
  sampleVolumeWorld,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import {
  blockCanvasInteractionWhileBusy,
  populateSelect,
} from "@neurodesk/dental-core/landmarks";
import {
  loadCbctVolume,
  mountDentalWorkspace,
  runInWorker,
} from "@neurodesk/dental-core/workspace";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  CLINICAL_EXAMPLE_REFERENCE,
  DEFAULTS,
  EXAMPLE_REFERENCE,
  PERMANENT_FDI_OPTIONS,
  SettingsError,
  matchesClinicalExample,
  matchesPinnedExample,
  mergeAutomationParameters,
  readSettings,
  resolveLandmarksForToothChange,
} from "./config.js";
import {
  computeImplantPose,
  estimateLocalRidgeFrame,
  estimateStarterCrestMm,
  extractPlanningSlices,
} from "./core/implantPlanner.js";
import {
  createImplantPlannerViewer,
  renderSnapshotPngBytes,
} from "./render.js";
import { renderImplantReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let input = null; // { file, sourceFiles, rawBytes, sha256, isReferencePhantom, isClinicalExample, examplePreset, volume }
let crestMm = null;
let hazardMm = null;
let crestIsExamplePreset = false;
let hazardIsExamplePreset = false;
let presetToothFdi = EXAMPLE_REFERENCE.toothFdi;
let axialSliceIndex = 0;
let previewFrame = null;
let previewPose = null;
let previewAxialSlice = null;
let previewCrossSection = null;
let loadSeq = 0;
let runningDone = Promise.resolve();

function makeSupersededError(message = "Superseded by a newer load.") {
  return Object.assign(new DOMException(message, "AbortError"), { superseded: true });
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "CBCT virtual implant planning & 3D clearance",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "plan", label: "Plan", active: true },
      { id: "cross-section", label: "Cross-Section" },
      { id: "axial", label: "Axial" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "CBCT planning view",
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
  canvasId: "canvas",
  defaultView: "plan",
  channels: true,
  SettingsError,
  advancedFields: [
    "taperRatio",
    "subcrestalDepthMm",
    "buccolingualTiltDeg",
    "mesiodistalTiltDeg",
    "boneThreshold",
    "hazardRadiusMm",
  ],
  reportEmptyMessage: "Evaluate the implant plan to view the report",
  resultViewForStage: (stage) => (stage === "annotated" ? "plan" : "report"),
  canSwitchView: (viewId) => {
    if (viewId === "cross-section" && input && !crestMm) {
      ws.status("Place the alveolar crest entry point on the Axial view first");
      return false;
    }
    return true;
  },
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
      },
    );
    assertCurrent();
  },
  onViewChange: (viewId, { showReport }) => {
    if (!showReport) {
      viewer?.setViewMode(viewId);
    }
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

// Populate FDI tooth selector using @neurodesk/dental-core/notation.
populateSelect($("toothFdi"), PERMANENT_FDI_OPTIONS, {
  getValue: (opt) => opt.fdi,
  getLabel: (opt) => opt.label,
  selectedValue: DEFAULTS.toothFdi,
});

function getWindowLevel() {
  const ww = Number($("windowWidth").value);
  const wc = Number($("windowCenter").value);
  return {
    windowWidth: Number.isFinite(ww) && ww >= 200 ? ww : DEFAULTS.windowWidth,
    windowCenter: Number.isFinite(wc) ? wc : DEFAULTS.windowCenter,
  };
}

function formValues() {
  return {
    toothFdi: $("toothFdi").value,
    diameterMm: $("diameterMm").value,
    lengthMm: $("lengthMm").value,
    taperRatio: $("taperRatio").value,
    buccolingualTiltDeg: $("buccolingualTiltDeg").value,
    mesiodistalTiltDeg: $("mesiodistalTiltDeg").value,
    subcrestalDepthMm: $("subcrestalDepthMm").value,
    boneThreshold: $("boneThreshold").value,
    hazardRadiusMm: $("hazardRadiusMm").value,
  };
}

function applyToothLandmarkPolicy(toothFdi) {
  const resolved = resolveLandmarksForToothChange({
    toothFdi,
    crestMm,
    hazardMm,
    crestIsExamplePreset,
    hazardIsExamplePreset,
    presetToothFdi,
  });
  crestMm = resolved.crestMm;
  hazardMm = resolved.hazardMm;
  crestIsExamplePreset = resolved.crestIsExamplePreset;
  hazardIsExamplePreset = resolved.hazardIsExamplePreset;
  return resolved.cleared;
}

function matchExamplePreset(name, sha256) {
  return (
    examples.find(
      (item) =>
        Boolean(item.automation?.parameters) &&
        item.files?.some((f) => f.name === name && f.sha256 === sha256),
    ) ?? null
  );
}

function applyFormSettings(settings, { markAsExamplePreset = false } = {}) {
  $("toothFdi").value = settings.toothFdi;
  $("diameterMm").value = String(settings.diameterMm);
  $("lengthMm").value = String(settings.lengthMm);
  $("taperRatio").value = String(settings.taperRatio);
  $("buccolingualTiltDeg").value = String(settings.buccolingualTiltDeg);
  $("mesiodistalTiltDeg").value = String(settings.mesiodistalTiltDeg);
  $("subcrestalDepthMm").value = String(settings.subcrestalDepthMm);
  $("boneThreshold").value = String(settings.boneThreshold);
  $("hazardRadiusMm").value = String(settings.hazardRadiusMm);
  $("canalCenterlineMode").checked = settings.hazardRadiusMm > 0;
  if (markAsExamplePreset) {
    presetToothFdi = settings.toothFdi;
  } else {
    applyToothLandmarkPolicy(settings.toothFdi);
  }
  if (settings.crestOverrideMm) {
    crestMm = [...settings.crestOverrideMm];
    crestIsExamplePreset = markAsExamplePreset;
    if (input) {
      const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
      axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
    }
  }
  if (settings.hazardOverrideMm) {
    hazardMm = [...settings.hazardOverrideMm];
    hazardIsExamplePreset = markAsExamplePreset;
  }
}

function updateAxialSliceControl() {
  const slider = $("axialSlice");
  const label = $("axialSliceLabel");
  if (!input) {
    slider.min = "0";
    slider.max = "0";
    slider.value = "0";
    label.textContent = "—";
    return;
  }
  const nz = input.volume.dims[2];
  slider.min = "0";
  slider.max = String(Math.max(0, nz - 1));
  slider.value = String(axialSliceIndex);
  const zMm = voxelToWorld(input.volume.affine, 0, 0, axialSliceIndex)[2];
  label.textContent = `${axialSliceIndex + 1}/${nz} (${zMm.toFixed(1)} mm)`;
}

function updateLocationSummary() {
  if (!input) {
    $("location").textContent = "";
    return;
  }
  const crestText = crestMm
    ? `Crest (${crestMm[0].toFixed(1)}, ${crestMm[1].toFixed(1)}, ${crestMm[2].toFixed(1)}) mm`
    : "Crest: not placed";
  const hazardText = hazardMm
    ? `Wall (${hazardMm[0].toFixed(1)}, ${hazardMm[1].toFixed(1)}, ${hazardMm[2].toFixed(1)}) mm`
    : "Wall point: none";
  $("location").textContent = `${crestText} · ${hazardText}`;
}

function rebuildPreviewGeometry() {
  if (!input) {
    previewAxialSlice = null;
    previewCrossSection = null;
    previewFrame = null;
    previewPose = null;
    return;
  }
  const vol = input.volume;
  previewAxialSlice = extractOrthoSlice(vol, "axial", axialSliceIndex);
  updateAxialSliceControl();

  if (!crestMm) {
    previewFrame = null;
    previewPose = null;
    previewCrossSection = null;
    updateLocationSummary();
    return;
  }

  let settings;
  try {
    settings = readSettings(formValues());
  } catch {
    settings = { ...DEFAULTS };
  }
  const toothInfo = describeTooth(Number.parseInt(settings.toothFdi, 10));
  previewFrame = estimateLocalRidgeFrame(vol, crestMm, toothInfo, settings.boneThreshold);
  previewPose = computeImplantPose({
    crestMm,
    frame: previewFrame,
    diameterMm: settings.diameterMm,
    lengthMm: settings.lengthMm,
    taperRatio: settings.taperRatio,
    buccolingualTiltDeg: settings.buccolingualTiltDeg,
    mesiodistalTiltDeg: settings.mesiodistalTiltDeg,
    subcrestalDepthMm: settings.subcrestalDepthMm,
  });
  const slices = extractPlanningSlices(vol, crestMm, previewFrame, previewPose, {
    axialIndex: axialSliceIndex,
  });
  previewCrossSection = slices.crossSection;
  updateLocationSummary();
}

// ---------------------------------------------------------------------------------------------
// Interactive Canvas 2D multiplanar viewer

const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy));

const viewer = createImplantPlannerViewer(canvas, {
  isBusy: ws.isBusy,
  getClickMode: () => $("clickMode").value,
  getState: () => {
    if (!input) return null;
    const currentRun = ws.getRun();
    return {
      volumeMeta: input.volume,
      axialSlice: previewAxialSlice,
      crossSection: currentRun ? currentRun.plan.slices.crossSection : previewCrossSection,
      crestMm,
      hazardMm,
      frame: currentRun ? currentRun.plan.frame : previewFrame,
      pose: currentRun ? currentRun.plan.pose : previewPose,
      ridge: currentRun ? currentRun.plan.ridge : null,
      clearance: currentRun ? currentRun.plan.clearance : null,
      toothFdi: $("toothFdi").value || DEFAULTS.toothFdi,
    };
  },
  onPickWorldMm: ({ worldMm }) => {
    if (ws.isBusy() || !input) return;
    const mode = $("clickMode").value;
    if (mode === "crest") {
      crestMm = worldMm;
      crestIsExamplePreset = false;
      const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
      axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
      ws.clearStaleRun();
      rebuildPreviewGeometry();
      viewer.setSlice("axial", axialSliceIndex);
      updateControls();
      ws.status(
        `Crest entry placed at (${crestMm[0].toFixed(1)}, ${crestMm[1].toFixed(1)}, ${crestMm[2].toFixed(1)}) mm`,
        false,
        "analysis",
      );
    } else if (mode === "hazard") {
      hazardMm = worldMm;
      hazardIsExamplePreset = false;
      ws.clearStaleRun();
      updateLocationSummary();
      viewer.render();
      updateControls();
      ws.status(
        `Superior canal wall / sinus floor placed at (${hazardMm[0].toFixed(1)}, ${hazardMm[1].toFixed(1)}, ${hazardMm[2].toFixed(1)}) mm`,
        false,
        "analysis",
      );
    }
  },
  onHoverWorldMm: ({ worldMm }) => {
    if (!input) return;
    const val = sampleVolumeWorld(input.volume, worldMm[0], worldMm[1], worldMm[2], Number.NaN);
    const valStr = Number.isFinite(val) ? ` · GV ${val.toFixed(0)}` : "";
    $("location").textContent = `(${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm${valStr}`;
  },
  onHoverLeave: () => updateLocationSummary(),
  onAxialSliceChange: (nextIndex) => {
    if (!input) return;
    axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, nextIndex));
    previewAxialSlice = extractOrthoSlice(input.volume, "axial", axialSliceIndex);
    updateAxialSliceControl();
  },
});
ws.onDestroy(() => viewer.destroy());

// ---------------------------------------------------------------------------------------------
// Controls and landmark presets

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);
  for (const id of [
    "imageInput",
    "toothFdi",
    "clickMode",
    "diameterMm",
    "lengthMm",
    "taperRatio",
    "subcrestalDepthMm",
    "buccolingualTiltDeg",
    "mesiodistalTiltDeg",
    "canalCenterlineMode",
    "hazardRadiusMm",
    "boneThreshold",
    "windowWidth",
    "windowCenter",
  ]) {
    $(id).disabled = busy;
  }
  $("axialSlice").disabled = busy || !hasInput;
  $("clearHazardBtn").disabled = busy || !hasInput || !hazardMm;
  $("resetLandmarksBtn").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  $("runButton").disabled = busy || !hasInput || !crestMm;
}

function initializeLandmarksForVolume(
  isReferencePhantom,
  isClinicalExample,
  volume,
  examplePreset = null,
  resetDefaults = false,
) {
  if (isReferencePhantom) {
    if (resetDefaults) applyFormSettings(readSettings(DEFAULTS));
    presetToothFdi = EXAMPLE_REFERENCE.toothFdi;
    $("toothFdi").value = EXAMPLE_REFERENCE.toothFdi;
    $("hazardRadiusMm").value = "0";
    $("canalCenterlineMode").checked = false;
    crestMm = [...EXAMPLE_REFERENCE.crestMm];
    hazardMm = [...EXAMPLE_REFERENCE.hazardMm];
    crestIsExamplePreset = true;
    hazardIsExamplePreset = true;
    const vox = worldToVoxel(volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(volume.dims[2] - 1, Math.round(vox[2])));
  } else if (examplePreset?.automation?.parameters) {
    const preset = readSettings(
      mergeAutomationParameters(DEFAULTS, examplePreset.automation.parameters),
    );
    crestMm = null;
    hazardMm = null;
    crestIsExamplePreset = false;
    hazardIsExamplePreset = false;
    applyFormSettings(preset, { markAsExamplePreset: true });
    if (!crestMm) {
      axialSliceIndex = Math.floor(volume.dims[2] * 0.5);
    }
  } else if (isClinicalExample) {
    if (resetDefaults) applyFormSettings(readSettings(DEFAULTS));
    presetToothFdi = CLINICAL_EXAMPLE_REFERENCE.toothFdi;
    $("toothFdi").value = CLINICAL_EXAMPLE_REFERENCE.toothFdi;
    $("hazardRadiusMm").value = "0";
    $("canalCenterlineMode").checked = false;
    crestMm = estimateStarterCrestMm(volume, DEFAULTS.boneThreshold);
    hazardMm = null;
    crestIsExamplePreset = true;
    hazardIsExamplePreset = false;
    const vox = worldToVoxel(volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(volume.dims[2] - 1, Math.round(vox[2])));
  } else {
    if (resetDefaults) applyFormSettings(readSettings(DEFAULTS));
    presetToothFdi = EXAMPLE_REFERENCE.toothFdi;
    crestMm = null;
    hazardMm = null;
    crestIsExamplePreset = false;
    hazardIsExamplePreset = false;
    axialSliceIndex = Math.floor(volume.dims[2] * 0.5);
  }
}

// ---------------------------------------------------------------------------------------------
// CBCT NIfTI-1 / DICOM loading (supersedes in-flight loads/runs via monotonic loadSeq)

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading CBCT volume…", restoreOnError = true } = {},
) {
  signal?.throwIfAborted();
  const seq = ++loadSeq;
  const superseded = makeSupersededError();
  if (ws.isLoading()) {
    ws.abortLoading(superseded);
  }
  if (ws.isRunning()) {
    ws.cancelAll();
    await runningDone;
    signal?.throwIfAborted();
    if (seq !== loadSeq) throw superseded;
  }

  let operation;
  try {
    operation = ws.beginOperation("load", message, signal);
  } catch (error) {
    if (restoreOnError && seq === loadSeq) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw error;
  }
  const current = operation.signal;
  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (seq !== loadSeq) throw superseded;

    const sourceFiles = Array.from(rawFiles || []);
    const loaded = await loadCbctVolume(sourceFiles, {
      readImageFiles,
      signal: current,
      decode: false,
      computeSha256: false,
      onProgress: (v, msg) => ws.progress.setProgress(v, msg),
      onLog: (msg) => ws.logLine(msg, "info", "technical"),
      emptyMessage: "Choose a 3D CBCT NIfTI volume (.nii/.nii.gz) or a DICOM series.",
    });
    current.throwIfAborted();
    if (seq !== loadSeq) throw superseded;

    const rawBytes = loaded.bytes;
    const workerCopy = rawBytes.slice();
    const decoded = await runInWorker(
      workerUrl,
      { action: "decode", buffer: workerCopy.buffer },
      {
        signal: current,
        transfer: [workerCopy.buffer],
        errorLabel: "The CBCT implant planning worker failed.",
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          ws.progress.setProgress(value * 0.9, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (seq !== loadSeq) throw superseded;

    const hadExamplePreset = Boolean(input?.examplePreset);
    const isReferencePhantom = matchesPinnedExample(loaded.file.name, decoded.sha256);
    const examplePreset = !isReferencePhantom
      ? matchExamplePreset(loaded.file.name, decoded.sha256)
      : null;
    const isClinicalExample =
      !isReferencePhantom &&
      !examplePreset &&
      matchesClinicalExample(loaded.file.name, decoded.sha256);
    input = {
      file: loaded.file,
      sourceFiles,
      rawBytes,
      sha256: decoded.sha256,
      isReferencePhantom,
      isClinicalExample,
      examplePreset,
      volume: decoded.volume,
    };

    initializeLandmarksForVolume(
      isReferencePhantom,
      isClinicalExample,
      decoded.volume,
      examplePreset,
      hadExamplePreset,
    );
    ws.clearRun();
    rebuildPreviewGeometry();
    const wl = getWindowLevel();
    viewer.setWindowLevel({ width: wl.windowWidth, center: wl.windowCenter });
    viewer.setVolume(decoded.volume, { slices: { axial: axialSliceIndex }, notify: false });
    ws.setEmptyStateHidden(true);
    ws.syncCommittedFiles("imageInput", sourceFiles);

    const [nx, ny, nz] = decoded.volume.dims;
    const [sx, sy, sz] = decoded.volume.spacing;
    const refTag = isReferencePhantom
      ? "Reference #46 landmarks loaded"
      : examplePreset && crestMm
        ? `Preset #${presetToothFdi} landmarks loaded`
        : isClinicalExample
          ? `Starter #${CLINICAL_EXAMPLE_REFERENCE.toothFdi} crest guide loaded`
          : "Place crest entry point";
    ws.setFileInfo(
      "fileInfo",
      "dropZone",
      `${loaded.file.name} · ${nx}×${ny}×${nz} · ${sx.toFixed(2)}×${sy.toFixed(2)}×${sz.toFixed(2)} mm · ${refTag}`,
    );
    ws.progress.setProgress(0);

    const readyMsg = isReferencePhantom
      ? `${loaded.file.name} loaded with reference #46 crest & superior canal wall · ready to evaluate`
      : examplePreset && crestMm
        ? `${loaded.file.name} loaded with preset #${presetToothFdi} landmarks · evaluate or click Axial view to adjust`
        : isClinicalExample
          ? `${loaded.file.name} loaded with editable starter #${CLINICAL_EXAMPLE_REFERENCE.toothFdi} crest guide · evaluate or click Axial view to adjust`
          : `${loaded.file.name} loaded · click Axial view to place alveolar crest entry point`;
    ws.status(readyMsg);
    ws.logLine(
      `Loaded ${loaded.file.name} (${nx}×${ny}×${nz}, ${sx.toFixed(2)} mm, ${decoded.volume.affineSource}, sha256=${decoded.sha256.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) throw error;
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) {
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw error;
  } finally {
    if (seq === loadSeq) ws.finishOperation(operation);
    else operation.release();
  }
}

// ---------------------------------------------------------------------------------------------
// Plan evaluation in Web Worker

async function evaluatePlan(signal, rawSettings = formValues(), { automated = false } = {}) {
  if (!input) {
    throw new Error("Load a 3D CBCT NIfTI volume or DICOM series before evaluating an implant plan.");
  }
  const settings = readSettings(rawSettings);
  applyToothLandmarkPolicy(settings.toothFdi);
  if (settings.crestOverrideMm) {
    crestMm = [...settings.crestOverrideMm];
    crestIsExamplePreset = false;
    const vox = worldToVoxel(input.volume.invAffine, crestMm[0], crestMm[1], crestMm[2]);
    axialSliceIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(vox[2])));
  }
  if (settings.hazardOverrideMm) {
    hazardMm = [...settings.hazardOverrideMm];
    hazardIsExamplePreset = false;
  }
  if (!crestMm) {
    throw new Error(
      automated
        ? "Alveolar crest entry landmark is required. Click the CBCT viewer to place the crest entry point (or supply crestMmJson)."
        : "Alveolar crest entry landmark is required. Click the CBCT viewer to place the crest entry point.",
    );
  }

  const evalSeq = loadSeq;
  const operation = ws.beginOperation("run", `Evaluating implant plan on ${input.file.name}…`, signal);
  let resolveRunning;
  runningDone = new Promise((resolve) => {
    resolveRunning = resolve;
  });
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    const crestSnapshot = [...crestMm];
    const hazardSnapshot = hazardMm ? [...hazardMm] : null;
    const axialSnapshot = axialSliceIndex;
    const workerCopy = input.rawBytes.slice();

    const plan = await runInWorker(
      workerUrl,
      {
        action: "evaluate",
        buffer: workerCopy.buffer,
        params: {
          toothFdi: settings.toothFdi,
          diameterMm: settings.diameterMm,
          lengthMm: settings.lengthMm,
          taperRatio: settings.taperRatio,
          buccolingualTiltDeg: settings.buccolingualTiltDeg,
          mesiodistalTiltDeg: settings.mesiodistalTiltDeg,
          subcrestalDepthMm: settings.subcrestalDepthMm,
          boneThreshold: settings.boneThreshold,
          hazardRadiusMm: settings.hazardRadiusMm,
          crestMm: crestSnapshot,
          hazardMm: hazardSnapshot,
          axialIndex: axialSnapshot,
        },
      },
      {
        signal: current,
        transfer: [workerCopy.buffer],
        errorLabel: "The CBCT implant planning worker failed.",
        onProgress: (value, msg) => {
          if (evalSeq !== loadSeq) return;
          ws.progress.setProgress(value * 0.9, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (evalSeq !== loadSeq) {
      throw makeSupersededError("Superseded by a newer input.");
    }

    const { windowWidth, windowCenter } = getWindowLevel();
    const annotatedPngBytes = renderSnapshotPngBytes(plan, { windowWidth, windowCenter });
    const { record, files, csvText } = buildOutputFiles(plan, {
      inputName: input.file.name,
      inputSha256: input.sha256,
      settings,
      annotatedPngBytes,
    });

    previewFrame = plan.frame;
    previewPose = plan.pose;
    previewCrossSection = plan.slices.crossSection;
    previewAxialSlice = plan.slices.axial;
    axialSliceIndex = plan.slices.axial.index;
    updateAxialSliceControl();

    const seconds = (performance.now() - started) / 1000;
    const { summary } = plan;
    const clrStr =
      summary.clearanceMm !== null
        ? `Clearance ${summary.clearanceMm.toFixed(2)} mm (${summary.clearanceLabel})`
        : "Wall point not marked";
    const done = `Plan ready · FDI #${summary.toothFdi} (${summary.diameterMm.toFixed(1)}×${summary.lengthMm.toFixed(1)} mm) · ${clrStr} · Ridge W3 ${summary.width3Mm.toFixed(1)} mm`;

    const pub = ws.publishRun(
      { plan, record, files, csvText },
      {
        files,
        provenance: record,
        renderReport: (el, data) => renderImplantReport(el, data, input.file.name),
        statusMessage: done,
        analysisLog: `${done} · Min walls B ${summary.minBuccalWallMm.toFixed(2)} / L ${summary.minLingualWallMm.toFixed(2)} mm`,
        technicalLog: `Evaluated plan and generated ${summary.stlTriangleCount}-triangle STL in ${seconds.toFixed(2)} s`,
      },
    );

    viewer.setSlice("axial", axialSliceIndex);

    return pub;
  } catch (error) {
    if (evalSeq === loadSeq) {
      ws.clearRun({ resetView: false });
      ws.progress.reset(input ? "Ready" : "Drag and drop files");
    }
    throw error;
  } finally {
    ws.finishOperation(operation);
    resolveRunning();
  }
}

// ---------------------------------------------------------------------------------------------
// User events and WebMCP automation

ws.bindFileInput(
  "imageInput",
  (files) => {
    ws.exampleControl?.cancel();
    const expectedSeq = loadSeq + 1;
    return loadFiles(files, undefined, { restoreOnError: true }).catch((error) => {
      if (expectedSeq !== loadSeq && error?.name === "AbortError") return;
      ws.reportError(error);
    });
  },
  { cancelExample: false },
);

function handleGeometryParamChange() {
  ws.clearStaleRun();
  if (input) {
    rebuildPreviewGeometry();
    viewer.render();
  }
}

function handleToothFdiChange() {
  const fdi = $("toothFdi").value;
  const cleared = applyToothLandmarkPolicy(fdi);
  ws.clearStaleRun();
  if (input) {
    rebuildPreviewGeometry();
    viewer.render();
    updateControls();
    if (cleared) {
      const kindLabel = input.isReferencePhantom ? "reference" : "starter";
      ws.status(
        `Switched to FDI #${fdi}; cleared #${presetToothFdi} ${kindLabel} landmarks — click Axial view to place crest entry`,
        false,
        "analysis",
      );
    }
  }
}

$("toothFdi").addEventListener("input", handleToothFdiChange);
$("toothFdi").addEventListener("change", handleToothFdiChange);

$("canalCenterlineMode").addEventListener("change", () => {
  $("hazardRadiusMm").value = $("canalCenterlineMode").checked
    ? String(EXAMPLE_REFERENCE.canalRadiusMm)
    : "0";
  handleGeometryParamChange();
});

const handleHazardRadiusChange = () => {
  const r = Number($("hazardRadiusMm").value);
  $("canalCenterlineMode").checked = Number.isFinite(r) && r > 0;
  handleGeometryParamChange();
};
$("hazardRadiusMm").addEventListener("input", handleHazardRadiusChange);
$("hazardRadiusMm").addEventListener("change", handleHazardRadiusChange);

for (const id of [
  "diameterMm",
  "lengthMm",
  "taperRatio",
  "subcrestalDepthMm",
  "buccolingualTiltDeg",
  "mesiodistalTiltDeg",
  "boneThreshold",
]) {
  $(id).addEventListener("input", handleGeometryParamChange);
  $(id).addEventListener("change", handleGeometryParamChange);
}

function syncWindowLevel() {
  const wl = getWindowLevel();
  viewer.setWindowLevel({ width: wl.windowWidth, center: wl.windowCenter });
}
for (const id of ["windowWidth", "windowCenter"]) {
  $(id).addEventListener("input", syncWindowLevel);
  $(id).addEventListener("change", syncWindowLevel);
}

$("axialSlice").addEventListener("input", () => {
  if (!input) return;
  axialSliceIndex = Math.max(
    0,
    Math.min(input.volume.dims[2] - 1, Number($("axialSlice").value) || 0),
  );
  previewAxialSlice = extractOrthoSlice(input.volume, "axial", axialSliceIndex);
  updateAxialSliceControl();
  viewer.setSlice("axial", axialSliceIndex);
});

$("clearHazardBtn").addEventListener("click", () => {
  if (!input || !hazardMm) return;
  hazardMm = null;
  hazardIsExamplePreset = false;
  ws.clearStaleRun();
  updateLocationSummary();
  viewer.render();
  updateControls();
  ws.status("Superior canal wall / sinus floor point cleared", false, "analysis");
});

$("resetLandmarksBtn").addEventListener("click", () => {
  if (!input) return;
  if (input.isReferencePhantom || input.isClinicalExample || input.examplePreset) {
    initializeLandmarksForVolume(
      input.isReferencePhantom,
      input.isClinicalExample,
      input.volume,
      input.examplePreset,
    );
  } else {
    crestMm = null;
    hazardMm = null;
    crestIsExamplePreset = false;
    hazardIsExamplePreset = false;
  }
  ws.clearStaleRun();
  rebuildPreviewGeometry();
  viewer.setSlice("axial", axialSliceIndex);
  viewer.resetView();
  updateControls();
  ws.status(
    input.isReferencePhantom
      ? "Landmarks reset to synthetic #46 crest & superior canal wall positions"
      : input.examplePreset
        ? `Landmarks reset to preset #${presetToothFdi} crest & canal wall guides`
        : input.isClinicalExample
          ? `Landmarks reset to starter #${CLINICAL_EXAMPLE_REFERENCE.toothFdi} crest guide`
          : "Landmarks cleared; click Axial view to place crest entry",
    false,
    "analysis",
  );
});

$("zoomInBtn").addEventListener("click", () => viewer.zoomBy(1.25));
$("zoomOutBtn").addEventListener("click", () => viewer.zoomBy(1 / 1.25));
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

$("runButton").addEventListener("click", () => {
  void evaluatePlan(undefined, formValues()).catch(ws.reportError);
});

ws.registerAutomation(
  {
    plan: async ({ inputs, inputDetails, parameters, signal }) => {
      await loadFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal);
      const rawMerged = mergeAutomationParameters(formValues(), parameters);
      const settings = readSettings(rawMerged);
      applyFormSettings(settings);
      rebuildPreviewGeometry();
      viewer.setSlice("axial", axialSliceIndex);
      return evaluatePlan(signal, rawMerged, { automated: true });
    },
  },
  {
    convertDicom: (files, opts) => {
      assertTotalInputSize(files);
      return runDcm2niix(files, opts);
    },
  },
);

updateControls();

export default ws.exports({ viewer });
