// Light-sheet atlas: register a cleared mouse brain to the Allen CCFv3 and count cell candidates per region.
// The page owns the form, the viewer and the results; src/worker.js runs the science.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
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
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { openMicroscopyStack } from "@neurodesk/webapp-components/file-io/microscopy-stack";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import WorkerUrl from "./worker.js?worker&url";
import { APP, DETECTION_FIELDS, EXAMPLE_SETTINGS, outputNames, runSettings } from "./config.js";
import { parseOrientation } from "@neurodesk/lightsheet-atlas/space";
import { buildPreviewNifti, createViewQueue, readPreviewVolume } from "./preview.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Allen atlas registration and candidate counts",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};
const viewer = new NiiVue({ isDragDropEnabled: false });
let layout = SLICE_TYPE.MULTIPLANAR;
let attached = null;
function viewerReady() {
  attached ??= viewer.attachTo("gl1").then(() => {
    viewer.sliceType = layout;
    viewer.isLegendVisible = false;
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string;
    });
  });
  return attached;
}
const toolbar = createViewerToolbar({ contrast: viewer, overlay: false, colormap: false, download: false, screenshot: false });
toolbar.addEventListener("nd-view-change", ({ detail }) => {
  layout = SLICE_TYPES[detail.value] ?? SLICE_TYPE.MULTIPLANAR;
  if (attached) void attached.then(() => { viewer.sliceType = layout; });
});
$("viewer").prepend(toolbar);
const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [{ id: "analysis", label: "Analysis" }, { id: "technical", label: "Technical" }],
});
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// The loaded stack ({ files, name, shape, dtype }), the operation in progress and the outputs.
let input = null;
let loading = null;
let running = null;
let outputs = {};
let shown = null;

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

const viewQueue = createViewQueue();

function formVoxelSizeUm() {
  return [$("voxelZ").value, $("voxelY").value, $("voxelX").value];
}

function show(sample, overlay) {
  return viewQueue.enqueue(async (isCurrent) => {
    await viewerReady();
    if (!isCurrent()) return;
    if (!sample) {
      await viewer.loadVolumes([]);
      if (!isCurrent()) return;
      $("emptyState").hidden = false;
      shown = null;
      return;
    }
    const layers = [{ url: sample.file, name: sample.file.name }];
    if (overlay?.kind === "labels") layers.push({ url: overlay.file, name: overlay.file.name, opacity: 0.35 });
    if (overlay?.kind === "candidates") layers.push({ url: overlay.file, name: overlay.file.name, colormap: "red", calMin: 0.5, calMax: 1, isTransparentBelowCalMin: true, opacity: 1 });
    await viewer.loadVolumes(layers);
    if (!isCurrent()) return;
    if (overlay?.kind === "labels") {
      await applyLabelColormap(viewer, 1, overlay.colormap);
      if (!isCurrent()) return;
    }
    $("emptyState").hidden = true;
    shown = overlay?.stage ?? "sample";
  });
}

function previewFileFor(preview, inputName, orientation, voxelSizeUm) {
  const stem = String(inputName || "sample").replace(/\.ome\.(tiff?|zarr)$/i, "").replace(/\.(tiff?|zarr)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "_");
  const { bytes } = buildPreviewNifti(preview, { orientation, voxelSizeUm });
  return new File([bytes], `${stem}_preview.nii`, { type: "application/octet-stream" });
}

