// StarDist: 2D and 3D nucleus segmentation with the pretrained StarDist models
// (2D_versatile_fluo, 2D_versatile_he, 2D_paper_dsb2018, 3D_demo). The numerics live in
// src/stardist.js and src/stardist3d.js; src/worker.js runs them with ONNX Runtime Web.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  createConsole,
  createInfoDialog,
  createTrackingFrames,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { niftiFile, resolveVoxelSpacingMm, rgbaNiftiFile } from "@neurodesk/microscopy-core/niivue";
import { exportSpacingFor } from "@neurodesk/microscopy-core/segmentation";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import workerUrl from "./worker.js?worker&url";
import { APP, MODEL_IDS, MODELS, resolveModel } from "./config.js";
import { interleaveRgb, nucleiCsv, nucleiCsv3D, readImage, writeLabelsTiff } from "./image-io.js";
import { assertFinitePixels, automaticTiles } from "./stardist.js";
import { automaticTiles3D } from "./stardist3d.js";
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
  subtitle: "2D and 3D nucleus segmentation",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "2D and 3D nucleus segmentation",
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
      await loadFiles(Promise.resolve(files), signal, { preferredModel: example.parameters?.model });
      assertCurrent();
    },
  },
  resultsOptions: {
    onView: (stage) => {
      if (stage === "labels" && outputs.labels) {
        void show(outputs.labels.view, outputs.labels.snapshot).catch((error) => status(error.message, true));
      }
    },
  },
  setBusy: (busy) => {
    tracking.setBusy(busy);
    for (const id of ["imageInput", "channel", "model", "probThresh", "nmsThresh", "tiles", "resetSettings"]) {
      $(id).disabled = busy;
    }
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
const tracking = createTrackingFrames($("resultList"), { app: "stardist", title: "StarDist" }, status);

// Populate the model selector from the manifest so labels stay in sync.
$("model").replaceChildren(...MODEL_IDS.map((id) => new Option(MODELS[id].label, id)));

function currentModel() {
  return resolveModel($("model").value);
}

function selectedChannelIndex() {
  return Number($("channel").value) || 0;
}

function modelCompatibilityHint(image, model) {
  if (!image) return "";
  if (model.channels === 3 && !image.isRgb) return "Requires a 3-channel RGB image.";
  if (model.ndim === 3 && (!image.stack || image.stack.depth < 5)) return "Requires a 3D multi-page TIFF stack (at least 5 slices).";
  return "";
}

function syncModelHint(image = input, model = currentModel()) {
  const hint = modelCompatibilityHint(image, model);
  $("modelHint").textContent = hint;
  $("modelHint").hidden = !hint;
}

function syncChannelControl(image = input, model = currentModel()) {
  const prev = $("channel").value;
  if (!image) {
    $("channel").replaceChildren();
    $("channelField").hidden = true;
    syncModelHint(image, model);
    return;
  }
  if (model.ndim === 3) {
    const channels = image.stack?.channels ?? [];
    $("channel").replaceChildren(...channels.map((item, index) => new Option(item.label, String(index))));
    if (prev !== "" && Number(prev) < channels.length) $("channel").value = prev;
    $("channelField").hidden = channels.length < 2;
    syncModelHint(image, model);
    return;
  }
  if (model.channels === 3) {
    $("channel").replaceChildren();
    $("channelField").hidden = true;
    syncModelHint(image, model);
    return;
  }
  $("channel").replaceChildren(...image.planes.map((item, index) => new Option(item.label, String(index))));
  if (prev !== "" && Number(prev) < image.planes.length) $("channel").value = prev;
  $("channelField").hidden = image.planes.length < 2;
  syncModelHint(image, model);
}

function applyModelDefaults(model) {
  $("probThresh").value = String(model.thresholds.prob);
  $("nmsThresh").value = String(model.thresholds.nms);
}

function show(labels, snapshot = null) {
  const target = snapshot ?? (input ? { image: input, model: currentModel(), channelIndex: selectedChannelIndex() } : null);
  return nv.enqueue(async () => {
    if (!target?.image) return;
    const { image, model, channelIndex } = target;
    await nv.ready();
    const is3d = model.ndim === 3 && Boolean(image.stack);
    const spacing = resolveVoxelSpacingMm(image.spacing, { is3d, anisotropy: model.anisotropy?.[0] ?? null });
    viewer.sliceType = is3d ? SLICE_TYPE.MULTIPLANAR : SLICE_TYPE.AXIAL;
    viewer.crosshairWidth = is3d ? 1 : 0;
    let baseVolume;
    if (is3d) {
      const channels = image.stack.channels;
      const src = channels[Math.min(channelIndex, channels.length - 1)];
      baseVolume = { url: niftiFile(image, Float32Array.from(src.data), "image.nii", image.stack.depth, spacing), name: "image.nii", colormap: "gray" };
    } else if (model.channels === 3 && image.isRgb) {
      baseVolume = { url: rgbaNiftiFile(image, image.planes.slice(0, 3), "image.nii", spacing), name: "image.nii" };
    } else {
      const src = image.planes[Math.min(channelIndex, image.planes.length - 1)];
      baseVolume = { url: niftiFile(image, Float32Array.from(src.data), "image.nii", 1, spacing), name: "image.nii", colormap: "gray" };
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
  });
}

function clearViewer() {
  return nv.enqueue(() => nv.clear());
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  display = detail.value;
  void nv.applyLabelDisplay(1, { display, opacity }).catch(report);
});
toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  opacity = detail.value;
  void nv.applyLabelDisplay(1, { display, opacity }).catch(report);
});

