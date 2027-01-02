// Spot detection: Big-FISH's LoG spot detector with its automatic elbow threshold and
// Gaussian sub-pixel fit, on one smFISH TIFF stack, with optional per-cell counts.
// The numerics (src/bigfish.js, src/subpixel.js) run in a worker, one per run.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  createConsole,
  createFileField,
  createInfoDialog,
  createNiivueVolumePreview,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { csvFile } from "@neurodesk/microscopy-core/segmentation";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import { readImageStack } from "./image-stack.js";
import { APP, DEFAULTS, checkRun, describeImage, detectionSettings, formatThreshold, outputNames, provenance, voxelFromFile } from "./config.js";
import { niftiFile, overlayVolume } from "./volumes.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const SLICE_TYPES = { axial: SLICE_TYPE.AXIAL, coronal: SLICE_TYPE.CORONAL, sagittal: SLICE_TYPE.SAGITTAL, multiplanar: SLICE_TYPE.MULTIPLANAR };
const viewer = new NiiVue({ isDragDropEnabled: false });
const toolbar = createViewerToolbar({
  views: [
    { id: "axial", label: "XY", active: true },
    { id: "coronal", label: "XZ" },
    { id: "sagittal", label: "YZ" },
    { id: "multiplanar", label: "3-Plane" },
  ],
  contrast: viewer,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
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
  initialLayout: SLICE_TYPE.AXIAL,
});

const labelField = createFileField({ id: "labelInput", label: "Cell labels", kind: "mask", text: "Drop a label TIFF on the image grid" });
$("labelField").append(labelField);

let input = null;
let labels = null;
let outputs = {};

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "smFISH spot detection (Big-FISH)",
  controlsContract: { privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "smFISH spot detection (Big-FISH)",
  toolbar,
  log,
  info,
  aboutBtnId: null,
  defaultStatusChannel: "technical",
  examples,
  exampleOptions: {
    onStatus: (message, error) => status(message, error),
    onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
      const files = await fetchFiles();
      assertCurrent();
      const role = (name) => example.files.findIndex((file) => file.role === name);
      showSettings(detectionSettings(example.parameters ?? DEFAULTS));
      await loadFiles(Promise.resolve([files[role("image")]]), signal);
      assertCurrent();
      if (role("labels") >= 0) {
        await loadLabels(Promise.resolve([files[role("labels")]]), signal);
        $("labelSection").open = true;
      }
      assertCurrent();
    },
  },
  resultsOptions: {
    onView: (stage) => {
      void showResult(stage).catch((error) => status(error.message, { error: true }));
    },
  },
  setBusy: (busy) => {
    for (const id of ["imageInput", "voxelZ", "voxelYx", "radiusZ", "radiusYx", "detectIn", "threshold", "subpixel", "clearLabels"]) $(id).disabled = busy;
    if (!busy) $("detectIn").disabled = !input || input.image.shape.length !== 3;
    labelField.disabled = busy;
    $("runButton").disabled = busy || !input;
  },
  primaryInputId: "imageInput",
  dropZoneId: "dropZone",
  onPrimaryFiles: (files) => loadFiles(files),
});
const { progress, results, status, report, begin, finish } = shell;

const preview = createNiivueVolumePreview({ viewer, ready: Promise.resolve(), emptyState: $("emptyState") });
async function showVolume(volume, options) {
  await nv.ready();
  return preview(volume, options);
}

async function showResult(stage) {
  if (!input) return;
  if (stage === "input" || !outputs.overlay) {
    log.log(`Showing ${input.name}`, "info", "technical");
    return showVolume({ file: input.display });
  }
  log.log(`Showing ${outputs.overlay.base.name} with the detected spots`, "info", "technical");
  return showOverlay(outputs.overlay);
}

function showOverlay(overlay, signal) {
  return showVolume({ file: overlay.base, overlay: { file: overlay.file, range: [0.5, 1] } }, { signal });
}

function clearOutputs() {
  shell.clearOutputs(() => { outputs = {}; });
}

function clearLabels() {
  labels = null;
  labelField.setText("Drop a label TIFF on the image grid");
  labelField.setHasFiles(false);
  $("clearLabels").hidden = true;
  syncInputFiles("labelInput", []);
}

async function readTiffFiles(files, signal, what) {
  if (files.length !== 1) throw new Error(`Choose one ${what} TIFF; this selection has ${files.length} files.`);
  const [file] = files;
  if (!file.size) throw new Error(`${file.name} is empty.`);
  if (!/\.tiff?$/i.test(file.name)) throw new Error(`${file.name} is not a TIFF (.tif or .tiff).`);
  const image = await readImageStack(await file.arrayBuffer(), { signal });
  signal.throwIfAborted();
  return { file, image };
}