// The overlay a result row shows over the sample: atlas labels or candidate marks.
function overlayOf(stage) {
  const entry = outputs[stage];
  if (entry?.kind === "labels") return { kind: "labels", file: entry.display, colormap: entry.colormap, stage };
  if (entry?.kind === "candidates") return { kind: "candidates", file: entry.marks, stage };
  return null;
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    void show(outputs.sample, overlayOf(stage)).catch((error) => status(error.message, true, "technical"));
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function clearOutputs() {
  outputs = {};
  shown = null;
  results.render();
  $("runWarning").textContent = "";
  $("runWarning").hidden = true;
  $("outputSection").open = false;
}

const FORM_IDS = ["imageInput", "folderInput", "voxelZ", "voxelY", "voxelX", "orientation", "register", "detect", ...Object.keys(DETECTION_FIELDS)];
function setBusy(busy) {
  results.inert = busy;
  for (const id of FORM_IDS) $(id).disabled = busy;
  exampleControl?.setDisabled(busy);
  $("runButton").disabled = busy || !input;
}

function begin(message, signal) {
  if (loading || running) throw new Error("Wait for the current operation to finish, or cancel it.");
  signal?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  setBusy(true);
  progress.begin(message);
  status(message, false, "technical");
  return { controller, release: () => signal?.removeEventListener("abort", abort) };
}

function finish(operation) {
  operation.release();
  setBusy(false);
  progress.stopTimer();
  progress.setCancellable(false);
}

const formatUm = (value) => (value === null || value === undefined ? "" : String(Number(value.toPrecision(6))));

async function loadFiles(filesPromise, signal, { exampleSettings } = {}) {
  const operation = begin("Reading the stack…", signal);
  loading = operation.controller;
  const current = operation.controller.signal;
  const prevInput = input;
  const prevOutputs = outputs;
  const prevShown = shown;
  let viewerTouched = false;
  try {
    const files = await filesPromise;
    const stack = await openMicroscopyStack(files);
    const size = stack.voxelSizeUm;
    const preview = await readPreviewVolume(stack, {
      voxelSizeUm: [size.z, size.y, size.x],
      signal: current,
      onProgress: (fraction) => progress.setProgress(fraction * 0.9, "Reading the stack…"),
    });
    current.throwIfAborted();
    const previewOrientation = exampleSettings?.orientation ?? $("orientation").value;
    const previewFile = previewFileFor(preview, stack.name, previewOrientation, [size.z, size.y, size.x]);
    viewerTouched = true;
    await show({ file: previewFile }, { stage: "preview" });
    current.throwIfAborted();
    input = { files, name: stack.name, shape: stack.shape, dtype: stack.dtype, preview };
    clearOutputs();
    shown = "preview";
    $("voxelZ").value = formatUm(size.z);
    $("voxelY").value = formatUm(size.y);
    $("voxelX").value = formatUm(size.x);
    if (exampleSettings) {
      $("orientation").value = exampleSettings.orientation;
      $("register").checked = exampleSettings.register;
      $("detect").checked = exampleSettings.detect;
    }
    $("imageInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${stack.name} · ${stack.shape.join(" × ")} (z × y × x) · ${stack.dtype}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);
    const missing = [size.z, size.y, size.x].some((v) => v === null);
    status(missing ? `${stack.name} loaded · enter the voxel size` : `${stack.name} loaded`);
  } catch (error) {
    if (viewerTouched) {
      if (prevOutputs.sample && prevShown) {
        await show(prevOutputs.sample, overlayOf(prevShown)).catch(() => {});
      } else if (prevInput?.preview) {
        await show({ file: previewFileFor(prevInput.preview, prevInput.name, $("orientation").value, formVoxelSizeUm()) }, { stage: "preview" }).catch(() => {});
      } else if (attached) {
        await show(null).catch(() => {});
      }
    }
    throw error;
  } finally {
    loading = null;
    finish(operation);
  }
}

function formSettings() {
  return runSettings({
    voxelSizeUm: [$("voxelZ").value, $("voxelY").value, $("voxelX").value],
    orientation: $("orientation").value,
    register: $("register").checked,
    detect: $("detect").checked,
    detection: Object.fromEntries(Object.keys(DETECTION_FIELDS).map((id) => [id, $(id).value])),
  });
}

function revealField(field) {
  if (Object.hasOwn(DETECTION_FIELDS, field)) $("advancedSettings").open = true;
  const section = $(field)?.closest("details.nd-sidebar-section:not(#advancedSettings)");
  if (section) section.open = true;
  $(field)?.focus();
}

function runWorker(job, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(WorkerUrl, { type: "module" });
    const stop = () => {
      signal.removeEventListener("abort", abort);
      worker.terminate();
    };
    const abort = () => {
      stop();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = (event) => {
      stop();
      reject(new Error(event.message || "The analysis worker failed to start."));
    };
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") {
        progress.setProgress(data.fraction, data.message);
      } else if (data.type === "log") {
        log.log(data.message, "info", "technical");
      } else {
        stop();
        if (data.type === "error") reject(new Error(data.message));
        else resolve(data);
      }
    };
    worker.postMessage(job);
  });
}