function clearOutputs() {
  tracking.show();
  shell.clearOutputs(() => { outputs = {}; });
}

function targetModelForImage(image, preferredModel) {
  const current = $("model").value;
  let target = current;
  if (preferredModel) {
    // Preserve 2D_paper_dsb2018 when loading the 2D fluorescence example.
    if (!(preferredModel === "2D_versatile_fluo" && current === "2D_paper_dsb2018")) {
      target = preferredModel;
    }
  } else {
    const model = resolveModel(current);
    if (image.is3dHint && model.ndim !== 3) target = "3D_demo";
    else if (!image.stack && model.ndim === 3) target = image.isRgb ? "2D_versatile_he" : "2D_versatile_fluo";
    else if (model.channels === 3 && !image.isRgb) target = "2D_versatile_fluo";
  }
  return resolveModel(target);
}

function formatFileInfo(file, image) {
  if (image.is3dHint && image.stack) {
    const ch = image.stack.channels.length > 1 ? ` · ${image.stack.channels.length} channels` : "";
    return `${file.name} · ${image.width} × ${image.height} × ${image.stack.depth} · ${image.format}${ch}`;
  }
  if (image.isRgb) return `${file.name} · ${image.width} × ${image.height} · ${image.format} · RGB`;
  return `${file.name} · ${image.width} × ${image.height} · ${image.format}${image.planes.length > 1 ? ` · ${image.planes.length} channels` : ""}`;
}

async function decodeAndStageInput(filesPromise, current, { preferredModel } = {}) {
  const files = await filesPromise;
  current.throwIfAborted();
  if (files.length !== 1) throw new Error(`Choose one 2D image or 3D TIFF stack; this selection has ${files.length} files.`);
  const [file] = files;
  if (!file.size) throw new Error(`${file.name} is empty.`);
  const image = await readImage(file.name, await file.arrayBuffer());
  current.throwIfAborted();
  const nextInput = { file, ...image };
  const nextModel = targetModelForImage(image, preferredModel);
  return { files, nextInput, nextModel };
}

function commitInput(files, nextInput, nextModel) {
  input = nextInput;
  clearOutputs();
  if ($("model").value !== nextModel.name) {
    $("model").value = nextModel.name;
    applyModelDefaults(nextModel);
  }
  syncChannelControl(nextInput, nextModel);
  if ($("channel").options.length > 0) $("channel").value = "0";
  syncInputFiles("imageInput", files);
  $("fileInfo").hidden = false;
  $("fileInfo").textContent = formatFileInfo(nextInput.file, nextInput);
  $("dropZone").classList.add("has-files");
}

async function loadFiles(filesPromise, signal, { preferredModel } = {}) {
  const operation = begin("Reading image…", signal, { kind: "loading", channel: "technical" });
  const current = operation.signal;
  const prevInput = input;
  const prevModel = currentModel();
  const prevChannel = selectedChannelIndex();
  const prevLabels = outputs.labels?.view ?? null;
  let viewerTouched = false;
  try {
    const { files, nextInput, nextModel } = await decodeAndStageInput(filesPromise, current, { preferredModel });
    viewerTouched = true;
    await show(null, { image: nextInput, model: nextModel, channelIndex: 0 });
    current.throwIfAborted();
    commitInput(files, nextInput, nextModel);
    progress.setProgress(0);
    status(`${nextInput.file.name} loaded`);
  } catch (error) {
    if (viewerTouched) {
      if (prevInput) await show(prevLabels, { image: prevInput, model: prevModel, channelIndex: prevChannel }).catch(() => {});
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
    probThresh: $("probThresh").valueAsNumber,
    nmsThresh: $("nmsThresh").valueAsNumber,
    tiles: Number($("tiles").value),
  }, model);
}

