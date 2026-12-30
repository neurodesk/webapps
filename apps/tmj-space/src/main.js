// TMJ Joint Space: corrected oblique condylar CBCT reslicing, Ikeda-Kawamura
// sagittal & coronal joint spaces, and Pullinger-Hollender concentricity.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./tmj-space.css";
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
import { imageFiles, registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  assertNiftiFileSize,
  assertTotalInputSize,
  voxelToWorld,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import { sha256Hex } from "@neurodesk/dental-core/raster";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  DEFAULT_LEFT_ANGLE_DEG,
  DEFAULT_RIGHT_ANGLE_DEG,
  PINNED_EXAMPLE,
  SettingsError,
  formatCenterMmJson,
  matchesPinnedExample,
  parseCenterMm,
  readSettings,
} from "./config.js";
import { createTmjViewer, renderSnapshotPngBytes } from "./viewer.js";
import { renderTmjReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const ADVANCED_FIELDS = new Set(["rightCenterMmJson", "leftCenterMmJson"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Corrected oblique condylar CBCT reslicing & joint-space morphometry",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "mpr", label: "MPR Panels", active: true },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "TMJ view",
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

// ---------------------------------------------------------------------------------------------
// Application state

let input = null; // { file, sourceFiles, volume, isPinnedExample, sha256 }
let axialIndex = 0;
let sideMode = "bilateral";
let activeSide = "right";
let rightCenterMm = null;
let rightAngleDeg = DEFAULT_RIGHT_ANGLE_DEG;
let leftCenterMm = null;
let leftAngleDeg = DEFAULT_LEFT_ANGLE_DEG;
let landmarkOverrides = { right: {}, left: {} };
let run = null;
let loading = null;
let running = null;
let activeView = "mpr";
let workerMessageId = 0;
let loadSeq = 0;
let editRevision = 0;

function markEdited() {
  editRevision += 1;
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

function cloneOverrides() {
  const copySide = (obj) => {
    const out = {};
    for (const [key, pair] of Object.entries(obj || {})) {
      if (pair?.condylePointMm && pair?.fossaPointMm) {
        out[key] = {
          condylePointMm: [...pair.condylePointMm],
          fossaPointMm: [...pair.fossaPointMm],
        };
      }
    }
    return out;
  };
  return {
    right: copySide(landmarkOverrides.right),
    left: copySide(landmarkOverrides.left),
  };
}

function hasAnyOverrides() {
  return (
    Object.keys(landmarkOverrides.right).length > 0 ||
    Object.keys(landmarkOverrides.left).length > 0
  );
}

function syncViewer() {
  viewer.update({
    volume: input?.volume ?? null,
    axialIndex,
    sideMode,
    activeSide,
    rightCenterMm,
    rightAngleDeg,
    leftCenterMm,
    leftAngleDeg,
    analysis: run?.analysis ?? null,
    invert: $("invertDisplay").checked,
  });
}

function syncAngleAndCenterInputs() {
  const angle = activeSide === "right" ? rightAngleDeg : leftAngleDeg;
  $("horizontalAngleDeg").value = String(angle);
  $("horizontalAngleValue").textContent = `${angle}°`;
  $("rightCenterMmJson").value = formatCenterMmJson(rightCenterMm);
  $("leftCenterMmJson").value = formatCenterMmJson(leftCenterMm);
  if (input?.volume) {
    const zMm = voxelToWorld(input.volume.affine, 0, 0, axialIndex)[2];
    $("axialSlice").max = String(Math.max(0, input.volume.dims[2] - 1));
    $("axialSlice").value = String(axialIndex);
    $("axialSliceValue").textContent = `${axialIndex + 1}/${input.volume.dims[2]} (${zMm.toFixed(1)} mm)`;
  } else {
    $("axialSliceValue").textContent = "—";
  }
}

function setAxialIndexForCenter(centerMm) {
  if (!input?.volume || !centerMm) return;
  const [, , fk] = worldToVoxel(
    input.volume.invAffine,
    centerMm[0],
    centerMm[1],
    centerMm[2],
  );
  axialIndex = Math.max(0, Math.min(input.volume.dims[2] - 1, Math.round(fk)));
}

// ---------------------------------------------------------------------------------------------
// Interactive 3-panel TMJ viewer

const canvas = $("canvas");

const viewer = createTmjViewer(canvas, {
  isBusy: () => Boolean(loading || running),
  onPlaceCenter: (side, worldMm) => {
    markEdited();
    const snapped = worldMm.map((v) => Number(v.toFixed(2)));
    if (side === "right") {
      rightCenterMm = snapped;
      landmarkOverrides.right = {};
    } else {
      leftCenterMm = snapped;
      landmarkOverrides.left = {};
    }
    clearStaleRun();
    syncAngleAndCenterInputs();
    syncViewer();
    updateControls();
    $("location").textContent =
      `${side === "right" ? "Right" : "Left"} condyle center: [${snapped.map((v) => v.toFixed(1)).join(", ")}] mm`;
  },
  onMoveLandmark: (side, key, endpoint, worldMm) => {
    markEdited();
    const baseSpace = run?.analysis?.[side]?.spaces?.[key];
    const existing = landmarkOverrides[side][key] || (
      baseSpace?.condylePointMm && baseSpace?.fossaPointMm
        ? {
            condylePointMm: [...baseSpace.condylePointMm],
            fossaPointMm: [...baseSpace.fossaPointMm],
          }
        : null
    );
    if (!existing) return;
    existing[endpoint] = worldMm.map((v) => Number(v.toFixed(3)));
    landmarkOverrides[side][key] = existing;

    // Update live preview point and clear frozen export snapshot so user re-measures cleanly.
    clearStaleRun();
    syncViewer();
    updateControls();
    $("location").textContent =
      `Adjusted ${side} ${key.toUpperCase()} (${endpoint === "condylePointMm" ? "condyle" : "fossa"}) → [${worldMm.map((v) => v.toFixed(1)).join(", ")}] mm · click Measure Joint Spaces to update report`;
  },
  onHover: ({ panel, worldMm, hu }) => {
    if (!input) return;
    const panelName =
      panel === "axial"
        ? "Axial"
        : panel === "sagittal"
          ? "Oblique Sagittal"
          : "Oblique Coronal";
    $("location").textContent =
      `${panelName} · (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm · ${hu.toFixed(0)} HU`;
  },
});

const themeObserver = new MutationObserver(() => {
  if (input) syncViewer();
});
themeObserver.observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-neurodesk-theme", "data-theme", "class"],
});

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) syncViewer();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Measure joint spaces first to view the report");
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
    if (stage === "annotated") setView("mpr");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function formValues() {
  return {
    side: $("side").value,
    boneThreshold: Number($("boneThreshold").value),
    rightCenterMm,
    rightAngleDeg,
    leftCenterMm,
    leftAngleDeg,
    landmarkOverrides: cloneOverrides(),
  };
}

function applySettingsToUi(settings) {
  sideMode = settings.side;
  $("side").value = sideMode;
  if (sideMode === "right") activeSide = "right";
  else if (sideMode === "left") activeSide = "left";
  $("activeSide").value = activeSide;

  $("boneThreshold").value = String(settings.boneThreshold);
  $("boneThresholdValue").textContent = `${settings.boneThreshold} HU`;

  rightCenterMm = settings.rightCenterMm ? [...settings.rightCenterMm] : null;
  rightAngleDeg = settings.rightAngleDeg;
  leftCenterMm = settings.leftCenterMm ? [...settings.leftCenterMm] : null;
  leftAngleDeg = settings.leftAngleDeg;

  const focusCenter = activeSide === "right" ? rightCenterMm : leftCenterMm;
  if (focusCenter) setAxialIndexForCenter(focusCenter);
  syncAngleAndCenterInputs();
  syncViewer();
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  viewer.setBusy(busy);
  results.inert = busy;

  for (const id of [
    "imageInput",
    "side",
    "activeSide",
    "boneThreshold",
    "rightCenterMmJson",
    "leftCenterMmJson",
    "invertDisplay",
  ]) {
    $(id).disabled = busy;
  }

  $("axialSlice").disabled = busy || !hasInput;
  $("horizontalAngleDeg").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  $("clearOverridesBtn").disabled = busy || !hasInput || !hasAnyOverrides();
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
}

function clearRun({ resetView = true } = {}) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  setView(resetView || activeView === "report" ? "mpr" : activeView);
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
// Worker helper (terminates immediately on Cancel / AbortSignal)

function runWorkerTask(message, { transfer = [], signal, onProgress } = {}) {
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
      reject(new Error(event.message || "The TMJ worker failed."));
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
    worker.postMessage({ ...message, id }, transfer);
  });
}

