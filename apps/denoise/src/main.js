// Self-supervised denoising workspace for 2D images, 3D Z-stacks and 2D+T time-series.
// Runs Aydin FGR (Boosted Trees / Ridge), Zero-Shot Noise2Noise (ZS-N2N), and Generalized
// Anscombe VST + Non-Local Means inside a dedicated Web Worker with instant cancellation.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import {
  createConsole,
  createInfoDialog,
  createNiivueVolumePreview,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { createFloat32Nifti } from "@neurodesk/webapp-components/file-io";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { DEFAULT_SETTINGS, METHODS, runSettings } from "@neurodesk/denoise/core";
import { stackNiftiFile } from "@neurodesk/microscopy-core/niivue";
import {
  createNiivueController,
  mountMicroscopyWorkspace,
  runWorker,
  syncInputFiles,
} from "@neurodesk/microscopy-core/workspace";
import workerUrl from "./worker.js?worker&url";
import { APP, outputNames, provenance, resolvedSpacingUm, stackNifti, stackTiff } from "./config.js";
import { readVolume } from "./input.js";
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
    { id: "multiplanar", label: "3-Plane" },
    { id: "axial", label: "XY", active: true },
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
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
const info = createInfoDialog();

const nv = createNiivueController({
  viewer,
  toolbar,
  sliceTypes: SLICE_TYPES,
  initialLayout: SLICE_TYPE.AXIAL,
});

let input = null;
let loadingDone = Promise.resolve();
let importGeneration = 0;
let outputs = {};

const TASK_FORM_IDS = [
  "method",
  "mode",
  "nTrees",
  "maxDepth",
  "maxScale",
  "iterations",
  "channels",
  "noiseModel",
  "nlmStrength",
  "seed",
];

function syncDependentFields() {
  const method = $("method").value;
  const isGbdt = method === "fgr-gbdt";
  const isFgr = isGbdt || method === "fgr-ridge";
  const isZs = method === "zs-n2n";
  const isNlm = method === "vst-nlm";
  $("nTrees").disabled = !isGbdt;
  $("maxDepth").disabled = !isGbdt;
  $("maxScale").disabled = !isFgr;
  $("iterations").disabled = !isZs;
  $("channels").disabled = !isZs;
  $("noiseModel").disabled = !isNlm;
  $("nlmStrength").disabled = !isNlm;
  $("mode").disabled = isZs;
  $("seed").disabled = isNlm;
}
$("method").addEventListener("change", syncDependentFields);
syncDependentFields();

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Self-supervised denoising of 2D and 3D microscopy stacks",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const shell = mountMicroscopyWorkspace({
  workspace,
  app: APP,
  subtitle: "Self-supervised denoising of 2D and 3D microscopy stacks",
  toolbar,
  log,
  info,
  defaultStatusChannel: "technical",
  dualChannel: true,
  examples,
  exampleOptions: {
    onStatus: (message, error) => status(message, error),
    onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
      await loadFiles(fetchFiles(), signal, {
        assertCurrent,
        label: `Loading ${example.label}…`,
        fromExample: true,
      });
    },
  },
  resultsOptions: {
    onView: (_stage, result) => {
      log.log(`Showing ${result.view.name}`, "info", "technical");
      void show(result.view).catch((error) => status(error.message, true));
    },
  },
  setBusy: (busy, opts) => {
    $("imageInput").disabled = busy && !opts?.allowInputReplacement;
    for (const id of TASK_FORM_IDS) $(id).disabled = busy;
    if (!busy) syncDependentFields();
    $("runButton").disabled = busy || !input;
  },
  primaryInputId: "imageInput",
  onPrimaryFiles: (files) => importFiles(files),
  onPrimaryClear: () => {
    // Undo back to an empty initial state cancels any in-flight load and clears the viewer.
    if (!shell.running) void clearInput().catch(report);
  },
});
const { progress, results, status, report, begin, finish, exampleControl } = shell;

