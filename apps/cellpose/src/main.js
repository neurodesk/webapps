// Cellpose: 2D and 3D generalist cell and nucleus segmentation with pretrained Cellpose 3
// models (cyto3 and nuclei). The numerics live in src/cellpose.js; src/worker.js runs the
// ONNX U-Net on ONNX Runtime WebAssembly.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  clearFieldError,
  createConsole,
  createInfoDialog,
  createResultArchive,
  createTrackingFrames,
  createViewerToolbar,
  showFieldError,
} from "@neurodesk/webapp-components/ui";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { buildRgbaNiftiFile, niftiFile, resolveVoxelSpacingMm } from "@neurodesk/microscopy-core/niivue";
import { exportSpacingFor } from "@neurodesk/microscopy-core/segmentation";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import workerUrl from "./worker.js?worker&url";
import { APP, MODEL_IDS, MODELS, resolveModel } from "./config.js";
import { cellsCsv, cellsCsv3D, readImage, writeLabelsTiff } from "./image-io.js";
import { normalize99 } from "./cellpose.js";
import { labelColormap, outputName, segmentationSettings } from "./settings.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const viewer = new NiiVue({ isDragDropEnabled: false });
let display = "filled";
let opacity = 0.5;
let input = null;
let outputs = {};
let activeAutomation = false;

const toolbar = createViewerToolbar({
  deferUntilImage: true,
  views: [
    { id: "filled", label: "Filled", active: true },
    { id: "outlines", label: "Outlines" },
    { id: "image", label: "Image" },
  ],
  viewsLabel: "Labels",
  contrast: viewer,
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
  initialLayout: SLICE_TYPE.AXIAL,
  crosshairWidth: 0,
});

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "2D and 3D cell segmentation",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "2D and 3D cell segmentation",
  toolbar,
  log,
  info,
  defaultStatusChannel: "analysis",
  examples,
  exampleOptions: {
    onStatus: (message, error) => status(message, error, "technical"),
    onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
      const files = await fetchFiles();
      assertCurrent();
      await loadFiles(Promise.resolve(files), signal, { preset: example.parameters });
      assertCurrent();
    },
  },
  resultsOptions: {
    archive: createResultArchive("cellpose-results.zip", (error) => report(error)),
    onView: (stage) => {
      if (stage !== "labels" || !outputs.labels) return;
      if (opacity === 0) {
        const range = toolbar.querySelector(".nd-opacity-control input");
        range.value = "0.5";
        range.dispatchEvent(new Event("input"));
      }
      if (display === "image") {
        display = "filled";
        toolbar.setActive(display);
      }
      void show(outputs.labels.view, outputs.labels.snapshot).catch((error) => status(error.message, true));
    },
  },
  setBusy: (busy) => {
    tracking.setBusy(busy);
    for (const id of ["imageInput", "channel", "nuclearChannel", "model", "diameter", "do3D", "anisotropy", "flowThresh", "cellprobThresh", "minSize", "resetSettings"]) {
      $(id).disabled = busy;
    }
    if (!busy) syncModeControls();
    $("runButton").disabled = busy || !input;
  },
  primaryInputId: "imageInput",
  onPrimaryFiles: (files) => loadFiles(files),
  onCancel: ({ running }) => {
    if (!activeAutomation) return false;
    void automation.dispatch("cancel").catch(() => {}).finally(() => running?.abort());
    return true;
  },
});
const { progress, results, status, report, begin, finish } = shell;
const tracking = createTrackingFrames($("resultList"), { app: "cellpose", title: "Cellpose" }, status);

// Populate the model selector from the manifest so labels stay in sync.
$("model").replaceChildren(...MODEL_IDS.map((id) => new Option(MODELS[id].label, id)));

function currentModel() {
  return resolveModel($("model").value);
}

function activeChannels(image = input, is3d = $("do3D").checked) {
  if (!image) return [];
  if (is3d && image.stack) return image.stack.channels;
  return image.planes;
}