function previewVoxel(fromFile) {
  const form = (id) => {
    const value = Number($(id).value);
    return value > 0 ? value : DEFAULTS[id];
  };
  const z = fromFile.voxelZ ?? form("voxelZ");
  const yx = fromFile.voxelYx ?? form("voxelYx");
  return [z, yx, yx];
}

function showVoxelSize(fromFile) {
  if (fromFile.voxelZ !== undefined) $("voxelZ").value = String(fromFile.voxelZ);
  if (fromFile.voxelYx !== undefined) $("voxelYx").value = String(fromFile.voxelYx);
}

async function loadFiles(filesPromise, signal) {
  const operation = begin("Reading image…", signal, { kind: "loading" });
  const current = operation.signal;
  try {
    const files = await filesPromise;
    const { file, image } = await readTiffFiles(files, current, "image");
    if (image.shape.length === 3 && image.shape[0] < 2) throw new Error(`${file.name} has one plane; it is read as a 2D image.`);
    const fromFile = voxelFromFile(image.voxelSize);
    const display = niftiFile(image, previewVoxel(fromFile), `${file.name}.nii`);
    await showVolume({ file: display }, { signal: current });
    current.throwIfAborted();
    showVoxelSize(fromFile);
    input = { name: file.name, file, image, display };
    clearLabels();
    clearOutputs();
    syncInputFiles("imageInput", files);
    $("detectIn").value = image.shape.length === 3 ? "stack" : "image";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = describeImage(file.name, image.shape, image.dtype);
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);
    log.log(`${describeImage(file.name, image.shape, image.dtype)}; voxel size ${Object.keys(fromFile).length ? "from the file" : "from the form"}`, "info", "analysis");
    status(`${file.name} loaded`);
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    finish(operation);
  }
}

async function loadLabels(filesPromise, signal) {
  if (!input) throw new Error("Load the image before its cell labels.");
  const operation = begin("Reading cell labels…", signal, { kind: "loading" });
  const current = operation.signal;
  try {
    const { file, image } = await readTiffFiles(await filesPromise, current, "label");
    if (image.dtype !== "uint8" && image.dtype !== "uint16") throw new Error(`${file.name} is ${image.dtype}; cell labels must be uint8 or uint16 integers.`);
    const shape = input.image.shape;
    const fits = image.shape.length === shape.length ? image.shape.every((n, a) => n === shape[a]) : image.shape.length === 2 && image.shape.every((n, a) => n === shape.at(a - 2));
    if (!fits) throw new Error(`${file.name} is ${image.shape.join(" × ")}; it must match the image (${shape.join(" × ")}) or its y × x plane.`);
    const cells = new Set(image.data).size - (image.data.includes(0) ? 1 : 0);
    if (!cells) throw new Error(`${file.name} has no nonzero labels.`);
    labels = { name: file.name, file, image, cells };
    clearOutputs();
    labelField.setText(`${file.name} · ${plural(cells, "cell")}`);
    labelField.setHasFiles(true);
    $("clearLabels").hidden = false;
    syncInputFiles("labelInput", [file]);
    progress.setProgress(0);
    status(`Spots will be counted in the ${plural(cells, "cell")} of ${file.name}`);
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    finish(operation);
  }
}

function formParameters() {
  return {
    voxelZ: $("voxelZ").value,
    voxelYx: $("voxelYx").value,
    radiusZ: $("radiusZ").value,
    radiusYx: $("radiusYx").value,
    threshold: $("threshold").value,
    projection: $("detectIn").value === "projection",
    subpixel: $("subpixel").checked,
  };
}

