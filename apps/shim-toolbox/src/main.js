// Shimming Toolbox Neurodesk webapp entry.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import NiiVue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  ProgressManager,
  bindFileInputDrop,
  bindInfoTooltips,
  clearFieldError,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createNiivueVolumePreview,
  createResultArchive,
  createResultList,
  createViewerToolbar,
  createVolumeComparison,
  showFieldError,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import {
  createNiivueAdapter,
  registerAppAutomation,
  registerViewer,
} from "@neurodesk/webapp-components/automation";
import { readImageFiles, readImageSeries } from "@neurodesk/runtime-support/dcm2niix-client";
import { APP } from "./config.js";
import { parseIsocenterInput } from "./pipeline.js";
import { renderShimReport } from "./report-view.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Static and dynamic MRI B0 shimming",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};

const VIEWER_TABS = [
  { id: "multiplanar", label: "3-Plane", active: true },
  { id: "axial", label: "Axial" },
  { id: "coronal", label: "Coronal" },
  { id: "sagittal", label: "Sagittal" },
  { id: "render", label: "3D" },
  { id: "report", label: "Report" },
];

const PARAMETER_CONSTRAINTS = Object.freeze({
  inputMode: new Set(["fieldmap_hz", "fieldmap_rads", "dual_echo_phase"]),
  unwrapMethod: new Set(["laplacian_congruent", "sunwrap", "none"]),
  shimMode: new Set(["volume", "ascending", "interleaved", "descending", "slabwise"]),
  ordersPreset: new Set(["0,1,2", "0,1", "0,1,2,3", "1,2", "0", "1", "2", "none"]),
  scannerPreset: new Set([
    "siemens_prisma_fit",
    "siemens_terra_7t",
    "philips_ingenia",
    "ge_generic",
    "generic_unconstrained",
  ]),
  optimizerMethod: new Set(["lin_lsq", "pseudo_inverse", "quad_prog"]),
  maskDilationKernel: new Set(["sphere", "cube", "cross", "None"]),
  maskDilationSize: new Set([1, 3, 5, 7]),
  phaseUnits: new Set(["auto", "radians", "siemens_signed", "siemens_unsigned"]),
});

const B0_COLORMAP = "blue2red";

const createViewer = () =>
  new NiiVue({
    isDragDropEnabled: false,
    backgroundColor: [0, 0, 0, 1],
    sliceType: SLICE_TYPE.MULTIPLANAR,
    multiplanarType: MULTIPLANAR_TYPE.GRID,
    showRender: SHOW_RENDER.ALWAYS,
  });

const viewer = createViewer();
const viewerReady = viewer.attachTo("gl1").then(() => {
  viewer.sliceType = SLICE_TYPE.MULTIPLANAR;
  viewer.isLegendVisible = false;
});

const toolbar = createViewerToolbar({
  views: VIEWER_TABS,
  contrast: viewer,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// State
const state = {
  fmap: null,
  fmapSidecar: null,
  fmapSourceFiles: [],
  target: null,
  targetSidecar: null,
  mask: null,
  echo2: null,
  customCoil: null,
  customCoilConstraints: null,
  scannerConstraints: null,
  loading: null,
  running: null,
  loadGeneration: 0,
  loadQueue: Promise.resolve(),
  currentView: "multiplanar",
  lastSummary: null,
  outputs: {},
};

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function reportError(error) {
  const msg = error?.message || String(error);
  progress.setError(msg);
  status(msg, true);
}

const showVolume = createNiivueVolumePreview({
  viewer,
  ready: viewerReady,
  emptyState: $("emptyState"),
});

const comparison = createVolumeComparison({
  viewer,
  canvas: $("gl1"),
  createViewer,
  onError: reportError,
});

function setView(viewId) {
  state.currentView = viewId;
  toolbar.setActive(viewId);
  const isReport = viewId === "report";
  if (isReport) comparison.close();
  $("report").hidden = !isReport;
  $("gl1").hidden = isReport;
  if (isReport) {
    $("emptyState").hidden = true;
    renderShimReport($("report"), state.lastSummary);
  } else {
    $("emptyState").hidden = Boolean(state.fmap || Object.keys(state.outputs).length);
    viewer.sliceType = SLICE_TYPES[viewId] ?? SLICE_TYPE.MULTIPLANAR;
    viewer.drawScene?.();
  }
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  setView(detail.value);
});

async function displayNiftiResult(
  file,
  { range = null, colormap = B0_COLORMAP, compareOriginal = null, signal = null } = {}
) {
  signal?.throwIfAborted();
  comparison.close();
  if (state.currentView === "report") {
    setView("multiplanar");
  }
  await showVolume(file ? { file, range } : null, { signal });
  signal?.throwIfAborted();
  if (file && viewer.volumes?.length && colormap) {
    try {
      viewer.volumes[0].colormap = colormap;
      if (range && Number.isFinite(range[0]) && Number.isFinite(range[1])) {
        viewer.volumes[0].cal_min = range[0];
        viewer.volumes[0].cal_max = range[1];
      }
      viewer.updateGLVolume();
    } catch {
      // Keep default colormap if NiiVue rejects colormap assignment in headless context
    }
  }
  comparison.setOriginal(compareOriginal);
}

const results = createResultList({
  element: $("resultList"),
  archive: createResultArchive("shim-toolbox-results.zip", reportError),
  onView: async (stage, result) => {
    try {
      if (stage === "metrics_tsv") {
        setView("report");
        results.setActive(stage);
        $("location").textContent = "Before/after B0 inhomogeneity metrics and slice plots";
        return;
      }
      const isMask = stage === "shim_mask";
      const compareOrig =
        stage === "shimmed_b0_masked" || stage === "shimmed_b0_full"
          ? state.outputs.unshimmed_b0?.file ?? null
          : null;
      await displayNiftiResult(result.file, {
        range: result.range,
        colormap: isMask ? "red" : B0_COLORMAP,
        compareOriginal: compareOrig,
      });
      results.setActive(stage);
      $("location").textContent = `${result.description} (${result.file.name})`;
      log.log(`Showing ${result.file.name}`, "info");
    } catch (error) {
      reportError(error);
    }
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function clearOutputs() {
  comparison.setOriginal(null);
  state.lastSummary = null;
  state.outputs = {};
  results.setActive(null);
  results.render();
  $("outputSection").open = false;
  if (state.currentView === "report") {
    renderShimReport($("report"), null);
  }
}

function syncFormControls() {
  const isDualEcho = $("inputMode").value === "dual_echo_phase";
  $("deltaTeField").hidden = !isDualEcho;
  $("unwrapField").hidden = !isDualEcho;
  $("phaseUnitsField").hidden = !isDualEcho;

  const isVolume = $("shimMode").value === "volume";
  $("sliceFactor").disabled = isVolume || Boolean(state.loading || state.running);

  const hasAux = Boolean(
    state.target ||
      state.mask ||
      state.echo2 ||
      state.customCoil ||
      state.customCoilConstraints ||
      state.scannerConstraints
  );
  $("clearAuxiliaryBtn").hidden = !hasAux;
}

function setBusy(busy, { keepQueuedInputs = false } = {}) {
  results.inert = busy;
  comparison.setBusy(busy);
  const queuedInputIds = new Set([
    "fmapInput",
    "targetInput",
    "maskInput",
    "echo2Input",
    "customCoilInput",
    "customCoilConstraintsInput",
    "scannerConstraintsInput",
  ]);
  for (const id of [
    "fmapInput",
    "targetInput",
    "maskInput",
    "echo2Input",
    "customCoilInput",
    "customCoilConstraintsInput",
    "scannerConstraintsInput",
    "clearAuxiliaryBtn",
    "inputMode",
    "deltaTeMs",
    "unwrapMethod",
    "shimMode",
    "ordersPreset",
    "scannerPreset",
    "optimizerMethod",
    "sliceFactor",
    "maskDilationKernel",
    "maskDilationSize",
    "regFactor",
    "autoMaskThreshold",
    "isocenterMm",
    "phaseUnits",
  ]) {
    const el = $(id);
    if (el) el.disabled = keepQueuedInputs && queuedInputIds.has(id) ? false : busy;
  }
  exampleControl?.setDisabled(busy && !keepQueuedInputs);
  $("runButton").disabled = busy || !state.fmap;
  if (!busy) syncFormControls();
}

function updateSlotUi(infoId, dropId, file, extra = "") {
  const infoEl = $(infoId);
  const dropEl = $(dropId);
  if (file) {
    infoEl.hidden = false;
    infoEl.textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)${extra ? ` · ${extra}` : ""}`;
    dropEl.classList.add("has-files");
  } else {
    infoEl.hidden = true;
    infoEl.textContent = "";
    dropEl.classList.remove("has-files");
  }
}

async function resolveScanSeries(files, signal) {
  const list = Array.from(files || []);
  if (!list.length) throw new Error("Choose a NIfTI or DICOM file.");
  const series = await readImageSeries(list, {
    signal,
    anonymizeSidecar: true,
    onWarnings: (warns) => {
      for (const w of warns) log.log(`dcm2niix: ${w}`, "warning");
    },
  });
  if (!series.length) {
    throw new Error("No NIfTI volume could be read from the selection.");
  }
  if (series.length > 1) {
    throw new Error(
      `Select a single volume or single-series DICOM per input slot (received ${series.length} series).`
    );
  }
  const entry = series[0];
  let sidecar = entry.sidecar;
  // If user dropped 1 NIfTI + 1 JSON with non-matching stem, still parse the sole JSON sidecar
  if (!sidecar) {
    const jsons = list.filter((f) => /\.json$/i.test(f.name));
    if (jsons.length === 1) {
      try {
        const parsed = JSON.parse(await jsons[0].text());
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) sidecar = parsed;
      } catch {
        // Ignore unparsable companion JSON
      }
    }
  }
  return { file: entry.image, sidecar, sourceFiles: list };
}

function enqueueLoad(fn) {
  const next = state.loadQueue.then(fn, fn);
  state.loadQueue = next.catch(() => {});
  return next;
}

async function clearPrimarySlot({ cancelPending = false } = {}) {
  state.loadGeneration += 1;
  state.fmap = null;
  state.fmapSidecar = null;
  state.fmapSourceFiles = [];
  clearOutputs();
  updateSlotUi("fileInfo", "fmapDropZone", null);
  await displayNiftiResult(null, { compareOriginal: null });
  $("location").textContent = "";
  $("fmapInput").dispatchEvent(
    new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending } })
  );
  syncFormControls();
  $("runButton").disabled = true;
  status("Cleared field map input");
}

async function loadPrimaryFile(filesPromise, signal = null, { externalSidecar = null } = {}) {
  return enqueueLoad(async () => {
    if (state.running) {
      throw new Error("Wait for the current shimming run to finish, or cancel it.");
    }
    const gen = ++state.loadGeneration;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    state.loading = controller;
    setBusy(true, { keepQueuedInputs: true });
    progress.begin("Reading field map…");
    progress.setCancellable(true);
    status("Reading field map…");
    try {
      const rawFiles = await filesPromise;
      controller.signal.throwIfAborted();
      const list = Array.from(rawFiles || []);
      if (!list.length) {
        await clearPrimarySlot();
        return;
      }
      const { file, sidecar, sourceFiles } = await resolveScanSeries(list, controller.signal);
      controller.signal.throwIfAborted();
      const effectiveSidecar = sidecar ?? externalSidecar ?? null;
      await displayNiftiResult(file, {
        colormap: "gray",
        compareOriginal: null,
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      if (gen !== state.loadGeneration) return;

      // Commit state strictly after preview succeeds
      state.fmap = file;
      state.fmapSidecar = effectiveSidecar;
      state.fmapSourceFiles = sourceFiles;
      clearOutputs();
      updateSlotUi("fileInfo", "fmapDropZone", file, effectiveSidecar ? "BIDS JSON" : "");
      $("fmapInput").dispatchEvent(
        new CustomEvent("nd-files", { bubbles: true, detail: { files: sourceFiles } })
      );
      $("location").textContent = `Loaded input: ${file.name}`;
      progress.setProgress(0);
      status(`${file.name} loaded`);
    } finally {
      signal?.removeEventListener("abort", abort);
      state.loading = null;
      setBusy(false);
      progress.stopTimer();
      progress.setCancellable(false);
    }
  });
}

function clearSingleSlot(slot, { cancelPending = false } = {}) {
  state[slot.key] = null;
  if (slot.sidecarKey) state[slot.sidecarKey] = null;
  updateSlotUi(slot.infoId, slot.dropId, null);
  $(slot.inputId).dispatchEvent(
    new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending } })
  );
  clearOutputs();
  syncFormControls();
}

async function loadSlotFile(slot, filesPromise, signal = null, { externalSidecar = null } = {}) {
  return enqueueLoad(async () => {
    if (state.running) {
      throw new Error("Wait for the current shimming run to finish, or cancel it.");
    }
    const gen = ++state.loadGeneration;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    state.loading = controller;
    setBusy(true, { keepQueuedInputs: true });
    progress.begin(`Reading ${slot.label}…`);
    progress.setCancellable(true);
    status(`Reading ${slot.label}…`);
    try {
      const rawFiles = await filesPromise;
      controller.signal.throwIfAborted();
      const list = Array.from(rawFiles || []);
      if (!list.length) {
        clearSingleSlot(slot);
        progress.setProgress(0);
        status(`Cleared ${slot.label}`);
        return;
      }
      let file;
      let sidecar = externalSidecar ?? null;
      let sourceFiles = list;
      if (slot.isJson) {
        if (list.length > 1) {
          throw new Error(`Select a single JSON file for ${slot.label}.`);
        }
        file = list[0];
        const parsed = JSON.parse(await file.text());
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`${slot.label} must contain a JSON object.`);
        }
      } else {
        const resolved = await resolveScanSeries(list, controller.signal);
        file = resolved.file;
        sidecar = resolved.sidecar ?? externalSidecar ?? null;
        sourceFiles = resolved.sourceFiles;
      }
      controller.signal.throwIfAborted();
      if (gen !== state.loadGeneration) return;

      state[slot.key] = file;
      if (slot.sidecarKey) state[slot.sidecarKey] = sidecar;
      clearOutputs();
      updateSlotUi(slot.infoId, slot.dropId, file, sidecar ? "BIDS JSON" : "");
      $(slot.inputId).dispatchEvent(
        new CustomEvent("nd-files", { bubbles: true, detail: { files: sourceFiles } })
      );
      syncFormControls();
      progress.setProgress(0);
      status(`Loaded ${slot.label}: ${file.name}`);
    } finally {
      signal?.removeEventListener("abort", abort);
      state.loading = null;
      setBusy(false);
      progress.stopTimer();
      progress.setCancellable(false);
    }
  });
}

const SLOT_BINDINGS = [
  {
    key: "target",
    sidecarKey: "targetSidecar",
    label: "target / magnitude",
    inputId: "targetInput",
    infoId: "targetInfo",
    dropId: "targetDropZone",
    isJson: false,
  },
  {
    key: "mask",
    label: "ROI mask",
    inputId: "maskInput",
    infoId: "maskInfo",
    dropId: "maskDropZone",
    isJson: false,
  },
  {
    key: "echo2",
    label: "echo-2 phase",
    inputId: "echo2Input",
    infoId: "echo2Info",
    dropId: "echo2DropZone",
    isJson: false,
  },
  {
    key: "customCoil",
    label: "custom coil 4D map",
    inputId: "customCoilInput",
    infoId: "customCoilInfo",
    dropId: "customCoilDropZone",
    isJson: false,
  },
  {
    key: "customCoilConstraints",
    label: "custom coil constraints JSON",
    inputId: "customCoilConstraintsInput",
    infoId: "customCoilConstraintsInfo",
    dropId: "customCoilConstraintsDropZone",
    isJson: true,
  },
  {
    key: "scannerConstraints",
    label: "scanner constraints JSON",
    inputId: "scannerConstraintsInput",
    infoId: "scannerConstraintsInfo",
    dropId: "scannerConstraintsDropZone",
    isJson: true,
  },
];

function clearAuxiliarySlots({ cancelPending = true } = {}) {
  state.loadGeneration += 1;
  for (const slot of SLOT_BINDINGS) {
    state[slot.key] = null;
    if (slot.sidecarKey) state[slot.sidecarKey] = null;
    updateSlotUi(slot.infoId, slot.dropId, null);
    $(slot.inputId).dispatchEvent(
      new CustomEvent("nd-files", { bubbles: true, detail: { files: [], cancelPending } })
    );
  }
  clearOutputs();
  syncFormControls();
  status("Cleared optional inputs");
}

function readParameters() {
  return {
    inputMode: $("inputMode").value,
    deltaTeMs: Number($("deltaTeMs").value),
    unwrapMethod: $("unwrapMethod").value,
    shimMode: $("shimMode").value,
    ordersPreset: $("ordersPreset").value,
    scannerPreset: $("scannerPreset").value,
    optimizerMethod: $("optimizerMethod").value,
    sliceFactor: Number($("sliceFactor").value),
    maskDilationKernel: $("maskDilationKernel").value,
    maskDilationSize: Number($("maskDilationSize").value),
    regFactor: Number($("regFactor").value),
    autoMaskThreshold: Number($("autoMaskThreshold").value),
    isocenterMm: $("isocenterMm").value.trim(),
    phaseUnits: $("phaseUnits").value,
  };
}

function validateParameters(params, { showErrors = false } = {}) {
  const report = (fieldId, message) => {
    if (showErrors && $(fieldId)) showFieldError($(fieldId), message);
    throw new Error(message);
  };
  for (const id of [
    "inputMode",
    "deltaTeMs",
    "unwrapMethod",
    "shimMode",
    "ordersPreset",
    "scannerPreset",
    "optimizerMethod",
    "sliceFactor",
    "maskDilationKernel",
    "maskDilationSize",
    "regFactor",
    "autoMaskThreshold",
    "isocenterMm",
    "phaseUnits",
  ]) {
    if ($(id)) clearFieldError($(id));
  }

  if (params.inputMode !== undefined && !PARAMETER_CONSTRAINTS.inputMode.has(String(params.inputMode))) {
    report("inputMode", `Unsupported inputMode '${params.inputMode}'.`);
  }
  if (params.unwrapMethod !== undefined && !PARAMETER_CONSTRAINTS.unwrapMethod.has(String(params.unwrapMethod))) {
    report("unwrapMethod", `Unsupported unwrapMethod '${params.unwrapMethod}'.`);
  }
  if (params.shimMode !== undefined && !PARAMETER_CONSTRAINTS.shimMode.has(String(params.shimMode))) {
    report("shimMode", `Unsupported shimMode '${params.shimMode}'.`);
  }
  if (params.ordersPreset !== undefined && !PARAMETER_CONSTRAINTS.ordersPreset.has(String(params.ordersPreset))) {
    report("ordersPreset", `Unsupported ordersPreset '${params.ordersPreset}'.`);
  }
  if (params.scannerPreset !== undefined && !PARAMETER_CONSTRAINTS.scannerPreset.has(String(params.scannerPreset))) {
    report("scannerPreset", `Unsupported scannerPreset '${params.scannerPreset}'.`);
  }
  if (params.optimizerMethod !== undefined && !PARAMETER_CONSTRAINTS.optimizerMethod.has(String(params.optimizerMethod))) {
    report("optimizerMethod", `Unsupported optimizerMethod '${params.optimizerMethod}'.`);
  }
  if (params.maskDilationKernel !== undefined && !PARAMETER_CONSTRAINTS.maskDilationKernel.has(String(params.maskDilationKernel))) {
    report("maskDilationKernel", `Unsupported maskDilationKernel '${params.maskDilationKernel}'.`);
  }
  if (params.maskDilationSize !== undefined) {
    const sz = Number(params.maskDilationSize);
    if (!Number.isInteger(sz) || !PARAMETER_CONSTRAINTS.maskDilationSize.has(sz)) {
      report("maskDilationSize", "Dilation kernel size must be one of 1, 3, 5, or 7.");
    }
  }
  if (params.phaseUnits !== undefined && !PARAMETER_CONSTRAINTS.phaseUnits.has(String(params.phaseUnits))) {
    report("phaseUnits", `Unsupported phaseUnits '${params.phaseUnits}'.`);
  }
  if (params.inputMode === "dual_echo_phase" && params.deltaTeMs !== undefined) {
    const dte = Number(params.deltaTeMs);
    if (!Number.isFinite(dte) || dte < 0.05 || dte > 100) {
      report("deltaTeMs", "Echo-time difference ΔTE must be between 0.05 and 100 ms.");
    }
  }
  if (params.sliceFactor !== undefined) {
    const sf = Number(params.sliceFactor);
    if (!Number.isInteger(sf) || sf < 1 || sf > 64) {
      report("sliceFactor", "Slices per shim group must be an integer between 1 and 64.");
    }
  }
  if (params.regFactor !== undefined) {
    const rf = Number(params.regFactor);
    if (!Number.isFinite(rf) || rf < 0 || rf > 10) {
      report("regFactor", "L2 regularization factor must be between 0 and 10.");
    }
  }
  if (params.autoMaskThreshold !== undefined) {
    const thr = Number(params.autoMaskThreshold);
    if (!Number.isFinite(thr) || thr < 0 || thr > 0.95) {
      report("autoMaskThreshold", "Auto-mask threshold must be between 0 and 0.95.");
    }
  }
  if (params.isocenterMm !== undefined && String(params.isocenterMm).trim() !== "") {
    try {
      parseIsocenterInput(params.isocenterMm);
    } catch (err) {
      report("isocenterMm", err.message);
    }
  }
}

function applyParameters(params = {}, { showErrors = false } = {}) {
  validateParameters(params, { showErrors });
  const fields = [
    "inputMode",
    "deltaTeMs",
    "unwrapMethod",
    "shimMode",
    "ordersPreset",
    "scannerPreset",
    "optimizerMethod",
    "sliceFactor",
    "maskDilationKernel",
    "maskDilationSize",
    "regFactor",
    "autoMaskThreshold",
    "isocenterMm",
    "phaseUnits",
  ];
  for (const id of fields) {
    if (params[id] !== undefined && $(id)) {
      $(id).value = String(params[id]);
    }
  }
  syncFormControls();
}

function runWorkerPipeline(payload, signal, onProgress) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException("Shimming cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (event) => {
      cleanup();
      reject(new Error(event.message || "Shimming worker failed."));
    };
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") {
        onProgress(data.fraction, data.message);
      } else if (data.type === "error") {
        cleanup();
        reject(new Error(data.error));
      } else if (data.type === "result") {
        cleanup();
        resolve(data.result);
      }
    };
    const transfers = [];
    for (const entry of Object.values(payload.files)) {
      if (entry?.buffer) transfers.push(entry.buffer);
    }
    worker.postMessage(payload, transfers);
  });
}

async function runShimming(overrideParams = null, signal = null, { showErrors = true } = {}) {
  if (!state.fmap) throw new Error("Load a B0 field map or dual-echo phase volume first.");
  if (state.loading || state.running) {
    throw new Error("Wait for the current operation to finish, or cancel it.");
  }
  if (overrideParams) applyParameters(overrideParams, { showErrors });

  const params = readParameters();
  validateParameters(params, { showErrors });

  // Snapshot inputs synchronously before any await so late-arriving files cannot mutate this run
  const snap = {
    fmap: state.fmap,
    fmapSidecar: state.fmapSidecar,
    target: state.target,
    targetSidecar: state.targetSidecar,
    mask: state.mask,
    echo2: state.echo2,
    customCoil: state.customCoil,
    customCoilConstraints: state.customCoilConstraints,
    scannerConstraints: state.scannerConstraints,
  };

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  state.running = controller;
  setBusy(true);
  progress.begin("Preparing B0 shimming…");
  progress.setCancellable(true);
  status("Preparing B0 shimming…");

  try {
    const filesPayload = {
      fmap: {
        name: snap.fmap.name,
        buffer: await snap.fmap.arrayBuffer(),
        sidecar: snap.fmapSidecar,
      },
      target: snap.target
        ? {
            name: snap.target.name,
            buffer: await snap.target.arrayBuffer(),
            sidecar: snap.targetSidecar,
          }
        : null,
      mask: snap.mask ? { name: snap.mask.name, buffer: await snap.mask.arrayBuffer() } : null,
      echo2: snap.echo2 ? { name: snap.echo2.name, buffer: await snap.echo2.arrayBuffer() } : null,
      customCoil: snap.customCoil
        ? { name: snap.customCoil.name, buffer: await snap.customCoil.arrayBuffer() }
        : null,
      customCoilConstraints: snap.customCoilConstraints
        ? { name: snap.customCoilConstraints.name, text: await snap.customCoilConstraints.text() }
        : null,
      scannerConstraints: snap.scannerConstraints
        ? { name: snap.scannerConstraints.name, text: await snap.scannerConstraints.text() }
        : null,
    };
    controller.signal.throwIfAborted();

    const workerResult = await runWorkerPipeline(
      { files: filesPayload, params },
      controller.signal,
      (fraction, message) => {
        progress.setProgress(fraction);
        status(message);
      }
    );
    controller.signal.throwIfAborted();

    const makeFile = (art) =>
      art.bytes
        ? new File([art.bytes], art.name, { type: art.mime })
        : new File([art.text], art.name, { type: art.mime });

    const arts = workerResult.artifacts;
    const outputEntries = {
      shimmed_b0_masked: {
        description: "Shimmed B0 map (masked, Hz)",
        file: makeFile(arts.shimmed_b0_masked),
        range: arts.shimmed_b0_masked.range,
      },
      shimmed_b0_full: {
        description: "Shimmed B0 map (full volume, Hz)",
        file: makeFile(arts.shimmed_b0_full),
        range: arts.shimmed_b0_full.range,
      },
      unshimmed_b0: {
        description: "Unshimmed B0 map (Hz)",
        file: makeFile(arts.unshimmed_b0),
        range: arts.unshimmed_b0.range,
      },
      shim_correction: {
        description: "Applied shim field (Hz)",
        file: makeFile(arts.shim_correction),
        range: arts.shim_correction.range,
      },
      shim_mask: {
        description: "ROI shim mask",
        file: makeFile(arts.shim_mask),
        range: [0, 1],
      },
      metrics_tsv: {
        description: "Before/after metrics & slice plots (TSV)",
        file: makeFile(arts.metrics_tsv),
      },
    };

    const perCoilFiles = (arts.per_coil_txt?.length ? arts.per_coil_txt : [arts.coefficients_txt]).map(
      (entry, idx) => ({
        key: idx === 0 ? "coefficients_txt" : `coefficients_txt_${idx}`,
        description:
          entry.coilName != null
            ? `Shim coefficients — ${entry.coilName} (TXT)`
            : "Shim coefficients (Shimming Toolbox TXT)",
        file: makeFile(entry),
      })
    );
    for (const item of perCoilFiles) {
      outputEntries[item.key] = {
        description: item.description,
        file: item.file,
        viewable: false,
      };
    }

    outputEntries.coefficients_json = {
      description: "Shim coefficients & metrics (JSON)",
      file: makeFile(arts.coefficients_json),
      viewable: false,
    };

    // Render preview with abort signal BEFORE committing state.outputs / reporting success
    await displayNiftiResult(outputEntries.shimmed_b0_masked.file, {
      range: outputEntries.shimmed_b0_masked.range,
      colormap: B0_COLORMAP,
      compareOriginal: outputEntries.unshimmed_b0.file,
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();

    state.lastSummary = workerResult.summary;
    state.outputs = outputEntries;
    results.render(outputEntries);
    $("outputSection").open = true;
    results.setActive("shimmed_b0_masked");

    const o = workerResult.summary.metrics.overall;
    const summaryText = `RMSE ${o.unshimmed.rmse?.toFixed(2)} → ${o.shimmed.rmse?.toFixed(2)} Hz (${o.rmseReductionPct.toFixed(1)}% reduction)`;
    $("location").textContent = `Shimmed B0 (masked) · ${summaryText}`;
    progress.end(`B0 shimming complete · ${summaryText}`);
    status(`B0 shimming complete · ${summaryText}`);

    const webmcpArtifacts = [
      { role: "shimmed_b0_masked", file: outputEntries.shimmed_b0_masked.file },
      { role: "shimmed_b0_full", file: outputEntries.shimmed_b0_full.file },
      { role: "unshimmed_b0", file: outputEntries.unshimmed_b0.file },
      { role: "shim_correction", file: outputEntries.shim_correction.file },
      { role: "shim_mask", file: outputEntries.shim_mask.file },
      { role: "metrics_tsv", file: outputEntries.metrics_tsv.file },
      ...perCoilFiles.map((item) => ({ role: "coefficients_txt", file: item.file })),
      { role: "coefficients_json", file: outputEntries.coefficients_json.file },
    ];

    return {
      artifacts: webmcpArtifacts,
      provenance: {
        method: "shimming-toolbox-b0shim",
        settings: workerResult.summary.settings,
        isocenter: workerResult.summary.isocenter,
        isocenterSource: workerResult.summary.isocenterSource,
        metrics: workerResult.summary.metrics.overall,
      },
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    state.running = null;
    setBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

// Wire file inputs & drops using shared bindFileInputDrop (preserves Undo & disabled semantics)
$("fmapInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files);
  event.target.value = "";
  exampleControl.cancel();
  void loadPrimaryFile(Promise.resolve(files)).catch((error) => {
    if (error.name === "AbortError") status("Loading cancelled");
    else reportError(error);
  });
});
bindFileInputDrop($("fmapInput"), reportError);

for (const slot of SLOT_BINDINGS) {
  $(slot.inputId).addEventListener("change", (event) => {
    const files = Array.from(event.target.files);
    event.target.value = "";
    void loadSlotFile(slot, Promise.resolve(files)).catch((error) => {
      if (error.name === "AbortError") status("Loading cancelled");
      else reportError(error);
    });
  });
  bindFileInputDrop($(slot.inputId), reportError);
}

$("clearAuxiliaryBtn").addEventListener("click", () => clearAuxiliarySlots({ cancelPending: true }));
$("inputMode").addEventListener("change", syncFormControls);
$("shimMode").addEventListener("change", syncFormControls);

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  state.loading?.abort();
  state.running?.abort();
};

$("runButton").addEventListener("click", () => {
  void runShimming(null, null, { showErrors: true }).catch((error) => {
    if (error.name === "AbortError") {
      progress.reset();
      status("Shimming cancelled");
    } else {
      reportError(error);
    }
  });
});

// Shared example selector
const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const byRole = new Map();
    for (let i = 0; i < example.files.length; i += 1) {
      const role = example.files[i].role;
      const file = files[i];
      if (!byRole.has(role)) byRole.set(role, []);
      byRole.get(role).push(file);
    }
    const primaryFiles = byRole.get("fmap") ?? byRole.get("primary") ?? [files[0]];
    clearAuxiliarySlots({ cancelPending: true });
    await loadPrimaryFile(Promise.resolve(primaryFiles), signal);
    assertCurrent();

    if (byRole.has("target")) {
      await loadSlotFile(SLOT_BINDINGS[0], Promise.resolve(byRole.get("target")), signal);
      assertCurrent();
    }
    if (byRole.has("mask")) {
      await loadSlotFile(SLOT_BINDINGS[1], Promise.resolve(byRole.get("mask")), signal);
      assertCurrent();
    }
    if (byRole.has("echo2")) {
      await loadSlotFile(SLOT_BINDINGS[2], Promise.resolve(byRole.get("echo2")), signal);
      assertCurrent();
    }
    if (example.automation?.parameters) {
      applyParameters(example.automation.parameters);
    }
    status(`Loaded example: ${example.label}`);
  },
});
$("exampleControl").append(exampleControl);

async function parseFirstSidecar(inputDetails, role) {
  const sidecars = Array.isArray(inputDetails?.[role]?.sidecars) ? inputDetails[role].sidecars : [];
  for (const file of sidecars) {
    try {
      const parsed = JSON.parse(await file.text());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Ignore invalid sidecar
    }
  }
  return null;
}

// WebMCP automation registration
registerAppAutomation({
  app: APP.id,
  convertDicom: readImageFiles,
  operations: {
    shim: async ({ inputs, inputDetails = {}, parameters, signal }) => {
      if (parameters) validateParameters(parameters, { showErrors: false });
      clearAuxiliarySlots({ cancelPending: true });
      const fmapSidecar = await parseFirstSidecar(inputDetails, "fmap");
      const targetSidecar = await parseFirstSidecar(inputDetails, "target");
      await loadPrimaryFile(Promise.resolve(inputs.fmap), signal, { externalSidecar: fmapSidecar });
      if (inputs.target?.length) {
        await loadSlotFile(SLOT_BINDINGS[0], Promise.resolve(inputs.target), signal, {
          externalSidecar: targetSidecar,
        });
      }
      if (inputs.mask?.length) {
        await loadSlotFile(SLOT_BINDINGS[1], Promise.resolve(inputs.mask), signal);
      }
      if (inputs.echo2?.length) {
        await loadSlotFile(SLOT_BINDINGS[2], Promise.resolve(inputs.echo2), signal);
      }
      if (inputs.custom_coil?.length) {
        await loadSlotFile(SLOT_BINDINGS[3], Promise.resolve(inputs.custom_coil), signal);
      }
      if (inputs.custom_coil_constraints?.length) {
        await loadSlotFile(SLOT_BINDINGS[4], Promise.resolve(inputs.custom_coil_constraints), signal);
      }
      if (inputs.scanner_constraints?.length) {
        await loadSlotFile(SLOT_BINDINGS[5], Promise.resolve(inputs.scanner_constraints), signal);
      }
      return runShimming(parameters, signal, { showErrors: false });
    },
  },
});
registerViewer("niivue", createNiivueAdapter(viewer, { ready: viewerReady }));

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  state.loading?.abort();
  state.running?.abort();
});

syncFormControls();

export default Object.freeze({ workspace, toolbar, log, info, results });
