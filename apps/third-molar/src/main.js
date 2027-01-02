// Third Molar Risk: interactive 3D CBCT impaction analysis, oblique reslicing,
// 3D mandibular canal clearance, and Rood & Shehab 7-sign checklist in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { assertTotalInputSize, worldToVoxel } from "@neurodesk/dental-core/volume3d";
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
  CANAL_PICKER_ID,
  DEFAULTS,
  POINT_LANDMARK_DEFS,
  POINT_LANDMARK_IDS,
  SYNTHETIC_EXAMPLE_LANDMARKS,
  SettingsError,
  cloneLandmarks,
  createEmptyLandmarks,
  isPinnedSyntheticExample,
  mergeParameters,
  readSettings,
  resolveLandmarksForToothFdi,
} from "./config.js";
import { createThirdMolarViewer, renderAnnotatedSnapshotPng } from "./viewer.js";
import { renderRiskReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let input = null; // { file, sourceFiles, volume, sha256, isPinnedExample, presetToothFdi }
let landmarks = createEmptyLandmarks();
let fromPinnedPreset = false;
let activeLandmarkId = POINT_LANDMARK_IDS[0];
let loadSeq = 0;

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded", "AbortError"), { superseded: true });
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "CBCT impaction & mandibular canal proximity",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "mpr", label: "MPR", active: true },
      { id: "oblique", label: "Oblique" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "CBCT view",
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
  defaultView: "mpr",
  channels: true,
  SettingsError,
  advancedFields: ["canalRadiusMm", "windowWidth", "windowCenter"],
  reportEmptyMessage: "Run Analyze Third Molar to view oblique slices and assessment report",
  resultViewForStage: (stage) => (stage === "annotated" ? "oblique" : "report"),
  canSwitchView: (viewId) => {
    if (viewId === "oblique" && !ws.getRun()) {
      ws.status("Run Analyze Third Molar to view oblique slices and assessment report");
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
        replaceInFlight: true,
      },
    );
    assertCurrent();
  },
  onViewChange: (viewId, { showReport }) => {
    if (!showReport) {
      const currentRun = ws.getRun();
      viewer?.setMode(viewId === "oblique" && currentRun ? "oblique" : "mpr", currentRun);
    }
  },
  onClearRun: ({ resetView }) => {
    if (!resetView && ws.getView() === "oblique") {
      ws.setView("mpr");
    } else {
      viewer?.setMode("mpr", null);
    }
  },
  onBusyChange: () => updateControls(),
});

const { $ } = ws;

function reportError(error) {
  if (error instanceof SettingsError && error.field === "roodSection") {
    $("roodSection").open = true;
  }
  ws.reportError(error);
}

// Populate the 3D landmark picker dropdown (9 anatomical landmarks + canal centerline point).
const activeLandmarkSelect = $("activeLandmark");
populateSelect(
  activeLandmarkSelect,
  [
    ...POINT_LANDMARK_DEFS.map((def) => ({ id: def.id, label: `${def.short} — ${def.name}` })),
    { id: CANAL_PICKER_ID, label: "IAN — Append mandibular canal point" },
  ],
  { selectedValue: POINT_LANDMARK_IDS[0] },
);

function getSelectedRoodSignIds() {
  return [...document.querySelectorAll("input[data-rood-sign]")]
    .filter((el) => el.checked)
    .map((el) => el.dataset.roodSign);
}

function setSelectedRoodSignIds(ids) {
  const active = new Set(ids || []);
  for (const el of document.querySelectorAll("input[data-rood-sign]")) {
    el.checked = active.has(el.dataset.roodSign);
  }
}

function updateLandmarkSummary() {
  let placed = 0;
  for (const id of POINT_LANDMARK_IDS) {
    if (landmarks[id]) placed++;
  }
  const canalCount = landmarks.canalPointsMm.length;
  $("landmarkStatus").textContent = `${placed} / ${POINT_LANDMARK_IDS.length} landmarks · ${canalCount} canal pts`;
}

function syncSliceSliders(slices) {
  if (!input || !slices) return;
  $("sliceSagittal").value = String(slices.sagittal);
  $("sliceCoronal").value = String(slices.coronal);
  $("sliceAxial").value = String(slices.axial);
  $("sliceSagittalVal").textContent = String(slices.sagittal);
  $("sliceCoronalVal").textContent = String(slices.coronal);
  $("sliceAxialVal").textContent = String(slices.axial);
}

function configureSliceSliders(volume, centerWorldMm = null) {
  const [nx, ny, nz] = volume.dims;
  let sagittal = Math.floor(nx / 2);
  let coronal = Math.floor(ny / 2);
  let axial = Math.floor(nz / 2);
  if (centerWorldMm) {
    const [fi, fj, fk] = worldToVoxel(
      volume.invAffine,
      centerWorldMm[0],
      centerWorldMm[1],
      centerWorldMm[2],
    );
    sagittal = Math.max(0, Math.min(nx - 1, Math.round(fi)));
    coronal = Math.max(0, Math.min(ny - 1, Math.round(fj)));
    axial = Math.max(0, Math.min(nz - 1, Math.round(fk)));
  }
  $("sliceSagittal").max = String(Math.max(0, nx - 1));
  $("sliceCoronal").max = String(Math.max(0, ny - 1));
  $("sliceAxial").max = String(Math.max(0, nz - 1));
  const initial = { sagittal, coronal, axial };
  syncSliceSliders(initial);
  return initial;
}

// ---------------------------------------------------------------------------------------------
// Interactive 3-panel CBCT viewer

const canvas = $("canvas");
ws.onDestroy(blockCanvasInteractionWhileBusy(canvas, ws.isBusy));

const viewer = createThirdMolarViewer(canvas, {
  getLandmarks: () => landmarks,
  getActiveLandmarkId: () => (ws.isBusy() ? null : activeLandmarkId),
  onSliceChange: syncSliceSliders,
  onPlacePoint: (hit) => {
    if (ws.isBusy() || !input) return;
    const pt = hit.worldMm.map((v) => Number(v.toFixed(2)));
    if (activeLandmarkId === CANAL_PICKER_ID) {
      landmarks.canalPointsMm.push(pt);
      ws.status(
        `Added canal point #${landmarks.canalPointsMm.length} (${pt.join(", ")} mm)`,
        false,
        "technical",
      );
    } else if (POINT_LANDMARK_IDS.includes(activeLandmarkId)) {
      landmarks[activeLandmarkId] = pt;
      const def = POINT_LANDMARK_DEFS.find((d) => d.id === activeLandmarkId);
      ws.status(`Placed ${def?.short ?? activeLandmarkId} at (${pt.join(", ")} mm)`, false, "technical");
      // Auto-advance to next unplaced landmark for ergonomic tracing
      const nextUnplaced = POINT_LANDMARK_IDS.find((id) => !landmarks[id]);
      if (nextUnplaced) {
        activeLandmarkId = nextUnplaced;
        activeLandmarkSelect.value = nextUnplaced;
      } else if (landmarks.canalPointsMm.length < 2) {
        activeLandmarkId = CANAL_PICKER_ID;
        activeLandmarkSelect.value = CANAL_PICKER_ID;
      }
    }
    ws.clearStaleRun();
    updateLandmarkSummary();
    updateControls();
    viewer.render();
  },
  onHover: (hit) => {
    if (!input) return;
    const [x, y, z] = hit.worldMm;
    const huStr = Number.isFinite(hit.hu) ? ` · ${Math.round(hit.hu)} HU` : "";
    $("location").textContent = `${hit.plane} · x ${x.toFixed(1)} · y ${y.toFixed(1)} · z ${z.toFixed(1)} mm${huStr}`;
  },
});
ws.onDestroy(() => viewer.destroy());

// ---------------------------------------------------------------------------------------------
// Controls and settings

function formValues() {
  return {
    toothFdi: $("toothFdi").value,
    canalRadiusMm: $("canalRadiusMm").value,
    roodSignIds: getSelectedRoodSignIds(),
  };
}

function applyFormSettings(settings) {
  $("toothFdi").value = settings.toothFdi;
  $("canalRadiusMm").value = String(settings.canalRadiusMm);
  if (settings.roodSignOverrides !== null) {
    setSelectedRoodSignIds(settings.roodSignOverrides);
  }
  const resolved = resolveLandmarksForToothFdi({
    presetToothFdi: input?.presetToothFdi,
    landmarks,
    toothFdi: settings.toothFdi,
    fromPinnedPreset,
    landmarkOverrides: settings.landmarkOverrides,
  });
  landmarks = resolved.landmarks;
  fromPinnedPreset = resolved.fromPinnedPreset;
  if (resolved.clearedPinnedPreset) {
    activeLandmarkId = POINT_LANDMARK_IDS[0];
    activeLandmarkSelect.value = POINT_LANDMARK_IDS[0];
  }
  if (resolved.clearedPinnedPreset || settings.landmarkOverrides) {
    updateLandmarkSummary();
  }
}

function updateControls() {
  const busy = ws.isBusy();
  const hasInput = Boolean(input);

  for (const id of [
    "imageInput",
    "toothFdi",
    "activeLandmark",
    "canalRadiusMm",
    "windowWidth",
    "windowCenter",
  ]) {
    $(id).disabled = busy;
  }
  for (const el of document.querySelectorAll("input[data-rood-sign]")) {
    el.disabled = busy;
  }
  for (const id of ["sliceSagittal", "sliceCoronal", "sliceAxial"]) {
    $(id).disabled = busy || !hasInput;
  }
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  $("undoCanalBtn").disabled = busy || !hasInput || landmarks.canalPointsMm.length === 0;
  const hasAnyLandmark =
    POINT_LANDMARK_IDS.some((id) => Boolean(landmarks[id])) || landmarks.canalPointsMm.length > 0;
  $("clearLandmarksBtn").disabled = busy || !hasInput || !hasAnyLandmark;
  $("runButton").disabled = busy || !hasInput;
}

// ---------------------------------------------------------------------------------------------
// CBCT NIfTI & DICOM loading (loadCbctVolume enforces size bounds before decode in worker)

async function loadFiles(
  filesSource,
  signal,
  {
    message = "Reading CBCT volume…",
    restoreOnError = true,
    replaceInFlight = false,
    preserveUiParameters = false,
  } = {},
) {
  if (ws.isRunning()) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  const token = ++loadSeq;
  if (replaceInFlight && ws.isLoading()) {
    ws.abortLoading(makeSupersededError());
  }
  let operation;
  try {
    operation = ws.beginOperation("load", message, signal);
  } catch (error) {
    if (restoreOnError) {
      await Promise.resolve();
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw error;
  }
  const current = operation.signal;
  const assertCurrentLoad = () => {
    current.throwIfAborted();
    if (token !== loadSeq) throw makeSupersededError();
  };
  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    assertCurrentLoad();
    const chosen = Array.from(rawFiles || []);
    const loaded = await loadCbctVolume(chosen, {
      readImageFiles,
      signal: current,
      decode: false,
      computeSha256: true,
      onProgress: (v, msg) => ws.progress.setProgress(v, msg),
      onLog: (msg) => ws.logLine(msg, "info", "technical"),
      emptyMessage: "Choose one CBCT NIfTI file (.nii or .nii.gz) or one DICOM series.",
    });
    assertCurrentLoad();

    const workerCopy = loaded.bytes.slice();
    const volume = await runInWorker(
      workerUrl,
      { type: "decode", bytes: workerCopy },
      {
        signal: current,
        transfer: [workerCopy.buffer],
        errorLabel: "The third molar CBCT worker failed.",
        onProgress: (value, msg) => {
          if (token !== loadSeq) return;
          ws.progress.setProgress(value * 0.9, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    assertCurrentLoad();
    if (loaded.seriesWarning) {
      volume.warnings = [loaded.seriesWarning, ...(volume.warnings || [])];
    }

    const demo = examples.find(
      ({ files }) => files[0].name === loaded.file.name && files[0].sha256 === loaded.sha256,
    );
    const preset = demo && readSettings(demo.automation.parameters);
    const pinned = isPinnedSyntheticExample(loaded.file.name, loaded.sha256);
    input = {
      file: loaded.file,
      sourceFiles: chosen,
      volume,
      sha256: loaded.sha256,
      isPinnedExample: pinned,
      presetToothFdi: preset?.toothFdi ?? DEFAULTS.toothFdi,
    };

    if (preset) {
      landmarks = cloneLandmarks(preset.landmarkOverrides);
      fromPinnedPreset = true;
      $("toothFdi").value = preset.toothFdi;
      $("canalRadiusMm").value = String(preset.canalRadiusMm);
    } else if (pinned) {
      landmarks = cloneLandmarks(SYNTHETIC_EXAMPLE_LANDMARKS);
      fromPinnedPreset = true;
      if (!preserveUiParameters) {
        $("toothFdi").value = "48";
        $("canalRadiusMm").value = "1.5";
      }
    } else {
      landmarks = createEmptyLandmarks();
      fromPinnedPreset = false;
    }
    if (!preserveUiParameters) {
      setSelectedRoodSignIds([]);
    }
    activeLandmarkId = POINT_LANDMARK_IDS[0];
    activeLandmarkSelect.value = POINT_LANDMARK_IDS[0];
    updateLandmarkSummary();

    const initialSlices = configureSliceSliders(volume, landmarks.m3ApexMm);
    viewer.setWindowLevel({
      width: Number($("windowWidth").value) || DEFAULTS.windowWidth,
      center: Number($("windowCenter").value) || DEFAULTS.windowCenter,
    });
    viewer.setVolume(volume, initialSlices);
    ws.clearRun({ resetView: true });
    ws.setEmptyStateHidden(true);
    ws.syncCommittedFiles("imageInput", chosen);

    const [nx, ny, nz] = volume.dims;
    const sp = volume.spacing.map((s) => s.toFixed(2)).join("×");
    ws.setFileInfo("fileInfo", "dropZone", `${loaded.file.name} · ${nx}×${ny}×${nz} · ${sp} mm`);
    ws.progress.setProgress(0);

    const readyMsg = preset
      ? "DentVoxel loaded · review the illustrative FDI #38 landmarks"
      : pinned
        ? `${loaded.file.name} loaded with reference FDI #48 landmarks · ready to analyze`
        : `${loaded.file.name} loaded · place M2, M3, ramus, and canal landmarks to analyze`;
    for (const warningMsg of volume.warnings || []) {
      ws.logLine(warningMsg, "warning", "analysis");
    }
    const warnSuffix = volume.warnings?.length ? ` · ${volume.warnings[0]}` : "";
    ws.status(`${readyMsg}${warnSuffix}`);
    ws.logLine(
      `Loaded ${loaded.file.name} (${nx}×${ny}×${nz}, ${sp} mm, ${volume.affineSource}, pinned=${pinned})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (token !== loadSeq) throw makeSupersededError();
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    if (restoreOnError) {
      ws.syncCommittedFiles("imageInput", input ? input.sourceFiles : [], { cancelPending: true });
    }
    throw error;
  } finally {
    if (token === loadSeq) ws.finishOperation(operation);
    else operation.release();
  }
}

// ---------------------------------------------------------------------------------------------
// Worker-backed third molar analysis + frozen snapshot exports

async function computeAnalysis(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a CBCT volume before running analysis.");
  const settings = readSettings(rawSettings);
  applyFormSettings(settings);

  const operation = ws.beginOperation("run", `Analyzing ${input.file.name}…`, signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    const landmarksSnapshot = cloneLandmarks(landmarks);
    const windowWidth = Number($("windowWidth").value) || DEFAULTS.windowWidth;
    const windowCenter = Number($("windowCenter").value) || DEFAULTS.windowCenter;

    const dataCopy = new Float32Array(input.volume.data);
    const workerVolume = {
      dims: input.volume.dims,
      spacing: input.volume.spacing,
      affine: input.volume.affine,
      invAffine: input.volume.invAffine,
      warnings: input.volume.warnings || [],
      data: dataCopy,
    };

    const { analysis, obliqueSlices } = await runInWorker(
      workerUrl,
      {
        type: "analyze",
        volume: workerVolume,
        landmarks: landmarksSnapshot,
        toothFdi: settings.toothFdi,
        canalRadiusMm: settings.canalRadiusMm,
        roodSignIds: settings.roodSignIds,
      },
      {
        signal: current,
        transfer: [dataCopy.buffer],
        errorLabel: "The third molar CBCT worker failed.",
        onProgress: (value, msg) => {
          ws.progress.setProgress(value * 0.9, msg);
          ws.logLine(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const annotatedPngBytes = renderAnnotatedSnapshotPng({
      analysis,
      obliqueSlices,
      windowWidth,
      windowCenter,
      inputName: input.file.name,
      canvasEl: canvas,
    });

    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      dims: input.volume.dims,
      spacing: input.volume.spacing,
      affineSource: input.volume.affineSource,
      windowWidth,
      windowCenter,
      annotatedPngBytes,
    });

    const seconds = (performance.now() - started) / 1000;
    const done =
      `Analysis complete · FDI #${analysis.toothFdi} · Winter ${analysis.winter.angleDeg >= 0 ? "+" : ""}${analysis.winter.angleDeg.toFixed(1)}° (${analysis.winter.classification})` +
      ` · P&G ${analysis.pellGregory.code} · Wall clearance ${analysis.canal.wallClearanceMm.toFixed(2)} mm`;

    const pub = ws.publishRun(
      { analysis, obliqueSlices, record, files, csvText },
      {
        files,
        provenance: record,
        renderReport: (el, data) => renderRiskReport(el, data, input.file.name),
        statusMessage: done,
        warnings: analysis.warnings,
        technicalLog: `Computed 3D metrics & 3 oblique reslices in ${seconds.toFixed(2)} s (canal=${analysis.canal.canalPosition}, rood=${analysis.roodShehab.positiveCount}/7)`,
      },
    );
    ws.setView("oblique");

    return pub;
  } catch (error) {
    ws.clearRun({ resetView: false });
    ws.progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// UI event wiring and WebMCP automation

ws.bindFileInput(
  "imageInput",
  (files) => {
    if (!ws.isRunning()) ws.exampleControl?.cancel();
    return loadFiles(files, undefined, {
      restoreOnError: true,
      replaceInFlight: true,
    }).catch((error) => {
      if (error?.superseded) return;
      reportError(error);
    });
  },
  { cancelExample: false },
);

$("toothFdi").addEventListener("change", () => {
  const resolved = resolveLandmarksForToothFdi({
    presetToothFdi: input?.presetToothFdi,
    landmarks,
    toothFdi: $("toothFdi").value,
    fromPinnedPreset,
  });
  landmarks = resolved.landmarks;
  fromPinnedPreset = resolved.fromPinnedPreset;
  ws.clearStaleRun();
  if (resolved.clearedPinnedPreset) {
    activeLandmarkId = POINT_LANDMARK_IDS[0];
    activeLandmarkSelect.value = POINT_LANDMARK_IDS[0];
    updateLandmarkSummary();
    updateControls();
    viewer.render();
    ws.status(
      `Switched to FDI #${$("toothFdi").value} — cleared reference #${input.presetToothFdi} landmarks; place landmarks for #${$("toothFdi").value}`,
      false,
      "analysis",
    );
  }
});

$("canalRadiusMm").addEventListener("input", ws.clearStaleRun);
$("canalRadiusMm").addEventListener("change", ws.clearStaleRun);

for (const el of document.querySelectorAll("input[data-rood-sign]")) {
  el.addEventListener("change", ws.clearStaleRun);
}

activeLandmarkSelect.addEventListener("change", () => {
  activeLandmarkId = activeLandmarkSelect.value;
  viewer.render();
});

$("undoCanalBtn").addEventListener("click", () => {
  if (!input || landmarks.canalPointsMm.length === 0) return;
  landmarks.canalPointsMm.pop();
  ws.clearStaleRun();
  updateLandmarkSummary();
  updateControls();
  viewer.render();
  ws.status("Removed last mandibular canal point", false, "technical");
});

$("clearLandmarksBtn").addEventListener("click", () => {
  if (!input) return;
  landmarks = createEmptyLandmarks();
  fromPinnedPreset = false;
  activeLandmarkId = POINT_LANDMARK_IDS[0];
  activeLandmarkSelect.value = POINT_LANDMARK_IDS[0];
  ws.clearStaleRun();
  updateLandmarkSummary();
  updateControls();
  viewer.render();
  ws.status("Cleared 3D landmarks", false, "analysis");
});

for (const [sliderId, labelId, plane] of [
  ["sliceSagittal", "sliceSagittalVal", "sagittal"],
  ["sliceCoronal", "sliceCoronalVal", "coronal"],
  ["sliceAxial", "sliceAxialVal", "axial"],
]) {
  $(sliderId).addEventListener("input", () => {
    const val = Number($(sliderId).value);
    $(labelId).textContent = String(val);
    if (ws.getView() !== "mpr") ws.setView("mpr");
    viewer.setSlice(plane, val);
  });
}

function handleWindowLevelChange() {
  const width = Number($("windowWidth").value);
  const center = Number($("windowCenter").value);
  if (Number.isFinite(width) && width >= 200 && Number.isFinite(center)) {
    viewer.setWindowLevel({ width, center });
  }
}
$("windowWidth").addEventListener("input", handleWindowLevelChange);
$("windowCenter").addEventListener("input", handleWindowLevelChange);

$("zoomInBtn").addEventListener("click", () => viewer.zoomBy(1.25));
$("zoomOutBtn").addEventListener("click", () => viewer.zoomBy(0.8));
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

$("runButton").addEventListener("click", () => {
  void computeAnalysis(undefined, formValues()).catch(reportError);
});

ws.registerAutomation(
  {
    analyze: async ({ inputs, parameters = {}, signal }) => {
      const priorForm = formValues();
      await loadFiles(Promise.resolve(inputs.image), signal, {
        preserveUiParameters: true,
      });
      const merged = readSettings(mergeParameters(priorForm, parameters));
      applyFormSettings(merged);
      viewer.render();
      return computeAnalysis(signal, merged);
    },
  },
  {
    convertDicom: (files, opts) => {
      assertTotalInputSize(files);
      return runDcm2niix(files, opts);
    },
  },
);

updateLandmarkSummary();
updateControls();

export default ws.exports({ viewer });