function selectedChannelIndex(image = input, is3d = $("do3D").checked) {
  const channels = activeChannels(image, is3d);
  const idx = Number($("channel").value) || 0;
  return Math.min(Math.max(0, idx), Math.max(0, channels.length - 1));
}

function selectedNuclearIndex(image = input, model = currentModel(), is3d = $("do3D").checked) {
  if (!model.supportsNuclearChannel) return -1;
  const raw = Number($("nuclearChannel").value) || 0;
  if (raw <= 0) return -1;
  const channels = activeChannels(image, is3d);
  return raw <= channels.length ? raw - 1 : -1;
}

function currentAnisotropy() {
  const val = $("anisotropy").valueAsNumber;
  return Number.isFinite(val) && val >= 0.1 && val <= 20 ? val : 1;
}

function currentSnapshot() {
  if (!input) return null;
  const model = currentModel();
  const is3d = Boolean($("do3D").checked && input.stack);
  return {
    image: input,
    is3d,
    primaryIndex: selectedChannelIndex(input, is3d),
    nuclearIndex: selectedNuclearIndex(input, model, is3d),
    anisotropy: currentAnisotropy(),
  };
}

function syncModeControls(image = input) {
  $("modelSize").textContent = `${Math.ceil(currentModel().bytes / 1e6)} MB model download on first use`;
  const can3D = Boolean(image?.stack && image.stack.depth >= 2);
  $("do3D").disabled = shell.busy || !can3D;
  if (!can3D && $("do3D").checked) $("do3D").checked = false;
  $("anisotropyField").hidden = !$("do3D").checked;
}

function syncChannelControls(image = input, model = currentModel()) {
  if (!image) {
    $("channel").replaceChildren();
    $("nuclearChannel").replaceChildren();
    $("channelField").hidden = true;
    $("nuclearChannelField").hidden = true;
    syncModeControls(image);
    return;
  }
  syncModeControls(image);
  const channels = activeChannels(image, $("do3D").checked);
  const prevPrimary = $("channel").value;
  const prevNuclear = $("nuclearChannel").value;
  $("channel").replaceChildren(...channels.map((item, index) => new Option(item.label, String(index))));
  if (prevPrimary !== "" && Number(prevPrimary) < channels.length) $("channel").value = prevPrimary;
  $("channelField").hidden = channels.length < 2;

  $("nuclearChannel").replaceChildren(
    new Option("None", "0"),
    ...channels.map((item, index) => new Option(item.label, String(index + 1))),
  );
  if (prevNuclear !== "" && Number(prevNuclear) <= channels.length) $("nuclearChannel").value = prevNuclear;
  $("nuclearChannelField").hidden = !model.supportsNuclearChannel || channels.length < 2;
}

function applyModelDefaults(model) {
  for (const field of $("controls").querySelectorAll('[aria-invalid="true"]')) clearFieldError(field);
  $("diameter").value = String(model.defaults.diameter);
  $("flowThresh").value = String(model.defaults.flowThresh);
  $("cellprobThresh").value = String(model.defaults.cellprobThresh);
  $("minSize").value = String(model.defaults.minSize);
}

// A 2D dual-channel composite as RGBA32 NIfTI (green primary, blue nuclear) for microscopy inspection.
function compositeRgbaNiftiFile(image, primaryData, nuclearData, name, spacing = [1, 1, 1]) {
  const { width, height } = image;
  const count = width * height;
  const normP = normalize99(primaryData, 1, 99).data;
  const normN = normalize99(nuclearData, 1, 99).data;
  const rgba = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const g = Math.max(0, Math.min(255, Math.round(normP[i] * 255)));
    const b = Math.max(0, Math.min(255, Math.round(normN[i] * 255)));
    rgba[4 * i] = Math.round(b * 0.25);
    rgba[4 * i + 1] = g;
    rgba[4 * i + 2] = b;
    rgba[4 * i + 3] = 255;
  }
  return buildRgbaNiftiFile(width, height, rgba, name, spacing);
}

async function applyDisplay() {
  if (viewer.volumes.length < 2) return;
  await nv.applyLabelDisplay(1, { display, opacity });
  results.setActive(display !== "image" && opacity > 0 ? "labels" : null);
}

function show(labels, snapshot = null) {
  const target = snapshot ?? currentSnapshot();
  return nv.enqueue(async () => {
    if (!target?.image) return;
    const { image, is3d, primaryIndex, nuclearIndex, anisotropy } = target;
    await nv.ready();
    const use3d = Boolean(is3d && image.stack);
    const spacing = resolveVoxelSpacingMm(image.spacing, { is3d: use3d, anisotropy, preferAnisotropy: true });
    viewer.sliceType = use3d ? SLICE_TYPE.MULTIPLANAR : SLICE_TYPE.AXIAL;
    viewer.crosshairWidth = use3d ? 1 : 0;
    const channels = use3d ? image.stack.channels : image.planes;
    const primary = channels[Math.min(primaryIndex, channels.length - 1)];
    const nuclear = nuclearIndex >= 0 && nuclearIndex < channels.length ? channels[nuclearIndex] : null;
    let baseVolume;
    if (use3d) {
      baseVolume = { url: niftiFile(image, Float32Array.from(primary.data), "image.nii", image.stack.depth, spacing), name: "image.nii", colormap: "gray" };
    } else if (nuclear && nuclear !== primary) {
      baseVolume = { url: compositeRgbaNiftiFile(image, primary.data, nuclear.data, "image.nii", spacing), name: "image.nii" };
    } else {
      baseVolume = { url: niftiFile(image, Float32Array.from(primary.data), "image.nii", 1, spacing), name: "image.nii", colormap: "gray" };
    }
    const volumes = [baseVolume];
    if (labels) {
      volumes.push({ url: niftiFile(image, labels.data, "labels.nii", labels.depth ?? 1, spacing), name: "labels.nii", opacity });
    }
    await nv.loadWithLabels(volumes, {
      colormap: labels ? labelColormap(labels.count) : null,
      display,
      opacity,
    });
    if (labels) results.setActive(display !== "image" && opacity > 0 ? "labels" : null);
    else results.setActive(null);
  });
}

function clearViewer() {
  return nv.enqueue(() => nv.clear());
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  display = detail.value;
  void applyDisplay().catch(report);
});
toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  opacity = detail.value;
  void applyDisplay().catch(report);
});

function clearOutputs() {
  tracking.show();
  shell.clearOutputs(() => { outputs = {}; });
}

function resolveStagedSelection(image, preset) {
  const model = resolveModel(preset?.model ?? $("model").value);
  const can3D = Boolean(image.stack && image.stack.depth >= 2);
  const is3d = preset ? Boolean(preset.do3D && can3D) : Boolean(image.is3dHint && can3D);
  const channels = is3d ? image.stack.channels : image.planes;
  const primaryIndex = preset?.channel !== undefined ? Math.min(Math.max(0, preset.channel - 1), channels.length - 1) : 0;
  const nuclearIndex = preset?.nuclearChannel && model.supportsNuclearChannel && preset.nuclearChannel <= channels.length
    ? preset.nuclearChannel - 1
    : -1;
  const inPlane = image.spacing?.x > 0 ? image.spacing.x : (image.spacing?.y > 0 ? image.spacing.y : null);
  const defaultAniso = image.spacing?.z > 0 && inPlane ? Number((image.spacing.z / inPlane).toFixed(3)) : 1;
  const anisotropy = preset?.anisotropy ?? (defaultAniso >= 0.1 && defaultAniso <= 20 ? defaultAniso : 1);
  return { model, is3d, primaryIndex, nuclearIndex, anisotropy, preset };
}

function formatFileInfo(file, image) {
  if (image.is3dHint && image.stack) {
    const ch = image.stack.channels.length > 1 ? ` · ${image.stack.channels.length} channels` : "";
    return `${file.name} · ${image.width} × ${image.height} × ${image.stack.depth} · ${image.format}${ch}`;
  }
  return `${file.name} · ${image.width} × ${image.height} · ${image.format}${image.planes.length > 1 ? ` · ${image.planes.length} channels` : ""}`;
}

function commitInput(files, nextInput, staged) {
  input = nextInput;
  clearOutputs();
  if (staged.preset) {
    $("model").value = staged.model.name;
    applyModelDefaults(staged.model);
  }
  $("do3D").checked = staged.is3d;
  syncChannelControls(nextInput, staged.model);
  if (staged.preset?.diameter !== undefined) $("diameter").value = String(staged.preset.diameter);
  $("anisotropy").value = String(staged.anisotropy);
  $("channel").value = String(staged.primaryIndex);
  $("nuclearChannel").value = String(staged.nuclearIndex >= 0 ? staged.nuclearIndex + 1 : 0);
  syncInputFiles("imageInput", files);
  $("fileInfo").hidden = false;
  $("fileInfo").textContent = formatFileInfo(nextInput.file, nextInput);
  $("dropZone").classList.add("has-files");
}

async function decodeInputFiles(filesPromise, current) {
  const files = await filesPromise;
  current.throwIfAborted();
  if (files.length !== 1) throw new Error(`Choose one 2D image or 3D TIFF stack; this selection has ${files.length} files.`);
  const [file] = files;
  if (!file.size) throw new Error(`${file.name} is empty.`);
  const image = await readImage(file.name, await file.arrayBuffer());
  current.throwIfAborted();
  return { files, nextInput: { file, ...image } };
}

async function loadFiles(filesPromise, signal, { preset } = {}) {
  const operation = begin("Reading image…", signal, { kind: "loading", channel: "technical" });
  const current = operation.signal;
  const prevSnapshot = currentSnapshot();
  const prevLabels = outputs.labels?.view ?? null;
  let viewerTouched = false;
  try {
    const { files, nextInput } = await decodeInputFiles(filesPromise, current);
    const staged = resolveStagedSelection(nextInput, preset);
    viewerTouched = true;
    await show(null, {
      image: nextInput,
      is3d: staged.is3d,
      primaryIndex: staged.primaryIndex,
      nuclearIndex: staged.nuclearIndex,
      anisotropy: staged.anisotropy,
    });
    current.throwIfAborted();
    commitInput(files, nextInput, staged);
    progress.setProgress(0);
    status(`${nextInput.file.name} loaded`);
  } catch (error) {
    if (viewerTouched) {
      if (prevSnapshot) await show(prevLabels, prevSnapshot).catch(() => {});
      else await clearViewer().catch(() => {});
    }
    throw error;
  } finally {
    finish(operation);
  }
}

function formSettings() {
  const model = currentModel();
  return segmentationSettings({
    model: model.name,
    channel: Number($("channel").value || 0) + 1,
    nuclearChannel: model.supportsNuclearChannel ? Number($("nuclearChannel").value || 0) : 0,
    diameter: $("diameter").valueAsNumber,
    flowThresh: $("flowThresh").valueAsNumber,
    cellprobThresh: $("cellprobThresh").valueAsNumber,
    minSize: $("minSize").valueAsNumber,
    do3D: $("do3D").checked,
    anisotropy: $("anisotropy").valueAsNumber,
  }, model);
}

function showSettings(settings, model, targetInput = input) {
  for (const field of $("controls").querySelectorAll('[aria-invalid="true"]')) clearFieldError(field);
  $("model").value = model.name;
  $("do3D").checked = settings.do3D;
  syncChannelControls(targetInput, model);
  $("diameter").value = String(settings.diameter);
  $("flowThresh").value = String(settings.flowThresh);
  $("cellprobThresh").value = String(settings.cellprobThresh);
  $("minSize").value = String(settings.minSize);
  $("anisotropy").value = String(settings.anisotropy);
  if (targetInput) {
    const channels = settings.do3D ? (targetInput.stack?.channels ?? []) : targetInput.planes;
    if (channels.length > 0 && settings.channel > channels.length) {
      throw new Error(`${targetInput.file.name} has ${channels.length} channels; channel ${settings.channel} does not exist.`);
    }
    if (channels.length > 0 && settings.nuclearChannel > channels.length) {
      throw new Error(`${targetInput.file.name} has ${channels.length} channels; nuclear channel ${settings.nuclearChannel} does not exist.`);
    }
    if (channels.length > 0) $("channel").value = String(settings.channel - 1);
    if (model.supportsNuclearChannel) $("nuclearChannel").value = String(settings.nuclearChannel);
  }
}

function prepareInputForRun(image, model, settings) {
  if (settings.do3D) {
    if (!image.stack || image.stack.depth < 2) {
      throw new Error(`3D segmentation requires a multi-page 3D TIFF stack (at least 2 slices); ${image.file.name} has ${image.depth}.`);
    }
    const primary = image.stack.channels[settings.channel - 1];
    if (!primary) {
      throw new Error(`${image.file.name} has ${image.stack.channels.length} channels; channel ${settings.channel} does not exist.`);
    }
    const nuclear = model.supportsNuclearChannel && settings.nuclearChannel > 0
      ? image.stack.channels[settings.nuclearChannel - 1]
      : null;
    if (model.supportsNuclearChannel && settings.nuclearChannel > 0 && !nuclear) {
      throw new Error(`${image.file.name} has ${image.stack.channels.length} channels; nuclear channel ${settings.nuclearChannel} does not exist.`);
    }
    return {
      primary: primary.data,
      nuclear: nuclear ? nuclear.data : null,
      depth: image.stack.depth,
      channelLabel: nuclear ? `${primary.label} + ${nuclear.label}` : primary.label,
      primaryIndex: settings.channel - 1,
      nuclearIndex: nuclear ? settings.nuclearChannel - 1 : -1,
    };
  }
  const primary = image.planes[settings.channel - 1];
  if (!primary) {
    throw new Error(`${image.file.name} has ${image.planes.length} channels; channel ${settings.channel} does not exist.`);
  }
  const nuclear = model.supportsNuclearChannel && settings.nuclearChannel > 0
    ? image.planes[settings.nuclearChannel - 1]
    : null;
  if (model.supportsNuclearChannel && settings.nuclearChannel > 0 && !nuclear) {
    throw new Error(`${image.file.name} has ${image.planes.length} channels; nuclear channel ${settings.nuclearChannel} does not exist.`);
  }
  return {
    primary: primary.data,
    nuclear: nuclear ? nuclear.data : null,
    depth: 1,
    channelLabel: nuclear ? `${primary.label} + ${nuclear.label}` : primary.label,
    primaryIndex: settings.channel - 1,
    nuclearIndex: nuclear ? settings.nuclearChannel - 1 : -1,
  };
}