function showSettings(settings) {
  $("voxelZ").value = String(settings.voxelSize[0]);
  $("voxelYx").value = String(settings.voxelSize[2]);
  $("radiusZ").value = String(settings.spotRadius[0]);
  $("radiusYx").value = String(settings.spotRadius[2]);
  $("threshold").value = settings.threshold === null ? "" : String(settings.threshold);
  if (input?.image.shape.length === 3) $("detectIn").value = settings.projection ? "projection" : "stack";
  $("subpixel").checked = settings.subpixel;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function detect(signal, settings = detectionSettings(formParameters())) {
  if (!input) throw new Error("Load an image before detecting spots.");
  checkRun(input.image, settings, labels?.image);
  const operation = begin(`Detecting spots in ${input.name}…`, signal, { cancellable: true });
  const current = operation.signal;
  clearOutputs();
  try {
    const ndim = settings.projection && input.image.shape.length === 3 ? 2 : input.image.shape.length;
    log.log(`${input.name}: voxel size ${settings.voxelSize.slice(-ndim).join(" × ")} nm, spot radius ${settings.spotRadius.slice(-ndim).join(" × ")} nm, ${ndim === 3 ? "3D stack" : settings.projection ? "2D maximum projection" : "2D image"}`, "info", "analysis");
    const started = performance.now();
    const image = { data: input.image.data, shape: input.image.shape, dtype: input.image.dtype };
    const result = await runWorker(
      () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
      { image, settings, labels: labels && labels.image },
      {
        signal: current,
        protocol: "result",
        onProgress: (p) => progress.setProgress(p.fraction, `${p.stage}…`),
        errorMessage: "The detection worker failed to start.",
      },
    );
    const seconds = (performance.now() - started) / 1000;
    const names = outputNames(input.name, ndim === 2 && input.image.shape.length === 3);
    const voxel = [settings.voxelSize[0], settings.voxelSize[1], settings.voxelSize[2]];
    const base = niftiFile(result.image, voxel, ndim === input.image.shape.length ? `${input.name}.nii` : `${input.name}_mip.nii`);
    const marks = overlayVolume(result.image.shape, result.spots);
    const overlay = await gzipFile(await niftiFile(marks, voxel, names.overlay).arrayBuffer(), names.overlay, current);
    current.throwIfAborted();
    const spotsFile = csvFile(result.spotsCsv, names.spots);
    const sigma = result.sigma.map((s) => s.toFixed(3)).join(" × ");
    log.log(`LoG sigma ${sigma} px${result.curve ? `; ${result.curve.thresholds.length} candidate thresholds` : ""}`, "info", "technical");
    log.log(`Threshold ${formatThreshold(result.threshold)}${settings.threshold === null ? " (automatic, elbow of the spot count curve)" : " (set by hand)"}; ${result.spots.length} spots`, "info", "analysis");
    const finished = {
      spots: { description: `Spots · ${result.spots.length} at threshold ${formatThreshold(result.threshold)}`, file: spotsFile, viewable: false },
      overlay: { description: "Spot overlay (NIfTI)", file: overlay, base },
    };
    if (result.cells) {
      const cellsFile = csvFile(result.cellsCsv, names.cells);
      finished.cells = { description: `Cell counts · ${plural(result.cells.cells.length, "cell")}`, file: cellsFile, viewable: false };
    }
    log.log(`Showing ${base.name} with the detected spots`, "info", "technical");
    await showOverlay(finished.overlay, current);
    current.throwIfAborted();
    outputs = finished;
    if (result.cells) {
      for (const cell of result.cells.cells) log.log(`Cell ${cell.id}: ${cell.spots} spots (${cell.area} px)`, "info", "analysis");
      log.log(`${result.cells.outside} spots outside every cell`, "info", "analysis");
    }
    results.render({ input: { description: "Input image", isInput: true, file: input.file }, ...outputs });
    $("outputSection").open = true;
    log.log(`Detected in ${seconds.toFixed(1)} s`, "info", "technical");
    progress.end(`${result.spots.length} spots detected`);
    status(`${result.spots.length} spots detected`, { channel: "analysis" });
    const artifacts = [{ role: "spots", file: spotsFile }, { role: "overlay", file: overlay }];
    if (outputs.cells) artifacts.push({ role: "cells", file: outputs.cells.file });
    return { artifacts, provenance: { ...provenance({ input: input.name, labels: labels?.name, settings, result }), seconds: Number(seconds.toFixed(1)) } };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    finish(operation);
  }
}

labelField.onFiles((files) => {
  void loadLabels(files).catch((error) => {
    syncInputFiles("labelInput", labels ? [labels.file] : []);
    report(error);
  });
});
$("clearLabels").onclick = () => {
  clearLabels();
  clearOutputs();
  status("Spots will not be counted per cell");
};

$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = detectionSettings(formParameters());
  } catch (error) {
    $("advancedSettings").open = true;
    report(error);
    return;
  }
  void detect(undefined, settings).catch(report);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    "detect-spots": async ({ inputs, parameters, signal }) => {
      detectionSettings(parameters);
      await loadFiles(Promise.resolve(inputs.image), signal);
      if (inputs.labels?.length) await loadLabels(Promise.resolve(inputs.labels), signal);
      const given = Object.fromEntries(Object.entries(parameters).filter(([, value]) => value != null));
      const settings = detectionSettings({ ...DEFAULTS, ...voxelFromFile(input.image.voxelSize), ...given });
      showSettings(settings);
      return detect(signal, settings);
    },
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs });
