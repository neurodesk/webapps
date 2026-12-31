// Ceph Superimpose: longitudinal T1/T2 lateral cephalogram superimposition
// (rigid landmark Kabsch approximations, Steiner 1953, and Pancherz 1982 SO analysis).
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./ceph-superimpose.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindFileDrop,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  decodeRadiographBytes,
  generateSerialCephPairPhantom,
  isCalibrated,
  MAX_RASTER_FILE_BYTES,
  sha256Hex,
  summarizeLandmarkReview,
} from "@neurodesk/dental-core";
import {
  APP,
  cloneLandmarks,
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

const $ = (id) => document.getElementById(id);
const ADVANCED_FIELDS = new Set(["pxPerMmT1", "pxPerMmT2"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Longitudinal T1/T2 cephalogram superimposition & Pancherz SO analysis",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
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
});
$("viewer").prepend(toolbar);

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Populate 19 anatomical landmarks selector
const activeLandmarkSelect = $("activeLandmark");
for (const def of LANDMARK_DEFS) {
  const opt = document.createElement("option");
  opt.value = def.id;
  opt.textContent = `${def.id} — ${def.name}`;
  activeLandmarkSelect.append(opt);
}
activeLandmarkSelect.value = "S";

// Lazy cache of reference synthetic phantom landmarks (never applied unless filename + SHA-256 match)
let cachedPhantom = null;
function getPhantomReference() {
  if (!cachedPhantom) {
    cachedPhantom = generateSerialCephPairPhantom();
  }
  return cachedPhantom;
}

// Application state
const slots = { t1: null, t2: null };
const landmarks = { t1: {}, t2: {} };
const placedLandmarks = { t1: new Set(), t2: new Set() };
const loadSeq = { t1: 0, t2: 0 };
const activeLoadControllers = { t1: null, t2: null };

let activeTimepoint = "t1";
let activeLandmarkId = "S";
let activeView = "blend";
let blendOpacity = 0.5;
let wipePosition = 0.5;
let flickerTarget = "t1";
let liveRegistration = null;
let run = null;
let running = null;

function isLoadingAny() {
  return Boolean(activeLoadControllers.t1 || activeLoadControllers.t2);
}

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function reportError(error) {
  if (error instanceof SettingsError) {
    if (ADVANCED_FIELDS.has(error.field)) $("advancedSettings").open = true;
    $(error.field)?.focus();
  }
  const cancelled = error?.name === "AbortError";
  status(cancelled ? "Cancelled" : (error?.message || String(error)), !cancelled);
}

function slotInputEl(slot) {
  return slot === "t1" ? $("t1Input") : $("t2Input");
}

function slotDropZoneEl(slot) {
  return slot === "t1" ? $("t1DropZone") : $("t2DropZone");
}

function slotFileInfoEl(slot) {
  return slot === "t1" ? $("t1FileInfo") : $("t2FileInfo");
}

function slotScaleEl(slot) {
  return slot === "t1" ? $("pxPerMmT1") : $("pxPerMmT2");
}

function syncCommittedFiles(slot, cancelPending = false) {
  const inputEl = slotInputEl(slot);
  const loaded = slots[slot];
  inputEl.dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: {
        files: loaded ? [loaded.file] : [],
        ...(cancelPending ? { cancelPending: true } : {}),
      },
    }),
  );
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
  if (isLoadingAny() || running) return;
  if (!LANDMARK_IDS.includes(id)) return;
  const key = tp === "t2" ? "t2" : "t1";
  landmarks[key][id] = { x: Number(pt.x), y: Number(pt.y) };
  placedLandmarks[key].add(id);
  activeTimepoint = key;
  $("activeTimepoint").value = key;
  activeLandmarkId = id;
  activeLandmarkSelect.value = id;
  clearStaleRun();
  recomputeLiveRegistration();
  updateLandmarkLocationBar(id, key, landmarks[key][id]);
}

const canvas = $("canvas");

const viewer = createSuperimposeViewer(canvas, {
  getState: () => ({
    mode: activeView === "report" ? "blend" : activeView,
    blendOpacity,
    wipePosition,
    flickerTarget,
    activeTimepoint,
    activeLandmarkId,
    landmarksT1: landmarks.t1,
    landmarksT2: landmarks.t2,
    registration: liveRegistration,
  }),
  isBusy: () => isLoadingAny() || Boolean(running),
  onSelectLandmark: (id, tp) => {
    if (isLoadingAny() || running) return;
    if (!LANDMARK_IDS.includes(id)) return;
    activeTimepoint = tp;
    $("activeTimepoint").value = tp;
    activeLandmarkId = id;
    activeLandmarkSelect.value = id;
    updateLandmarkLocationBar(id, tp, landmarks[tp][id]);
  },
  onMoveLandmark: (id, tp, pt) => {
    handleLandmarkEdit(id, tp, pt);
  },
  onPlaceLandmark: (id, tp, pt) => {
    handleLandmarkEdit(id, tp, pt);
  },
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

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) viewer.render();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Compute superimposition to view the full report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "overlay") setView("blend");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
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
  const busy = isLoadingAny() || Boolean(running);
  const hasAny = Boolean(slots.t1 || slots.t2);
  const hasBoth = Boolean(slots.t1 && slots.t2);

  results.inert = busy;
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
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasBoth;
}

function clearRun({ resetView = true } = {}) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView(resetView || activeView === "report" ? "blend" : activeView);
}

function clearStaleRun() {
  if (!run) return;
  clearRun({ resetView: false });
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
    if (isCalibrated(loaded.calibration)) {
      slotScaleEl(slot).value = String(Number(loaded.calibration.pixelsPerMm.toFixed(4)));
    } else {
      slotScaleEl(slot).value = "0";
    }
  }
}

function updateSlotFileBadge(slot) {
  const loaded = slots[slot];
  const infoEl = slotFileInfoEl(slot);
  const zoneEl = slotDropZoneEl(slot);
  if (!loaded) {
    infoEl.hidden = true;
    infoEl.textContent = "";
    zoneEl.classList.remove("has-files");
    return;
  }
  const calBadge = loaded.isPhantom
    ? `${PHANTOM_GUARDS[slot].pxPerMm.toFixed(1)} px/mm (synthetic truth)`
    : isCalibrated(loaded.calibration)
      ? `${loaded.calibration.pixelsPerMm.toFixed(2)} px/mm (DICOM)`
      : loaded.calibration?.anisotropic
        ? `anisotropic ${loaded.calibration.rowMmPerPx.toFixed(3)}×${loaded.calibration.colMmPerPx.toFixed(3)} mm/px (DICOM)`
        : "uncalibrated (px)";
  const flipBadge = loaded.flippedHorizontal ? " · flipped horizontally" : "";
  infoEl.hidden = false;
  infoEl.textContent = `${loaded.file.name} · ${loaded.width} × ${loaded.height} · ${loaded.format.toUpperCase()} · ${calBadge}${flipBadge}`;
  zoneEl.classList.add("has-files");
}