async function executeSegmentation(targetInput, model, settings, current) {
  const prepared = prepareInputForRun(targetInput, model, settings);
  const runSnapshot = {
    image: targetInput,
    is3d: settings.do3D,
    primaryIndex: prepared.primaryIndex,
    nuclearIndex: prepared.nuclearIndex,
    anisotropy: settings.anisotropy,
  };
  const modeLabel = settings.do3D ? `3D (anisotropy ${settings.anisotropy})` : "2D";
  log.log(
    `Cellpose ${model.name} (${modeLabel}) on ${prepared.channelLabel} of ${targetInput.file.name}: diameter ${settings.diameter} px, flow ${settings.flowThresh}, cellprob ${settings.cellprobThresh}`,
    "info",
    "analysis",
  );
  const result = await runWorker(
    workerUrl,
    {
      model: model.name,
      primary: prepared.primary,
      nuclear: prepared.nuclear,
      depth: prepared.depth,
      width: targetInput.width,
      height: targetInput.height,
      diameter: settings.diameter,
      flowThresh: settings.flowThresh,
      cellprobThresh: settings.cellprobThresh,
      minSize: settings.minSize,
      do3D: settings.do3D,
      anisotropy: settings.anisotropy,
    },
    {
      signal: current,
      onProgress: (data) => progress.setProgress(data.value, data.message),
      onLog: (message) => log.log(message, "info", "technical"),
      errorMessage: "The Cellpose worker failed to start.",
      unreadableMessage: "The Cellpose worker returned an unreadable message.",
    },
  );
  current.throwIfAborted();
  log.log(`Normalized to the ${model.normalization.lower}st and ${model.normalization.upper}th percentiles: ${result.normalization.low.toFixed(1)} to ${result.normalization.high.toFixed(1)}`, "info", "analysis");
  const base = targetInput.file.name.replace(/\.(ome\.)?(tiff?|png)$/i, "");
  const outSpacing = exportSpacingFor(targetInput.spacing, { is3d: settings.do3D, anisotropy: settings.anisotropy, preferAnisotropy: true });
  const labelsFile = new File([writeLabelsTiff(result.labels, targetInput.width, targetInput.height, prepared.depth, outSpacing)], outputName(base, "labels.tif"), { type: "image/tiff" });
  const csvText = settings.do3D ? cellsCsv3D(result.cells) : cellsCsv(result.cells);
  const tableFile = new File([csvText], outputName(base, "cells.csv"), { type: "text/csv" });
  const noun = model.name === "nuclei" ? (result.count === 1 ? "nucleus" : "nuclei") : (result.count === 1 ? "cell" : "cells");
  const nextOutputs = {
    labels: {
      description: `Instance labels · ${result.count} ${noun}`,
      file: labelsFile,
      view: { data: result.labels, count: result.count, depth: prepared.depth },
      snapshot: runSnapshot,
    },
    table: { description: "Object table · CSV", file: tableFile, viewable: false },
  };
  await show(nextOutputs.labels.view, runSnapshot);
  current.throwIfAborted();
  outputs = nextOutputs;
  results.render(outputs);
  tracking.show(labelsFile, targetInput.width, targetInput.height, prepared.depth);
  results.setActive(display !== "image" && opacity > 0 ? "labels" : null);
  $("outputSection").open = true;
  const seconds = result.seconds.toFixed(1);
  log.log(`${result.count} ${noun} segmented`, "info", "analysis");
  log.log(`Segmented in ${seconds} s`, "info", "technical");
  progress.end(`${result.count} ${noun} segmented`);
  status(`${result.count} ${noun} segmented`);
  return {
    artifacts: [{ role: "labels", file: labelsFile }, { role: "table", file: tableFile }],
    provenance: {
      method: settings.do3D ? "Cellpose 3D" : "Cellpose 2D",
      model: model.name,
      modelSha256: model.sha256,
      channel: prepared.channelLabel,
      ...settings,
      normalization: { lower: model.normalization.lower, upper: model.normalization.upper, ...result.normalization },
      count: result.count,
      seconds: Number(seconds),
    },
  };
}

async function runSegmentation(signal, settings = formSettings()) {
  if (!input) throw new Error("Load an image before segmenting it.");
  const targetInput = input;
  const model = resolveModel(settings.model);
  const prepared = prepareInputForRun(targetInput, model, settings);
  const runSnapshot = {
    image: targetInput,
    is3d: settings.do3D,
    primaryIndex: prepared.primaryIndex,
    nuclearIndex: prepared.nuclearIndex,
    anisotropy: settings.anisotropy,
  };
  const operation = begin(`Segmenting ${targetInput.file.name}…`, signal, { cancellable: true, channel: "technical" });
  const current = operation.signal;
  clearOutputs();
  try {
    return await executeSegmentation(targetInput, model, settings, current);
  } catch (error) {
    progress.reset();
    void show(null, runSnapshot).catch(() => {});
    throw error;
  } finally {
    finish(operation);
  }
}

$("channel").addEventListener("change", () => {
  clearOutputs();
  void show(null).catch(report);
});
$("nuclearChannel").addEventListener("change", () => {
  clearOutputs();
  void show(null).catch(report);
});
$("do3D").addEventListener("change", () => {
  clearOutputs();
  syncChannelControls();
  if (input) void show(null).catch(report);
});
$("anisotropy").addEventListener("change", () => {
  if (input && $("do3D").checked) void show(outputs.labels?.view ?? null).catch(report);
});
$("model").addEventListener("change", () => {
  applyModelDefaults(currentModel());
  clearOutputs();
  syncChannelControls();
  if (input) void show(null).catch(report);
});
$("resetSettings").onclick = () => {
  const model = currentModel();
  showSettings({
    ...segmentationSettings({}, model),
    channel: Number($("channel").value || 0) + 1,
    nuclearChannel: model.supportsNuclearChannel ? Number($("nuclearChannel").value || 0) : 0,
    do3D: $("do3D").checked,
  }, model);
};

syncModeControls();

$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = formSettings();
  } catch (error) {
    const field = $("controls").querySelector('input[type="number"]:invalid');
    if (field) showFieldError(field, error.message);
    else $("advancedSettings").open = true;
    report(error);
    return;
  }
  void runSegmentation(undefined, settings).catch(report);
});

const automation = registerAppAutomation({
  app: APP.id,
  operations: {
    segment: async ({ inputs, parameters, signal }) => {
      const model = resolveModel(parameters.model);
      const settings = segmentationSettings(parameters, model);
      const operation = begin("Reading image…", signal, { cancellable: true, channel: "technical" });
      activeAutomation = true;
      const current = operation.signal;
      const prevSnapshot = currentSnapshot();
      const prevLabels = outputs.labels?.view ?? null;
      let viewerTouched = false;
      let committed = false;
      let runSnapshot = null;
      try {
        const { files, nextInput } = await decodeInputFiles(Promise.resolve(inputs.image), current);
        const prepared = prepareInputForRun(nextInput, model, settings);
        const staged = {
          model,
          is3d: settings.do3D,
          primaryIndex: prepared.primaryIndex,
          nuclearIndex: prepared.nuclearIndex,
          anisotropy: settings.anisotropy,
          preset: settings,
        };
        runSnapshot = {
          image: nextInput,
          is3d: settings.do3D,
          primaryIndex: prepared.primaryIndex,
          nuclearIndex: prepared.nuclearIndex,
          anisotropy: settings.anisotropy,
        };
        viewerTouched = true;
        await show(null, runSnapshot);
        current.throwIfAborted();
        commitInput(files, nextInput, staged);
        showSettings(settings, model, nextInput);
        committed = true;
        progress.setProgress(0, `Segmenting ${nextInput.file.name}…`);
        status(`Segmenting ${nextInput.file.name}…`, false, "technical");
        return await executeSegmentation(nextInput, model, settings, current);
      } catch (error) {
        progress.reset();
        report(error);
        if (committed && runSnapshot) {
          await show(null, runSnapshot).catch(() => {});
        } else if (viewerTouched) {
          if (prevSnapshot) await show(prevLabels, prevSnapshot).catch(() => {});
          else await clearViewer().catch(() => {});
        }
        throw error;
      } finally {
        activeAutomation = false;
        finish(operation);
      }
    },
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs });
