// Third Molar Risk: interactive 3D CBCT impaction analysis, oblique reslicing,
// 3D mandibular canal clearance, and Rood & Shehab 7-sign checklist in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./third-molar.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  selectSingleConvertedVolume,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import { sha256Hex } from "@neurodesk/dental-core/raster";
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

const $ = (id) => document.getElementById(id);
const ADVANCED_FIELDS = new Set(["canalRadiusMm", "windowWidth", "windowCenter"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "CBCT impaction & mandibular canal proximity",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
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

// Populate the 3D landmark picker dropdown (9 anatomical landmarks + canal centerline point).
const activeLandmarkSelect = $("activeLandmark");
for (const def of POINT_LANDMARK_DEFS) {
  const opt = document.createElement("option");
  opt.value = def.id;
  opt.textContent = `${def.short} — ${def.name}`;
  activeLandmarkSelect.append(opt);
}
const canalOpt = document.createElement("option");
canalOpt.value = CANAL_PICKER_ID;
canalOpt.textContent = "IAN — Append mandibular canal point";
activeLandmarkSelect.append(canalOpt);
activeLandmarkSelect.value = POINT_LANDMARK_IDS[0];

// Application state
let input = null; // { file, sourceFiles, volume, sha256, isPinnedExample }
let landmarks = createEmptyLandmarks();
let fromPinnedPreset = false;
let activeLandmarkId = POINT_LANDMARK_IDS[0];
let run = null; // frozen snapshot of completed analysis + oblique slices + output files
let loading = null;
let running = null;
let loadSeq = 0;
let activeView = "mpr";
let workerMessageId = 0;

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function reportError(error) {
  if (error instanceof SettingsError) {
    if (ADVANCED_FIELDS.has(error.field)) $("advancedSettings").open = true;
    if (error.field === "roodSection") $("roodSection").open = true;
    $(error.field)?.focus();
  }
  status(
    error.name === "AbortError" ? "Cancelled" : error.message,
    error.name !== "AbortError",
  );
}

function syncCommittedFiles(cancelPending = false) {
  $("imageInput").dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: {
        files: input ? input.sourceFiles : [],
        ...(cancelPending ? { cancelPending: true } : {}),
      },
    }),
  );
}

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

// ---------------------------------------------------------------------------------------------
// Interactive 3-panel CBCT viewer

const canvas = $("canvas");

function blockCanvasInteractionWhileBusy(event) {
  if (loading || running) {
    event.stopImmediatePropagation();
  }
}
canvas.addEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);

const viewer = createThirdMolarViewer(canvas, {
  getLandmarks: () => landmarks,
  getActiveLandmarkId: () => (loading || running ? null : activeLandmarkId),
  onPlacePoint: (hit) => {
    if (loading || running || !input) return;
    const pt = hit.worldMm.map((v) => Number(v.toFixed(2)));
    if (activeLandmarkId === CANAL_PICKER_ID) {
      landmarks.canalPointsMm.push(pt);
      status(
        `Added canal point #${landmarks.canalPointsMm.length} (${pt.join(", ")} mm)`,
        false,
        "technical",
      );
    } else if (POINT_LANDMARK_IDS.includes(activeLandmarkId)) {
      landmarks[activeLandmarkId] = pt;
      const def = POINT_LANDMARK_DEFS.find((d) => d.id === activeLandmarkId);
      status(`Placed ${def?.short ?? activeLandmarkId} at (${pt.join(", ")} mm)`, false, "technical");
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
    clearStaleRun();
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

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) {
    viewer.setMode(viewId === "oblique" && run ? "oblique" : "mpr", run);
  }
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if ((detail.value === "oblique" || detail.value === "report") && !run) {
    status("Run Analyze Third Molar to view oblique slices and assessment report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

// ---------------------------------------------------------------------------------------------
// Controls and results

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "annotated") setView("oblique");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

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
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  results.inert = busy;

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

  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
}

function clearRun({ resetView = true } = {}) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView(resetView || activeView === "report" || activeView === "oblique" ? "mpr" : activeView);
}

function clearStaleRun() {
  if (!run) return;
  clearRun({ resetView: false });
}

function beginOperation(message, signal) {
  if (loading || running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  progress.begin(message);
  status(message, false, "technical");
  return { controller, release: () => signal?.removeEventListener("abort", abort) };
}

function finishOperation(operation) {
  operation.release();
  progress.stopTimer();
  progress.setCancellable(false);
  updateControls();
}

// ---------------------------------------------------------------------------------------------
// Worker bridge (immediate worker.terminate() on Cancel)

function runWorkerCommand(message, transferables, { signal, onProgress } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: "module" });
    const id = ++workerMessageId;
    const stop = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      stop();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (event) => {
      stop();
      reject(new Error(event.message || "The third molar CBCT worker failed."));
    };
    worker.onmessage = ({ data }) => {
      if (data.id !== id) return;
      if (data.type === "progress") {
        onProgress?.(data.value, data.message);
        return;
      }
      stop();
      if (data.type === "error") reject(new Error(data.message));
      else resolve(data.result);
    };
    worker.postMessage({ ...message, id }, transferables || []);
  });
}

