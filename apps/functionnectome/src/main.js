// Functionnectome browser webapp entry point.
// Assembled entirely from @neurodesk/webapp-components shared imaging workspace vocabulary.

import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import Niivue, { MULTIPLANAR_TYPE, SHOW_RENDER, SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindFileDrop,
  bindInfoTooltips,
  clearFieldError,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultArchive,
  createResultList,
  createViewerToolbar,
  ProgressManager,
  showFieldError,
} from "@neurodesk/webapp-components/ui";
import { arrayBufferToFile, downloadFile } from "@neurodesk/webapp-components/file-io";
import { fetchModel, WorkerSession } from "@neurodesk/webapp-components/worker";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  APP,
  BUILTIN_PRIOR_ASSETS,
  isHdf5Filename,
  isNiftiFilename,
  MNI2MM_AFFINE,
  MNI2MM_DIMS,
} from "./config.js";
import { inspectFunctionalInput } from "./pipeline.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const SLICE_MAP = {
  multi: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};

// 1. Mount shared imaging workspace shell.
const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "White-matter functional circuit projection",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// 2. Viewer toolbar, NiiVue instance, and two-channel resizable console.
const toolbar = createViewerToolbar({
  views: [
    { id: "multi", label: "Multi", active: true, onClick: () => setViewerMode("multi") },
    { id: "axial", label: "Axial", onClick: () => setViewerMode("axial") },
    { id: "coronal", label: "Coronal", onClick: () => setViewerMode("coronal") },
    { id: "sagittal", label: "Sagittal", onClick: () => setViewerMode("sagittal") },
    { id: "render", label: "3D", onClick: () => setViewerMode("render") },
    { id: "report", label: "Report", onClick: () => setViewerMode("report") },
  ],
  contrast: true,
  overlay: true,
  colormap: true,
  download: false,
  screenshot: true,
});
$("viewer").prepend(toolbar);

// Populate scientific colormaps supported by NiiVue into the shared toolbar's colormap select.
const COLORMAP_OPTIONS = [
  ["hot", "Hot"],
  ["warm", "Warm"],
  ["plasma", "Plasma"],
  ["viridis", "Viridis"],
  ["actc", "ACTC"],
  ["redyell", "Red-Yellow"],
  ["gray", "Gray"],
];
const toolbarCmapSelect = toolbar.querySelector(".nd-colormap-select");
if (toolbarCmapSelect) {
  toolbarCmapSelect.textContent = "";
  for (const [value, label] of COLORMAP_OPTIONS) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = label;
    toolbarCmapSelect.append(opt);
  }
  toolbarCmapSelect.value = "hot";
}

function syncToolbarOverlayState({ opacity, colormap } = {}) {
  const slider = toolbar.querySelector('.nd-opacity-control input[type="range"]');
  const valueEl = toolbar.querySelector(".nd-opacity-control span");
  const cmapEl = toolbar.querySelector(".nd-colormap-select");
  if (slider && Number.isFinite(opacity)) {
    slider.value = String(opacity);
    if (valueEl) valueEl.textContent = `${Math.round(opacity * 100)}%`;
  }
  if (cmapEl && colormap) {
    cmapEl.value = colormap;
  }
}

toolbar.addEventListener("nd-overlay-change", (event) => {
  const opacity = Number(event.detail?.value);
  if (nv && nv.volumes.length > 1 && Number.isFinite(opacity)) {
    nv.volumes[1].opacity = opacity;
    nv.updateGLVolume();
  }
});

toolbar.addEventListener("nd-colormap-change", (event) => {
  const cmap = event.detail?.value;
  if (nv && nv.volumes.length > 1 && cmap) {
    nv.volumes[1].colormap = cmap;
    nv.updateGLVolume();
  } else if (nv && nv.volumes.length === 1 && cmap) {
    nv.volumes[0].colormap = cmap;
    nv.updateGLVolume();
  }
});

toolbar.addEventListener("nd-screenshot", () => {
  if (nv) nv.saveBitmap("functionnectome.png");
});

