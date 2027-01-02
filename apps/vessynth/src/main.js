// VesSynth in the browser: cross-scale cross-modal 3D vessel and fiber segmentation
// (TOF MRA, T2*/SWI/QSM, HiPCT, OCT, fibers) with interactive probability thresholding,
// NiiVue 3-plane overlay, vessel metrics, and NIfTI/CSV/JSON export.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SLICE_TYPE, SHOW_RENDER } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  applyLabelColormap,
  createResultList,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  LabelLegend,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import {
  decodeNiftiBuffer,
  describeNiftiFile,
  isGzipped,
  readGzipStream,
  sameNiftiGrid,
} from "@neurodesk/webapp-components/file-io/nifti";
import { registerAppAutomation, runAbortable } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import { MAX_VOXELS, thresholdProbabilities } from "@neurodesk/vessynth";
import {
  measureVessels,
  vesselsCsv,
  vesselsJson,
  writeBinaryMaskNifti,
  writeProbabilityNifti,
} from "@neurodesk/vessynth/results";
import {
  APP,
  PATCH_PRESETS,
  binaryLabelColormap,
  formatMetricsSummary,
  formatSpacing,
  formatVolumeStatus,
  legendOf,
  normalizeBackend,
  normalizeModality,
  normalizePatchPreset,
  normalizeThreshold,
  outputName,
  stemName,
} from "./config.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { privacy: "#privacyBtn" },
});

let viewer;
let viewerReady;
let viewQueue = Promise.resolve();
let viewRevision = 0;
let shownBase = null;

const layouts = {
  multiplanar: () => {
    viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
    viewer.multiplanarType = MULTIPLANAR_TYPE.GRID;
    viewer.showRender = SHOW_RENDER.ALWAYS;
  },
  axial: () => { viewer.sliceType = SLICE_TYPE.AXIAL; },
  coronal: () => { viewer.sliceType = SLICE_TYPE.CORONAL; },
  sagittal: () => { viewer.sliceType = SLICE_TYPE.SAGITTAL; },
};

const toolbar = createViewerToolbar({
  contrast: true,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: false,
  views: [
    { id: "multiplanar", label: "3-Plane", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
  ].map((view) => ({
    ...view,
    onClick: () => {
      if (!viewer) return;
      layouts[view.id]();
      viewer.drawScene();
      toolbar.setActive(view.id);
    },
  })),
});
$("viewer").prepend(toolbar);

let overlayOpacity = 0.7;
toolbar.control("overlayOpacity").value = String(overlayOpacity);
toolbar.control("overlayOpacityValue").textContent = `${Math.round(overlayOpacity * 100)}%`;

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));
const legend = new LabelLegend({ element: $("labelLegend") });

let scanFile = null;
let scanDims = null;
let scanSpacingMm = null;
let scanHeaderBytes = null;
let maskFile = null;
let maskHeaderBytes = null;

function gridToleranceMm(spacingMm) {
  const valid = (spacingMm || []).filter((v) => Number.isFinite(v) && v > 0);
  return valid.length ? Math.min(0.01, Math.min(...valid) * 0.25) : 0.01;
}
let outputs = {};
let result = null;
let activeOverlay = "binary"; // "binary" | "probability" | "none"
let job = null;
let thresholdUpdateSeq = 0;

const gzip = (bytes) => new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();

async function readHeaderBytes(file) {
  const head = await file.slice(0, 352).arrayBuffer();
  if (!isGzipped(head)) return head;
  return typeof DecompressionStream === "function" && typeof file.stream === "function"
    ? readGzipStream(file.stream(), { maxBytes: 352 })
    : decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 352 });
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (job?.kind === "running") return;
    if (stage === "input") activeOverlay = "none";
    else if (stage === "binary") activeOverlay = activeOverlay === "binary" ? "none" : "binary";
    else if (stage === "probability") activeOverlay = activeOverlay === "probability" ? "none" : "probability";
    void show();
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function refreshControls() {
  const busy = job !== null;
  exampleControl.setDisabled(busy);
  $("imageInput").disabled = busy;
  $("maskInput").disabled = busy;
  $("clearMaskButton").disabled = busy;
  $("modality").disabled = busy;
  $("patchPreset").disabled = busy;
  $("useWeights").disabled = busy;
  $("backend").disabled = busy;
  $("threshold").disabled = busy;
  results.inert = job?.kind === "running";
  $("runButton").disabled = busy || !scanFile;
}

function begin(kind, message) {
  const controller = new AbortController();
  job = { kind, controller, worker: null };
  progress.begin(message);
  status(message);
  refreshControls();
  return job;
}

function end(current, message, { success = true, error = false, value } = {}) {
  if (job !== current) return false;
  current.worker?.terminate();
  job = null;
  progress.end(message, { success });
  status(message, error);
  refreshControls();
  if (current.completion) {
    if (success) current.completion.resolve(value);
    else current.completion.reject(current.controller.signal.aborted ? current.controller.signal.reason : new Error(message));
  }
  return true;
}

function inputRows() {
  return scanFile ? { input: { description: "Input scan", isInput: true, file: scanFile } } : {};
}

function renderOutputs() {
  results.render(outputs);
  $("labelLegend").hidden = !result;
  $("vesselMetrics").hidden = !result;
  if (result) {
    const { labels, metrics } = legendOf(result.summary, result.modality);
    legend.render(labels, metrics);
    $("vesselMetrics").textContent = formatMetricsSummary(result.summary);
  }
  $("outputSection").open = Boolean(result);
  for (const [index, key] of Object.keys(outputs).entries()) {
    const active =
      (key === "input" && activeOverlay === "none")
      || (key === "binary" && activeOverlay === "binary")
      || (key === "probability" && activeOverlay === "probability");
    $("resultList").children[index]?.querySelector(".nd-view-btn")?.classList.toggle("active", active);
  }
}

function clearResults() {
  thresholdUpdateSeq++;
  result = null;
  activeOverlay = "none";
  outputs = inputRows();
  renderOutputs();
}

async function ensureViewer() {
  viewerReady ??= (async () => {
    viewer = new NiiVue({ isDragDropEnabled: false });
    await viewer.attachTo("gl1");
    toolbar.contrast?.attach(viewer);
    layouts.multiplanar();
    viewer.isLegendVisible = false;
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string;
    });
    return viewer;
  })();
  return viewerReady;
}

function show() {
  const revision = ++viewRevision;
  renderOutputs();
  viewQueue = viewQueue.then(async () => {
    if (revision !== viewRevision) return;
    if (!scanFile) return;
    const nv = await ensureViewer();
    const layers = [{ url: scanFile, name: scanFile.name }];
    const binaryFile = activeOverlay === "binary" && outputs.binary?.file;
    const probFile = activeOverlay === "probability" && outputs.probability?.file;
    if (binaryFile) {
      layers.push({ url: binaryFile, name: binaryFile.name, opacity: overlayOpacity, isColorbarVisible: false });
    } else if (probFile) {
      layers.push({
        url: probFile,
        name: probFile.name,
        colormap: "hot",
        calMin: 0.15,
        calMax: 1.0,
        opacity: overlayOpacity,
        isColorbarVisible: true,
      });
    }
    const crosshair = shownBase === scanFile ? nv.getCrosshairPos() : null;
    await nv.loadVolumes(layers);
    if (binaryFile) await applyLabelColormap(nv, 1, binaryLabelColormap());
    if (crosshair) nv.setCrosshairPos(crosshair);
    shownBase = scanFile;
    $("viewerNotice").hidden = true;
  }).catch((error) => {
    if (revision !== viewRevision) return;
    $("viewerNotice").hidden = false;
    $("viewerNotice").textContent = `Visualization unavailable. ${error.message}. Downloads remain available.`;
    log.log(error.message, "error");
  });
  return viewQueue;
}

toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  overlayOpacity = detail.value;
  viewQueue = viewQueue.then(async () => {
    if (viewer?.volumes.length > 1) await viewer.setVolume(1, { opacity: overlayOpacity });
  }).catch((error) => log.log(error.message, "error"));
});

async function checkVolume(file, kind = "volume") {
  const description = await describeNiftiFile(file);
  if (description.dimensionality !== 3 || description.frames > 1) {
    throw new Error(`${file.name} is ${description.dims.join(" × ")}. VesSynth requires a single 3D ${kind}.`);
  }
  const voxels = description.dims[0] * description.dims[1] * description.dims[2];
  if (voxels > MAX_VOXELS) {
    throw new Error(
      `${file.name} has ${voxels.toLocaleString()} voxels, exceeding the browser limit of ${MAX_VOXELS.toLocaleString()} voxels.`,
    );
  }
  return description;
}

function clearMask({ invalidateResults = true, cancelPending = true } = {}) {
  const hadMask = maskFile !== null;
  maskFile = null;
  maskHeaderBytes = null;
  $("maskDropZone").classList.remove("has-files");
  $("maskInfo").hidden = true;
  $("maskInfo").textContent = "";
  $("clearMaskButton").hidden = true;
  $("maskInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending } }));
  if (invalidateResults && hadMask && result) {
    clearResults();
    void show();
  }
}

async function loadMask(chosen, { signal, throwOnError = false } = {}) {
  if (job) {
    const err = new Error("Wait for the current operation to finish before changing the ROI mask.");
    if (throwOnError) throw err;
    log.log(err.message, "warn");
    return;
  }
  if (!chosen.length) return;
  const current = begin("loading-mask", "Reading ROI mask…");
  const abort = () => current.controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const images = await readImageFiles(chosen, { signal: current.controller.signal });
    current.controller.signal.throwIfAborted();
    if (images.length !== 1) throw new Error("Choose one 3D NIfTI file for the ROI mask.");
    const [file] = images;
    const description = await checkVolume(file, "ROI mask");
    const hdrBytes = await readHeaderBytes(file);
    current.controller.signal.throwIfAborted();
    if (scanDims && (description.dims[0] !== scanDims[0] || description.dims[1] !== scanDims[1] || description.dims[2] !== scanDims[2])) {
      throw new Error(`ROI mask (${description.dims.join(" × ")}) does not match loaded scan (${scanDims.join(" × ")}).`);
    }
    const gridMismatch = Boolean(scanHeaderBytes && !sameNiftiGrid(scanHeaderBytes, hdrBytes, gridToleranceMm(scanSpacingMm)));
    maskFile = file;
    maskHeaderBytes = hdrBytes;
    $("maskInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [file] } }));
    $("maskDropZone").classList.add("has-files");
    $("maskInfo").hidden = false;
    $("maskInfo").textContent = gridMismatch
      ? `${file.name} · ${description.dims.join(" × ")} · affine differs from scan`
      : `${file.name} · ${description.dims.join(" × ")}`;
    $("clearMaskButton").hidden = false;
    if (result) clearResults();
    end(
      current,
      gridMismatch
        ? `ROI mask ${file.name} loaded · Warning: mask affine differs from scan (will apply voxelwise)`
        : `ROI mask ${file.name} loaded`,
    );
    if (scanFile) await show();
  } catch (error) {
    const cancelled = error.name === "AbortError";
    end(current, cancelled ? "Mask loading cancelled" : error.message, { success: false, error: !cancelled });
    if (throwOnError || signal) throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

$("maskInput").addEventListener("change", (event) => {
  const chosen = Array.from(event.target.files);
  event.target.value = "";
  if (chosen.length) void loadMask(chosen);
});
bindFileDrop($("maskDropZone"), (filesPromise) => Promise.resolve(filesPromise).then((files) => loadMask(Array.from(files))));
$("clearMaskButton").addEventListener("click", () => {
  if (job) return;
  clearMask();
  status("ROI mask cleared");
});

async function load(chosen, signal, { suggestedModality = null } = {}) {
  if (job) throw new Error("Wait for the current operation to finish or cancel it, then retry.");
  const current = begin("loading", "Reading 3D scan…");
  const abort = () => current.controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    if (!chosen.length) throw new Error("Choose a 3D NIfTI image or DICOM series.");
    const images = await readImageFiles(chosen, { signal: current.controller.signal });
    current.controller.signal.throwIfAborted();
    if (images.length !== 1) {
      throw new Error("Choose one 3D NIfTI volume or one DICOM series at a time.");
    }
    const [file] = images;
    const description = await checkVolume(file, "volume");
    const hdrBytes = await readHeaderBytes(file);
    current.controller.signal.throwIfAborted();

    const replacingScan = scanFile !== null;
    scanFile = file;
    scanDims = description.dims.slice(0, 3);
    scanSpacingMm = description.spacingMm;
    scanHeaderBytes = hdrBytes;

    let maskGridMismatch = false;
    if (replacingScan && maskFile) {
      // Never silently carry a previous subject's ROI mask onto a new scan; keep page-drop Undo intact.
      clearMask({ invalidateResults: false, cancelPending: false });
      log.log("Cleared previous ROI mask when loading a new scan.", "info");
    } else if (maskFile) {
      try {
        const maskDesc = await describeNiftiFile(maskFile);
        if (maskDesc.dims[0] !== scanDims[0] || maskDesc.dims[1] !== scanDims[1] || maskDesc.dims[2] !== scanDims[2]) {
          clearMask({ invalidateResults: false, cancelPending: false });
          log.log("Cleared pre-loaded ROI mask because its dimensions did not match the scan.", "warn");
        } else if (maskHeaderBytes && !sameNiftiGrid(scanHeaderBytes, maskHeaderBytes, gridToleranceMm(scanSpacingMm))) {
          maskGridMismatch = true;
          $("maskInfo").textContent = `${maskFile.name} · ${maskDesc.dims.join(" × ")} · affine differs from scan`;
        }
      } catch {
        clearMask({ invalidateResults: false, cancelPending: false });
      }
    }
    if (suggestedModality) {
      $("modality").value = normalizeModality(suggestedModality);
    }
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [file] } }));
    $("dropZone").classList.add("has-files");
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${file.name} · ${description.dims.join(" × ")} · ${formatSpacing(description.spacingMm)}`;
    $("emptyState").hidden = true;
    clearResults();
    end(
      current,
      maskGridMismatch
        ? `${file.name} loaded · Warning: pre-loaded ROI mask affine differs from scan (will apply voxelwise)`
        : `${file.name} loaded`,
    );
    await show();
  } catch (error) {
    const cancelled = error.name === "AbortError";
    end(current, cancelled ? "Loading cancelled" : error.message, { success: false, error: !cancelled });
    if (signal) throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function importFiles(filesPromise) {
  if (job) {
    log.log("Wait for the current operation to finish or cancel it before loading another scan.", "warn");
    return Promise.resolve();
  }
  exampleControl.cancel();
  return Promise.resolve(filesPromise)
    .then((chosen) => load(Array.from(chosen)))
    .catch((error) => status(error.message, true));
}

$("imageInput").addEventListener("change", (event) => {
  const chosen = Array.from(event.target.files);
  event.target.value = "";
  if (chosen.length) void importFiles(chosen);
});
bindFileDrop($("dropZone"), importFiles);

const exampleControl = createExampleSelector({
  examples,
  scope: $("inputSection"),
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const fetched = await fetchFiles();
    assertCurrent();
    const suggestedModality = example?.automation?.parameters?.modality || null;
    await load(fetched, signal, { suggestedModality });
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

async function applyLiveThreshold(nextThreshold) {
  if (!result || job) return;
  const seq = ++thresholdUpdateSeq;
  const binaryMask = thresholdProbabilities(result.probabilities, nextThreshold);
  const summary = measureVessels(result.probabilities, binaryMask, result.spacing, nextThreshold, { roiVoxels: result.roiVoxels });
  const binBytes = writeBinaryMaskNifti(binaryMask, result.dims, result.headerBytes, result.modality, nextThreshold);
  const binFile = new File([await gzip(binBytes)], outputName(result.stem, result.modality, "vessels_binary.nii.gz"), { type: "application/gzip" });
  const csvFile = new File(
    [vesselsCsv(summary, { scanName: result.stem, modality: result.modality, patchSize: result.patchSize, stepSize: result.stepSize })],
    outputName(result.stem, result.modality, "metrics.csv"),
    { type: "text/csv" },
  );
  const jsonFile = new File(
    [
      vesselsJson(
        summary,
        {
          scanName: result.stem,
          modality: result.modality,
          patchSize: result.patchSize,
          stepSize: result.stepSize,
          dims: result.dims,
          spacingMm: result.spacing,
        },
        result.provenance,
      ),
    ],
    outputName(result.stem, result.modality, "summary.json"),
    { type: "application/json" },
  );
  if (seq !== thresholdUpdateSeq || !result) return;
  result.summary = summary;
  result.threshold = nextThreshold;
  outputs = {
    ...outputs,
    binary: { description: `Vessel mask (p > ${nextThreshold.toFixed(2)})`, file: binFile },
    metrics: { description: "Vessel metrics (CSV)", file: csvFile, viewable: false },
    summary: { description: "Run summary (JSON)", file: jsonFile, viewable: false },
  };
  if (activeOverlay === "binary") await show();
  else renderOutputs();
  const mismatchNote = result.provenance?.maskGridMismatch ? " · Warning: ROI mask affine differs from scan" : "";
  status(`Threshold ${nextThreshold.toFixed(2)} · ${formatVolumeStatus(summary)} (${summary.vesselPercent.toFixed(2)}%)${mismatchNote}`);
}

$("threshold").addEventListener("input", () => {
  const val = normalizeThreshold($("threshold").value);
  $("thresholdValue").textContent = val.toFixed(2);
});
$("threshold").addEventListener("change", () => {
  const val = normalizeThreshold($("threshold").value);
  $("thresholdValue").textContent = val.toFixed(2);
  void applyLiveThreshold(val);
});

async function segment(onProgress = () => {}, { thresholdOverride = null } = {}) {
  if (!scanFile || job) throw new Error("Load a 3D volume and wait for the current step to finish.");
  const modality = normalizeModality($("modality").value);
  const presetKey = normalizePatchPreset($("patchPreset").value);
  const { patchSize, stepSize } = PATCH_PRESETS[presetKey];
  const threshold = normalizeThreshold(thresholdOverride ?? $("threshold").value);
  const useWeights = Boolean($("useWeights").checked);
  const backend = normalizeBackend($("backend").value);

  clearResults();
  const current = begin("running", `Starting VesSynth ${modality} segmentation…`);
  current.completion = Promise.withResolvers();
  void current.completion.promise.catch(() => {});
  const stem = stemName(scanFile.name);
  log.log(`VesSynth ${modality} on ${scanFile.name} (patch ${patchSize}, step ${stepSize}, th=${threshold.toFixed(2)}, weights=${useWeights}, backend=${backend})`);

  current.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  current.worker.onmessage = ({ data }) => {
    if (job !== current) return;
    if (data.type === "progress") {
      progress.setProgress(data.value, data.message);
      onProgress({ message: data.message, value: data.value });
    } else if (data.type === "log") {
      log.log(data.message);
    } else if (data.type === "error") {
      end(current, data.message, { success: false, error: true });
    } else if (data.type === "result") {
      void finish(current, data, { stem, modality, patchSize, stepSize, threshold }).catch((error) =>
        end(current, error.message, { success: false, error: true }),
      );
    }
  };
  current.worker.onerror = (event) => {
    event.preventDefault?.();
    end(current, event.message || "The VesSynth worker failed. Reload the page and try again.", { success: false, error: true });
  };
  current.worker.onmessageerror = () => {
    end(current, "The VesSynth worker returned an unreadable message.", { success: false, error: true });
  };
  current.worker.postMessage({
    file: scanFile,
    maskFile,
    modality,
    patchSize,
    stepSize,
    threshold,
    useWeights,
    backend,
  });
  return current.completion.promise;
}

async function finish(current, data, { stem, modality, patchSize, stepSize, threshold }) {
  const summary = measureVessels(data.probabilities, data.binaryMask, data.spacing, threshold, { roiVoxels: data.roiVoxels });
  const probBytes = writeProbabilityNifti(data.probabilities, data.dims, data.headerBytes, modality);
  const binBytes = writeBinaryMaskNifti(data.binaryMask, data.dims, data.headerBytes, modality, threshold);
  const [probGz, binGz] = await Promise.all([gzip(probBytes), gzip(binBytes)]);
  const probFile = new File([probGz], outputName(stem, modality, "vessels_prob.nii.gz"), { type: "application/gzip" });
  const binFile = new File([binGz], outputName(stem, modality, "vessels_binary.nii.gz"), { type: "application/gzip" });
  const csvFile = new File(
    [vesselsCsv(summary, { scanName: stem, modality, patchSize, stepSize })],
    outputName(stem, modality, "metrics.csv"),
    { type: "text/csv" },
  );
  const jsonFile = new File(
    [
      vesselsJson(
        summary,
        {
          scanName: stem,
          modality,
          patchSize,
          stepSize,
          dims: data.dims,
          spacingMm: data.spacing,
        },
        data.provenance,
      ),
    ],
    outputName(stem, modality, "summary.json"),
    { type: "application/json" },
  );
  if (job !== current) return;

  result = {
    probabilities: data.probabilities,
    dims: data.dims,
    spacing: data.spacing,
    roiVoxels: data.roiVoxels,
    headerBytes: data.headerBytes,
    provenance: data.provenance,
    stem,
    modality,
    patchSize,
    stepSize,
    threshold,
    summary,
  };
  outputs = {
    ...inputRows(),
    binary: { description: `Vessel mask (p > ${threshold.toFixed(2)})`, file: binFile },
    probability: { description: "Vessel probability", file: probFile },
    metrics: { description: "Vessel metrics (CSV)", file: csvFile, viewable: false },
    summary: { description: "Run summary (JSON)", file: jsonFile, viewable: false },
  };
  activeOverlay = "binary";

  log.log(`VesSynth ${modality}: ${formatMetricsSummary(summary)}`);
  log.log(`Run: ${JSON.stringify(data.provenance)}`);
  const mismatchNote = data.provenance?.maskGridMismatch ? " · Warning: ROI mask affine differs from scan" : "";
  end(
    current,
    `Segmentation complete · ${formatVolumeStatus(summary)} (${summary.vesselPercent.toFixed(2)}%)${mismatchNote}`,
    {
      value: {
        artifacts: [
          { role: "binary", file: binFile },
          { role: "probability", file: probFile },
          { role: "metrics", file: csvFile },
          { role: "summary", file: jsonFile },
        ],
        measurements: {
          modality,
          threshold,
          masked: summary.masked,
          vesselVoxels: summary.vesselVoxels,
          evaluatedVoxels: summary.evaluatedVoxels,
          totalVoxels: summary.totalVoxels,
          vesselVolumeMm3: summary.vesselVolumeMm3,
          vesselVolumeMl: summary.vesselVolumeMl,
          vesselFraction: summary.vesselFraction,
          meanVesselProbability: summary.meanVesselProbability,
          maxProbability: summary.maxProbability,
        },
        provenance: data.provenance,
      },
    },
  );
  await show();
}

$("runButton").addEventListener("click", () => {
  void segment().catch((error) => {
    if (error.name !== "AbortError") status(error.message, true);
  });
});

function cancel() {
  exampleControl.cancel();
  if (!job) return;
  const current = job;
  current.controller.abort();
  const label = current.kind === "running"
    ? "Segmentation cancelled"
    : current.kind === "loading-mask"
      ? "Mask loading cancelled"
      : "Loading cancelled";
  end(current, label, { success: false });
}
$("cancelButton").onclick = cancel;

registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    segment: async ({ inputs, parameters, signal, progress: reportProgress }) => {
      exampleControl.cancel();
      clearMask({ invalidateResults: false });
      const chosen = inputs.image ?? [];
      await load(chosen, signal);
      signal.throwIfAborted();
      if (inputs.mask?.length) {
        await loadMask(inputs.mask, { signal, throwOnError: true });
        signal.throwIfAborted();
      }
      if (parameters.modality != null) $("modality").value = normalizeModality(parameters.modality);
      const exactThreshold = parameters.threshold != null ? normalizeThreshold(parameters.threshold) : null;
      if (exactThreshold != null) {
        $("threshold").value = exactThreshold.toFixed(2);
        $("thresholdValue").textContent = exactThreshold.toFixed(2);
      }
      if (parameters.patchPreset != null) $("patchPreset").value = normalizePatchPreset(parameters.patchPreset);
      if (parameters.useWeights != null) $("useWeights").checked = Boolean(parameters.useWeights);
      if (parameters.backend != null) $("backend").value = normalizeBackend(parameters.backend);
      return runAbortable(signal, () => segment(reportProgress, { thresholdOverride: exactThreshold }), cancel);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  cancel();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