function showSettings(settings, model, targetInput = input) {
  $("model").value = model.name;
  syncChannelControl(targetInput, model);
  $("probThresh").value = String(settings.probThresh);
  $("nmsThresh").value = String(settings.nmsThresh);
  $("tiles").value = String(settings.tiles);
  if (targetInput && model.channels === 1) {
    const count = model.ndim === 3 ? (targetInput.stack?.channels.length ?? 0) : targetInput.planes.length;
    if (count > 0 && settings.channel > count) {
      throw new Error(`${targetInput.file.name} has ${count} channels; channel ${settings.channel} does not exist.`);
    }
    if (count > 0) $("channel").value = String(settings.channel - 1);
  }
}

function prepareInputForModel(image, model, settings) {
  if (model.ndim === 3) {
    if (!image.stack || image.stack.depth < 5) {
      throw new Error(`${model.name} requires a 3D multi-page TIFF stack (at least 5 slices); ${image.file.name} has ${image.depth}.`);
    }
    const source = image.stack.channels[settings.channel - 1];
    if (!source) {
      throw new Error(`${image.file.name} has ${image.stack.channels.length} channels; channel ${settings.channel} does not exist.`);
    }
    assertFinitePixels(source.data, image.file.name);
    const nTiles = settings.tiles ? [settings.tiles, settings.tiles, settings.tiles] : automaticTiles3D(image.stack.depth, image.height, image.width, model);
    return { image: source.data, depth: image.stack.depth, channelLabel: source.label, channelIndex: settings.channel - 1, nTiles };
  }
  if (model.channels === 3) {
    if (!image.isRgb) {
      throw new Error(`${model.name} requires a 3-channel RGB image; ${image.file.name} is not an RGB image.`);
    }
    const rgb = interleaveRgb(image.planes.slice(0, 3));
    assertFinitePixels(rgb, image.file.name);
    const nTiles = settings.tiles ? [settings.tiles, settings.tiles] : automaticTiles(image.height, image.width);
    return { image: rgb, depth: 1, channelLabel: "RGB", channelIndex: 0, nTiles };
  }
  const source = image.planes[settings.channel - 1];
  if (!source) {
    throw new Error(`${image.file.name} has ${image.planes.length} channels; channel ${settings.channel} does not exist.`);
  }
  assertFinitePixels(source.data, image.file.name);
  const nTiles = settings.tiles ? [settings.tiles, settings.tiles] : automaticTiles(image.height, image.width);
  return { image: source.data, depth: 1, channelLabel: source.label, channelIndex: settings.channel - 1, nTiles };
}

