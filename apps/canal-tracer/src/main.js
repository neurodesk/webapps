// Mandibular Canal Tracer: 3D inferior alveolar nerve canal centerline tracing,
// orthogonal radial diameter profiling, optional root-apex clearance, and STL/NIfTI export.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./canal-tracer.css";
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
import { MAX_NIFTI_FILE_BYTES, assertNiftiFileSize } from "@neurodesk/dental-core/volume3d";
import { sha256Hex } from "@neurodesk/dental-core/raster";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  DEFAULTS,
  SettingsError,
  isVerifiedMandiblePhantom,
  readSettings,
  referenceSeedsForSide,
  resolveSeedsForSide,
} from "./config.js";
import { createMprCanvasViewer, renderMprSnapshotPng } from "./mprCanvas.js";
import { renderCanalReport } from "./display.js";
import { buildOutputFiles } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const ADVANCED_FIELDS = new Set(["targetIntensity", "windowWidth", "windowCenter"]);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "3D inferior alveolar canal tracing & STL/NIfTI export",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "mpr", label: "MPR", active: true },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "Canal workspace view",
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
let input = null; // { file, sourceFiles, volume, isVerifiedPhantom, sha256 }
let seeds = { startMm: null, endMm: null, rootApexMm: null };
let activeSide = $("side").value;
let run = null;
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

function fmtCoords(pt) {
  if (!pt) return "not placed";
  return `${pt[0].toFixed(1)}, ${pt[1].toFixed(1)}, ${pt[2].toFixed(1)} mm`;
}

function updateSeedSummary() {
  const el = $("seedSummary");
  if (!input) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  const parts = [
    `MF: ${fmtCoords(seeds.startMm)}`,
    `MnF: ${fmtCoords(seeds.endMm)}`,
  ];
  if (seeds.rootApexMm) {
    parts.push(`Apex: ${fmtCoords(seeds.rootApexMm)}`);
  }
  el.hidden = false;
  el.textContent = parts.join(" · ");
}

function updateSliceSliders(slices) {
  if (!input) return;
  const [nx, ny, nz] = input.volume.dims;
  $("axialSlider").max = String(Math.max(0, nz - 1));
  $("sagittalSlider").max = String(Math.max(0, nx - 1));
  $("coronalSlider").max = String(Math.max(0, ny - 1));
  $("axialSlider").value = String(slices.axial);
  $("sagittalSlider").value = String(slices.sagittal);
  $("coronalSlider").value = String(slices.coronal);
  $("axialOut").textContent = String(slices.axial + 1);
  $("sagittalOut").textContent = String(slices.sagittal + 1);
  $("coronalOut").textContent = String(slices.coronal + 1);
}

// ---------------------------------------------------------------------------------------------
// Interactive 3-panel MPR canvas viewer

const canvas = $("mprCanvas");

function blockCanvasWhileBusy(event) {
  if (loading || running) {
    event.stopImmediatePropagation();
  }
}
canvas.addEventListener("pointerdown", blockCanvasWhileBusy, true);

const viewer = createMprCanvasViewer(canvas, {
  getState: () => ({
    seeds,
    profile: run?.analysis?.profile ?? null,
    mask: run?.analysis?.mask ?? null,
    rootApexClearance: run?.analysis?.summary?.rootApex ?? null,
  }),
  onSliceChange: (slices) => {
    updateSliceSliders(slices);
  },
  onPickWorldMm: ({ worldMm }) => {
    if (loading || running || !input) return;
    const mode = $("seedMode").value;
    if (mode === "start") {
      seeds.startMm = [...worldMm];
      clearStaleRun();
      updateSeedSummary();
      updateControls();
      $("seedMode").value = seeds.endMm ? "rootApex" : "end";
      status(`Mandibular foramen seed placed (${fmtCoords(seeds.startMm)})`, false, "technical");
    } else if (mode === "end") {
      seeds.endMm = [...worldMm];
      clearStaleRun();
      updateSeedSummary();
      updateControls();
      status(`Mental foramen seed placed (${fmtCoords(seeds.endMm)})`, false, "technical");
    } else if (mode === "rootApex") {
      seeds.rootApexMm = [...worldMm];
      clearStaleRun();
      updateSeedSummary();
      updateControls();
      status(`Root apex landmark placed (${fmtCoords(seeds.rootApexMm)})`, false, "technical");
    }
    $("location").textContent = `World (${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm`;
  },
  onHover: ({ worldMm, greyValue }) => {
    if (!input) return;
    $("location").textContent =
      `(${worldMm[0].toFixed(1)}, ${worldMm[1].toFixed(1)}, ${worldMm[2].toFixed(1)}) mm · ${Math.round(greyValue)} CBCT GV`;
  },
});

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  $("sliceSliders").hidden = !input || showReport;
  if (!showReport) viewer.render();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "report" && !run) {
    status("Trace a mandibular canal to view the morphometry report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

// ---------------------------------------------------------------------------------------------
// Controls, results, and operations

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (!run) return;
    if (stage === "annotated" || stage === "mask" || stage === "stl") setView("mpr");
    else setView("report");
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function formValues() {
  return {
    side: $("side").value,
    targetIntensity: $("targetIntensity").value,
    startMm: seeds.startMm,
    endMm: seeds.endMm,
    rootApexMm: seeds.rootApexMm,
  };
}

function updateControls() {
  const busy = Boolean(loading || running);
  const hasInput = Boolean(input);
  const hasRequiredSeeds = Boolean(seeds.startMm && seeds.endMm);
  results.inert = busy;
  for (const id of [
    "imageInput",
    "side",
    "seedMode",
    "targetIntensity",
    "windowWidth",
    "windowCenter",
    "invertVolume",
    "axialSlider",
    "sagittalSlider",
    "coronalSlider",
  ]) {
    $(id).disabled = busy || (!hasInput && id.endsWith("Slider"));
  }
  $("clearRootApexBtn").disabled = busy || !hasInput || !seeds.rootApexMm;
  $("clearSeedsBtn").disabled = busy || !hasInput;
  $("zoomOutBtn").disabled = busy || !hasInput;
  $("zoomInBtn").disabled = busy || !hasInput;
  $("resetViewBtn").disabled = busy || !hasInput;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !hasInput || !hasRequiredSeeds;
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

function runWorker(payload, { signal, onProgress, transfer = [] } = {}) {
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
      reject(new Error(event.message || "The mandibular canal worker failed."));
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
    worker.postMessage({ id, ...payload }, transfer);
  });
}

// ---------------------------------------------------------------------------------------------
// Volume loading (size check BEFORE reading bytes, DICOM series via dcm2niix,
// single-file NIfTI pass-through, decoded inside src/worker.js)

const NIFTI_FILE_RE = /\.nii(\.gz)?$/i;

function makeSupersededError() {
  return Object.assign(new DOMException("Superseded", "AbortError"), { superseded: true });
}

function assertTotalInputSize(files) {
  let total = 0;
  for (const f of files) {
    const size = f?.size;
    if (!Number.isFinite(size) || size < 0) {
      throw new Error("Invalid input file size.");
    }
    total += size;
  }
  if (total === 0) {
    throw new Error("Selected input file(s) are empty.");
  }
  if (total > MAX_NIFTI_FILE_BYTES) {
    throw new Error(
      `Selected input (${(total / (1024 * 1024)).toFixed(1)} MiB) exceeds the ${(MAX_NIFTI_FILE_BYTES / (1024 * 1024)).toFixed(0)} MiB safety limit.`,
    );
  }
  return total;
}

async function loadFiles(
  filesSource,
  signal,
  { message = "Reading CBCT volume…", restoreOnError = true, supersede = false } = {},
) {
  if (running) {
    if (restoreOnError) {
      await Promise.resolve();
      syncCommittedFiles(true);
    }
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  if (supersede && loading) {
    const prev = loading;
    loading = null;
    prev.abort(makeSupersededError());
  }
  const seq = ++loadSeq;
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
  loading = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  try {
    const rawList =
      typeof filesSource === "function" ? await filesSource(current) : await filesSource;
    if (seq !== loadSeq) throw makeSupersededError();
    current.throwIfAborted();
    const rawFiles = Array.from(rawList || []);
    if (!rawFiles.length) {
      throw new Error("Choose a 3D CBCT NIfTI file or DICOM series.");
    }
    // Enforce total byte budget strictly BEFORE reading bytes or launching dcm2niix.
    assertTotalInputSize(rawFiles);

    let file;
    if (rawFiles.length === 1 && NIFTI_FILE_RE.test(rawFiles[0].name)) {
      [file] = rawFiles;
      assertNiftiFileSize(file.size);
    } else {
      progress.setProgress(0.1, "Converting DICOM series with dcm2niix…");
      log.log(`Converting ${rawFiles.length} file(s) with dcm2niix…`, "info", "technical");
      const converted = await readImageFiles(rawFiles, { signal: current });
      if (seq !== loadSeq) throw makeSupersededError();
      current.throwIfAborted();
      if (converted.length === 0) {
        throw new Error("No 3D NIfTI volume was produced from the selected files.");
      }
      if (converted.length > 1) {
        throw new Error(
          `Selection produced ${converted.length} NIfTI series (${converted.map((f) => f.name).join(", ")}); choose a single CBCT series or one .nii/.nii.gz volume.`,
        );
      }
      [file] = converted;
      assertNiftiFileSize(file.size);
    }

    const buf = await file.arrayBuffer();
    if (seq !== loadSeq) throw makeSupersededError();
    current.throwIfAborted();
    const bytes = new Uint8Array(buf);
    const digest = await sha256Hex(bytes);
    if (seq !== loadSeq) throw makeSupersededError();
    current.throwIfAborted();

    const workerCopy = bytes.slice();
    const volume = await runWorker(
      { action: "decode", bytes: workerCopy.buffer },
      {
        signal: current,
        transfer: [workerCopy.buffer],
        onProgress: (value, msg) => {
          if (seq !== loadSeq) return;
          progress.setProgress(value, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    if (seq !== loadSeq) throw makeSupersededError();
    current.throwIfAborted();

    const demo = examples.find(({ files }) => files[0].name === file.name && files[0].sha256 === digest);
    if (input?.demo && !demo) $("targetIntensity").value = String(DEFAULTS.targetIntensity);
    const verifiedPhantom = isVerifiedMandiblePhantom(file.name, digest);
    input = {
      file,
      sourceFiles: rawFiles,
      demo: Boolean(demo),
      volume,
      isVerifiedPhantom: verifiedPhantom,
      sha256: digest,
    };
    activeSide = $("side").value;

    if (demo) {
      const settings = readSettings(demo.automation.parameters);
      activeSide = settings.side;
      $("side").value = settings.side;
      $("targetIntensity").value = String(settings.targetIntensity);
      seeds = { startMm: settings.startMm, endMm: settings.endMm, rootApexMm: settings.rootApexMm ?? null };
      $("seedMode").value = "rootApex";
    } else if (verifiedPhantom) {
      const ref = referenceSeedsForSide(activeSide);
      seeds = { startMm: ref.startMm, endMm: ref.endMm, rootApexMm: null };
      $("seedMode").value = "rootApex";
    } else {
      seeds = { startMm: null, endMm: null, rootApexMm: null };
      $("seedMode").value = "start";
    }

    $("invertVolume").checked = false;
    $("windowWidth").value = String(DEFAULTS.windowWidth);
    $("windowCenter").value = String(DEFAULTS.windowCenter);
    viewer.setWindowLevel({
      width: DEFAULTS.windowWidth,
      center: DEFAULTS.windowCenter,
      inverted: false,
    });

    clearRun();
    const focusPt = seeds.startMm
      ? [
          0.5 * (seeds.startMm[0] + seeds.endMm[0]),
          0.5 * (seeds.startMm[1] + seeds.endMm[1]),
          0.5 * (seeds.startMm[2] + seeds.endMm[2]),
        ]
      : null;
    viewer.setVolume(volume, focusPt);
    $("emptyState").hidden = true;
    $("sliceSliders").hidden = false;
    updateSeedSummary();
    syncCommittedFiles(false);

    const [nx, ny, nz] = volume.dims;
    const sp = volume.spacing.map((s) => s.toFixed(2)).join("×");
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${nx}×${ny}×${nz} · ${sp} mm`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);

    const readyMsg = demo
      ? "DentVoxel loaded · review the two mask-derived canal endpoints"
      : verifiedPhantom
      ? `${file.name} loaded with verified ${activeSide} reference foramen seeds · ready to trace`
      : `${file.name} loaded · place Mandibular Foramen and Mental Foramen seeds to trace`;
    status(readyMsg);
    log.log(
      `Loaded ${file.name} (${nx}×${ny}×${nz}, ${sp} mm, ${volume.affineSource}, verifiedPhantom=${verifiedPhantom})`,
      "info",
      "technical",
    );
  } catch (error) {
    if (seq !== loadSeq) {
      throw makeSupersededError();
    }
    progress.stopTimer(true);
    progress.setProgress(0);
    if (restoreOnError) syncCommittedFiles(true);
    throw error;
  } finally {
    if (loading === operation.controller) {
      loading = null;
    }
    if (seq === loadSeq) {
      finishOperation(operation);
    } else {
      operation.release();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Canal tracing in Web Worker (STL + NIfTI mask + diameter profiling + frozen PNG snapshot)

async function traceCanal(signal, rawSettings = formValues()) {
  if (!input) throw new Error("Load a 3D CBCT NIfTI volume before tracing.");
  const settings = readSettings(rawSettings);
  const startMm = settings.startMm ?? seeds.startMm;
  const endMm = settings.endMm ?? seeds.endMm;
  const rootApexMm = settings.rootApexMm ?? seeds.rootApexMm;

  if (!startMm || !endMm) {
    throw new Error(
      "Place both Mandibular Foramen (start) and Mental Foramen (end) seeds before tracing.",
    );
  }

  const operation = beginOperation(`Tracing ${settings.side} mandibular canal…`, signal);
  running = operation.controller;
  updateControls();
  progress.setCancellable(true);
  const current = operation.controller.signal;
  clearRun({ resetView: false });

  try {
    const started = performance.now();
    // Freeze immutable run snapshot inputs prior to worker execution.
    const frozenSeeds = {
      startMm: [...startMm],
      endMm: [...endMm],
      rootApexMm: rootApexMm ? [...rootApexMm] : null,
    };
    const frozenSettings = {
      side: settings.side,
      targetIntensity: settings.targetIntensity,
    };
    const frozenWl = viewer.getWindowLevel();
    const volumeMeta = {
      dims: [...input.volume.dims],
      spacing: [...input.volume.spacing],
      affineSource: input.volume.affineSource,
      datatype: input.volume.datatype,
      isVerifiedPhantom: input.isVerifiedPhantom,
    };

    const dataCopy = new Float32Array(input.volume.data);
    const workerVolume = {
      dims: [...input.volume.dims],
      spacing: [...input.volume.spacing],
      voxelVolumeMm3: input.volume.voxelVolumeMm3,
      affine: [...input.volume.affine],
      invAffine: [...input.volume.invAffine],
      affineSource: input.volume.affineSource,
      datatype: input.volume.datatype,
      warnings: [...(input.volume.warnings || [])],
      data: dataCopy,
    };

    const analysis = await runWorker(
      {
        action: "trace",
        volume: workerVolume,
        side: frozenSettings.side,
        startMm: frozenSeeds.startMm,
        endMm: frozenSeeds.endMm,
        rootApexMm: frozenSeeds.rootApexMm,
        targetIntensity: frozenSettings.targetIntensity,
        stepMm: DEFAULTS.stepMm,
      },
      {
        signal: current,
        transfer: [dataCopy.buffer],
        onProgress: (value, msg) => {
          progress.setProgress(value * 0.94, msg);
          log.log(msg, "info", "technical");
        },
      },
    );
    current.throwIfAborted();

    // Render annotated multiplanar PNG strictly from the frozen run snapshot.
    const annotatedPngBytes = renderMprSnapshotPng({
      volume: input.volume,
      seeds: frozenSeeds,
      profile: analysis.profile,
      mask: analysis.mask,
      rootApexClearance: analysis.summary.rootApex,
      windowWidth: frozenWl.width,
      windowCenter: frozenWl.center,
      invert: frozenWl.inverted,
    });

    const { record, files, csvText } = buildOutputFiles(analysis, {
      inputName: input.file.name,
      volumeMeta,
      settings: frozenSettings,
      annotatedPngBytes,
    });

    run = { analysis, record, files, csvText };

    renderCanalReport($("report"), run, input.file.name);
    results.render(run.files);
    $("outputSection").open = true;

    const midStation = analysis.profile[Math.floor(analysis.profile.length / 2)];
    if (midStation) {
      viewer.focusWorldMm(midStation.pointMm);
    } else {
      viewer.render();
    }

    const seconds = (performance.now() - started) / 1000;
    const { summary } = analysis;
    const apexNote = summary.rootApex
      ? summary.rootApex.wallClearanceMm !== null
        ? ` · Apex clearance ${summary.rootApex.wallClearanceMm.toFixed(1)} mm`
        : ` · Apex centerline ${summary.rootApex.centerlineDistanceMm.toFixed(1)} mm (wall unmeasured)`
      : "";
    const diamNote =
      summary.meanDiameterMm !== null
        ? `Mean Ø ${summary.meanDiameterMm.toFixed(2)} mm`
        : "Diameter unmeasured";
    const done =
      `Canal traced (${summary.side}) · Length ${summary.lengthMm.toFixed(1)} mm · ` +
      `${diamNote}${apexNote}`;

    log.log(
      `${done} · Lowest Z ${summary.lowestZMm.toFixed(2)} mm · ${summary.stlTriangleCount} STL tris`,
      "info",
      "analysis",
    );
    log.log(
      `Traced ${summary.sampleCount} stations in ${seconds.toFixed(2)} s (${summary.expandedVoxels} expanded voxels, ${summary.maskVoxelCount} mask voxels)`,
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
// UI event bindings, examples, and WebMCP automation

function importFiles(files) {
  if (!running) {
    exampleControl.cancel();
  }
  return loadFiles(files, undefined, { restoreOnError: true, supersede: true }).catch((error) => {
    if (error?.superseded) return;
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

$("side").addEventListener("change", () => {
  const nextSide = $("side").value;
  clearStaleRun();
  if (input) {
    seeds = resolveSeedsForSide({
      currentSeeds: seeds,
      previousSide: activeSide,
      nextSide,
      isVerifiedPhantom: Boolean(input.isVerifiedPhantom),
    });
    updateSeedSummary();
    if (input.isVerifiedPhantom && seeds.startMm && seeds.endMm) {
      viewer.focusWorldMm([
        0.5 * (seeds.startMm[0] + seeds.endMm[0]),
        0.5 * (seeds.startMm[1] + seeds.endMm[1]),
        0.5 * (seeds.startMm[2] + seeds.endMm[2]),
      ]);
      status(`Applied verified ${nextSide} reference foramen seeds`, false, "technical");
    } else if (activeSide !== nextSide) {
      $("seedMode").value = "start";
      viewer.render();
      status(
        `Switched to ${nextSide} mandible — previous seeds cleared; place both foramen seeds`,
        false,
        "analysis",
      );
    }
  }
  activeSide = nextSide;
  updateControls();
});

$("targetIntensity").addEventListener("input", () => clearStaleRun());
$("targetIntensity").addEventListener("change", () => clearStaleRun());

$("clearRootApexBtn").addEventListener("click", () => {
  if (!input || !seeds.rootApexMm) return;
  seeds.rootApexMm = null;
  clearStaleRun();
  updateSeedSummary();
  updateControls();
  viewer.render();
  status("Root apex landmark cleared", false, "technical");
});

$("clearSeedsBtn").addEventListener("click", () => {
  if (!input) return;
  if (input.isVerifiedPhantom) {
    const ref = referenceSeedsForSide($("side").value);
    seeds = { startMm: ref.startMm, endMm: ref.endMm, rootApexMm: null };
    status("Seeds reset to verified phantom reference coordinates", false, "analysis");
  } else {
    seeds = { startMm: null, endMm: null, rootApexMm: null };
    $("seedMode").value = "start";
    status("Seeds cleared — place Mandibular Foramen and Mental Foramen seeds", false, "analysis");
  }
  clearStaleRun();
  updateSeedSummary();
  updateControls();
  viewer.render();
});

function applyWindowLevelFromInputs() {
  const width = Number($("windowWidth").value);
  const center = Number($("windowCenter").value);
  viewer.setWindowLevel({
    width: Number.isFinite(width) && width >= 100 ? width : DEFAULTS.windowWidth,
    center: Number.isFinite(center) ? center : DEFAULTS.windowCenter,
    inverted: $("invertVolume").checked,
  });
}

$("windowWidth").addEventListener("input", applyWindowLevelFromInputs);
$("windowCenter").addEventListener("input", applyWindowLevelFromInputs);
$("invertVolume").addEventListener("change", applyWindowLevelFromInputs);

$("zoomInBtn").addEventListener("click", () => viewer.zoomBy(1.25));
$("zoomOutBtn").addEventListener("click", () => viewer.zoomBy(1 / 1.25));
$("resetViewBtn").addEventListener("click", () => viewer.resetView());

for (const [plane, sliderId, outId] of [
  ["axial", "axialSlider", "axialOut"],
  ["sagittal", "sagittalSlider", "sagittalOut"],
  ["coronal", "coronalSlider", "coronalOut"],
]) {
  $(sliderId).addEventListener("input", () => {
    const idx = Number($(sliderId).value);
    $(outId).textContent = String(idx + 1);
    viewer.setSlice(plane, idx);
  });
}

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
  void traceCanal(undefined, formValues()).catch(reportError);
});

registerAppAutomation({
  app: APP.id,
  convertDicom: (files, opts) => {
    assertTotalInputSize(files);
    return runDcm2niix(files, opts);
  },
  operations: {
    trace: async ({ inputs, parameters = {}, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal, { supersede: true });
      const previousSide = activeSide;
      const parsed = readSettings({
        side: parameters.side ?? $("side").value,
        targetIntensity: parameters.targetIntensity ?? $("targetIntensity").value,
        startMmJson: parameters.startMmJson,
        endMmJson: parameters.endMmJson,
        rootApexMmJson: parameters.rootApexMmJson,
      });

      $("side").value = parsed.side;
      activeSide = parsed.side;
      $("targetIntensity").value = String(parsed.targetIntensity);

      seeds = resolveSeedsForSide({
        currentSeeds: seeds,
        previousSide,
        nextSide: parsed.side,
        isVerifiedPhantom: Boolean(input?.isVerifiedPhantom),
        startMm: parsed.startMm,
        endMm: parsed.endMm,
        rootApexMm: parsed.rootApexMm,
      });

      updateSeedSummary();
      updateControls();
      viewer.render();

      return traceCanal(signal, {
        side: parsed.side,
        targetIntensity: parsed.targetIntensity,
        startMm: seeds.startMm,
        endMm: seeds.endMm,
        rootApexMm: seeds.rootApexMm,
      });
    },
  },
});

window.addEventListener("pagehide", () => {
  canvas.removeEventListener("pointerdown", blockCanvasWhileBusy, true);
  exampleControl.destroy();
  viewer.destroy();
  loading?.abort();
  running?.abort();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results, viewer });