// ---------------------------------------------------------------------------------------------
// Monotonic per-slot radiograph loading (with pre-read size guard & rethrowSuperseded)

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
  // Abort any previous in-flight load for this slot
  activeLoadControllers[slot]?.abort(new DOMException("Superseded by newer file load", "AbortError"));
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal.reason ?? new DOMException("Cancelled", "AbortError"));
  signal?.addEventListener("abort", forwardAbort, { once: true });
  activeLoadControllers[slot] = controller;

  const label = slot === "t1" ? "Baseline T1" : "Follow-up T2";
  if (!quietStatus) {
    progress.begin(`Reading ${label}…`);
    progress.setCancellable(true);
    status(`Reading ${label}…`, false, "technical");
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
    const [file] = files;
    if (!file.size) {
      throw new Error(`${file.name || label} is empty.`);
    }
    // Check file size BEFORE allocating file.arrayBuffer()
    if (Number.isFinite(file.size) && file.size > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `${file.name || label} exceeds maximum size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const buffer = await file.arrayBuffer();
    checkCurrent();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > MAX_RASTER_FILE_BYTES) {
      throw new Error(
        `${file.name || label} exceeds maximum size (${Math.round(MAX_RASTER_FILE_BYTES / (1024 * 1024))} MiB).`,
      );
    }

    const decoded = await decodeRadiographBytes(bytes, file.name);
    checkCurrent();
    const digest = await sha256Hex(bytes);
    checkCurrent();

    const isPhantom = isStrictPhantomMatch(slot, file.name, digest);
    slots[slot] = {
      file,
      ...decoded,
      digest,
      isPhantom,
      flippedHorizontal: false,
      format: decoded.meta?.format || "image",
    };

    initializeSlotLandmarks(slot);
    updateSlotFileBadge(slot);
    clearRun({ resetView: false });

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

    $("emptyState").hidden = true;
    recomputeLiveRegistration();
    viewer.render();
    syncCommittedFiles(slot, false);

    if (!quietStatus) {
      progress.setProgress(0);
      const readyStr =
        slots.t1 && slots.t2
          ? `${file.name} loaded · T1 & T2 ready for superimposition`
          : `${label} (${file.name}) loaded · now load ${slot === "t1" ? "Follow-up T2" : "Baseline T1"}`;
      status(readyStr);
    }
    log.log(
      `Loaded ${label}: ${file.name} (${slots[slot].width} × ${slots[slot].height}, ${slots[slot].format}, phantom=${isPhantom})`,
      "info",
      "technical",
    );
  } catch (error) {
    const superseded = seq !== loadSeq[slot];
    if (!quietStatus) {
      progress.stopTimer(true);
      progress.setProgress(0);
    }
    if (restoreOnError && !superseded) {
      syncCommittedFiles(slot, true);
    }
    if (superseded && !rethrowSuperseded) {
      return;
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
    if (activeLoadControllers[slot] === controller) {
      activeLoadControllers[slot] = null;
    }
    if (!quietStatus && !isLoadingAny() && !running) {
      progress.stopTimer();
      progress.setCancellable(false);
    }
    updateControls();
  }
}

async function loadPairFiles(baselineFiles, followupFiles, { signal = null, message = "Loading T1/T2 pair…" } = {}) {
  signal?.throwIfAborted();
  if (running) {
    throw new Error("Wait for the current superimposition run to finish, or cancel it.");
  }
  progress.begin(message);
  progress.setCancellable(true);
  status(message, false, "technical");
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
    progress.setProgress(0);
    const doneMsg = `Loaded ${slots.t1.file.name} & ${slots.t2.file.name} · ready to compute superimposition`;
    status(doneMsg);
  } catch (error) {
    progress.stopTimer(true);
    progress.setProgress(0);
    throw error;
  } finally {
    if (!isLoadingAny() && !running) {
      progress.stopTimer();
      progress.setCancellable(false);
    }
    updateControls();
  }
}

// ---------------------------------------------------------------------------------------------
// Superimposition computation & frozen-snapshot artifact export

async function runSuperimposition(signal, rawSettings = formValues()) {
  if (!slots.t1 || !slots.t2) {
    throw new Error("Load both Baseline T1 and Follow-up T2 cephalograms first.");
  }
  if (isLoadingAny() || running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  const settings = readSettings(rawSettings);
  if (settings.landmarksT1Overrides || settings.landmarksT2Overrides) {
    applyFormSettings(settings);
    recomputeLiveRegistration();
    viewer.render();
  }

  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason ?? new DOMException("Cancelled", "AbortError"));
  signal?.addEventListener("abort", abort, { once: true });
  running = controller;
  progress.begin("Computing cephalometric superimposition…");
  progress.setCancellable(true);
  status("Computing cephalometric superimposition…", false, "technical");
  updateControls();
  clearRun({ resetView: false });

  try {
    const started = performance.now();
    const t1Snapshot = slots.t1;
    const t2Snapshot = slots.t2;
    const lmT1Snapshot = cloneLandmarks(landmarks.t1);
    const lmT2Snapshot = cloneLandmarks(landmarks.t2);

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

    controller.signal.throwIfAborted();
    progress.setProgress(0.4, "Fitting 2D rigid superimposition…");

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
    if (examples.some(example => example.files.some(file =>
      file.sha256 === t1Snapshot.digest || file.sha256 === t2Snapshot.digest))) {
      analysis.warnings.push("The starting landmarks are estimates on published figures. Review placement and scale before interpreting displacements.");
    }
    controller.signal.throwIfAborted();

    liveRegistration = analysis.registration;
    progress.setProgress(0.75, "Rendering composite overlay PNG…");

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
    controller.signal.throwIfAborted();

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

    run = { analysis, t1Info, t2Info, landmarkReview, record, csvText, files };
    renderSuperimposeReport($("report"), run);
    results.render(run.files);
    $("outputSection").open = true;
    viewer.render();

    const seconds = (performance.now() - started) / 1000;
    const reg = analysis.registration;
    const ojDelta = analysis.pancherz?.byId?.overjet?.delta;
    const ojStr = Number.isFinite(ojDelta)
      ? ` · ΔOverjet ${ojDelta >= 0 ? "+" : ""}${ojDelta.toFixed(2)} ${analysis.unit}`
      : "";
    const done =
      `${landmarkReview.statusPrefix}Superimposition complete · θ ${reg.rotationDeg >= 0 ? "+" : ""}${reg.rotationDeg.toFixed(2)}° · ` +
      `RMS ${reg.rms.toFixed(3)} ${reg.unit}${ojStr}`;

    log.log(`${done} (${reg.label})`, "info", "analysis");
    for (const warningMsg of analysis.warnings ?? []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(
      `Completed in ${seconds.toFixed(2)} s · ${analysis.calibration.note}`,
      "info",
      "technical",
    );
    progress.end(done);
    status(done);

    return {
      artifacts: Object.entries(run.files).map(([role, { file }]) => ({ role, file })),
      provenance: run.record,
    };
  } catch (error) {
    run = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(slots.t1 && slots.t2 ? "Ready" : "Drag and drop files");
    reportError(error);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (running === controller) {
      running = null;
    }
    progress.stopTimer();
    progress.setCancellable(false);
    updateControls();
  }
}

// ---------------------------------------------------------------------------------------------
// Event wiring, example selector, and WebMCP automation

function importSlotFiles(slot, filesPromise) {
  if (!isLoadingAny() && !running) {
    exampleControl.cancel();
  }
  return loadSlotFile(slot, filesPromise, {
    restoreOnError: true,
    rethrowSuperseded: false,
  }).catch(reportError);
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeLoadControllers.t1?.abort(new DOMException("Cancelled", "AbortError"));
  activeLoadControllers.t2?.abort(new DOMException("Cancelled", "AbortError"));
  running?.abort(new DOMException("Cancelled", "AbortError"));
};

$("t1Input").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importSlotFiles("t1", Promise.resolve(files));
});

$("t2Input").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importSlotFiles("t2", Promise.resolve(files));
});

const t1DropBinding = bindFileDrop(
  $("t1DropZone"),
  (filesPromise) => void importSlotFiles("t1", filesPromise),
  document,
  () => isLoadingAny() || Boolean(running),
);
const t2DropBinding = bindFileDrop(
  $("t2DropZone"),
  (filesPromise) => void importSlotFiles("t2", filesPromise),
  document,
  () => isLoadingAny() || Boolean(running),
);

$("method").addEventListener("change", () => {
  clearStaleRun();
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
  if (activeView !== "flicker") {
    setView("flicker");
  } else {
    viewer.render();
  }
  updateControls();
});

$("blendOpacity").addEventListener("input", () => {
  const pct = Number($("blendOpacity").value);
  blendOpacity = Math.max(0, Math.min(1, pct / 100));
  $("blendOpacityValue").textContent = `${Math.round(blendOpacity * 100)}%`;
  if (activeView === "blend") viewer.render();
});

$("wipePosition").addEventListener("input", () => {
  const pct = Number($("wipePosition").value);
  wipePosition = Math.max(0, Math.min(1, pct / 100));
  $("wipePositionValue").textContent = `${Math.round(wipePosition * 100)}%`;
  if (activeView === "wipe") viewer.render();
});

function handleScaleChange() {
  clearStaleRun();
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
  clearStaleRun();
  recomputeLiveRegistration();
  viewer.render();
  updateControls();
  status("Landmarks reset to initial positions", false, "analysis");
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
  if (!slots.t2 || isLoadingAny() || running) return;
  mirrorSlotHorizontal("t2");
  clearStaleRun();
  recomputeLiveRegistration();
  viewer.render();
  status("Mirrored Follow-up T2 horizontally", false, "analysis");
});

$("resetViewBtn").addEventListener("click", () => {
  viewer.resetView();
});

const exampleControl = createExampleSelector({
  examples,
  fileActions: false,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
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
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void runSuperimposition(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  operations: {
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
  },
});

window.addEventListener("pagehide", () => {
  t1DropBinding.destroy();
  t2DropBinding.destroy();
  exampleControl.destroy();
  viewer.destroy();
  activeLoadControllers.t1?.abort();
  activeLoadControllers.t2?.abort();
  running?.abort();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