// ---------------------------------------------------------------------------------------------
// CBCT NIfTI-1 / DICOM series loading (supersedes in-flight loads via monotonic loadSeq)

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading CBCT volume…", restoreOnError = true, rethrowSuperseded = false } = {},
) {
  if (running) {
    if (restoreOnError) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  const seq = ++loadSeq;
  const prevLoading = loading;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const operation = {
    controller,
    release: () => signal?.removeEventListener("abort", abort),
  };

  loading = controller;
  viewer.setBusy(true);
  prevLoading?.abort(new DOMException("Superseded by newer load", "AbortError"));
  progress.begin(message);
  status(message, false, "technical");
  updateControls();
  progress.setCancellable(true);
  const current = controller.signal;

  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by newer load", "AbortError");
      return;
    }
    if (!rawFiles || rawFiles.length === 0) {
      throw new Error("Choose a 3D CBCT NIfTI file or DICOM series.");
    }
    assertTotalInputSize(rawFiles);

    const isDirectNiftiOnly = rawFiles.every((f) => /\.nii(\.gz)?$/i.test(f.name));
    if (!isDirectNiftiOnly) {
      progress.setProgress(0.1, "Converting DICOM series to NIfTI…");
      status("Converting DICOM series to NIfTI…", false, "technical");
    }
    const converted = await readImageFiles(rawFiles, { signal: current });
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by newer load", "AbortError");
      return;
    }
    if (converted.length !== 1) {
      throw new Error(
        `Choose one 3D CBCT NIfTI file or a single DICOM series; found ${converted.length} volumes.`,
      );
    }
    const [file] = converted;

    // Enforce bounded file size BEFORE calling file.arrayBuffer().
    assertNiftiFileSize(file.size);
    const buffer = await file.arrayBuffer();
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by newer load", "AbortError");
      return;
    }
    const bytes = new Uint8Array(buffer);
    assertNiftiFileSize(bytes.byteLength);

    const digest = await sha256Hex(bytes);
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by newer load", "AbortError");
      return;
    }

    const volume = await runWorkerTask(
      { action: "decode", bytes },
      {
        transfer: [bytes.buffer],
        signal: current,
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by newer load", "AbortError");
      return;
    }

    // Auto-apply reference condyle centers ONLY when exact filename AND SHA-256 match the pinned example.
    const isPinnedExample = rawFiles.length === 1 && matchesPinnedExample(file.name, digest);
    input = {
      file,
      sourceFiles: [...rawFiles],
      volume,
      isPinnedExample,
      sha256: digest,
    };
    markEdited();

    landmarkOverrides = { right: {}, left: {} };
    if (isPinnedExample) {
      rightCenterMm = [...PINNED_EXAMPLE.rightCenterMm];
      rightAngleDeg = PINNED_EXAMPLE.rightAngleDeg;
      leftCenterMm = [...PINNED_EXAMPLE.leftCenterMm];
      leftAngleDeg = PINNED_EXAMPLE.leftAngleDeg;
      setAxialIndexForCenter(rightCenterMm);
    } else {
      rightCenterMm = null;
      leftCenterMm = null;
      rightAngleDeg = DEFAULT_RIGHT_ANGLE_DEG;
      leftAngleDeg = DEFAULT_LEFT_ANGLE_DEG;
      axialIndex = Math.floor(volume.dims[2] * 0.5);
    }

    $("invertDisplay").checked = false;
    clearRun();
    syncAngleAndCenterInputs();
    syncViewer();
    $("emptyState").hidden = true;
    syncCommittedFiles(false);

    const dimsStr = `${volume.dims[0]}×${volume.dims[1]}×${volume.dims[2]}`;
    const spStr = `${volume.spacing.map((s) => s.toFixed(2)).join("×")} mm`;
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${dimsStr} · ${spStr}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = isPinnedExample
      ? `${file.name} loaded with verified phantom condyle centers · ready to measure`
      : `${file.name} loaded · place condyle center on Axial slice to measure`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${dimsStr}, ${spStr}, ${volume.datatype}, ${volume.affineSource}${isPinnedExample ? ", synthetic phantom angles -20°/+20°" : ""})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by newer load", "AbortError");
      if (signal?.aborted) throw error;
      return;
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    operation.release();
    if (seq === loadSeq && loading === controller) {
      loading = null;
      progress.stopTimer();
      progress.setCancellable(false);
      updateControls();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// TMJ joint space measurement

async function measureJointSpaces(signal, rawSettings = formValues()) {
  if (!input) {
    throw new Error("Load a 3D CBCT NIfTI or DICOM volume before measuring joint spaces.");
  }
  const settings = readSettings(rawSettings);
  const runEditRevision = editRevision;

  const operation = beginOperation(`Measuring TMJ joint spaces (${settings.side})…`, signal);
  running = operation.controller;
  viewer.setBusy(true);
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });

  try {
    const started = performance.now();
    const volumePayload = {
      dims: input.volume.dims,
      spacing: input.volume.spacing,
      affine: input.volume.affine,
      invAffine: input.volume.invAffine,
      affineSource: input.volume.affineSource,
      datatype: input.volume.datatype,
      warnings: input.volume.warnings,
      data: input.volume.data,
    };

    const analysis = await runWorkerTask(
      {
        action: "measure",
        volume: volumePayload,
        settings,
      },
      {
        signal: current,
        onProgress: (value, msg) => {
          progress.setProgress(value * 0.9, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (editRevision !== runEditRevision) {
      log.log("Discarded stale measurement after landmark or center edit.", "info", "technical");
      throw new DOMException("Stale measurement discarded after edit", "AbortError");
    }

    if (examples.some(example => example.files.some(file => file.sha256 === input.sha256))) {
      analysis.normCaveat = "DentVoxel case 3 has no documented bite position. Distances describe only the captured position. Initial centers and angles are estimates.";
      analysis.warnings.unshift(analysis.normCaveat);
      for (const side of [analysis.right, analysis.left]) {
        if (!side) continue;
        for (const space of Object.values(side.spaces)) {
          space.zScore = null;
          space.status = "unavailable";
        }
        side.pullinger.category = "unavailable";
        side.pullinger.bandLabel = "Bite position unknown";
      }
    }
    const annotatedPngBytes = renderSnapshotPngBytes(input.volume, analysis, {
      inputName: input.file.name,
      invert: $("invertDisplay").checked,
    });

    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      sha256: input.sha256,
      volumeMeta: input.volume,
      settings,
      annotatedPngBytes,
    });

    if (editRevision !== runEditRevision) {
      log.log("Discarded stale measurement after landmark or center edit.", "info", "technical");
      throw new DOMException("Stale measurement discarded after edit", "AbortError");
    }

    run = { analysis, settings, record, files, csvText };

    renderTmjReport($("report"), analysis, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;
    syncViewer();

    const seconds = (performance.now() - started) / 1000;
    const summaryParts = [];
    if (analysis.right) {
      const r = analysis.right;
      const p = Number.isFinite(r.pullinger.linearRatioPct)
        ? `${r.pullinger.linearRatioPct >= 0 ? "+" : ""}${r.pullinger.linearRatioPct.toFixed(1)}%`
        : "—";
      summaryParts.push(
        `R AJS ${r.spaces.ajs.distanceMm?.toFixed(2) ?? "—"} / SJS ${r.spaces.sjs.distanceMm?.toFixed(2) ?? "—"} / PJS ${r.spaces.pjs.distanceMm?.toFixed(2) ?? "—"} mm (${p})`,
      );
    }
    if (analysis.left) {
      const l = analysis.left;
      const p = Number.isFinite(l.pullinger.linearRatioPct)
        ? `${l.pullinger.linearRatioPct >= 0 ? "+" : ""}${l.pullinger.linearRatioPct.toFixed(1)}%`
        : "—";
      summaryParts.push(
        `L AJS ${l.spaces.ajs.distanceMm?.toFixed(2) ?? "—"} / SJS ${l.spaces.sjs.distanceMm?.toFixed(2) ?? "—"} / PJS ${l.spaces.pjs.distanceMm?.toFixed(2) ?? "—"} mm (${p})`,
      );
    }
    const done = `Measured · ${summaryParts.join(" · ")}`;

    log.log(done, "info", "analysis");
    log.log(
      `Measured ${settings.side} TMJ (threshold ${settings.boneThreshold} HU) in ${seconds.toFixed(2)} s`,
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
// UI events, pinned examples, and WebMCP automation

function importFiles(files) {
  if (!running) {
    exampleControl.cancel();
  }
  return loadFiles(files, undefined, { restoreOnError: true }).catch(reportError);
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

$("side").addEventListener("change", () => {
  markEdited();
  sideMode = $("side").value;
  if (sideMode === "right") activeSide = "right";
  else if (sideMode === "left") activeSide = "left";
  $("activeSide").value = activeSide;
  clearStaleRun();
  syncAngleAndCenterInputs();
  syncViewer();
});

$("activeSide").addEventListener("change", () => {
  activeSide = $("activeSide").value;
  const center = activeSide === "right" ? rightCenterMm : leftCenterMm;
  if (center) setAxialIndexForCenter(center);
  syncAngleAndCenterInputs();
  syncViewer();
});

$("axialSlice").addEventListener("input", () => {
  axialIndex = Number($("axialSlice").value);
  syncAngleAndCenterInputs();
  syncViewer();
});

$("horizontalAngleDeg").addEventListener("input", () => {
  markEdited();
  const angle = Number($("horizontalAngleDeg").value);
  if (activeSide === "right") {
    rightAngleDeg = angle;
    landmarkOverrides.right = {};
  } else {
    leftAngleDeg = angle;
    landmarkOverrides.left = {};
  }
  clearStaleRun();
  syncAngleAndCenterInputs();
  syncViewer();
  updateControls();
});

$("boneThreshold").addEventListener("input", () => {
  markEdited();
  $("boneThresholdValue").textContent = `${$("boneThreshold").value} HU`;
  clearStaleRun();
});

function handleCenterTextInput(side, elementId) {
  markEdited();
  const raw = $(elementId).value.trim();
  clearStaleRun();
  if (!raw) {
    if (side === "right") {
      rightCenterMm = null;
      landmarkOverrides.right = {};
    } else {
      leftCenterMm = null;
      landmarkOverrides.left = {};
    }
    syncViewer();
    updateControls();
    return;
  }
  try {
    const parsed = parseCenterMm(raw, elementId);
    if (side === "right") {
      rightCenterMm = parsed;
      landmarkOverrides.right = {};
    } else {
      leftCenterMm = parsed;
      landmarkOverrides.left = {};
    }
    if (activeSide === side) setAxialIndexForCenter(parsed);
    syncAngleAndCenterInputs();
    syncViewer();
    updateControls();
  } catch {
    // Allow partial typing; full validation occurs on Measure Joint Spaces.
  }
}

$("rightCenterMmJson").addEventListener("change", () =>
  handleCenterTextInput("right", "rightCenterMmJson"),
);
$("leftCenterMmJson").addEventListener("change", () =>
  handleCenterTextInput("left", "leftCenterMmJson"),
);

$("zoomInBtn").addEventListener("click", () => viewer.zoomIn());
$("zoomOutBtn").addEventListener("click", () => viewer.zoomOut());
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

$("clearOverridesBtn").addEventListener("click", () => {
  markEdited();
  landmarkOverrides = { right: {}, left: {} };
  clearStaleRun();
  syncViewer();
  updateControls();
  status("Manual landmark overrides cleared", false, "technical");
});

$("invertDisplay").addEventListener("change", () => syncViewer());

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
      },
    );
    assertCurrent();
    if (example.automation?.parameters) {
      applySettingsToUi(readSettings(example.automation.parameters));
      updateControls();
    }
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  try {
    const raw = {
      ...formValues(),
      rightCenterMmJson: $("rightCenterMmJson").value,
      leftCenterMmJson: $("leftCenterMmJson").value,
      rightCenterMm: undefined,
      leftCenterMm: undefined,
    };
    const parsed = readSettings(raw);
    applySettingsToUi(parsed);
    void measureJointSpaces(undefined, {
      ...parsed,
      landmarkOverrides: cloneOverrides(),
    }).catch(reportError);
  } catch (error) {
    reportError(error);
  }
});

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    analyze: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      const incomingFiles = imageFiles(inputs, inputDetails);
      const sameLoadedInput =
        Boolean(input) &&
        incomingFiles.length > 0 &&
        incomingFiles.length === input.sourceFiles.length &&
        incomingFiles.every((f, idx) => f === input.sourceFiles[idx]);
      if (!sameLoadedInput) {
        await loadFiles(Promise.resolve(incomingFiles), signal, { rethrowSuperseded: true });
      }

      const currentUi = formValues();
      const hasRightCenterParam =
        parameters?.rightCenterMmJson !== undefined && parameters.rightCenterMmJson !== "";
      const hasLeftCenterParam =
        parameters?.leftCenterMmJson !== undefined && parameters.leftCenterMmJson !== "";

      const merged = readSettings({
        side: parameters?.side !== undefined ? parameters.side : currentUi.side,
        boneThreshold:
          parameters?.boneThreshold !== undefined
            ? parameters.boneThreshold
            : currentUi.boneThreshold,
        rightCenterMm: hasRightCenterParam ? undefined : currentUi.rightCenterMm,
        rightCenterMmJson: hasRightCenterParam ? parameters.rightCenterMmJson : undefined,
        rightAngleDeg:
          parameters?.rightAngleDeg !== undefined
            ? parameters.rightAngleDeg
            : currentUi.rightAngleDeg,
        leftCenterMm: hasLeftCenterParam ? undefined : currentUi.leftCenterMm,
        leftCenterMmJson: hasLeftCenterParam ? parameters.leftCenterMmJson : undefined,
        leftAngleDeg:
          parameters?.leftAngleDeg !== undefined
            ? parameters.leftAngleDeg
            : currentUi.leftAngleDeg,
        landmarkOverrides: currentUi.landmarkOverrides,
      });
      applySettingsToUi(merged);
      return measureJointSpaces(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  themeObserver.disconnect();
  exampleControl.destroy();
  viewer.destroy();
  loading?.abort();
  running?.abort();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