const preview = createNiivueVolumePreview({ viewer, ready: Promise.resolve(), emptyState: $("emptyState") });
async function show(file, options) {
  await nv.ready();
  return preview({ file }, options);
}

function clearOutputs() {
  shell.clearOutputs(() => { outputs = {}; });
}

async function clearPreview() {
  if (!nv.attached) {
    $("emptyState").hidden = false;
    return;
  }
  await nv.ready();
  await preview(null);
}

async function clearInput() {
  const token = ++importGeneration;
  exampleControl.cancel();
  if (shell.loading) {
    shell.loading.abort();
    await loadingDone;
  }
  if (token !== importGeneration || shell.running) return;
  input = null;
  clearOutputs();
  $("fileInfo").hidden = true;
  $("fileInfo").textContent = "";
  $("dropZone").classList.remove("has-files");
  $("runButton").disabled = true;
  $("location").textContent = "";
  await clearPreview();
  if (token !== importGeneration) return;
  progress.reset();
  $("statusText").textContent = "Drag and drop files";
  $("statusText").classList.remove("error");
}

function niftiFor(volume, name) {
  return stackNiftiFile(name, volume.data, volume.dims, volume.spacingUm, {
    axisKind: volume.axisKind,
    frameInterval: volume.frameInterval,
    validate: true,
  });
}

function niftiExportDims(volume) {
  const [nz, ny, nx] = volume.dims;
  return volume.axisKind === "t" && nz > 1 ? [nx, ny, 1, nz] : [nx, ny, nz];
}

function oneFile(files) {
  if (files.length !== 1) throw new Error(`Choose one TIFF or NIfTI file; this selection has ${files.length}.`);
  return files[0];
}

function describeVolume(volume) {
  const [nz, ny, nx] = volume.dims;
  const shape = nz > 1 ? `${nx} × ${ny} × ${nz}${volume.axisKind === "t" ? " frames" : ""}` : `${nx} × ${ny} (2D)`;
  const s = volume.spacingUm;
  const parts = [volume.name, shape];
  if (s?.x > 0 && s?.y > 0) {
    const sx = Number(s.x.toPrecision(4));
    const sy = Number(s.y.toPrecision(4));
    const zText = nz > 1 && volume.axisKind !== "t" && s.z > 0 ? ` × ${Number(s.z.toPrecision(4))}` : "";
    parts.push(`${sx} × ${sy}${zText} µm`);
  }
  if (volume.axisKind === "t" && volume.frameInterval > 0) {
    parts.push(`${Number(volume.frameInterval.toPrecision(4))} s/frame`);
  }
  return parts.join(" · ");
}

async function loadFiles(filesPromise, signal, { assertCurrent, label = "Reading image…", fromExample = false } = {}) {
  const operation = begin(label, signal, {
    kind: "loading",
    cancellable: !fromExample,
    allowInputReplacement: fromExample,
  });
  const current = operation.signal;
  let done;
  loadingDone = new Promise((resolve) => { done = resolve; });
  try {
    const files = await filesPromise;
    current.throwIfAborted();
    assertCurrent?.();
    const file = oneFile(files);
    const volume = await readVolume(file, { signal: current });
    current.throwIfAborted();
    assertCurrent?.();
    const [nz] = volume.dims;
    const is3dSpatial = nz > 1 && volume.axisKind !== "t";
    const names = outputNames(file.name);
    let view;
    if (volume.format === "nifti") {
      view = volume.previewBuffer
        ? new File([volume.previewBuffer], file.name, { type: "application/octet-stream" })
        : file;
    } else {
      view = niftiFor(
        { ...volume, spacingUm: resolvedSpacingUm(volume.spacingUm) },
        names.previewNifti.replace(/\.gz$/, ""),
      );
    }
    await show(view, { signal: current });
    current.throwIfAborted();
    assertCurrent?.();
    nv.syncDimensionViews(is3dSpatial);
    if (nv.attached) {
      viewer.sliceType = nv.layout;
      viewer.crosshairWidth = is3dSpatial ? 1 : 0;
    }

    input = { ...volume, file, view };
    clearOutputs();
    syncInputFiles("imageInput", files);
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = describeVolume(volume);
    $("dropZone").classList.add("has-files");
    log.log(`Loaded ${describeVolume(volume)} (${volume.format.toUpperCase()})`, "info", "analysis");
    progress.setProgress(0);
    status(`${file.name} loaded`);
  } catch (error) {
    if (error?.name !== "AbortError") {
      syncInputFiles("imageInput", input ? [input.file] : []);
    }
    progress.reset();
    throw error;
  } finally {
    finish(operation);
    done();
  }
}

