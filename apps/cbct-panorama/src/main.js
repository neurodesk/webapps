// CBCT Panorama: curved panoramic MPR and perpendicular buccal-lingual cross-sectional
// CBCT reslicer running off-main-thread in a cancellable Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./cbct-panorama.css";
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
  MAX_NIFTI_FILE_BYTES,
  assertNiftiFileSize,
  assertTotalInputSize,
  worldToVoxel,
} from "@neurodesk/dental-core/volume3d";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  LIMITS,
  SettingsError,
  WL_PRESETS,
  readSettings,
} from "./config.js";
import {
  buildDefaultArchControlPoints,
  cloneArchPoints,
  fitArchControlPointsFromVolume,
  getReferenceMandibleArchMm,
  isReferenceMandiblePhantom,
} from "./core/panorama.js";
import { createCbctPanoramaViewer } from "./viewer.js";
import { renderPanoramaReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const ADVANCED_FIELDS = new Set(["crossSectionWidthMm", "crossSectionHeightMm"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Curved panoramic MPR & cross-sectional CBCT reslicer",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "all", label: "Multi-view", active: true },
    { id: "axial", label: "Axial" },
    { id: "panorama", label: "Panorama" },
    { id: "cross-section", label: "Cross-section" },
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

// Application state
let input = null; // { file, volume, sha256, isReferencePhantom }
let archControlPointsMm = [];
let archOrigin = "default-centered";
let addPointMode = false;
let run = null; // { reconstruction, inputName, record, files, csvText }
let activeCrossSectionIndex = 0;
let loading = null;
let running = null;
let loadSeq = 0;
let activeView = "all";
let workerMessageId = 0;

function makeSupersededError() {
  return new DOMException("Superseded", "AbortError");
}

function isSupersededError(error) {
  return error?.name === "AbortError" && error?.message === "Superseded";
}

function readArrayBufferAbortable(file, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    signal?.addEventListener("abort", onAbort, { once: true });
    file.arrayBuffer().then(
      (buffer) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(buffer);
      },
      (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function resolveSingleNiftiFile(files, signal) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Choose a 3D CBCT NIfTI volume or a single DICOM series.");
  }
  const isSingleNifti = files.length === 1 && /\.nii(\.gz)?$/i.test(files[0].name);
  if (isSingleNifti) {
    const [file] = files;
    // Enforce NIfTI file size limit BEFORE reading bytes into memory.
    assertNiftiFileSize(file.size);
    return file;
  }

  // Enforce total input size budget (128 MiB) BEFORE reading or converting DICOM series.
  let totalBytes = 0;
  for (const f of files) {
    const size = Number(f?.size);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error("Invalid input file size.");
    }
    totalBytes += size;
    if (totalBytes > MAX_NIFTI_FILE_BYTES) {
      throw new Error(
        `Selected files (${(totalBytes / (1024 * 1024)).toFixed(1)} MiB) exceed the ${(MAX_NIFTI_FILE_BYTES / (1024 * 1024)).toFixed(0)} MiB safety limit.`,
      );
    }
  }
  if (totalBytes === 0) {
    throw new Error("Selected files are empty.");
  }

  const hasNonNifti = files.some((f) => !/\.nii(\.gz)?$/i.test(f.name));
  if (hasNonNifti) {
    progress.setProgress(0.1, "Converting DICOM series to NIfTI-1…");
    log.log(`Converting ${files.length} input file(s) via dcm2niix…`, "info", "technical");
  }
  const converted = await readImageFiles(files, { signal });
  signal?.throwIfAborted();
  if (converted.length === 0) {
    throw new Error(
      "No 3D NIfTI volume could be produced. Choose one NIfTI file or a single DICOM series.",
    );
  }
  if (converted.length > 1) {
    throw new Error(
      `Expected one 3D CBCT volume or a single DICOM series, but found ${converted.length} volumes. Select one series at a time.`,
    );
  }
  const [niftiFile] = converted;
  assertNiftiFileSize(niftiFile.size);
  return niftiFile;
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
        files: input ? [input.file] : [],
        ...(cancelPending ? { cancelPending: true } : {}),
      },
    }),
  );
}

function currentWindowLevel() {
  const ww = Math.max(
    LIMITS.windowWidth.min,
    Math.min(LIMITS.windowWidth.max, Number($("windowWidth").value) || 2500),
  );
  const wl = Math.max(
    LIMITS.windowLevel.min,
    Math.min(LIMITS.windowLevel.max, Number($("windowLevel").value) || 500),
  );
  return { windowWidth: ww, windowLevel: wl };
}

function updateActiveSectionLocation() {
  if (!run) return;
  const sec = run.reconstruction.crossSections[activeCrossSectionIndex];
  if (!sec) return;
  const total = run.reconstruction.crossSections.length;
  $("activeSection").value = String(activeCrossSectionIndex);
  $("activeSectionValue").textContent = `#${activeCrossSectionIndex + 1}/${total} (${sec.arcMm.toFixed(1)} mm)`;
  $("location").textContent = `Section #${activeCrossSectionIndex + 1}/${total} · arc ${sec.arcMm.toFixed(1)} / ${run.reconstruction.metrics.totalArchLengthMm.toFixed(1)} mm · BL ${sec.widthMm} × SI ${sec.heightMm} mm · mean ${sec.stats.meanHu.toFixed(0)} HU`;
}

// ---------------------------------------------------------------------------------------------
// Interactive 3-panel Canvas 2D viewer

const canvas = $("canvas");

function blockCanvasInteractionWhileBusy(event) {
  if (loading || running) {
    event.stopImmediatePropagation();
  }
}
canvas.addEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);

const viewer = createCbctPanoramaViewer(canvas, {
  onSelectPoint: (index, pt) => {
    if (loading || running) return;
    $("location").textContent = `Arch P${index + 1} (${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm)`;
  },
  onMovePoint: (index, pt) => {
    if (loading || running || !input) return;
    if (index < 0 || index >= archControlPointsMm.length) return;
    archControlPointsMm[index] = [...pt];
    archOrigin = "user-edited";
    clearStaleRun();
    viewer.setControlPoints(archControlPointsMm, index);
    $("location").textContent = `Arch P${index + 1} moved to (${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm)`;
    updateControls();
  },
  onAddPoint: (pt) => {
    if (loading || running || !input) return;
    if (archControlPointsMm.length >= LIMITS.maxArchPoints) {
      status(`Arch spline is limited to ${LIMITS.maxArchPoints} control points.`, true, "technical");
      return;
    }
    archControlPointsMm.push([...pt]);
    archOrigin = "user-edited";
    addPointMode = false;
    viewer.setAddPointMode(false);
    clearStaleRun();
    viewer.setControlPoints(archControlPointsMm, archControlPointsMm.length - 1);
    $("location").textContent = `Added arch P${archControlPointsMm.length} (${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm)`;
    updateControls();
  },
  onSelectCrossSection: (index) => {
    if (!run) return;
    activeCrossSectionIndex = index;
    updateActiveSectionLocation();
    if (activeView === "report") {
      renderPanoramaReport($("report"), run, activeCrossSectionIndex);
    }
  },
  onHover: (infoHit) => {
    if (!input) return;
    if (infoHit.panel === "axial" && infoHit.worldMm) {
      const [x, y, z] = infoHit.worldMm;
      $("location").textContent = `Axial (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)} mm) · ${archControlPointsMm.length} arch pts`;
    } else if (infoHit.panel === "panorama" && Number.isFinite(infoHit.arcMm) && run) {
      $("location").textContent = `Panorama arc ${infoHit.arcMm.toFixed(1)} / ${run.reconstruction.metrics.totalArchLengthMm.toFixed(1)} mm · click to select cross-section`;
    }
  },
});

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (showReport) {
    renderPanoramaReport($("report"), run, activeCrossSectionIndex);
  } else {
    viewer.setViewMode(viewId);
  }
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Reconstruct panorama to inspect the metrics report");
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
    if (stage === "panorama_png" || stage === "panorama_nifti") setView("panorama");
    else if (stage === "cross_sections_png") setView("cross-section");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function formValues() {
  return {
    slabThicknessMm: $("slabThicknessMm").value,
    slabMode: $("slabMode").value,
    crossSectionSpacingMm: $("crossSectionSpacingMm").value,
    crossSectionWidthMm: $("crossSectionWidthMm").value,
    crossSectionHeightMm: $("crossSectionHeightMm").value,
  };
}

function applyFormSettings(settings) {
  $("slabThicknessMm").value = String(settings.slabThicknessMm);
  $("slabMode").value = settings.slabMode;
  $("crossSectionSpacingMm").value = String(settings.crossSectionSpacingMm);
  $("crossSectionWidthMm").value = String(settings.crossSectionWidthMm);
  $("crossSectionHeightMm").value = String(settings.crossSectionHeightMm);
  if (settings.archPointsMm) {
    archControlPointsMm = cloneArchPoints(settings.archPointsMm);
    archOrigin = "parameter-supplied";
    viewer.setControlPoints(archControlPointsMm, 0);
  }
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  const hasRun = Boolean(run);
  results.inert = busy;
  viewer.setLocked(busy);

  for (const id of [
    "imageInput",
    "slabThicknessMm",
    "slabMode",
    "crossSectionSpacingMm",
    "crossSectionWidthMm",
    "crossSectionHeightMm",
    "wlPreset",
    "windowWidth",
    "windowLevel",
  ]) {
    $(id).disabled = busy;
  }

  $("axialSlice").disabled = busy || !hasInput;
  $("activeSection").disabled = busy || !hasRun;
  $("addPointModeBtn").disabled = busy || !hasInput;
  $("addPointModeBtn").setAttribute("aria-pressed", String(addPointMode));
  $("addPointModeBtn").textContent = addPointMode ? "Adding pt…" : "Add point";
  $("removePointBtn").disabled = busy || !hasInput || archControlPointsMm.length <= 2;
  $("resetArchBtn").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput || archControlPointsMm.length < 2;
}

function clearRun({ resetView = true } = {}) {
  run = null;
  activeCrossSectionIndex = 0;
  $("activeSection").min = "0";
  $("activeSection").max = "0";
  $("activeSection").value = "0";
  $("activeSectionValue").textContent = "—";
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  viewer.setReconstruction(null);
  setView(resetView || activeView === "report" ? "all" : activeView);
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

function matchExamplePreset(name, sha256) {
  return examples.find(
    (item) => Boolean(item.automation?.parameters)
      && item.files?.some((f) => f.name === name && f.sha256 === sha256),
  ) ?? null;
}

function initializeArchForInput(volume, isReferencePhantom, examplePreset = null, resetDefaults = false) {
  addPointMode = false;
  viewer.setAddPointMode(false);
  if (isReferencePhantom) {
    if (resetDefaults) applyFormSettings(readSettings({}));
    archControlPointsMm = getReferenceMandibleArchMm();
    archOrigin = "reference-phantom";
    // Align axial slider to the reference arch z = 6.0 mm plane
    const [, , fk] = worldToVoxel(volume.invAffine, 0, 0, archControlPointsMm[0][2]);
    return Math.max(0, Math.min(volume.dims[2] - 1, Math.round(fk)));
  }
  if (examplePreset?.automation?.parameters) {
    applyFormSettings(readSettings({ ...examplePreset.automation.parameters }));
    archOrigin = "example-preset";
    const [, , fk] = worldToVoxel(volume.invAffine, 0, 0, archControlPointsMm[0][2]);
    return Math.max(0, Math.min(volume.dims[2] - 1, Math.round(fk)));
  }
  if (resetDefaults) applyFormSettings(readSettings({}));
  const fitted = fitArchControlPointsFromVolume(volume);
  if (fitted) {
    archControlPointsMm = fitted.points;
    archOrigin = "auto-fitted";
    return Math.max(0, Math.min(volume.dims[2] - 1, fitted.sliceIndex));
  }
  archControlPointsMm = buildDefaultArchControlPoints(volume);
  archOrigin = "default-centered";
  return Math.floor((volume.dims[2] - 1) / 2);
}

// ---------------------------------------------------------------------------------------------
// Cancellable Web Worker execution

function runInWorker(message, { signal, onProgress, transfer = [] } = {}) {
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
      reject(new Error(event.message || "The CBCT panorama worker failed."));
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
    worker.postMessage({ id, ...message }, transfer);
  });
}

// ---------------------------------------------------------------------------------------------
// Volume loading (size guard BEFORE arrayBuffer/DICOM conversion, decoded in Web Worker)

async function loadFiles(
  filesSource,
  signal,
  { message = "Loading CBCT volume…", restoreOnError = true, supersedeLoading = false } = {},
) {
  const mySeq = ++loadSeq;
  if (supersedeLoading && loading && !running) {
    const prevLoading = loading;
    loading = null;
    prevLoading.abort(makeSupersededError());
  }
  let operation;
  try {
    operation = beginOperation(message, signal);
  } catch (error) {
    if (restoreOnError && mySeq === loadSeq) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw error;
  }
  loading = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  try {
    const files =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const file = await resolveSingleNiftiFile(files, current);
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const arrayBuffer = await readArrayBufferAbortable(file, current);
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();
    const bytes = new Uint8Array(arrayBuffer);

    const decoded = await runInWorker(
      { action: "decode", bytes },
      {
        signal: current,
        transfer: [bytes.buffer],
        onProgress: (value, msg) => {
          if (mySeq !== loadSeq) return;
          progress.setProgress(value, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();
    if (mySeq !== loadSeq) throw makeSupersededError();

    const hadExamplePreset = Boolean(input?.examplePreset);
    const { volume, sha256 } = decoded;
    const isRefPhantom = isReferenceMandiblePhantom(file.name, sha256);
    const examplePreset = !isRefPhantom ? matchExamplePreset(file.name, sha256) : null;

    input = {
      file,
      volume,
      sha256,
      isReferencePhantom: isRefPhantom,
      examplePreset,
    };

    const initialAxialIdx = initializeArchForInput(volume, isRefPhantom, examplePreset, hadExamplePreset);
    $("axialSlice").min = "0";
    $("axialSlice").max = String(Math.max(0, volume.dims[2] - 1));
    $("axialSlice").value = String(initialAxialIdx);
    $("axialSliceValue").textContent = `${initialAxialIdx + 1} / ${volume.dims[2]}`;

    clearRun();
    const wl = currentWindowLevel();
    viewer.setWindowLevel(wl.windowWidth, wl.windowLevel);
    viewer.setVolume(volume, initialAxialIdx);
    viewer.setControlPoints(archControlPointsMm, 0);
    $("emptyState").hidden = true;
    syncCommittedFiles(false);

    const spStr = volume.spacing.map((s) => s.toFixed(2)).join("×");
    const archTag = isRefPhantom
      ? "reference arch"
      : archOrigin === "example-preset"
        ? "preset arch"
        : archOrigin === "auto-fitted"
          ? "auto-fitted arch"
          : "centered arch";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${volume.dims.join("×")} · ${spStr} mm (${volume.affineSource}) · ${archTag}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    for (const w of volume.warnings || []) {
      log.log(w, "warn", "technical");
    }

    const readyMsg = isRefPhantom
      ? `${file.name} loaded with verified reference mandible arch · ready to reconstruct`
      : archOrigin === "example-preset"
        ? `${file.name} loaded with preset mandibular arch · adjust arch or reconstruct`
        : archOrigin === "auto-fitted"
          ? `${file.name} loaded with auto-fitted bone arch · adjust arch or reconstruct`
          : `${file.name} loaded · no dental arch auto-fitted; place the arch by hand on the axial view`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${volume.dims.join("×")}, spacing ${spStr} mm, ${volume.affineSource}, sha256 ${sha256.slice(0, 12)}…)`,
      "info",
      "technical",
    );
  } catch (error) {
    if (mySeq !== loadSeq) {
      throw makeSupersededError();
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    operation.release();
    if (loading === operation.controller) {
      loading = null;
    }
    if (mySeq === loadSeq) {
      progress.stopTimer();
      progress.setCancellable(false);
      updateControls();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Curved panoramic & cross-section reconstruction in Web Worker

async function reconstructPanorama(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a 3D CBCT NIfTI volume before reconstructing.");
  const settings = readSettings(rawSettings);
  if (settings.archPointsMm) {
    archControlPointsMm = cloneArchPoints(settings.archPointsMm);
    archOrigin = "parameter-supplied";
    viewer.setControlPoints(archControlPointsMm, 0);
  }
  if (archControlPointsMm.length < 2) {
    throw new Error("Place at least 2 arch control points before reconstructing.");
  }

  const operation = beginOperation(`Reconstructing panorama for ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });

  try {
    const started = performance.now();
    const frozenArch = cloneArchPoints(archControlPointsMm);
    const frozenOrigin = archOrigin;
    const wl = currentWindowLevel();

    const { reconstruction, panoramaNiftiGz } = await runInWorker(
      {
        action: "reconstruct",
        volume: input.volume,
        controlPointsMm: frozenArch,
        options: {
          slabThicknessMm: settings.slabThicknessMm,
          slabMode: settings.slabMode,
          crossSectionSpacingMm: settings.crossSectionSpacingMm,
          crossSectionWidthMm: settings.crossSectionWidthMm,
          crossSectionHeightMm: settings.crossSectionHeightMm,
          archOrigin: frozenOrigin,
        },
      },
      {
        signal: current,
        onProgress: (value, msg) => {
          progress.setProgress(value * 0.92, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    const runWarnings = [...(input.volume.warnings || [])];
    if (frozenOrigin === "default-centered") {
      runWarnings.push(
        "No dental arch could be auto-fitted; reconstructed with the default centered arch. Place or adjust the arch control points by hand on the axial view.",
      );
    }

    const { record, files, csvText } = buildOutputFiles(reconstruction, panoramaNiftiGz, {
      inputName: input.file.name,
      inputSha256: input.sha256,
      isReferencePhantom: input.isReferencePhantom,
      windowWidth: wl.windowWidth,
      windowLevel: wl.windowLevel,
      warnings: runWarnings,
    });

    run = {
      reconstruction,
      inputName: input.file.name,
      record,
      files,
      csvText,
    };

    activeCrossSectionIndex = reconstruction.metrics.activeCrossSectionIndex;
    $("activeSection").min = "0";
    $("activeSection").max = String(Math.max(0, reconstruction.crossSections.length - 1));
    $("activeSection").value = String(activeCrossSectionIndex);
    updateActiveSectionLocation();

    renderPanoramaReport($("report"), run, activeCrossSectionIndex);
    results.render(run.files);
    $("outputSection").open = true;
    viewer.setReconstruction(reconstruction, activeCrossSectionIndex);

    const seconds = (performance.now() - started) / 1000;
    const { metrics } = reconstruction;
    const done = `Panorama ready · arch ${metrics.totalArchLengthMm.toFixed(1)} mm · ${metrics.crossSectionCount} cross-sections (${metrics.slabMode}, ${metrics.slabThicknessMm} mm)`;
    log.log(
      `${done} · ${metrics.panoramaDims[0]}×${metrics.panoramaDims[1]} px · origin: ${metrics.archOrigin}`,
      "info",
      "analysis",
    );
    log.log(
      `Reconstructed curved MPR and ${metrics.crossSectionCount} cross-sections in ${seconds.toFixed(2)} s`,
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
// User events, examples, and WebMCP automation

function importFiles(files) {
  if (loading && !running) {
    loadSeq += 1;
    const prevLoading = loading;
    loading = null;
    prevLoading.abort(makeSupersededError());
  }
  if (!running) {
    exampleControl.cancel();
  }
  return loadFiles(files, undefined, {
    restoreOnError: true,
    supersedeLoading: true,
  }).catch((error) => {
    if (isSupersededError(error)) return;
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

$("axialSlice").addEventListener("input", () => {
  if (!input) return;
  const idx = Number($("axialSlice").value);
  $("axialSliceValue").textContent = `${idx + 1} / ${input.volume.dims[2]}`;
  viewer.setAxialSlice(idx);
});

$("activeSection").addEventListener("input", () => {
  if (!run) return;
  activeCrossSectionIndex = Number($("activeSection").value);
  viewer.setActiveCrossSection(activeCrossSectionIndex);
  updateActiveSectionLocation();
  if (activeView === "report") {
    renderPanoramaReport($("report"), run, activeCrossSectionIndex);
  }
});

for (const id of [
  "slabThicknessMm",
  "slabMode",
  "crossSectionSpacingMm",
  "crossSectionWidthMm",
  "crossSectionHeightMm",
]) {
  $(id).addEventListener("change", () => clearStaleRun());
  $(id).addEventListener("input", () => clearStaleRun());
}

$("wlPreset").addEventListener("change", () => {
  const key = $("wlPreset").value;
  if (key !== "custom" && WL_PRESETS[key]) {
    $("windowWidth").value = String(WL_PRESETS[key].windowWidth);
    $("windowLevel").value = String(WL_PRESETS[key].windowLevel);
  }
  const wl = currentWindowLevel();
  viewer.setWindowLevel(wl.windowWidth, wl.windowLevel);
});

function handleCustomWlChange() {
  $("wlPreset").value = "custom";
  const wl = currentWindowLevel();
  viewer.setWindowLevel(wl.windowWidth, wl.windowLevel);
}
$("windowWidth").addEventListener("input", handleCustomWlChange);
$("windowLevel").addEventListener("input", handleCustomWlChange);

$("addPointModeBtn").addEventListener("click", () => {
  if (!input) return;
  addPointMode = !addPointMode;
  viewer.setAddPointMode(addPointMode);
  updateControls();
  status(
    addPointMode ? "Click on the Axial panel to append a new arch control point" : "Add-point mode disabled",
    false,
    "technical",
  );
});

$("removePointBtn").addEventListener("click", () => {
  if (!input || archControlPointsMm.length <= 2) return;
  const idx = viewer.getSelectedPointIndex();
  archControlPointsMm.splice(idx, 1);
  archOrigin = "user-edited";
  clearStaleRun();
  viewer.setControlPoints(archControlPointsMm, Math.max(0, idx - 1));
  updateControls();
  status(`Removed arch point (${archControlPointsMm.length} points remaining)`, false, "analysis");
});

$("resetArchBtn").addEventListener("click", () => {
  if (!input) return;
  const axialIdx = initializeArchForInput(input.volume, input.isReferencePhantom, input.examplePreset);
  $("axialSlice").value = String(axialIdx);
  $("axialSliceValue").textContent = `${axialIdx + 1} / ${input.volume.dims[2]}`;
  viewer.setAxialSlice(axialIdx);
  viewer.setControlPoints(archControlPointsMm, 0);
  clearStaleRun();
  updateControls();
  status("Arch control points reset to initial spline", false, "analysis");
});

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
        supersedeLoading: true,
      },
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void reconstructPanorama(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    run: async ({ inputs, inputDetails, parameters, signal }) => {
      await loadFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal);
      const overrides = Object.fromEntries(
        Object.entries(parameters ?? {}).filter(([, value]) => value !== undefined),
      );
      const merged = readSettings({ ...formValues(), ...overrides });
      applyFormSettings(merged);
      viewer.render();
      return reconstructPanorama(signal, merged);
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

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
