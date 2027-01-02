// Light-sheet atlas: register a cleared mouse brain to the Allen CCFv3 and count cell candidates per region.
// The page owns the form, the viewer and the results; src/worker.js runs the science.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  createConsole,
  createInfoDialog,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { openMicroscopyStack } from "@neurodesk/webapp-components/file-io/microscopy-stack";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import WorkerUrl from "./worker.js?worker&url";
import { APP, DETECTION_FIELDS, EXAMPLE_SETTINGS, outputNames, runSettings } from "./config.js";
import { parseOrientation } from "@neurodesk/lightsheet-atlas/space";
import { buildPreviewNifti, readPreviewVolume } from "./preview.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};
const viewer = new NiiVue({ isDragDropEnabled: false });
const toolbar = createViewerToolbar({ contrast: viewer, overlay: false, colormap: false, download: false, screenshot: false });
const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [{ id: "analysis", label: "Analysis" }, { id: "technical", label: "Technical" }],
});
const info = createInfoDialog();

const nv = createNiivueController({
  viewer,
  toolbar,
  sliceTypes: SLICE_TYPES,
  initialLayout: SLICE_TYPE.MULTIPLANAR,
  hideRadiologicalAxes: false,
});

let input = null;
let outputs = {};
let shown = null;

const FORM_IDS = ["imageInput", "folderInput", "voxelZ", "voxelY", "voxelX", "orientation", "register", "detect", ...Object.keys(DETECTION_FIELDS)];

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Allen atlas registration and candidate counts",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "Allen atlas registration and candidate counts",
  toolbar,
  log,
  info,
  defaultStatusChannel: "analysis",
  examples,
  exampleOptions: {
    onStatus: (message) => status(message, false, "technical"),
    onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
      const files = await fetchFiles();
      assertCurrent();
      await loadFiles(Promise.resolve(files), signal, { exampleSettings: EXAMPLE_SETTINGS[example.id] });
      assertCurrent();
    },
  },
  resultsOptions: {
    onView: (stage) => {
      void show(outputs.sample, overlayOf(stage)).catch((error) => status(error.message, true, "technical"));
    },
  },
  setBusy: (busy) => {
    for (const id of FORM_IDS) $(id).disabled = busy;
    $("runButton").disabled = busy || !input;
  },
  primaryInputId: "imageInput",
  dropZoneId: "dropZone",
  onPrimaryFiles: (files) => loadFiles(files),
});
const { progress, results, status, report, begin, finish } = shell;

function formVoxelSizeUm() {
  return [$("voxelZ").value, $("voxelY").value, $("voxelX").value];
}

function show(sample, overlay) {
  return nv.enqueue(async (isCurrent) => {
    await nv.ready();
    if (!isCurrent()) return;
    if (!sample) {
      await nv.clear();
      if (isCurrent()) shown = null;
      return;
    }
    const layers = [{ url: sample.file, name: sample.file.name }];
    if (overlay?.kind === "labels") layers.push({ url: overlay.file, name: overlay.file.name, opacity: 0.35 });
    if (overlay?.kind === "candidates") layers.push({ url: overlay.file, name: overlay.file.name, colormap: "red", calMin: 0.5, calMax: 1, isTransparentBelowCalMin: true, opacity: 1 });
    await viewer.loadVolumes(layers);
    if (!isCurrent()) return;
    if (overlay?.kind === "labels") {
      await nv.applyLabelColormap(1, overlay.colormap);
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

function overlayOf(stage) {
  const entry = outputs[stage];
  if (entry?.kind === "labels") return { kind: "labels", file: entry.display, colormap: entry.colormap, stage };
  if (entry?.kind === "candidates") return { kind: "candidates", file: entry.marks, stage };
  return null;
}

function clearOutputs() {
  shell.clearOutputs(() => {
    outputs = {};
    shown = null;
  });
  $("runWarning").textContent = "";
  $("runWarning").hidden = true;
}

const formatUm = (value) => (value === null || value === undefined ? "" : String(Number(value.toPrecision(6))));

async function loadFiles(filesPromise, signal, { exampleSettings } = {}) {
  const operation = begin("Reading the stack…", signal, { kind: "loading", channel: "technical" });
  const current = operation.signal;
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
    syncInputFiles("imageInput", files);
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
      } else if (nv.attached) {
        await show(null).catch(() => {});
      }
    }
    throw error;
  } finally {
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

async function analyse(signal, settings = formSettings()) {
  if (!input) throw new Error("Load a stack before running the analysis.");
  const operation = begin(`Analysing ${input.name}…`, signal, { cancellable: true, channel: "technical" });
  const current = operation.signal;
  clearOutputs();
  try {
    const steps = [settings.register && "atlas registration", settings.detect && "cell detection"].filter(Boolean).join(" and ");
    log.log(`${input.name}: ${steps}; voxel ${settings.voxelSizeUm.join(" × ")} µm (z × y × x), orientation ${settings.orientation}`, "info", "analysis");
    const started = performance.now();
    const result = await runWorker(
      WorkerUrl,
      { files: input.files, voxelSizeUm: settings.voxelSizeUm, orientation: settings.orientation, register: settings.register, detect: settings.detect, detectOptions: settings.detection },
      {
        signal: current,
        onProgress: (data) => progress.setProgress(data.fraction, data.message),
        onLog: (message) => log.log(message, "info", "technical"),
        errorMessage: "The analysis worker failed to start.",
      },
    );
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
    finish(operation);
  }
}

$("folderInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  if (files.length) void shell.importFiles(Promise.resolve(files));
});
const PREVIEW_FIELDS = new Set(["voxelZ", "voxelY", "voxelX", "orientation"]);
for (const id of FORM_IDS.slice(2)) $(id).addEventListener("change", () => {
  const hadOutputs = Object.keys(outputs).length > 0;
  if (hadOutputs) {
    clearOutputs();
    status("Settings changed · run again for new results");
  }
  if (!input?.preview || shell.busy) return;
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

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs, shown: () => shown });
