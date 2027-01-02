// Ceph Superimpose: longitudinal T1/T2 lateral cephalogram superimposition
// (rigid landmark Kabsch approximations, Steiner 1953, and Pancherz 1982 SO analysis).
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import "@neurodesk/dental-core/styles/dental-workspace.css";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { formatCalibrationBadge, isCalibrated } from "@neurodesk/dental-core/calibration";
import { cloneLandmarks, populateSelect } from "@neurodesk/dental-core/landmarks";
import { generateSerialCephPairPhantom } from "@neurodesk/dental-core/phantomsWave3";
import { summarizeLandmarkReview } from "@neurodesk/dental-core/viewer2d";
import { loadRadiographFile, mountDentalWorkspace } from "@neurodesk/dental-core/workspace";
import {
  APP,
  defaultLandmarksForSize,
  LANDMARK_DEFS,
  LANDMARK_IDS,
  PHANTOM_GUARDS,
  readSettings,
  resolveSlotLandmarksState,
  SettingsError,
} from "./config.js";
import {
  computeRegistration,
  computeSuperimposition,
  resolvePairCalibration,
  resolveTimepointCalibration,
} from "./core/superimpose.js";
import { createSuperimposeViewer } from "./viewer.js";
import { renderSuperimposeReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

let cachedPhantom = null;
function getPhantomReference() {
  if (!cachedPhantom) cachedPhantom = generateSerialCephPairPhantom();
  return cachedPhantom;
}

const slots = { t1: null, t2: null };
const landmarks = { t1: {}, t2: {} };
const placedLandmarks = { t1: new Set(), t2: new Set() };
const loadSeq = { t1: 0, t2: 0 };
const activeLoadControllers = { t1: null, t2: null };

let activeTimepoint = "t1";
let activeLandmarkId = "S";
let blendOpacity = 0.5;
let wipePosition = 0.5;
let flickerTarget = "t1";
let liveRegistration = null;

function isLoadingAny() {
  return Boolean(activeLoadControllers.t1 || activeLoadControllers.t2);
}

const ws = mountDentalWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Longitudinal T1/T2 cephalogram superimposition & Pancherz SO analysis",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "blend", label: "Blend", active: true },
      { id: "flicker", label: "Flicker" },
      { id: "wipe", label: "Split wipe" },
      { id: "vectors", label: "Vectors" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Superimposition view",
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
  defaultView: "blend",
  channels: true,
  SettingsError,
  advancedFields: ["pxPerMmT1", "pxPerMmT2"],
  reportEmptyMessage: "Compute superimposition to view the full report",
  resultViewForStage: (stage) => (stage === "overlay" ? "blend" : "report"),
  examples,
  onLoadExample: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const baselineIdx = example.files.findIndex((f) => f.role === "baseline");
    const followupIdx = example.files.findIndex((f) => f.role === "followup");
    const baselineFile = files[baselineIdx >= 0 ? baselineIdx : 0];
    const followupFile = files[followupIdx >= 0 ? followupIdx : 1];
    if (!baselineFile || !followupFile) {
      throw new Error("Example bundle must provide both Baseline T1 and Follow-up T2 files.");
    }
    await loadPairFiles([baselineFile], [followupFile], {
      signal,
      message: `Loading ${example.label}…`,
    });
    assertCurrent();
    if (example.automation?.parameters) {
      $("method").value = example.automation.parameters.method;
      recomputeLiveRegistration();
      viewer.render();
    }
  },
  onViewChange: (_viewId, { showReport }) => {
    if (!showReport) viewer?.render();
  },
  onBusyChange: () => updateControls(),
  onCancel: () => {
    activeLoadControllers.t1?.abort(new DOMException("Cancelled", "AbortError"));
    activeLoadControllers.t2?.abort(new DOMException("Cancelled", "AbortError"));
  },
});

if (ws.exampleControl) ws.exampleControl.fileActions = false;

const { $ } = ws;
const activeLandmarkSelect = $("activeLandmark");
populateSelect(activeLandmarkSelect, LANDMARK_DEFS, { selectedValue: "S" });

function isAnyBusy() {
  return isLoadingAny() || ws.isRunning();
}

function slotInputId(slot) {
  return slot === "t1" ? "t1Input" : "t2Input";
}

function slotDropZoneId(slot) {
  return slot === "t1" ? "t1DropZone" : "t2DropZone";
}

function slotFileInfoId(slot) {
  return slot === "t1" ? "t1FileInfo" : "t2FileInfo";
}

function slotScaleEl(slot) {
  return slot === "t1" ? $("pxPerMmT1") : $("pxPerMmT2");
}

function syncSlotFiles(slot, cancelPending = false) {
  const loaded = slots[slot];
  ws.syncCommittedFiles(slotInputId(slot), loaded ? [loaded.file] : [], { cancelPending });
}

function currentPairCalibration() {
  const px1 = Number($("pxPerMmT1").value) || 0;
  const px2 = Number($("pxPerMmT2").value) || 0;
  const cal1 = resolveTimepointCalibration({
    pxPerMm: px1,
    dicomCalibration: slots.t1?.calibration ?? null,
    label: "Baseline T1",
  });
  const cal2 = resolveTimepointCalibration({
    pxPerMm: px2,
    dicomCalibration: slots.t2?.calibration ?? null,
    label: "Follow-up T2",
  });
  return resolvePairCalibration(cal1, cal2);
}

function recomputeLiveRegistration() {
  if (!slots.t1 || !slots.t2) {
    liveRegistration = null;
    return;
  }
  try {
    const pairCal = currentPairCalibration();
    liveRegistration = computeRegistration(landmarks.t1, landmarks.t2, {
      method: $("method").value,
      scaleRatio: pairCal.scaleRatio,
      scaleX: pairCal.scaleX,
      scaleY: pairCal.scaleY,
      t1AspectY: pairCal.t1AspectY,
      calibrated: pairCal.calibrated,
      pxPerMmT1: pairCal.pxPerMmT1,
      placedT1: placedLandmarks.t1,
      placedT2: placedLandmarks.t2,
    });
  } catch {
    liveRegistration = null;
  }
}

function updateLandmarkLocationBar(id, tp, pt) {
  if (!pt) return;
  const label = tp === "t2" ? "T2" : "T1";
  $("location").textContent = `${label} ${id} (${pt.x.toFixed(1)}, ${pt.y.toFixed(1)} px)`;
}

function handleLandmarkEdit(id, tp, pt) {
  if (isAnyBusy()) return;
  if (!LANDMARK_IDS.includes(id)) return;
  const key = tp === "t2" ? "t2" : "t1";
  landmarks[key][id] = { x: Number(pt.x), y: Number(pt.y) };
  placedLandmarks[key].add(id);
  activeTimepoint = key;
  $("activeTimepoint").value = key;
  activeLandmarkId = id;
  activeLandmarkSelect.value = id;
  ws.clearStaleRun();
  recomputeLiveRegistration();
  updateLandmarkLocationBar(id, key, landmarks[key][id]);
}

const viewer = createSuperimposeViewer($("canvas"), {
  getState: () => ({
    mode: ws.getView() === "report" ? "blend" : ws.getView(),
    blendOpacity,
    wipePosition,
    flickerTarget,
    activeTimepoint,
    activeLandmarkId,
    landmarksT1: landmarks.t1,
    landmarksT2: landmarks.t2,
    registration: liveRegistration,
  }),
  isBusy: isAnyBusy,
  onSelectLandmark: (id, tp) => {
    if (isAnyBusy() || !LANDMARK_IDS.includes(id)) return;
    activeTimepoint = tp;
    $("activeTimepoint").value = tp;
    activeLandmarkId = id;
    activeLandmarkSelect.value = id;
    updateLandmarkLocationBar(id, tp, landmarks[tp][id]);
  },
  onMoveLandmark: (id, tp, pt) => handleLandmarkEdit(id, tp, pt),
  onPlaceLandmark: (id, tp, pt) => handleLandmarkEdit(id, tp, pt),
  onHover: ({ x, y }) => {
    if (!slots.t1 && !slots.t2) return;
    const pt = landmarks[activeTimepoint]?.[activeLandmarkId];
    const tpLabel = activeTimepoint === "t2" ? "T2" : "T1";
    const activeStr = pt
      ? ` · Active ${tpLabel} ${activeLandmarkId} (${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`
      : "";
    $("location").textContent = `x ${x.toFixed(1)} · y ${y.toFixed(1)} px${activeStr}`;
  },
});

ws.onDestroy(() => {
  activeLoadControllers.t1?.abort();
  activeLoadControllers.t2?.abort();
  viewer.destroy();
});

function formValues() {
  return {
    method: $("method").value,
    pxPerMmT1: $("pxPerMmT1").value,
    pxPerMmT2: $("pxPerMmT2").value,
  };
}

function applyFormSettings(settings) {
  $("method").value = settings.method;
  $("pxPerMmT1").value = String(settings.pxPerMmT1);
  $("pxPerMmT2").value = String(settings.pxPerMmT2);
  if (settings.landmarksT1Overrides) {
    for (const [id, pt] of Object.entries(settings.landmarksT1Overrides)) {
      landmarks.t1[id] = { x: pt.x, y: pt.y };
      placedLandmarks.t1.add(id);
    }
  }
  if (settings.landmarksT2Overrides) {
    for (const [id, pt] of Object.entries(settings.landmarksT2Overrides)) {
      landmarks.t2[id] = { x: pt.x, y: pt.y };
      placedLandmarks.t2.add(id);
    }
  }
}

function updateControls() {
  const busy = isAnyBusy();
  const hasAny = Boolean(slots.t1 || slots.t2);
  const hasBoth = Boolean(slots.t1 && slots.t2);

  ws.results.inert = busy;
  ws.exampleControl?.setDisabled(busy);
  for (const id of [
    "t1Input",
    "t2Input",
    "method",
    "activeTimepoint",
    "activeLandmark",
    "blendOpacity",
    "wipePosition",
    "pxPerMmT1",
    "pxPerMmT2",
  ]) {
    $(id).disabled = busy;
  }
  $("flickerBtn").disabled = busy || !hasBoth;
  $("flickerBtn").textContent = flickerTarget === "t2" ? "Flicker: T2" : "Flicker: T1";
  $("flipT2Btn").disabled = busy || !slots.t2;
  $("resetLandmarksBtn").disabled = busy || !hasAny;
  $("resetViewBtn").disabled = busy || !hasAny;
  $("runButton").disabled = busy || !hasBoth;
}

function isStrictPhantomMatch(slot, filename, digest) {
  const guard = PHANTOM_GUARDS[slot];
  if (!guard || !guard.sha256) return false;
  return filename === guard.name && digest === guard.sha256;
}

function initializeSlotLandmarks(slot, { fromReset = false } = {}) {
  const loaded = slots[slot];
  if (!loaded) return;
  const flippedHorizontal = Boolean(loaded.flippedHorizontal);
  if (loaded.isPhantom) {
    const ref = getPhantomReference();
    const src = slot === "t1" ? ref.t1 : ref.t2;
    const state = resolveSlotLandmarksState({
      presetLandmarks: src.landmarks,
      width: loaded.width,
      height: loaded.height,
      flippedHorizontal,
      fromReset,
    });
    landmarks[slot] = state.landmarks;
    placedLandmarks[slot] = state.placedIds;
    slotScaleEl(slot).value = String(PHANTOM_GUARDS[slot].pxPerMm);
  } else {
    const role = slot === "t1" ? "baseline" : "followup";
    const example = examples.find(({ files }) =>
      files.some((file) => file.role === role && file.sha256 === loaded.digest),
    );
    const settings = readSettings(example?.automation?.parameters);
    const guides = slot === "t1" ? settings.landmarksT1Overrides : settings.landmarksT2Overrides;
    const state = resolveSlotLandmarksState({
      presetLandmarks: guides ?? null,
      width: loaded.width,
      height: loaded.height,
      flippedHorizontal,
      fromReset,
    });
    landmarks[slot] = state.landmarks;
    placedLandmarks[slot] = state.placedIds;
    slotScaleEl(slot).value = isCalibrated(loaded.calibration)
      ? String(Number(loaded.calibration.pixelsPerMm.toFixed(4)))
      : "0";
  }
}

function updateSlotFileBadge(slot) {
  const loaded = slots[slot];
  if (!loaded) {
    ws.setFileInfo(slotFileInfoId(slot), slotDropZoneId(slot), "", { hasFiles: false });
    return;
  }
  const calBadge = formatCalibrationBadge(loaded.calibration, {
    customLabel: loaded.isPhantom
      ? `${PHANTOM_GUARDS[slot].pxPerMm.toFixed(1)} px/mm (synthetic truth)`
      : null,
  });
  const flipBadge = loaded.flippedHorizontal ? " · flipped horizontally" : "";
  ws.setFileInfo(
    slotFileInfoId(slot),
    slotDropZoneId(slot),
    `${loaded.file.name} · ${loaded.width} × ${loaded.height} · ${loaded.format.toUpperCase()} · ${calBadge}${flipBadge}`,
  );
}

async function loadSlotFile(
  slot,
  fileSource,
  {
    signal = null,
    restoreOnError = true,
    rethrowSuperseded = false,
    quietStatus = false,
  } = {},
) {
  signal?.throwIfAborted();
  const seq = ++loadSeq[slot];
  activeLoadControllers[slot]?.abort(new DOMException("Superseded by newer file load", "AbortError"));
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal.reason ?? new DOMException("Cancelled", "AbortError"));
  signal?.addEventListener("abort", forwardAbort, { once: true });
  activeLoadControllers[slot] = controller;

  const label = slot === "t1" ? "Baseline T1" : "Follow-up T2";
  if (!quietStatus) {
    ws.progress.begin(`Reading ${label}…`);
    ws.progress.setCancellable(true);
    ws.status(`Reading ${label}…`, false, "technical");
  }
  updateControls();

  const checkCurrent = () => {
    controller.signal.throwIfAborted();
    if (seq !== loadSeq[slot]) {
      throw new DOMException("Superseded by newer file load", "AbortError");
    }
  };

  try {
    const rawFiles =
      typeof fileSource === "function" ? await fileSource(controller.signal) : await fileSource;
    checkCurrent();
    const files = Array.isArray(rawFiles) ? rawFiles : [rawFiles];
    if (files.length !== 1 || !files[0]) {
      throw new Error(`Choose one ${label} cephalogram; received ${files.length} files.`);
    }
    const decoded = await loadRadiographFile(files[0], { signal: controller.signal });
    checkCurrent();

    const digest = decoded.sha256;
    const isPhantom = isStrictPhantomMatch(slot, decoded.file.name, digest);
    slots[slot] = {
      ...decoded,
      digest,
      isPhantom,
      flippedHorizontal: false,
    };

    initializeSlotLandmarks(slot);
    updateSlotFileBadge(slot);
    ws.clearRun({ resetView: false });

    const imgPayload = {
      width: slots[slot].width,
      height: slots[slot].height,
      gray: slots[slot].gray,
      rgba: slots[slot].rgba,
      min: slots[slot].min,
      max: slots[slot].max,
    };
    if (slot === "t1") viewer.setT1Image(imgPayload);
    else viewer.setT2Image(imgPayload);

    ws.setEmptyStateHidden(true);
    recomputeLiveRegistration();
    viewer.render();
    syncSlotFiles(slot, false);

    if (!quietStatus) {
      ws.progress.setProgress(0);
      const readyStr =
        slots.t1 && slots.t2
          ? `${decoded.file.name} loaded · T1 & T2 ready for superimposition`
          : `${label} (${decoded.file.name}) loaded · now load ${slot === "t1" ? "Follow-up T2" : "Baseline T1"}`;
      ws.status(readyStr);
    }
    ws.logLine(
      `Loaded ${label}: ${decoded.file.name} (${slots[slot].width} × ${slots[slot].height}, ${slots[slot].format}, phantom=${isPhantom})`,
      "info",
      "technical",
    );
  } catch (error) {
    const superseded = seq !== loadSeq[slot];
    if (!quietStatus) {
      ws.progress.stopTimer(true);
      ws.progress.setProgress(0);
    }
    if (restoreOnError && !superseded) {
      syncSlotFiles(slot, true);
    }
    if (superseded && !rethrowSuperseded) return;
    throw error;
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
    if (activeLoadControllers[slot] === controller) {
      activeLoadControllers[slot] = null;
    }
    if (!quietStatus && !isAnyBusy()) {
      ws.progress.stopTimer();
      ws.progress.setCancellable(false);
    }
    updateControls();
  }
}

async function loadPairFiles(
  baselineFiles,
  followupFiles,
  { signal = null, message = "Loading T1/T2 pair…" } = {},
) {
  signal?.throwIfAborted();
  if (ws.isRunning()) {
    throw new Error("Wait for the current superimposition run to finish, or cancel it.");
  }
  ws.progress.begin(message);
  ws.progress.setCancellable(true);
  ws.status(message, false, "technical");
  try {
    await loadSlotFile("t1", baselineFiles, {
      signal,
      restoreOnError: true,
      rethrowSuperseded: true,
      quietStatus: true,
    });
    signal?.throwIfAborted();
    await loadSlotFile("t2", followupFiles, {
      signal,
      restoreOnError: true,
      rethrowSuperseded: true,
      quietStatus: true,
    });
    signal?.throwIfAborted();
    ws.progress.setProgress(0);
    ws.status(`Loaded ${slots.t1.file.name} & ${slots.t2.file.name} · ready to compute superimposition`);
  } catch (error) {
    ws.progress.stopTimer(true);
    ws.progress.setProgress(0);
    throw error;
  } finally {
    if (!isAnyBusy()) {
      ws.progress.stopTimer();
      ws.progress.setCancellable(false);
    }
    updateControls();
  }
}

async function runSuperimposition(signal, rawSettings = formValues()) {
  if (!slots.t1 || !slots.t2) {
    throw new Error("Load both Baseline T1 and Follow-up T2 cephalograms first.");
  }
  if (isAnyBusy()) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  const settings = readSettings(rawSettings);
  if (settings.landmarksT1Overrides || settings.landmarksT2Overrides) {
    applyFormSettings(settings);
    recomputeLiveRegistration();
    viewer.render();
  }

  const operation = ws.beginOperation("run", "Computing cephalometric superimposition…", signal);
  const current = operation.signal;
  ws.clearRun({ resetView: false });

  try {
    const started = performance.now();
    const t1Snapshot = slots.t1;
    const t2Snapshot = slots.t2;
    const lmT1Snapshot = cloneLandmarks(landmarks.t1, LANDMARK_IDS);
    const lmT2Snapshot = cloneLandmarks(landmarks.t2, LANDMARK_IDS);

    const calT1 = resolveTimepointCalibration({
      pxPerMm: settings.pxPerMmT1,
      dicomCalibration: t1Snapshot.calibration,
      label: "Baseline T1",
    });
    const calT2 = resolveTimepointCalibration({
      pxPerMm: settings.pxPerMmT2,
      dicomCalibration: t2Snapshot.calibration,
      label: "Follow-up T2",
    });

    current.throwIfAborted();
    ws.progress.setProgress(0.4, "Fitting 2D rigid superimposition…");

    const analysis = computeSuperimposition({
      landmarksT1: lmT1Snapshot,
      landmarksT2: lmT2Snapshot,
      method: settings.method,
      calibrationT1: calT1,
      calibrationT2: calT2,
      imageSizeT1: { width: t1Snapshot.width, height: t1Snapshot.height },
      imageSizeT2: { width: t2Snapshot.width, height: t2Snapshot.height },
      placedT1: placedLandmarks.t1,
      placedT2: placedLandmarks.t2,
    });
    const allSlotIds = [
      ...LANDMARK_IDS.map((id) => `T1:${id}`),
      ...LANDMARK_IDS.map((id) => `T2:${id}`),
    ];
    const placedSlotIds = new Set([
      ...Array.from(placedLandmarks.t1, (id) => `T1:${id}`),
      ...Array.from(placedLandmarks.t2, (id) => `T2:${id}`),
    ]);
    const landmarkReview = summarizeLandmarkReview(allSlotIds, placedSlotIds);
    if (landmarkReview.hasUntouched) {
      analysis.warnings.unshift(landmarkReview.warning);
    }
    if (
      examples.some((example) =>
        example.files.some(
          (file) => file.sha256 === t1Snapshot.digest || file.sha256 === t2Snapshot.digest,
        ),
      )
    ) {
      analysis.warnings.push(
        "The starting landmarks are estimates on published figures. Review placement and scale before interpreting displacements.",
      );
    }
    current.throwIfAborted();

    liveRegistration = analysis.registration;
    ws.progress.setProgress(0.75, "Rendering composite overlay PNG…");

    const overlayPngBytes = viewer.exportOverlayPngBytes({
      t1Image: {
        width: t1Snapshot.width,
        height: t1Snapshot.height,
        gray: t1Snapshot.gray,
        rgba: t1Snapshot.rgba,
        min: t1Snapshot.min,
        max: t1Snapshot.max,
      },
      t2Image: {
        width: t2Snapshot.width,
        height: t2Snapshot.height,
        gray: t2Snapshot.gray,
        rgba: t2Snapshot.rgba,
        min: t2Snapshot.min,
        max: t2Snapshot.max,
      },
      landmarksT1: lmT1Snapshot,
      landmarksT2: lmT2Snapshot,
      registration: analysis.registration,
    });
    current.throwIfAborted();

    const t1Info = {
      name: t1Snapshot.file.name,
      sha256: t1Snapshot.digest,
      width: t1Snapshot.width,
      height: t1Snapshot.height,
      format: t1Snapshot.format,
      flippedHorizontal: Boolean(t1Snapshot.flippedHorizontal),
    };
    const t2Info = {
      name: t2Snapshot.file.name,
      sha256: t2Snapshot.digest,
      width: t2Snapshot.width,
      height: t2Snapshot.height,
      format: t2Snapshot.format,
      flippedHorizontal: Boolean(t2Snapshot.flippedHorizontal),
    };

    const { record, csvText, files } = buildOutputFiles(analysis, {
      t1Info,
      t2Info,
      landmarksT1: lmT1Snapshot,
      landmarksT2: lmT2Snapshot,
      landmarkReview,
      settings,
      overlayPngBytes,
    });

    const seconds = (performance.now() - started) / 1000;
    const reg = analysis.registration;
    const ojDelta = analysis.pancherz?.byId?.overjet?.delta;
    const ojStr = Number.isFinite(ojDelta)
      ? ` · ΔOverjet ${ojDelta >= 0 ? "+" : ""}${ojDelta.toFixed(2)} ${analysis.unit}`
      : "";
    const done =
      `${landmarkReview.statusPrefix}Superimposition complete · θ ${reg.rotationDeg >= 0 ? "+" : ""}${reg.rotationDeg.toFixed(2)}° · ` +
      `RMS ${reg.rms.toFixed(3)} ${reg.unit}${ojStr}`;

    const runData = { analysis, t1Info, t2Info, landmarkReview, record, csvText, files };
    const result = ws.publishRun(runData, {
      files,
      provenance: record,
      renderReport: (el, data) => renderSuperimposeReport(el, data),
      statusMessage: done,
      analysisLog: `${done} (${reg.label})`,
      warnings: analysis.warnings,
      technicalLog: `Completed in ${seconds.toFixed(2)} s · ${analysis.calibration.note}`,
    });
    viewer.render();
    return result;
  } catch (error) {
    ws.clearRun({ resetView: false });
    ws.progress.reset(slots.t1 && slots.t2 ? "Ready" : "Drag and drop files");
    ws.reportError(error);
    throw error;
  } finally {
    ws.finishOperation(operation);
  }
}

function importSlotFiles(slot, files) {
  if (ws.isRunning()) {
    ws.reportError(new Error("Wait for the current superimposition run to finish, or cancel it."));
    return;
  }
  if (!isLoadingAny()) ws.exampleControl?.cancel();
  return loadSlotFile(slot, files, {
    restoreOnError: true,
    rethrowSuperseded: false,
  }).catch(ws.reportError);
}

ws.bindFileInput("t1Input", (files) => importSlotFiles("t1", files), {
  dropZone: "t1DropZone",
  cancelExample: false,
});
ws.bindFileInput("t2Input", (files) => importSlotFiles("t2", files), {
  dropZone: "t2DropZone",
  cancelExample: false,
});

ws.bindSettingsClearOnChange(["method"], () => {
  recomputeLiveRegistration();
  viewer.render();
});

$("activeTimepoint").addEventListener("change", () => {
  activeTimepoint = $("activeTimepoint").value === "t2" ? "t2" : "t1";
  updateLandmarkLocationBar(activeLandmarkId, activeTimepoint, landmarks[activeTimepoint]?.[activeLandmarkId]);
  viewer.render();
});

activeLandmarkSelect.addEventListener("change", () => {
  activeLandmarkId = activeLandmarkSelect.value;
  updateLandmarkLocationBar(activeLandmarkId, activeTimepoint, landmarks[activeTimepoint]?.[activeLandmarkId]);
  viewer.render();
});

$("flickerBtn").addEventListener("click", () => {
  flickerTarget = flickerTarget === "t1" ? "t2" : "t1";
  if (ws.getView() !== "flicker") ws.setView("flicker");
  else viewer.render();
  updateControls();
});

$("blendOpacity").addEventListener("input", () => {
  const pct = Number($("blendOpacity").value);
  blendOpacity = Math.max(0, Math.min(1, pct / 100));
  $("blendOpacityValue").textContent = `${Math.round(blendOpacity * 100)}%`;
  if (ws.getView() === "blend") viewer.render();
});

$("wipePosition").addEventListener("input", () => {
  const pct = Number($("wipePosition").value);
  wipePosition = Math.max(0, Math.min(1, pct / 100));
  $("wipePositionValue").textContent = `${Math.round(wipePosition * 100)}%`;
  if (ws.getView() === "wipe") viewer.render();
});

function handleScaleChange() {
  ws.clearStaleRun();
  recomputeLiveRegistration();
  viewer.render();
}
$("pxPerMmT1").addEventListener("input", handleScaleChange);
$("pxPerMmT1").addEventListener("change", handleScaleChange);
$("pxPerMmT2").addEventListener("input", handleScaleChange);
$("pxPerMmT2").addEventListener("change", handleScaleChange);

$("resetLandmarksBtn").addEventListener("click", () => {
  if (slots.t1) initializeSlotLandmarks("t1", { fromReset: true });
  if (slots.t2) initializeSlotLandmarks("t2", { fromReset: true });
  ws.clearStaleRun();
  recomputeLiveRegistration();
  viewer.render();
  updateControls();
  ws.status("Landmarks reset to initial positions", false, "analysis");
});

function mirrorSlotHorizontal(slot) {
  const loaded = slots[slot];
  if (!loaded) return;
  const { width, height, gray, rgba } = loaded;
  if (gray) {
    const flippedGray = new Float32Array(gray.length);
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        flippedGray[rowOff + x] = gray[rowOff + (width - 1 - x)];
      }
    }
    loaded.gray = flippedGray;
  }
  if (rgba) {
    const flippedRgba = new Uint8ClampedArray(rgba.length);
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const src = (rowOff + (width - 1 - x)) * 4;
        const dst = (rowOff + x) * 4;
        flippedRgba[dst] = rgba[src];
        flippedRgba[dst + 1] = rgba[src + 1];
        flippedRgba[dst + 2] = rgba[src + 2];
        flippedRgba[dst + 3] = rgba[src + 3];
      }
    }
    loaded.rgba = flippedRgba;
  }
  loaded.flippedHorizontal = !loaded.flippedHorizontal;
  const guideDefaults = defaultLandmarksForSize(width, height);
  for (const id of LANDMARK_IDS) {
    const pt = landmarks[slot]?.[id];
    if (placedLandmarks[slot]?.has(id) && pt) {
      landmarks[slot][id] = { x: width - 1 - pt.x, y: pt.y };
    } else if (guideDefaults[id]) {
      landmarks[slot][id] = { ...guideDefaults[id] };
    }
  }
  updateSlotFileBadge(slot);
  const imgPayload = {
    width: loaded.width,
    height: loaded.height,
    gray: loaded.gray,
    rgba: loaded.rgba,
    min: loaded.min,
    max: loaded.max,
  };
  if (slot === "t1") viewer.setT1Image(imgPayload);
  else viewer.setT2Image(imgPayload);
}

$("flipT2Btn").addEventListener("click", () => {
  if (!slots.t2 || isAnyBusy()) return;
  mirrorSlotHorizontal("t2");
  ws.clearStaleRun();
  recomputeLiveRegistration();
  viewer.render();
  ws.status("Mirrored Follow-up T2 horizontally", false, "analysis");
});

$("resetViewBtn").addEventListener("click", () => viewer.resetView());

$("runButton").addEventListener("click", () => {
  void runSuperimposition(undefined, formValues()).catch(() => {});
});

ws.registerAutomation({
  superimpose: async ({ inputs, parameters, signal }) => {
    await loadPairFiles(inputs.baseline, inputs.followup, {
      signal,
      message: "Loading T1 & T2 radiographs…",
    });
    const merged = readSettings({ ...formValues(), ...parameters });
    applyFormSettings(merged);
    recomputeLiveRegistration();
    viewer.render();
    return runSuperimposition(signal, merged);
  },
});

updateControls();

export default ws.exports({ viewer });