async function executeSegmentation(targetInput, model, settings, current) {
  const prepared = prepareInputForModel(targetInput, model, settings);
  const runSnapshot = { image: targetInput, model, channelIndex: prepared.channelIndex };
  log.log(
    `StarDist ${model.name} on ${prepared.channelLabel} of ${targetInput.file.name}: probability ${settings.probThresh}, overlap ${settings.nmsThresh}, ${prepared.nTiles.join(" × ")} tiles`,
    "info",
    "analysis",
  );
  const result = await runWorker(
    workerUrl,
    {
      model: model.name,
      image: prepared.image,
      depth: prepared.depth,
      width: targetInput.width,
      height: targetInput.height,
      probThresh: settings.probThresh,
      nmsThresh: settings.nmsThresh,
      nTiles: prepared.nTiles,
    },
    {
      signal: current,
      onProgress: (data) => progress.setProgress(data.value, data.message),
      onLog: (message) => log.log(message, "info", "technical"),
      errorMessage: "The StarDist worker failed to start.",
      unreadableMessage: "The StarDist worker returned an unreadable message.",
    },
  );
  current.throwIfAborted();
  log.log(`Normalized to the ${model.normalization.pmin}st and ${model.normalization.pmax}th percentiles: ${result.normalization.low} to ${result.normalization.high}`, "info", "analysis");
  const base = targetInput.file.name.replace(/\.(ome\.)?(tiff?|png)$/i, "");
  const exportSpacing = exportSpacingFor(targetInput.spacing, { is3d: model.ndim === 3, anisotropy: model.anisotropy?.[0] ?? null });
  const labelsFile = new File([writeLabelsTiff(result.labels, targetInput.width, targetInput.height, prepared.depth, exportSpacing)], outputName(base, "labels.tif"), { type: "image/tiff" });
  const csvText = model.ndim === 3 ? nucleiCsv3D(result.nuclei) : nucleiCsv(result.nuclei);
  const tableFile = new File([csvText], outputName(base, "nuclei.csv"), { type: "text/csv" });
  const nextOutputs = {
    labels: {
      description: `Nucleus labels · ${result.count} nuclei`,
      file: labelsFile,
      view: { data: result.labels, count: result.count, depth: prepared.depth },
      snapshot: runSnapshot,
    },
    table: { description: "Nucleus table · CSV", file: tableFile, viewable: false },
  };
  await show(nextOutputs.labels.view, runSnapshot);
  current.throwIfAborted();
  outputs = nextOutputs;
  results.render(outputs);
  tracking.show(labelsFile, targetInput.width, targetInput.height, prepared.depth);
  $("outputSection").open = true;
  const seconds = result.seconds.toFixed(1);
  const shapeWord = model.ndim === 3 ? "polyhedra" : "polygons";
  log.log(`${result.count} nuclei from ${result.candidates} candidate ${shapeWord}`, "info", "analysis");
  log.log(`Segmented in ${seconds} s`, "info", "technical");
  progress.end(`${result.count} nuclei segmented`);
  status(`${result.count} nuclei segmented`);
  return {
    artifacts: [{ role: "labels", file: labelsFile }, { role: "table", file: tableFile }],
    provenance: {
      method: model.ndim === 3 ? "StarDist 3D" : "StarDist 2D",
      model: model.name,
      modelSha256: model.sha256,
      channel: prepared.channelLabel,
      ...settings,
      nTiles: prepared.nTiles,
      normalization: { pmin: model.normalization.pmin, pmax: model.normalization.pmax, ...result.normalization },
      nuclei: result.count,
      seconds: Number(seconds),
    },
  };
}

async function runSegmentation(signal, settings = formSettings()) {
  if (!input) throw new Error("Load an image before segmenting it.");
  const targetInput = input;
  const model = resolveModel(settings.model);
  prepareInputForModel(targetInput, model, settings);
  const operation = begin(`Segmenting ${targetInput.file.name}…`, signal, { cancellable: true, channel: "technical" });
  const current = operation.signal;
  clearOutputs();
  try {
    return await executeSegmentation(targetInput, model, settings, current);
  } catch (error) {
    progress.reset();
    void show(null, { image: targetInput, model, channelIndex: settings.channel - 1 }).catch(() => {});
    throw error;
  } finally {
    finish(operation);
  }
}

$("channel").addEventListener("change", () => {
  clearOutputs();
  void show(null).catch(report);
});
$("model").addEventListener("change", () => {
  applyModelDefaults(currentModel());
  clearOutputs();
  syncChannelControl();
  if (input) void show(null).catch(report);
});
$("resetSettings").onclick = () => {
  const model = currentModel();
  showSettings({ ...segmentationSettings({}, model), channel: Number($("channel").value || 0) + 1 }, model);
};
$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = formSettings();
  } catch (error) {
    $("advancedSettings").open = true;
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
      const prevInput = input;
      const prevModel = currentModel();
      const prevChannel = selectedChannelIndex();
      const prevLabels = outputs.labels?.view ?? null;
      let viewerTouched = false;
      let committed = false;
      let runSnapshot = null;
      try {
        const { files, nextInput } = await decodeAndStageInput(Promise.resolve(inputs.image), current, { preferredModel: model.name });
        prepareInputForModel(nextInput, model, settings);
        runSnapshot = { image: nextInput, model, channelIndex: settings.channel - 1 };
        viewerTouched = true;
        await show(null, runSnapshot);
        current.throwIfAborted();
        commitInput(files, nextInput, model);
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
          if (prevInput) await show(prevLabels, { image: prevInput, model: prevModel, channelIndex: prevChannel }).catch(() => {});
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