function formSettings() {
  const method = $("method").value;
  const raw = { method };
  if (method !== "zs-n2n") raw.mode = $("mode").value;
  if (method === "fgr-gbdt" || method === "fgr-ridge") {
    raw.maxScale = Number($("maxScale").value);
    raw.seed = $("seed").valueAsNumber;
  }
  if (method === "fgr-gbdt") {
    raw.nTrees = $("nTrees").valueAsNumber;
    raw.maxDepth = $("maxDepth").valueAsNumber;
  }
  if (method === "zs-n2n") {
    raw.iterations = $("iterations").valueAsNumber;
    raw.channels = $("channels").valueAsNumber;
    raw.seed = $("seed").valueAsNumber;
  }
  if (method === "vst-nlm") {
    raw.noiseModel = $("noiseModel").value;
    raw.nlmStrength = $("nlmStrength").valueAsNumber;
  }
  return runSettings(raw);
}

function applySettingsToForm(settings) {
  $("method").value = settings.method;
  $("mode").value = settings.mode;
  $("nTrees").value = String(settings.nTrees);
  $("maxDepth").value = String(settings.maxDepth);
  $("maxScale").value = String(settings.maxScale);
  $("iterations").value = String(settings.iterations);
  $("channels").value = String(settings.channels);
  $("noiseModel").value = settings.noiseModel;
  $("nlmStrength").value = String(settings.nlmStrength);
  $("seed").value = String(settings.seed);
  syncDependentFields();
}

function yieldFrame() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function denoise(signal, settings = formSettings()) {
  if (!input) throw new Error("Load an image or stack before denoising.");
  const methodInfo = METHODS[settings.method];
  const operation = begin(`Denoising ${input.name} with ${methodInfo.shortLabel}…`, signal, { cancellable: true });
  const current = operation.signal;
  clearOutputs();
  try {
    const started = performance.now();
    const copy = Float32Array.from(input.data);
    progress.setProgress(0.02);
    const { denoised, residual, diagnostics, details } = await runWorker(
      workerUrl,
      { type: "denoise", image: copy, dims: input.dims, settings },
      {
        signal: current,
        transfer: [copy.buffer],
        onProgress: ({ fraction, stage }) => {
          progress.setProgress(0.02 + 0.88 * fraction);
          $("statusText").textContent = stage;
        },
        errorMessage: "The denoising worker failed to start.",
      },
    );
    current.throwIfAborted();
    await yieldFrame();
    current.throwIfAborted();

    const seconds = (performance.now() - started) / 1000;
    const names = outputNames(input.name);
    const exportOpts = { axisKind: input.axisKind, frameInterval: input.frameInterval };
    const niftiDims = niftiExportDims(input);

    const tiff = new File([stackTiff(denoised, input.dims, input.spacingUm, exportOpts)], names.tiff, { type: "image/tiff" });
    const niftiBytes = input.format === "nifti"
      ? createFloat32Nifti(denoised, input.niftiHeader, niftiDims)
      : stackNifti(denoised, input.dims, input.spacingUm, exportOpts);
    const nifti = await gzipFile(niftiBytes, names.nifti, current);
    current.throwIfAborted();

    const residualTiff = new File([stackTiff(residual, input.dims, input.spacingUm, exportOpts)], names.residualTiff, { type: "image/tiff" });
    const residualViewBytes = input.format === "nifti"
      ? createFloat32Nifti(residual, input.niftiHeader, niftiDims)
      : stackNifti(residual, input.dims, resolvedSpacingUm(input.spacingUm), exportOpts);
    const residualView = new File([residualViewBytes], names.residualNifti.replace(/\.gz$/, ""), { type: "application/octet-stream" });

    await show(nifti, { signal: current });
    if (nv.attached) viewer.sliceType = nv.layout;
    current.throwIfAborted();

    const record = provenance({
      input: input.name,
      dims: input.dims,
      axisKind: input.axisKind,
      settings,
      details,
      diagnostics,
      seconds: Number(seconds.toFixed(1)),
    });

    outputs = {
      image: { description: `Denoised · ${methodInfo.shortLabel} (TIFF)`, file: tiff, view: nifti },
      nifti: { description: "Denoised (NIfTI)", file: nifti, view: nifti },
      residual: { description: "Noise residual · input − denoised (TIFF)", file: residualTiff, view: residualView },
    };
    results.render({ input: { description: "Input image", isInput: true, file: input.file, view: input.view }, ...outputs });
    $("outputSection").open = true;

    const acParts = [
      `X ${diagnostics.residualAutocorrX.toFixed(3)}`,
      `Y ${diagnostics.residualAutocorrY.toFixed(3)}`,
      ...(diagnostics.residualAutocorrZ === null ? [] : [`${input.axisKind === "t" ? "T" : "Z"} ${diagnostics.residualAutocorrZ.toFixed(3)}`]),
    ];
    const backendNote = details?.backend
      ? ` on ${details.backend === "webgpu" ? `WebGPU (${details.adapter ?? "GPU"})` : "CPU"}`
      : "";
    log.log(
      `${methodInfo.label}${backendNote} finished in ${seconds.toFixed(1)} s · estimated noise σ: ${diagnostics.inputNoiseSigma.toPrecision(3)} → ${diagnostics.denoisedNoiseSigma.toPrecision(3)} (noise-floor drop ${diagnostics.noiseFloorDropDb.toFixed(1)} dB) · residual lag-1 autocorr (${acParts.join(", ")})`,
      "info",
      "analysis",
    );
    if (diagnostics.structureWarning) {
      log.log(
        `Max |residual lag-1 autocorr| is ${diagnostics.residualMaxAbsAutocorr.toFixed(2)} (> 0.35): inspect the noise residual map for possible over-smoothing.`,
        "warning",
        "analysis",
      );
    }
    log.log(`Provenance: ${JSON.stringify(record)}`, "info", "technical");
    progress.end("Image denoised");
    status("Image denoised");
    return {
      artifacts: [
        { role: "image", file: tiff },
        { role: "nifti", file: nifti },
        { role: "residual", file: residualTiff },
      ],
      provenance: record,
    };
  } catch (error) {
    progress.reset();
    throw error;
  } finally {
    finish(operation);
  }
}

async function importFiles(files) {
  const token = ++importGeneration;
  exampleControl.cancel();
  if (shell.loading) {
    shell.loading.abort();
    await loadingDone;
  }
  if (token !== importGeneration) return;
  try {
    await loadFiles(files);
  } catch (error) {
    if (token === importGeneration) report(error);
  }
}

$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = formSettings();
  } catch (error) {
    $("advancedSettings").open = true;
    report(error);
    return;
  }
  void denoise(undefined, settings).catch(report);
});

registerAppAutomation({
  app: APP.id,
  operations: {
    denoise: async ({ inputs, parameters, signal }) => {
      const settings = runSettings({ ...DEFAULT_SETTINGS, ...parameters });
      await loadFiles(Promise.resolve(inputs.image), signal);
      applySettingsToForm(settings);
      return denoise(signal, settings);
    },
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results, outputs: () => outputs });