const consolePanel = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(consolePanel);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// 3. NiiVue viewer initialization (deferred gracefully if WebGL2 is unavailable in headless environments).
let nv = null;
let underlayFilePromise = null;

async function ensureNiivue() {
  if (nv) return nv;
  try {
    const instance = new Niivue({
      isDragDropEnabled: false,
      backgroundColor: [0, 0, 0, 1],
    });
    await instance.attachTo("gl1");
    instance.multiplanarType = MULTIPLANAR_TYPE.GRID;
    instance.sliceType = SLICE_TYPE.MULTIPLANAR;
    instance.showRender = SHOW_RENDER.ALWAYS;
    instance.isLegendVisible = false;
    instance.createExtensionContext?.().on?.("locationChange", ({ detail }) => {
      $("location").textContent = detail?.string || "";
    });
    nv = instance;
    toolbar.contrast?.attach?.(nv);
    return nv;
  } catch (err) {
    consolePanel.log(`WebGL2 viewer unavailable: ${err?.message || err}`, "warn", "technical");
    return null;
  }
}

function getMniUnderlayFile() {
  if (!underlayFilePromise) {
    const { url, bytes, sha256, name } = BUILTIN_PRIOR_ASSETS.mniTemplate;
    underlayFilePromise = fetchModel({ url, integrity: { bytes, sha256 } })
      .then((buf) => arrayBufferToFile(buf, name))
      .catch((err) => {
        underlayFilePromise = null;
        consolePanel.log(`MNI152 underlay fetch failed: ${err?.message || err}`, "warn", "technical");
        return null;
      });
  }
  return underlayFilePromise;
}

// 4. Application state.
let inputFile = null;
let inputBytes = null;
let inputMeta = null;
let customH5File = null;
let wmMaskFile = null;
let wmMaskBytes = null;
let lastResult = null;
let activeView = "multi";
let loadingController = null;
let runningJobId = null;
let jobCounter = 0;

// WorkerSession for immediate cancellation via terminate().
let activeRunResolve = null;
let activeRunReject = null;

const workerSession = new WorkerSession({
  createWorker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
  onError: (message) => {
    const reject = activeRunReject;
    clearActiveRun();
    setStatus(message, true);
    consolePanel.log(message, "error", "technical");
    reject?.(new Error(message));
  },
});

workerSession.subscribe((msg) => {
  if (!msg || msg.id !== runningJobId) return;
  if (msg.type === "progress") {
    progress.setProgress(msg.fraction ?? 0, msg.message || "Projecting…");
    $("statusText").textContent = msg.message || "Projecting…";
    return;
  }
  if (msg.type === "done") {
    const resolve = activeRunResolve;
    clearActiveRun();
    resolve?.(msg.result);
    return;
  }
  if (msg.type === "error") {
    const reject = activeRunReject;
    clearActiveRun();
    reject?.(new Error(msg.message || "Functionnectome projection failed."));
  }
});

function clearActiveRun() {
  runningJobId = null;
  activeRunResolve = null;
  activeRunReject = null;
  progress.stopTimer();
  progress.setCancellable(false);
  syncControls();
}

function setStatus(message, isError = false, channel = "technical") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", isError);
  consolePanel.log(message, isError ? "error" : "info", channel);
}

function setInputNotice(text, level = "info") {
  const el = $("inputNotice");
  if (!text) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.className = `nd-message ${level}`;
  el.textContent = text;
  el.hidden = false;
}

function syncControls() {
  const busy = Boolean(loadingController || runningJobId);
  $("imageInput").disabled = busy;
  $("priorMode").disabled = busy;
  $("customH5Input").disabled = busy;
  $("wmMaskInput").disabled = busy;
  $("maskOutput").disabled = busy;
  $("allowResample").disabled = busy;
  exampleControl.setDisabled(busy);

  const customMode = $("priorMode").value === "custom-h5";
  $("customH5Field").hidden = !customMode;

  const needsBuiltinResample = inputMeta?.alignment?.kind === "resample-required" && !customMode;
  $("resampleRow").hidden = !(needsBuiltinResample || (customMode && Boolean(inputMeta)));
  $("clearWmMaskBtn").hidden = !wmMaskFile;
  $("clearWmMaskBtn").disabled = busy;

  const ready =
    !busy &&
    Boolean(inputFile && inputBytes) &&
    (!customMode || Boolean(customH5File)) &&
    (!needsBuiltinResample || $("allowResample").checked);
  $("runButton").disabled = !ready;
}

