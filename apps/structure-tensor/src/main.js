// Structure Tensor: fibre orientation, coherency and energy of a 2D image or 3D stack (the
// OrientationJ method). Numerics are src/tensor.js, run in a module worker per analysis.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  createConsole,
  createInfoDialog,
  createPreviewQueue,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import { APP, analysisSettings, baseName, imageRefusal } from "./config.js";
import { buildOutputs, niftiFile, readImages } from "./io.js";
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
const toolbar = createViewerToolbar({
  views: [
    { id: "multiplanar", label: "3-Plane", active: true },
    { id: "axial", label: "XY" },
    { id: "coronal", label: "XZ" },
    { id: "sagittal", label: "YZ" },
    { id: "render", label: "3D" },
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
  initialLayout: SLICE_TYPE.MULTIPLANAR,
});

const show = createPreviewQueue({
  ready: Promise.resolve(),
  render: async (preview) => {
    await nv.ready();
    if (!preview) {
      await nv.clear();
      return;
    }
    const range = preview.range ? { calMin: preview.range[0], calMax: preview.range[1] } : {};
    await viewer.loadVolumes([{ url: preview.file, name: preview.file.name, colormap: preview.colormap ?? "gray", ...range }]);
    $("emptyState").hidden = true;
  },
});

let input = null;
let outputs = {};

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Fibre orientation analysis",
  controlsContract: { privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "Fibre orientation analysis",
  toolbar,
  log,
  info,
  aboutBtnId: null,
  defaultStatusChannel: "technical",
  examples,
  exampleOptions: {
    onStatus: (message, error) => status(message, error),
    onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
      const files = await fetchFiles();
      assertCurrent();
      await loadFiles(Promise.resolve(files), signal);
      assertCurrent();
    },
  },
  resultsOptions: {
    onView: (_stage, result) => {
      if (!result?.view) return;
      void show(result.view).catch((error) => status(error.message, true));
    },
  },
  setBusy: (busy) => {
    for (const id of ["imageInput", "sigma", "rho", "minCoherency", "minEnergy"]) $(id).disabled = busy;
    $("runButton").disabled = busy || !input;
  },
  onError: (error, { cancelled }) => {
    if (!cancelled) log.log(error.message, "error", "analysis");
  },
  primaryInputId: "imageInput",
  dropZoneId: "dropZone",
  onPrimaryFiles: (files) => loadFiles(files),
});
const { progress, results, status, report, begin, finish } = shell;

function analysisLog(message, level = "info") {
  log.log(message, level, "analysis");
}

function clearOutputs() {
  shell.clearOutputs(() => { outputs = {}; });
}

function describe(image) {
  const [nx, ny, nz] = image.dims;
  const size = nz > 1 ? `${nx} × ${ny} × ${nz}` : `${nx} × ${ny}`;
  const voxel = image.unit === "pixel" ? "" : ` · ${image.spacing.slice(0, nz > 1 ? 3 : 2).map((s) => Number(s.toPrecision(4))).join(" × ")} ${image.unit}`;
  return `${nz > 1 ? "3D" : "2D"} ${size}${voxel}`;
}

async function loadFiles(filesPromise, signal) {
  const operation = begin("Reading image…", signal, { kind: "loading" });
  const current = operation.signal;
  try {
    const files = await filesPromise;
    current.throwIfAborted();
    if (!files.length) throw new Error("Choose an image.");
    const { name, image } = await readImages(files);
    current.throwIfAborted();
    const file = files.length === 1 ? files[0] : new File([niftiFile(image.data, image, "stack.nii")], `${baseName(name)}_stack.nii`);
    const view = { file: niftiFile(image.data, image, `${name}.nii`), colormap: "gray" };
    await show(view, { signal: current });
    nv.syncDimensionViews(image.dims[2] > 1);
    input = { file, image, view };
    clearOutputs();
    syncInputFiles("imageInput", files);
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${files.length > 1 ? `${files.length} slices from ${name}` : file.name} · ${describe(image)}`;
    $("dropZone").classList.add("has-files");
    progress.setProgress(0);
    status(`${file.name} loaded`);
  } finally {
    finish(operation);
  }
}

function formSettings() {
  return analysisSettings({
    sigma: $("sigma").valueAsNumber,
    rho: $("rho").valueAsNumber,
    minCoherency: $("minCoherency").valueAsNumber,
    minEnergy: $("minEnergy").valueAsNumber / 100,
  });
}

function showSettings(settings) {
  $("sigma").value = String(settings.sigma);
  $("rho").value = String(settings.rho);
  $("minCoherency").value = String(settings.minCoherency);
  $("minEnergy").value = String(settings.minEnergy * 100);
}

function round(value, digits = 2) {
  return Number(value.toFixed(digits));
}

async function analyse(signal, settings = formSettings()) {
  if (!input) throw new Error("Load an image before analysing it.");
  const refusal = imageRefusal(input.image, settings);
  if (refusal) throw new Error(refusal);
  const operation = begin(`Analysing ${input.file.name}…`, signal, { cancellable: true });
  const current = operation.signal;
  clearOutputs();
  try {
    const started = performance.now();
    analysisLog(`${input.file.name} (${describe(input.image)}): σ ${settings.sigma} px, ρ ${settings.rho} px; distribution counts coherency ≥ ${settings.minCoherency} and energy ≥ ${settings.minEnergy * 100}% of max`);
    const { data, dims, spacing } = input.image;
    const result = await runWorker(
      () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
      { image: { data: data.slice(), dims, spacing }, settings },
      {
        signal: current,
        protocol: "result",
        onProgress: (fraction) => progress.setProgress(0.9 * fraction),
        errorMessage: "The analysis worker failed to start.",
      },
    );
    log.log(`Structure tensor in ${((performance.now() - started) / 1000).toFixed(1)} s`, "info", "technical");
    progress.setProgress(0.95);
    const built = await buildOutputs({ name: input.file.name, image: input.image, settings, result, signal: current });
    current.throwIfAborted();
    await show(built.outputs.colour.view, { signal: current });
    outputs = built.outputs;
    results.render({ input: { description: "Input image", isInput: true, file: input.file, view: input.view, viewable: true }, ...outputs });
    $("outputSection").open = true;
    const { dominant } = result;
    const counted = Object.values(result.distributions)[0].total;
    if (result.dimensions === 2) {
      analysisLog(`Dominant orientation ${round(dominant.orientation)}°, coherency ${round(dominant.coherency, 3)}; ${counted} pixels in the distribution`);
    } else {
      analysisLog(`Dominant fibre direction azimuth ${round(dominant.azimuth)}°, elevation ${round(dominant.elevation)}°, coherency ${round(dominant.coherency, 3)}; ${counted} voxels in the distribution`);
    }
    progress.end("Orientation maps ready");
    status("Orientation maps ready");
    return {
      artifacts: Object.entries(outputs).map(([key, { file }]) => ({
        id: key,
        role: key === "distribution" || key === "summary" ? key : key === "colour" && result.dimensions === 2 ? "colour" : "maps",
        file,
      })),
      provenance: { ...built.report, seconds: round((performance.now() - started) / 1000, 1) },
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    finish(operation);
  }
}

$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = formSettings();
  } catch (error) {
    if (/coherency|energy/i.test(error.message)) $("advancedSettings").open = true;
    report(error);
    return;
  }
  void analyse(undefined, settings).catch(report);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    analyse: async ({ inputs, parameters, signal }) => {
      const settings = analysisSettings(parameters);
      await loadFiles(Promise.resolve(inputs.image), signal);
      showSettings(settings);
      return analyse(signal, settings);
    },
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs });
