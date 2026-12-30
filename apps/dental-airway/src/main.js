// Airway & Sinus Volumetry: 3D CBCT pharyngeal airway MCA & volume and
// maxillary sinus volumetry + virtual sinus-floor graft fill in a Web Worker.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./dental-airway.css";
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
import { assertNiftiFileSize, assertTotalInputSize } from "@neurodesk/dental-core/volume3d";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  DEFAULTS,
  PINNED_REFERENCE,
  SettingsError,
  isVerifiedPinnedExample,
  readSettings,
} from "./config.js";
import { createMprCanvasController, renderFrozenSnapshotPng } from "./mprCanvas.js";
import { renderVolumetryReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "CBCT pharyngeal airway axial MCA & maxillary sinus volumetry",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "mpr", label: "MPR + Profile", active: true },
    { id: "axial", label: "Axial" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Volumetry view",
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
let input = null; // { file, sourceFiles, vol, sha256, isPinnedExample }
let seedMm = null; // [x, y, z] | null
let run = null; // { analysis, mask, graftMask, record, files, csvText }
let loading = null;
let running = null;
let loadSeq = 0;
let zBoundsAutoApplied = false;
let activeView = "mpr";
let workerMessageId = 0;

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function reportError(error) {
  if (error instanceof SettingsError) {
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

// ---------------------------------------------------------------------------------------------
// Interactive 2x2 MPR + Area Profile canvas

const canvas = $("canvas");

function blockCanvasInteractionWhileBusy(event) {
  if (loading || running) {
    event.stopImmediatePropagation();
  }
}
canvas.addEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);

function updateSliceSlidersFromViewer(nextSlices) {
  if (!input) return;
  const [nx, ny, nz] = input.vol.dims;
  $("axialSlice").max = String(Math.max(0, nz - 1));
  $("sagittalSlice").max = String(Math.max(0, nx - 1));
  $("coronalSlice").max = String(Math.max(0, ny - 1));
  $("axialSlice").value = String(nextSlices.axial);
  $("sagittalSlice").value = String(nextSlices.sagittal);
  $("coronalSlice").value = String(nextSlices.coronal);
  $("axialSliceLabel").textContent = `${nextSlices.axial + 1}/${nz}`;
  $("sagittalSliceLabel").textContent = `${nextSlices.sagittal + 1}/${nx}`;
  $("coronalSliceLabel").textContent = `${nextSlices.coronal + 1}/${ny}`;
}

function updateSeedReadout() {
  if (!seedMm) {
    $("seedReadout").textContent = "No seed placed — click any slice inside the cavity.";
    return;
  }
  const [x, y, z] = seedMm;
  $("seedReadout").textContent = `Seed: (${x.toFixed(1)}, ${y.toFixed(1)}, ${z.toFixed(1)}) mm`;
}

const mpr = createMprCanvasController(canvas, {
  onPlaceSeed: (worldMm, _vox, nextSlices) => {
    if (loading || running) return;
    seedMm = worldMm;
    clearStaleRun();
    updateSeedReadout();
    updateSliceSlidersFromViewer(nextSlices);
    updateControls();
    $("location").textContent = `Seed placed at (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm`;
    log.log(
      `Placed seed at (${worldMm.map((v) => v.toFixed(1)).join(", ")}) mm`,
      "info",
      "technical",
    );
  },
  onChangeSlices: (nextSlices) => {
    updateSliceSlidersFromViewer(nextSlices);
  },
  onZoomChange: (zoomVal) => {
    $("zoomSlider").value = String(zoomVal);
    $("zoomLabel").textContent = `${zoomVal.toFixed(1)}×`;
  },
  onHover: ({ plane, voxel, worldMm, intensity }) => {
    if (!input) return;
    const greyStr = Number.isFinite(intensity) ? `${intensity.toFixed(0)} CBCT grey` : "—";
    $("location").textContent = `${plane} · (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm · vox [${voxel.join(", ")}] · ${greyStr}`;
  },
});

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) {
    mpr.setDisplayOptions({ viewLayout: viewId === "axial" ? "axial" : "mpr" });
  }
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Run Segment & Measure to view the volumetry report");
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
    if (stage === "annotated" || stage === "mask" || stage === "mesh") {
      setView("mpr");
    } else {
      setView("report");
    }
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function readOptionalNumericInput(id) {
  const raw = $(id).value.trim();
  return raw === "" ? null : Number(raw);
}

function formValues() {
  return {
    mode: $("mode").value,
    maxIntensity: $("maxIntensity").value,
    zMinMm: $("zMinMm").value,
    zMaxMm: $("zMaxMm").value,
    graftLiftMm: $("graftLiftMm").value,
    seedMm,
  };
}

function syncModeFieldVisibility() {
  const modeVal = $("mode").value;
  $("graftField").hidden = modeVal !== "sinus";
}

function syncViewerDisplayOptions() {
  const ww = Number($("windowWidth").value);
  const wc = Number($("windowCenter").value);
  mpr.setDisplayOptions({
    mode: $("mode").value,
    showMask: $("showMask").checked,
    windowWidth: Number.isFinite(ww) && ww >= 50 ? ww : DEFAULTS.windowWidth,
    windowCenter: Number.isFinite(wc) ? wc : DEFAULTS.windowCenter,
    zMinMm: readOptionalNumericInput("zMinMm"),
    zMaxMm: readOptionalNumericInput("zMaxMm"),
  });
}

function applyPinnedReferenceForMode(modeVal, { preserveZBounds = false } = {}) {
  if (!input?.isPinnedExample) return;
  if (modeVal === "sinus") {
    seedMm = [...PINNED_REFERENCE.rightSinusSeedMm];
    if (!preserveZBounds) {
      $("zMinMm").value = "";
      $("zMaxMm").value = "";
      zBoundsAutoApplied = true;
    }
  } else {
    seedMm = [...PINNED_REFERENCE.airwaySeedMm];
    if (!preserveZBounds) {
      $("zMinMm").value = String(PINNED_REFERENCE.airwayZRangeMm[0]);
      $("zMaxMm").value = String(PINNED_REFERENCE.airwayZRangeMm[1]);
      zBoundsAutoApplied = true;
    }
  }
  mpr.setSeedMm(seedMm, true);
  updateSliceSlidersFromViewer(mpr.getSlices());
  updateSeedReadout();
  syncViewerDisplayOptions();
}

function applyFormSettings(settings) {
  $("mode").value = settings.mode;
  $("maxIntensity").value = String(settings.maxIntensity);
  $("zMinMm").value = settings.zMinMm !== null ? String(settings.zMinMm) : "";
  $("zMaxMm").value = settings.zMaxMm !== null ? String(settings.zMaxMm) : "";
  $("graftLiftMm").value = String(settings.graftLiftMm);
  if (settings.seedMm) {
    seedMm = [...settings.seedMm];
    mpr.setSeedMm(seedMm, true);
    updateSliceSlidersFromViewer(mpr.getSlices());
  }
  syncModeFieldVisibility();
  updateSeedReadout();
  syncViewerDisplayOptions();
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  results.inert = busy;
  $("imageInput").disabled = Boolean(running);
  for (const id of [
    "mode",
    "maxIntensity",
    "zMinMm",
    "zMaxMm",
    "graftLiftMm",
    "windowWidth",
    "windowCenter",
    "showMask",
  ]) {
    $(id).disabled = busy;
  }
  for (const id of ["axialSlice", "sagittalSlice", "coronalSlice", "zoomSlider", "resetViewBtn"]) {
    $(id).disabled = busy || !hasInput;
  }
  $("clearSeedBtn").disabled = busy || !hasInput || !seedMm;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput;
}

function clearRun({ resetView = true } = {}) {
  run = null;
  results.render();
  $("outputSection").open = false;
  $("report").replaceChildren();
  mpr.setSegmentation(null, null, null);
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
// Worker bridge (terminates immediately on Cancel / AbortSignal)

function runWorkerTask(message, transfer = [], { signal, onProgress } = {}) {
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
      reject(new Error(event.message || "The CBCT volumetry worker failed."));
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
// CBCT NIfTI & DICOM loading (monotonic loadSeq supersedes in-flight loads for Undo/re-drop)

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
    throw new Error("Wait for the current segmentation to finish, or cancel it.");
  }
  signal?.throwIfAborted();

  // Supersede any in-flight load (e.g., page-drop Undo replay or rapid re-drop).
  const seq = ++loadSeq;
  if (loading) {
    loading.abort(new DOMException("Superseded by a newer load", "AbortError"));
  }

  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const release = () => signal?.removeEventListener("abort", abort);

  loading = controller;
  progress.begin(message);
  status(message, false, "technical");
  updateControls();
  progress.setCancellable(true);
  const current = controller.signal;

  try {
    const rawFiles =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by a newer load", "AbortError");
      return;
    }
    current.throwIfAborted();

    const filesList = Array.from(rawFiles || []);
    if (filesList.length === 0) {
      throw new Error("Choose a 3D CBCT NIfTI volume or DICOM series.");
    }
    // Enforce total input byte budget BEFORE calling dcm2niix or reading file bytes.
    assertTotalInputSize(filesList);

    const hasDicom = filesList.some((f) => !/\.nii(\.gz)?$/i.test(f.name));
    if (hasDicom) {
      progress.setProgress(0.1, "Converting DICOM series via dcm2niix…");
      log.log(`Converting ${filesList.length} DICOM file(s) via dcm2niix…`, "info", "technical");
    }
    const images = await readImageFiles(filesList, { signal: current });
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by a newer load", "AbortError");
      return;
    }
    current.throwIfAborted();

    if (images.length !== 1) {
      throw new Error(
        `Choose one 3D CBCT NIfTI volume or one DICOM series; this selection produced ${images.length} volumes.`,
      );
    }
    const [file] = images;
    // Enforce pre-allocation byte budget BEFORE reading the file into memory.
    assertNiftiFileSize(file.size);
    const buffer = await file.arrayBuffer();
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by a newer load", "AbortError");
      return;
    }
    current.throwIfAborted();
    assertNiftiFileSize(buffer.byteLength);

    const { vol, sha256 } = await runWorkerTask(
      { task: "decode", buffer },
      [buffer],
      {
        signal: current,
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          progress.setProgress(0.1 + value * 0.85, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by a newer load", "AbortError");
      return;
    }
    current.throwIfAborted();

    const demo = examples.find(({ files }) => files[0].name === file.name && files[0].sha256 === sha256);
    if (input?.demo && !demo) $("maxIntensity").value = String(DEFAULTS.maxIntensity);
    const verifiedPinned = isVerifiedPinnedExample(file.name, sha256);
    input = { file, sourceFiles: filesList, demo: Boolean(demo), vol, sha256, isPinnedExample: verifiedPinned };

    clearRun();
    mpr.setVolume(vol);

    if (demo) {
      applyFormSettings(readSettings(demo.automation.parameters));
      zBoundsAutoApplied = true;
    } else if (verifiedPinned) {
      applyPinnedReferenceForMode($("mode").value);
    } else {
      // Never fabricate seeds on arbitrary user CBCT uploads; only clear auto-applied phantom Z bounds.
      seedMm = null;
      if (zBoundsAutoApplied) {
        $("zMinMm").value = "";
        $("zMaxMm").value = "";
        zBoundsAutoApplied = false;
      }
      mpr.setSeedMm(null, false);
      updateSliceSlidersFromViewer(mpr.getSlices());
      updateSeedReadout();
      syncViewerDisplayOptions();
    }

    $("emptyState").hidden = true;
    $("zoomSlider").value = "1";
    $("zoomLabel").textContent = "1.0×";
    syncCommittedFiles(false);

    const [nx, ny, nz] = vol.dims;
    const sp = vol.spacing.map((v) => v.toFixed(2)).join("×");
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${nx}×${ny}×${nz} · ${sp} mm${verifiedPinned ? " · reference seed applied" : ""}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = demo
      ? "DentVoxel loaded · review the sinus seed and upper bound"
      : verifiedPinned
      ? `${file.name} loaded with reference seed · ready to segment`
      : `${file.name} loaded · click inside the target cavity to place a seed`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${nx}×${ny}×${nz}, ${sp} mm, ${vol.datatype}, ${vol.affineSource})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      if (rethrowSuperseded) throw new DOMException("Superseded by a newer load", "AbortError");
      return;
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    release();
    if (seq === loadSeq) {
      if (loading === controller) {
        loading = null;
      }
      progress.stopTimer();
      progress.setCancellable(false);
      updateControls();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Segmentation & Measurement execution (inside Worker, frozen snapshot exports)

async function runSegmentation(signal, rawSettings = formValues()) {
  if (!input) {
    throw new Error("Load a 3D CBCT NIfTI volume before running segmentation.");
  }
  const settings = readSettings(rawSettings);
  if (!settings.seedMm) {
    throw new Error(
      "Place a seed point inside the target cavity (or pass seedMmJson) before running segmentation.",
    );
  }

  const operation = beginOperation(`Segmenting ${input.file.name}…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });

  try {
    const started = performance.now();
    // Clone voxel buffer so worker termination on cancel never detaches main-thread volume data.
    const dataCopy = new Float32Array(input.vol.data);
    const volPayload = {
      dims: input.vol.dims,
      spacing: input.vol.spacing,
      voxelVolumeMm3: input.vol.voxelVolumeMm3,
      affine: input.vol.affine,
      invAffine: input.vol.invAffine,
      affineSource: input.vol.affineSource,
      datatype: input.vol.datatype,
      minVal: input.vol.minVal,
      maxVal: input.vol.maxVal,
      warnings: input.vol.warnings,
      data: dataCopy,
    };

    const workerOut = await runWorkerTask(
      { task: "segment", vol: volPayload, settings },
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

    const { analysis, mask, graftMask, stlBytes, maskNiftiGz } = workerOut;
    const seedVox = analysis.parameters.seedVoxel;
    const keyAxialSlice =
      analysis.mode === "airway" && analysis.metrics.mca
        ? analysis.metrics.mca.sliceIndex
        : seedVox[2];

    const frozenSlices = {
      sagittal: seedVox[0],
      coronal: seedVox[1],
      axial: keyAxialSlice,
    };

    const ww = Number($("windowWidth").value);
    const wc = Number($("windowCenter").value);
    const snapshot = Object.freeze({
      vol: input.vol,
      mask,
      graftMask,
      analysis,
      seedVox,
      slices: frozenSlices,
      windowWidth: Number.isFinite(ww) && ww >= 50 ? ww : DEFAULTS.windowWidth,
      windowCenter: Number.isFinite(wc) ? wc : DEFAULTS.windowCenter,
      zMinMm: settings.zMinMm,
      zMaxMm: settings.zMaxMm,
    });

    const annotatedPngBytes = renderFrozenSnapshotPng(snapshot, canvas);

    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      maskNiftiGz,
      stlBytes,
      annotatedPngBytes,
    });

    run = { analysis, mask, graftMask, record, files, csvText };

    mpr.setSlices(frozenSlices);
    updateSliceSlidersFromViewer(frozenSlices);
    mpr.setSegmentation(mask, graftMask, analysis);

    renderVolumetryReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;

    const seconds = (performance.now() - started) / 1000;
    const leakSuffix = analysis.leakGuard.passed ? "" : " · leak-guard warning";
    let done;
    if (analysis.mode === "sinus" && analysis.metrics.sinus) {
      const s = analysis.metrics.sinus;
      done = `Sinus complete · Vol ${s.volumeCm3.toFixed(2)} cm³ · Graft (+${s.graftLiftMm.toFixed(0)} mm) ${s.graftVolumeCm3.toFixed(2)} cm³${leakSuffix}`;
    } else {
      const mca = analysis.metrics.mca;
      done = `Airway complete · Vol ${analysis.metrics.volumeCm3.toFixed(2)} cm³ · Axial MCA ${mca.areaMm2.toFixed(1)} mm² @ Z=${mca.zMm.toFixed(1)} mm${leakSuffix}`;
    }

    log.log(done, analysis.leakGuard.passed ? "info" : "warn", "analysis");
    log.log(
      `Segmented ${analysis.metrics.voxelCount.toLocaleString()} voxels, ${analysis.mesh.triangleCount.toLocaleString()} STL triangles in ${seconds.toFixed(2)} s`,
      "info",
      "technical",
    );
    for (const w of analysis.warnings) {
      log.log(w, "warn", "analysis");
    }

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
    mpr.setSegmentation(null, null, null);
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

$("mode").addEventListener("change", () => {
  syncModeFieldVisibility();
  clearStaleRun();
  if (input?.isPinnedExample) {
    applyPinnedReferenceForMode($("mode").value);
  } else {
    syncViewerDisplayOptions();
  }
  updateControls();
});

for (const id of ["maxIntensity", "zMinMm", "zMaxMm", "graftLiftMm"]) {
  $(id).addEventListener("input", () => {
    if (id === "zMinMm" || id === "zMaxMm") zBoundsAutoApplied = false;
    clearStaleRun();
    syncViewerDisplayOptions();
  });
  $(id).addEventListener("change", () => {
    if (id === "zMinMm" || id === "zMaxMm") zBoundsAutoApplied = false;
    clearStaleRun();
    syncViewerDisplayOptions();
  });
}

$("clearSeedBtn").addEventListener("click", () => {
  seedMm = null;
  clearStaleRun();
  mpr.setSeedMm(null, false);
  updateSeedReadout();
  updateControls();
  status("Seed cleared — click any slice inside the target cavity", false, "technical");
});

for (const [id, key] of [
  ["axialSlice", "axial"],
  ["sagittalSlice", "sagittal"],
  ["coronalSlice", "coronal"],
]) {
  $(id).addEventListener("input", () => {
    if (!input) return;
    const next = { ...mpr.getSlices(), [key]: Number($(id).value) };
    mpr.setSlices(next);
    updateSliceSlidersFromViewer(mpr.getSlices());
  });
}

for (const id of ["windowWidth", "windowCenter", "showMask"]) {
  $(id).addEventListener("input", syncViewerDisplayOptions);
  $(id).addEventListener("change", syncViewerDisplayOptions);
}

$("zoomSlider").addEventListener("input", () => {
  const z = Number($("zoomSlider").value);
  $("zoomLabel").textContent = `${z.toFixed(1)}×`;
  mpr.setDisplayOptions({ zoom: z });
});

$("resetViewBtn").addEventListener("click", () => {
  mpr.resetView();
});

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
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void runSegmentation(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    segment: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      // Only overlay parameters explicitly supplied by the WebMCP caller;
      // omitted optional fields preserve currently loaded UI values.
      const definedParams = {};
      for (const [key, value] of Object.entries(parameters ?? {})) {
        if (value !== undefined && value !== null && value !== "") {
          definedParams[key] = value;
        }
      }

      const priorUi = formValues();
      const hadManualZBounds =
        !zBoundsAutoApplied &&
        ($("zMinMm").value.trim() !== "" || $("zMaxMm").value.trim() !== "");

      await loadFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal, {
        rethrowSuperseded: true,
      });

      const requestedMode = definedParams.mode ?? priorUi.mode;
      // Apply mode-specific pinned reference seed & Z-bounds ONLY for the verified pinned example
      // without overwriting manually entered UI Z-bounds or explicit caller overrides.
      if (input?.isPinnedExample) {
        applyPinnedReferenceForMode(requestedMode, {
          preserveZBounds: hadManualZBounds,
        });
      }

      const base = formValues();
      const rawMerged = {
        ...base,
        ...definedParams,
        // Preserve explicit seedMmJson override over any pinned reference seed
        seedMm: definedParams.seedMmJson !== undefined ? undefined : base.seedMm,
      };
      const merged = readSettings(rawMerged);
      applyFormSettings(merged);
      return runSegmentation(signal, merged);
    },
  },
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockCanvasInteractionWhileBusy, true);
  exampleControl.destroy();
  mpr.destroy();
  loading?.abort();
  running?.abort();
});

syncModeFieldVisibility();
updateSeedReadout();
updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, mpr });