// 5. Viewer display helpers.
function setViewerMode(viewId) {
  activeView = viewId;
  const isReport = viewId === "report";
  $("reportPanel").hidden = !isReport;
  $("gl1").hidden = isReport;
  if (!isReport && nv && SLICE_MAP[viewId] !== undefined) {
    nv.sliceType = SLICE_MAP[viewId];
    nv.drawScene();
  }
}

function updateFrameScrubber(nFrames) {
  const wrap = $("frameControl");
  const slider = $("frameSlider");
  const label = $("frameLabel");
  if (nFrames > 1) {
    wrap.hidden = false;
    slider.min = "0";
    slider.max = String(nFrames - 1);
    slider.value = "0";
    label.textContent = `1/${nFrames}`;
  } else {
    wrap.hidden = true;
  }
}

$("frameSlider").addEventListener("input", () => {
  const frame = Number.parseInt($("frameSlider").value, 10) || 0;
  const max = Number.parseInt($("frameSlider").max, 10) || 0;
  $("frameLabel").textContent = `${frame + 1}/${max + 1}`;
  const vol = nv?.volumes?.length > 1 ? nv.volumes[1] : nv?.volumes?.[0];
  if (nv && vol) {
    if (typeof nv.setFrame4D === "function") nv.setFrame4D(vol.id, frame);
    else {
      vol.frame4D = frame;
      nv.updateGLVolume();
    }
  }
});

async function showVolumeInViewer(overlayFile, { colormap = "hot", opacity = 0.75, nFrames = 1 } = {}) {
  $("emptyState").hidden = true;
  const viewer = await ensureNiivue();
  if (!viewer) return;
  const urls = [];
  try {
    const underlay = await getMniUnderlayFile();
    const specs = [];
    if (underlay) {
      const underlayUrl = URL.createObjectURL(underlay);
      urls.push(underlayUrl);
      specs.push({ url: underlayUrl, name: underlay.name, colormap: "gray", opacity: 1 });
    }
    const overlayUrl = URL.createObjectURL(overlayFile);
    urls.push(overlayUrl);
    specs.push({
      url: overlayUrl,
      name: overlayFile.name,
      colormap,
      opacity: underlay ? opacity : 1,
    });
    await viewer.loadVolumes(specs);
    toolbar.contrast?.sync?.();
    syncToolbarOverlayState({ opacity: underlay ? opacity : 1, colormap });
    updateFrameScrubber(nFrames);
  } catch (err) {
    consolePanel.log(`Viewer preview failed: ${err?.message || err}`, "warn", "technical");
  } finally {
    for (const u of urls) URL.revokeObjectURL(u);
  }
}