async function analyse(signal, settings = formSettings()) {
  if (!input) throw new Error("Load a stack before running the analysis.");
  const operation = begin(`Analysing ${input.name}…`, signal);
  running = operation.controller;
  const current = operation.controller.signal;
  progress.setCancellable(true);
  clearOutputs();
  try {
    const steps = [settings.register && "atlas registration", settings.detect && "cell detection"].filter(Boolean).join(" and ");
    log.log(`${input.name}: ${steps}; voxel ${settings.voxelSizeUm.join(" × ")} µm (z × y × x), orientation ${settings.orientation}`, "info", "analysis");
    const started = performance.now();
    const result = await runWorker({ files: input.files, voxelSizeUm: settings.voxelSizeUm, orientation: settings.orientation, register: settings.register, detect: settings.detect, detectOptions: settings.detection }, current);
    current.throwIfAborted();
    const names = outputNames(input.name, { register: settings.register });
    const nifti = (bytes, name) => gzipFile(bytes, name, current);
    const csv = (bytes, name) => new File([bytes], name, { type: "text/csv" });
    const next = {};
    next.sample = { description: `Sample on the ${settings.register ? "atlas" : "display"} grid · ${result.gridShape.join(" × ")}`, file: await nifti(result.files.sample, names.sample) };
    if (result.files.labels) {
      next.labels = { description: "Allen atlas labels on the sample", file: await nifti(result.files.registeredAtlas, names.registeredAtlas), kind: "labels", colormap: result.labelColormap };
      next.labels.display = await nifti(result.files.labels, `display-${names.registeredAtlas}`);
    }
    if (result.files.marks) next.candidates = { description: `Cell candidates · ${result.candidateCount}`, file: csv(result.files.candidates, names.candidates), kind: "candidates", marks: await nifti(result.files.marks, names.marks) };
    if (result.files.regions) next.regions = { description: `Regions · ${result.regionRows} rows`, file: csv(result.files.regions, names.regions), viewable: false };
    current.throwIfAborted();
    outputs = next;
    const warnings = result.warnings ?? [];
    if (warnings.length) {
      $("runWarning").textContent = warnings.join(" ");
      $("runWarning").hidden = false;
      for (const w of warnings) log.log(w, "warning", "analysis");
    }
    await show(next.sample, overlayOf(next.labels ? "labels" : next.candidates ? "candidates" : "sample"));
    results.render(next);
    $("outputSection").open = true;
    const seconds = (performance.now() - started) / 1000;
    if (settings.detect) log.log(`${result.candidateCount} cell candidates${result.assignedCandidates !== null && result.assignedCandidates !== undefined ? `, ${result.assignedCandidates} inside atlas regions` : ""}`, "info", "analysis");
    if (result.matrix) log.log(`Affine (sample to atlas, RAS):\n${result.matrix.trim()}`, "info", "technical");
    const baseSummary = settings.register ? `Registered to the Allen atlas${settings.detect ? ` · ${result.candidateCount} candidates` : ""}` : `${result.candidateCount} cell candidates`;
    const summary = warnings.length ? `${baseSummary} · ${warnings[0]}` : baseSummary;
    log.log(`${summary} in ${seconds.toFixed(0)} s`, warnings.length ? "warning" : "info", "analysis");
    progress.end(summary);
    status(summary);
    return {
      artifacts: Object.entries(next).map(([role, value]) => ({ role, file: value.file })),
      provenance: { ...settings, seconds: Number(seconds.toFixed(1)), candidateCount: result.candidateCount, gridShape: result.gridShape, ...(warnings.length ? { warnings } : {}) },
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    running = null;
    finish(operation);
  }
}

function report(error) {
  status(error.name === "AbortError" ? "Cancelled" : error.message, error.name !== "AbortError");
}

function importFiles(files) {
  exampleControl.cancel();
  return loadFiles(files).catch(report);
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  running?.abort();
};
for (const id of ["imageInput", "folderInput"]) $(id).addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void importFiles(Promise.resolve(files));
});
bindFileDrop($("dropZone"), importFiles);
const PREVIEW_FIELDS = new Set(["voxelZ", "voxelY", "voxelX", "orientation"]);
for (const id of FORM_IDS.slice(2)) $(id).addEventListener("change", () => {
  const hadOutputs = Object.keys(outputs).length > 0;
  if (hadOutputs) {
    clearOutputs();
    status("Settings changed · run again for new results");
  }
  if (!input?.preview || loading || running) return;
  if (id === "orientation") {
    try {
      parseOrientation($("orientation").value);
    } catch {
      return;
    }
  }
  if (PREVIEW_FIELDS.has(id) || hadOutputs) {
    void show(
      { file: previewFileFor(input.preview, input.name, $("orientation").value, formVoxelSizeUm()) },
      { stage: "preview" },
    ).catch(() => {});
  }
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message) => status(message, false, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadFiles(Promise.resolve(files), signal, { exampleSettings: EXAMPLE_SETTINGS[example.id] });
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = formSettings();
  } catch (error) {
    if (error.field) revealField(error.field);
    report(error);
    return;
  }
  void analyse(undefined, settings).catch(report);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    "map-cells": async ({ inputs, parameters, signal }) => {
      await loadFiles(Promise.resolve(inputs.image), signal);
      if (parameters.voxelSizeUm) [$("voxelZ").value, $("voxelY").value, $("voxelX").value] = parameters.voxelSizeUm.map(String);
      $("orientation").value = parameters.orientation ?? $("orientation").value;
      $("register").checked = parameters.register ?? true;
      $("detect").checked = parameters.detect ?? true;
      return analyse(signal, formSettings());
    },
  },
});
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  running?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs, shown: () => shown });