function configureSliceSliders(volume, centerWorldMm = null) {
  const [nx, ny, nz] = volume.dims;
  let i = Math.floor(nx / 2);
  let j = Math.floor(ny / 2);
  let k = Math.floor(nz / 2);
  if (centerWorldMm) {
    const [fi, fj, fk] = worldToVoxel(
      volume.invAffine,
      centerWorldMm[0],
      centerWorldMm[1],
      centerWorldMm[2],
    );
    i = Math.max(0, Math.min(nx - 1, Math.round(fi)));
    j = Math.max(0, Math.min(ny - 1, Math.round(fj)));
    k = Math.max(0, Math.min(nz - 1, Math.round(fk)));
  }
  $("sliceSagittal").max = String(Math.max(0, nx - 1));
  $("sliceCoronal").max = String(Math.max(0, ny - 1));
  $("sliceAxial").max = String(Math.max(0, nz - 1));
  $("sliceSagittal").value = String(i);
  $("sliceCoronal").value = String(j);
  $("sliceAxial").value = String(k);
  $("sliceSagittalVal").textContent = String(i);
  $("sliceCoronalVal").textContent = String(j);
  $("sliceAxialVal").textContent = String(k);
  return { i, j, k };
}

// ---------------------------------------------------------------------------------------------
// CBCT NIfTI & DICOM loading (readImageFiles, assertNiftiFileSize BEFORE arrayBuffer(), decode in worker)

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
  if (loading && replaceInFlight) {
    const prev = loading;
    loading = null;
    prev.abort(new DOMException("Superseded", "AbortError"));
  }
  let operation;
  try {
    operation = beginOperation(message, signal);
  } catch (error) {
    if (restoreOnError) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw error;
  }
  const token = ++loadSeq;
  loading = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  const assertCurrentLoad = () => {
    current.throwIfAborted();
    if (token !== loadSeq) {
      throw new DOMException("Superseded", "AbortError");
    }
  };
  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    assertCurrentLoad();
    const chosen = Array.from(rawFiles || []);
    if (!chosen.length) {
      throw new Error("Choose one CBCT NIfTI file (.nii or .nii.gz) or one DICOM series.");
    }
    assertTotalInputSize(chosen);
    const images = await readImageFiles(chosen, { signal: current });
    assertCurrentLoad();
    const { file, warning: seriesWarning } = await selectSingleConvertedVolume(images);
    assertCurrentLoad();
    // Enforce byte budget BEFORE reading the file into memory.
    assertNiftiFileSize(file.size);
    const buffer = await file.arrayBuffer();
    assertCurrentLoad();
    const bytes = new Uint8Array(buffer);
    const digest = await sha256Hex(bytes);
    assertCurrentLoad();

    const volume = await runWorkerCommand(
      { type: "decode", bytes },
      [bytes.buffer],
      {
        signal: current,
        onProgress: (value, msg) => {
          if (token !== loadSeq) return;
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    assertCurrentLoad();
    if (seriesWarning) {
      volume.warnings = [seriesWarning, ...(volume.warnings || [])];
    }

    const demo = examples.find(({ files }) => files[0].name === file.name && files[0].sha256 === digest);
    const preset = demo && readSettings(demo.automation.parameters);
    const pinned = isPinnedSyntheticExample(file.name, digest);
    input = { file, sourceFiles: chosen, volume, sha256: digest, isPinnedExample: pinned, presetToothFdi: preset?.toothFdi ?? DEFAULTS.toothFdi };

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

    const initialSlices = configureSliceSliders(
      volume,
      landmarks.m3ApexMm,
    );
    viewer.setWindowLevel({
      width: Number($("windowWidth").value) || DEFAULTS.windowWidth,
      center: Number($("windowCenter").value) || DEFAULTS.windowCenter,
    });
    viewer.setVolume(volume, initialSlices);
    clearRun({ resetView: true });
    $("emptyState").hidden = true;
    syncCommittedFiles(false);

    const [nx, ny, nz] = volume.dims;
    const sp = volume.spacing.map((s) => s.toFixed(2)).join("×");
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${nx}×${ny}×${nz} · ${sp} mm`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = preset
      ? "DentVoxel loaded · review the illustrative FDI #38 landmarks"
      : pinned
      ? `${file.name} loaded with reference FDI #48 landmarks · ready to analyze`
      : `${file.name} loaded · place M2, M3, ramus, and canal landmarks to analyze`;
    for (const warningMsg of volume.warnings || []) {
      log.log(warningMsg, "warning", "analysis");
    }
    const warnSuffix = volume.warnings?.length ? ` · ${volume.warnings[0]}` : "";
    status(`${readyMsg}${warnSuffix}`);
    log.log(
      `Loaded ${file.name} (${nx}×${ny}×${nz}, ${sp} mm, ${volume.affineSource}, pinned=${pinned})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (token === loadSeq) {
      progress.stopTimer(true);
      progress.setProgress(0);
      if (restoreOnError) syncCommittedFiles(true);
    }
    throw error;
  } finally {
    operation.release();
    if (loading === operation.controller) {
      loading = null;
      finishOperation(operation);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Worker-backed third molar analysis + frozen snapshot exports

async function computeAnalysis(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a CBCT volume before running analysis.");
  const settings = readSettings(rawSettings);
  applyFormSettings(settings);

  const operation = beginOperation(`Analyzing ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });

  try {
    const started = performance.now();
    const landmarksSnapshot = cloneLandmarks(landmarks);
    const windowWidth = Number($("windowWidth").value) || DEFAULTS.windowWidth;
    const windowCenter = Number($("windowCenter").value) || DEFAULTS.windowCenter;

    // Copy volume voxel buffer for worker transfer so interactive viewer retains its copy.
    const dataCopy = new Float32Array(input.volume.data);
    const workerVolume = {
      dims: input.volume.dims,
      spacing: input.volume.spacing,
      affine: input.volume.affine,
      invAffine: input.volume.invAffine,
      warnings: input.volume.warnings || [],
      data: dataCopy,
    };

    const { analysis, obliqueSlices } = await runWorkerCommand(
      {
        type: "analyze",
        volume: workerVolume,
        landmarks: landmarksSnapshot,
        toothFdi: settings.toothFdi,
        canalRadiusMm: settings.canalRadiusMm,
        roodSignIds: settings.roodSignIds,
      },
      [dataCopy.buffer],
      {
        signal: current,
        onProgress: (value, msg) => {
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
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

    run = { analysis, obliqueSlices, record, files, csvText };

    renderRiskReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    setView("oblique");

    const seconds = (performance.now() - started) / 1000;
    const done =
      `Analysis complete · FDI #${analysis.toothFdi} · Winter ${analysis.winter.angleDeg >= 0 ? "+" : ""}${analysis.winter.angleDeg.toFixed(1)}° (${analysis.winter.classification})` +
      ` · P&G ${analysis.pellGregory.code} · Wall clearance ${analysis.canal.wallClearanceMm.toFixed(2)} mm`;
    log.log(done, "info", "analysis");
    for (const warningMsg of analysis.warnings || []) {
      log.log(warningMsg, "warning", "analysis");
    }
    log.log(
      `Computed 3D metrics & 3 oblique reslices in ${seconds.toFixed(2)} s (canal=${analysis.canal.canalPosition}, rood=${analysis.roodShehab.positiveCount}/7)`,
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
    progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    if (running === operation.controller) {
      running = null;
    }
    finishOperation(operation);
  }
}

// ---------------------------------------------------------------------------------------------
// UI event wiring, examples, and WebMCP automation

function importFiles(files) {
  if (!running) {
    exampleControl.cancel();
  }
  return loadFiles(files, undefined, {
    restoreOnError: true,
    replaceInFlight: true,
  }).catch((error) => {
    if (error?.name === "AbortError" && error?.message === "Superseded") return;
    reportError(error);
  });
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  running?.abort();
};

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
});

$("toothFdi").addEventListener("change", () => {
  const resolved = resolveLandmarksForToothFdi({
    presetToothFdi: input?.presetToothFdi,
    landmarks,
    toothFdi: $("toothFdi").value,
    fromPinnedPreset,
  });
  landmarks = resolved.landmarks;
  fromPinnedPreset = resolved.fromPinnedPreset;
  clearStaleRun();
  if (resolved.clearedPinnedPreset) {
    activeLandmarkId = POINT_LANDMARK_IDS[0];
    activeLandmarkSelect.value = POINT_LANDMARK_IDS[0];
    updateLandmarkSummary();
    updateControls();
    viewer.render();
    status(
      `Switched to FDI #${$("toothFdi").value} — cleared reference #${input.presetToothFdi} landmarks; place landmarks for #${$("toothFdi").value}`,
      false,
      "analysis",
    );
  }
});

$("canalRadiusMm").addEventListener("input", () => clearStaleRun());
$("canalRadiusMm").addEventListener("change", () => clearStaleRun());

for (const el of document.querySelectorAll("input[data-rood-sign]")) {
  el.addEventListener("change", () => {
    clearStaleRun();
  });
}

activeLandmarkSelect.addEventListener("change", () => {
  activeLandmarkId = activeLandmarkSelect.value;
  viewer.render();
});

$("undoCanalBtn").addEventListener("click", () => {
  if (!input || landmarks.canalPointsMm.length === 0) return;
  landmarks.canalPointsMm.pop();
  clearStaleRun();
  updateLandmarkSummary();
  updateControls();
  viewer.render();
  status("Removed last mandibular canal point", false, "technical");
});

$("clearLandmarksBtn").addEventListener("click", () => {
  if (!input) return;
  landmarks = createEmptyLandmarks();
  fromPinnedPreset = false;
  activeLandmarkId = POINT_LANDMARK_IDS[0];
  activeLandmarkSelect.value = POINT_LANDMARK_IDS[0];
  clearStaleRun();
  updateLandmarkSummary();
  updateControls();
  viewer.render();
  status("Cleared 3D landmarks", false, "analysis");
});

function bindSliceSlider(sliderId, labelId, axisKey) {
  $(sliderId).addEventListener("input", () => {
    const val = Number($(sliderId).value);
    $(labelId).textContent = String(val);
    if (activeView !== "mpr") setView("mpr");
    viewer.setSlices({ [axisKey]: val });
  });
}
bindSliceSlider("sliceSagittal", "sliceSagittalVal", "i");
bindSliceSlider("sliceCoronal", "sliceCoronalVal", "j");
bindSliceSlider("sliceAxial", "sliceAxialVal", "k");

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

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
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
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void computeAnalysis(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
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
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);
  exampleControl.destroy();
  viewer.destroy();
  loading?.abort();
  running?.abort();
});

updateLandmarkSummary();
updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