async function showInputPreview(file, nFrames = 1) {
  $("emptyState").hidden = true;
  const viewer = await ensureNiivue();
  if (!viewer) return;
  const url = URL.createObjectURL(file);
  try {
    await viewer.loadVolumes([{ url, name: file.name, colormap: "gray", opacity: 1 }]);
    toolbar.contrast?.sync?.();
    syncToolbarOverlayState({ opacity: 1, colormap: "gray" });
    updateFrameScrubber(nFrames);
  } catch (err) {
    consolePanel.log(`Input preview skipped: ${err?.message || err}`, "warn", "technical");
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 6. Report table rendering.
function renderReportTable(result, filterText = "") {
  const body = $("reportBody");
  body.textContent = "";
  if (!result) return;

  $("reportMeta").textContent =
    `Prior: ${result.priorName} · Active regions: ${result.activeRegionCount}/${result.totalRegionCount} · ` +
    `Covered voxels: ${result.coveredVoxels.toLocaleString()} (${result.multiParcelVoxels.toLocaleString()} multi-parcel) · ` +
    `Output grid: ${result.outputGridNote}`;

  const q = filterText.trim().toLowerCase();
  const fmt = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "no prior coverage" : v.toFixed(4));

  for (const row of result.regionStats) {
    if (q && !row.label.toLowerCase().includes(q) && !row.id.toLowerCase().includes(q)) continue;
    const tr = document.createElement("tr");
    if (row.status !== "ok") tr.dataset.flag = "warn";
    const cells = [
      row.label,
      String(row.gmVoxels),
      `${(row.fovCoverage * 100).toFixed(0)}%`,
      fmt(row.meanMedianSignal),
      String(row.wmVoxels),
      fmt(row.wmMeanProjected),
      fmt(row.wmPeakProjected),
      row.status,
    ];
    for (const text of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    body.append(tr);
  }
}

$("reportFilter").addEventListener("input", () => {
  renderReportTable(lastResult, $("reportFilter").value);
});

$("downloadReportBtn").addEventListener("click", () => {
  if (lastResult?.summaryFile) downloadFile(lastResult.summaryFile);
});

// 7. Results list.
const results = createResultList({
  element: $("resultList"),
  archive: createResultArchive("functionnectome-results.zip", (err) => {
    setStatus(`Archive export failed: ${err?.message || err}`, true);
  }),
  onView: async (stage, entry) => {
    if (activeView === "report") setViewerMode("multi");
    const cmap = stage === "sum_pmap" ? "viridis" : "hot";
    const nFrames = stage === "functionnectome" ? (lastResult?.nFrames || 1) : 1;
    await showVolumeInViewer(entry.file, { colormap: cmap, opacity: 0.75, nFrames });
    results.setActive(stage);
    setStatus(`Viewing ${entry.file.name}`);
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

// 8. Input loading (MNI152 NIfTI only; refuses raw DICOM cleanly).
function clearResults() {
  lastResult = null;
  results.render();
  results.setActive(null);
  $("outputSection").open = false;
  $("priorSummary").hidden = true;
  $("reportBody").textContent = "";
}

async function loadFunctionalFiles(filesPromise, { signal = null, presetAllowResample = null } = {}) {
  if (loadingController) throw new Error("An image is already loading. Wait or cancel, then retry.");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loadingController = controller;
  clearFieldError($("imageInput"));
  setInputNotice("");
  syncControls();
  progress.begin("Loading functional image…");
  setStatus("Loading functional image…");

  try {
    const files = await filesPromise;
    controller.signal.throwIfAborted();
    if (!files || !files.length) throw new Error("Choose an MNI152 NIfTI (.nii or .nii.gz) file.");

    const niftis = files.filter((f) => isNiftiFilename(f.name));
    if (!niftis.length) {
      throw new Error(
        "Raw DICOM scans are not in MNI152 space. Convert and normalize to MNI152 first (e.g. with FastPrep or ANTs), then load the MNI NIfTI.",
      );
    }
    if (niftis.length > 1) {
      throw new Error("Load one 4D BOLD or 3D MNI152 NIfTI volume at a time.");
    }
    const file = niftis[0];
    if (!file.size) throw new Error("Selected NIfTI file is empty.");

    const bytes = await file.arrayBuffer();
    controller.signal.throwIfAborted();

    const meta = await inspectFunctionalInput(bytes, MNI2MM_DIMS, MNI2MM_AFFINE);
    controller.signal.throwIfAborted();

    inputFile = file;
    inputBytes = bytes;
    inputMeta = meta;
    clearResults();

    const shapeStr = meta.is4D ? `${meta.dims.join("×")}×${meta.nFrames}` : meta.dims.join("×");
    const trStr = meta.is4D && meta.trSec > 0 ? ` · TR ${meta.trSec.toFixed(2)} s` : "";
    $("fileInfo").textContent = `${file.name} (${shapeStr}${trStr})`;
    $("fileInfo").hidden = false;
    $("dropZone").classList.add("has-files");

    if (meta.alignment.kind === "resample-required") {
      if (presetAllowResample !== null) {
        $("allowResample").checked = Boolean(presetAllowResample);
      } else {
        $("allowResample").checked = false;
      }
      setInputNotice(
        `Grid ${meta.dims.join("×")} (${meta.alignment.inVoxelSize.map((v) => v.toFixed(1)).join("×")} mm) differs from MNI152 2 mm prior. Enable resampling below to project onto the 2 mm prior grid.`,
        "warning",
      );
    } else if (!meta.is4D) {
      setInputNotice("3D map loaded. 4D MNI BOLD fMRI is recommended before GLM; 3D maps project as one frame.", "info");
    } else if (meta.alignment.kind === "flip-x") {
      setInputNotice("RAS orientation detected; left-right orientation will be matched automatically.", "info");
    }

    await showInputPreview(file, meta.nFrames);
    progress.reset("Ready");
    setStatus(`${file.name} loaded (${shapeStr})`, false, "analysis");
  } finally {
    signal?.removeEventListener("abort", abort);
    loadingController = null;
    progress.stopTimer();
    progress.setCancellable(false);
    syncControls();
  }
}

function importFunctionalFiles(filesPromise) {
  exampleControl.cancel();
  return loadFunctionalFiles(filesPromise).catch((error) => {
    if (error?.name === "AbortError") {
      setStatus("Loading cancelled");
    } else {
      showFieldError($("imageInput"), error.message);
      setStatus(error.message, true, "analysis");
    }
  });
}

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  if (files.length) void importFunctionalFiles(Promise.resolve(files));
});
bindFileDrop($("dropZone"), (files) => importFunctionalFiles(Promise.resolve(files)));

$("priorMode").addEventListener("change", () => {
  clearFieldError($("customH5Input"));
  syncControls();
});

$("allowResample").addEventListener("change", () => {
  if ($("allowResample").checked && inputMeta?.alignment?.kind === "resample-required") {
    setInputNotice("Input will be trilinearly resampled onto the prior MNI152 grid.", "info");
  }
  syncControls();
});

function clearWmMask() {
  wmMaskFile = null;
  wmMaskBytes = null;
  $("wmMaskInfo").textContent = "";
  $("wmMaskInfo").hidden = true;
  $("wmMaskDropZone").classList.remove("has-files");
  syncControls();
}

function clearCustomH5() {
  customH5File = null;
  $("customH5Info").textContent = "";
  $("customH5Info").hidden = true;
  $("customH5DropZone").classList.remove("has-files");
  syncControls();
}

$("clearWmMaskBtn").addEventListener("click", () => {
  clearWmMask();
  setStatus("WM output mask cleared");
});

$("customH5Input").addEventListener("change", (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  clearFieldError($("customH5Input"));
  if (!file) return;
  if (!isHdf5Filename(file.name)) {
    showFieldError($("customH5Input"), "Select a Functionnectome .h5 or .hdf5 prior file.");
    return;
  }
  customH5File = file;
  $("customH5Info").textContent = `${file.name} (${(file.size / 1e6).toFixed(1)} MB)`;
  $("customH5Info").hidden = false;
  $("customH5DropZone").classList.add("has-files");
  syncControls();
});

$("wmMaskInput").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  clearFieldError($("wmMaskInput"));
  if (!file) return;
  if (!isNiftiFilename(file.name)) {
    showFieldError($("wmMaskInput"), "Select a NIfTI (.nii or .nii.gz) binary white-matter mask.");
    return;
  }
  try {
    wmMaskBytes = await file.arrayBuffer();
    wmMaskFile = file;
    $("wmMaskInfo").textContent = file.name;
    $("wmMaskInfo").hidden = false;
    $("wmMaskDropZone").classList.add("has-files");
    syncControls();
    setStatus(`WM output mask set: ${file.name}`);
  } catch (err) {
    showFieldError($("wmMaskInput"), err.message);
  }
});

// 9. Example selector (shared nd-example-selector).
const exampleControl = createExampleSelector({
  examples,
  scope: $("controls"),
  onStatus: (msg, isError) => setStatus(msg, isError),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    const presetResample = example?.automation?.parameters?.allowResample ?? null;
    await loadFunctionalFiles(Promise.resolve(files), { signal, presetAllowResample: presetResample });
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

// 10. Run projection in Web Worker with immediate terminate() cancellation.
async function runProjection(overrides = {}, signal = null) {
  signal?.throwIfAborted();
  if (!inputFile || !inputBytes) throw new Error("Load an MNI152 NIfTI image before running.");
  const priorMode = overrides.priorMode ?? $("priorMode").value;
  const maskOutput = overrides.maskOutput ?? $("maskOutput").checked;
  const allowResample = overrides.allowResample ?? $("allowResample").checked;

  if (priorMode === "custom-h5" && !customH5File) {
    throw new Error("Select a custom Functionnectome regionwise .h5 prior file.");
  }

  workerSession.start();
  const jobId = ++jobCounter;
  runningJobId = jobId;
  syncControls();
  progress.begin("Starting Functionnectome projection…", { cancellable: true });
  setStatus("Starting Functionnectome projection…", false, "analysis");

  let onAbort = null;
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      activeRunResolve = resolve;
      activeRunReject = reject;

      onAbort = () => {
        if (runningJobId !== jobId) return;
        workerSession.terminate();
        clearActiveRun();
        progress.reset("Ready");
        setStatus("Projection cancelled", false, "analysis");
        const err = new Error("Projection cancelled");
        err.name = "AbortError";
        reject(err);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      // Clone inputBytes so repeat runs on the same input remain possible after transfer.
      const boldCopy = inputBytes.slice(0);
      const maskCopy = wmMaskBytes ? wmMaskBytes.slice(0) : null;
      const transfer = [boldCopy];
      if (maskCopy) transfer.push(maskCopy);

      workerSession.send(
        {
          type: "run",
          id: jobId,
          payload: {
            boldBytes: boldCopy,
            boldName: inputFile.name,
            priorMode,
            customH5File: priorMode === "custom-h5" ? customH5File : null,
            wmMaskBytes: maskCopy,
            maskOutput,
            allowResample,
          },
        },
        transfer,
      );
    });
  } catch (err) {
    if (err?.name !== "AbortError") {
      progress.reset("Ready");
    }
    throw err;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }

  signal?.throwIfAborted();

  const funcFile = arrayBufferToFile(result.files.functionnectome.buffer, result.files.functionnectome.name);
  const sumFile = arrayBufferToFile(result.files.sumPmap.buffer, result.files.sumPmap.name);
  const summaryFile = new File([result.files.summaryTsv.text], result.files.summaryTsv.name, {
    type: "text/tab-separated-values",
  });
  const summaryHandoffFile = new File([result.files.summaryTsv.rawText], result.files.summaryTsv.name, {
    type: "text/tab-separated-values",
  });

  lastResult = {
    ...result,
    funcFile,
    sumFile,
    summaryFile,
  };

  for (const notice of result.notices || []) consolePanel.log(notice, "info", "analysis");
  for (const warn of result.warnings || []) consolePanel.log(warn, "warn", "analysis");
  consolePanel.log(
    `Completed ${result.activeRegionCount}/${result.totalRegionCount} regions · ` +
      `${result.coveredVoxels.toLocaleString()} covered voxels (${result.multiParcelVoxels.toLocaleString()} multi-parcel).`,
    "info",
    "analysis",
  );

  $("priorSummary").textContent =
    `${result.priorShortName} · ${result.activeRegionCount}/${result.totalRegionCount} regions · ` +
    `${result.coveredVoxels.toLocaleString()} covered voxels`;
  $("priorSummary").hidden = false;

  results.render({
    functionnectome: {
      label: "Functionnectome",
      description: `Projected white-matter ${result.nFrames > 1 ? `4D (${result.nFrames} frames)` : "3D"} map`,
      file: funcFile,
    },
    sum_pmap: {
      label: "Prior coverage (S)",
      description: "Sum of active region probability maps",
      file: sumFile,
    },
    summary_tsv: {
      label: "Region summary",
      description: "Per-region GM median & WM projection metrics (TSV)",
      file: summaryFile,
      handoffFile: summaryHandoffFile,
      viewable: false,
    },
  });

  $("outputSection").open = true;
  renderReportTable(lastResult, $("reportFilter").value);
  await showVolumeInViewer(funcFile, { colormap: "hot", opacity: 0.75, nFrames: result.nFrames });
  results.setActive("functionnectome");

  progress.end("Functionnectome ready");
  setStatus(
    `Functionnectome ready · ${result.activeRegionCount}/${result.totalRegionCount} regions (${result.coveredVoxels.toLocaleString()} covered voxels)`,
    false,
    "analysis",
  );

  return {
    artifacts: [
      { role: "functionnectome", file: funcFile },
      { role: "sum_pmap", file: sumFile },
      { role: "summary_tsv", file: summaryFile },
    ],
    provenance: {
      method: "functionnectome-regionwise",
      prior: result.priorName,
      outputGrid: result.outputGridNote,
      activeRegions: result.activeRegionCount,
      totalRegions: result.totalRegionCount,
      coveredVoxels: result.coveredVoxels,
      scientificProcessing: true,
    },
  };
}

$("runButton").addEventListener("click", () => {
  runProjection().catch((error) => {
    if (error?.name !== "AbortError") {
      setStatus(error?.message || String(error), true, "analysis");
    }
  });
});

$("cancelButton").addEventListener("click", () => {
  exampleControl.cancel();
  if (loadingController) {
    loadingController.abort();
  }
  if (runningJobId) {
    const reject = activeRunReject;
    workerSession.terminate();
    clearActiveRun();
    setStatus("Projection cancelled", false, "analysis");
    const err = new Error("Projection cancelled");
    err.name = "AbortError";
    reject?.(err);
  }
});

// 11. WebMCP / App Automation registration.
registerAppAutomation({
  app: APP.id,
  operations: {
    project: async ({ inputs, parameters, signal }) => {
      if (inputs?.image?.length) {
        await loadFunctionalFiles(Promise.resolve(inputs.image), {
          signal,
          presetAllowResample: parameters?.allowResample ?? null,
        });
      }
      if (inputs?.wmMask?.length) {
        wmMaskFile = inputs.wmMask[0];
        wmMaskBytes = await wmMaskFile.arrayBuffer();
        $("wmMaskInfo").textContent = wmMaskFile.name;
        $("wmMaskInfo").hidden = false;
        $("wmMaskDropZone").classList.add("has-files");
      } else {
        clearWmMask();
      }
      const hasCustomPrior = Boolean(inputs?.customPrior?.length);
      if (hasCustomPrior) {
        if (parameters?.priorMode === "builtin") {
          throw new Error(
            "customPrior was provided while priorMode is 'builtin'; set priorMode to 'custom-h5' or omit customPrior.",
          );
        }
        customH5File = inputs.customPrior[0];
        $("customH5Info").textContent = `${customH5File.name} (${(customH5File.size / 1e6).toFixed(1)} MB)`;
        $("customH5Info").hidden = false;
        $("customH5DropZone").classList.add("has-files");
      } else {
        clearCustomH5();
      }
      const effectivePriorMode = parameters?.priorMode ?? (hasCustomPrior ? "custom-h5" : "builtin");
      $("priorMode").value = effectivePriorMode;
      if (typeof parameters?.maskOutput === "boolean") $("maskOutput").checked = parameters.maskOutput;
      if (typeof parameters?.allowResample === "boolean") $("allowResample").checked = parameters.allowResample;
      syncControls();
      return runProjection({ ...(parameters || {}), priorMode: effectivePriorMode }, signal);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loadingController?.abort();
  workerSession.terminate();
});

export default Object.freeze({ workspace, toolbar, consolePanel, info, results });
