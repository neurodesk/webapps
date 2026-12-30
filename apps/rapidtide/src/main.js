// Rapidtide hemodynamic time-lag mapping and sLFO physiological denoising webapp.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./rapidtide.css";
import NiiVue, { SLICE_TYPE } from "@niivue/niivue";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createResultArchive,
  createNiivueVolumePreview,
  createFileField,
  bindFileDrop,
  createInfoDialog,
  createConsole,
  createViewerToolbar,
  createExampleSelector,
  bindInfoTooltips,
  showFieldError,
  clearFieldError,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import {
  downloadFile,
  readNiftiHeader,
} from "@neurodesk/webapp-components/file-io";
import { gzipFile } from "@neurodesk/webapp-components/file-io/bids-derivatives";
import { imageFiles, registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { readImageFiles, runDcm2niix } from "@neurodesk/runtime-support/dcm2niix-client";
import {
  APP,
  formatLagHistogramTsv,
  formatRegressorsTsv,
  formatSummaryTsv,
  outputFileName,
  parseRegressorText,
  renderHistogramSvg,
  renderRegressorSvg,
  renderSpectrumSvg,
  stemName,
  validateRapidtideOptions,
} from "./config.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: "Hemodynamic time-lag mapping & sLFO denoising",
  controlsContract: { privacy: "#privacyBtn" },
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
let showingDiagnostics = false;
let currentOverlayOpacity = 0.7;
let currentColormap = "warm";

function viewerReady() {
  attached ??= viewer.attachTo("gl1").then(() => {
    viewer.sliceType = layout;
    viewer.isColorbar = true;
    viewer.createExtensionContext().on("locationChange", (event) => {
      $("location").textContent = event.detail.string;
    });
  });
  return attached;
}

const toolbar = createViewerToolbar({
  views: [
    { id: "multiplanar", label: "Multi", active: true },
    { id: "axial", label: "Axial" },
    { id: "coronal", label: "Coronal" },
    { id: "sagittal", label: "Sagittal" },
    { id: "render", label: "3D" },
    { id: "diagnostics", label: "Diagnostics", hidden: true },
  ],
  contrast: viewer,
  overlay: true,
  colormap: true,
  download: false,
  screenshot: false,
});

function setDiagnosticsVisible(visible) {
  showingDiagnostics = visible;
  $("diagnosticsReport").hidden = !visible;
  $("gl1").hidden = visible;
  toolbar.contrast?.setAvailable(!visible);
  if (visible) {
    $("emptyState").hidden = true;
  } else {
    $("emptyState").hidden = Boolean(boldFile);
    if (attached) {
      void attached.then(() => {
        viewer.sliceType = layout;
        viewer.drawScene?.();
      });
    }
  }
}

function setDiagnosticsTabEnabled(enabled) {
  const tab = toolbar.querySelector('.nd-view-tab[data-view="diagnostics"]');
  if (tab) tab.hidden = !enabled;
}
setDiagnosticsTabEnabled(false);

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value === "diagnostics") {
    setDiagnosticsVisible(true);
    return;
  }
  layout = SLICE_TYPES[detail.value] ?? SLICE_TYPE.MULTIPLANAR;
  setDiagnosticsVisible(false);
});

toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  currentOverlayOpacity = Number(detail.value);
  if (attached && viewer.volumes?.length > 1) {
    void viewer.setVolume(1, { opacity: currentOverlayOpacity });
  }
});

toolbar.addEventListener("nd-colormap-change", ({ detail }) => {
  currentColormap = detail.value;
  if (attached && viewer.volumes?.length > 1) {
    void viewer.setVolume(1, { colormap: currentColormap });
  }
});

$("viewer").prepend(toolbar);

const colormapSelect = toolbar.control?.("colormapSelect");
if (colormapSelect) {
  for (const [value, label] of [
    ["warm", "Warm"],
    ["hot", "Hot"],
    ["viridis", "Viridis"],
    ["inferno", "Inferno"],
    ["green", "Green"],
  ]) {
    if (!colormapSelect.querySelector(`option[value="${value}"]`)) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      colormapSelect.append(opt);
    }
  }
}

function syncToolbarOverlay(options) {
  if (!options) return;
  if (Number.isFinite(options.opacity)) {
    currentOverlayOpacity = options.opacity;
    const slider = toolbar.control?.("overlayOpacity");
    const label = toolbar.control?.("overlayOpacityValue");
    if (slider) slider.value = String(options.opacity);
    if (label) label.textContent = `${Math.round(options.opacity * 100)}%`;
  }
  if (options.colormap) {
    currentColormap = options.colormap;
    if (colormapSelect) colormapSelect.value = options.colormap;
  }
}

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// Optional mask and external regressor pickers
const maskField = createFileField({
  id: "maskInput",
  label: "Brain mask",
  kind: "mask",
  multiple: false,
  text: "Drop optional 3D brain mask NIfTI",
});
$("maskField").append(maskField);

const regressorField = createFileField({
  id: "regressorInput",
  label: "Probe regressor",
  kind: "dataset",
  multiple: false,
  text: "Drop optional 1D regressor TSV/TXT",
});
$("regressorField").append(regressorField);

// Application state
let boldFile = null;
let boldMeta = null;
let maskFile = null;
let regressorFile = null;
let regressorValues = null;
let loading = null;
let runningWorker = null;
let runningAbort = null;
let latestOutputs = null;
let loadQueue = Promise.resolve();

function enqueueLoad(task) {
  const next = loadQueue.catch(() => {}).then(task);
  loadQueue = next.catch(() => {});
  return next;
}

function status(message, error = false) {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info");
}

function syncCustomBandVisibility() {
  $("customBandRow").hidden = $("filterBand").value !== "arb";
}
$("filterBand").addEventListener("change", syncCustomBandVisibility);
syncCustomBandVisibility();

const preview = createNiivueVolumePreview({
  viewer,
  ready: Promise.resolve(),
  emptyState: $("emptyState"),
});

async function showVolume(volume, options) {
  const signal = options?.signal;
  signal?.throwIfAborted();
  setDiagnosticsVisible(false);
  const activeTab = toolbar.querySelector('.nd-view-tab[aria-pressed="true"]');
  if (activeTab?.dataset.view === "diagnostics") {
    toolbar.querySelector('.nd-view-tab[data-view="multiplanar"]')?.click();
  }
  await viewerReady();
  signal?.throwIfAborted();
  const res = await preview(volume, { signal });
  signal?.throwIfAborted();
  if (viewer.volumes?.length > 1 && options) {
    const patch = {};
    if (options.colormap) patch.colormap = options.colormap;
    if (options.colormapNegative) patch.colormapNegative = options.colormapNegative;
    if (Number.isFinite(options.opacity)) patch.opacity = options.opacity;
    if (Number.isFinite(options.calMin)) patch.calMin = options.calMin;
    if (Number.isFinite(options.calMax)) patch.calMax = options.calMax;
    if (Number.isFinite(options.calMinNeg)) patch.calMinNeg = options.calMinNeg;
    if (Number.isFinite(options.calMaxNeg)) patch.calMaxNeg = options.calMaxNeg;
    if (Object.keys(patch).length) {
      await viewer.setVolume(1, patch);
    }
    syncToolbarOverlay(options);
  }
  return res;
}

const results = createResultList({
  element: $("resultList"),
  archive: createResultArchive("rapidtide_results.zip", (error) => status(error.message, true)),
  onView: (stage, result) => {
    if (stage === "summary") {
      toolbar.querySelector('.nd-view-tab[data-view="diagnostics"]')?.click();
      results.setActive(stage);
      return;
    }
    log.log(`Showing ${result.file.name}`, "info");
    const task = result.overlayOn
      ? showVolume({ file: result.overlayOn, overlay: { file: result.file } }, result.overlayOptions)
      : showVolume({ file: result.file });
    void task
      .then(() => results.setActive(stage))
      .catch((error) => status(error.message, true));
  },
  onDownload: (_stage, result) => downloadFile(result.file),
});

function clearOutputs() {
  latestOutputs = null;
  results.render();
  results.setActive(null);
  $("outputSection").open = false;
  setDiagnosticsTabEnabled(false);
  $("diagnosticsSummary").textContent = "";
  $("diagnosticsCharts").innerHTML = "";
  $("summaryBody").innerHTML = "";
  $("passBody").innerHTML = "";
  if (showingDiagnostics) setDiagnosticsVisible(false);
}

function readHeaderTrSec(header) {
  const rawTr = header.pixDims?.[4];
  if (!Number.isFinite(rawTr) || rawTr <= 0) return null;
  const timeCode = (header.xyztUnits ?? 0) & 0x38;
  if (timeCode === 8) return rawTr;
  if (timeCode === 16) return rawTr / 1000;
  if (timeCode === 24) return rawTr / 1e6;
  return null;
}

async function inspectBoldFile(file) {
  const header = await readNiftiHeader(file);
  const ndim = header.dims[0];
  const nx = header.dims[1];
  const ny = header.dims[2];
  const nz = header.dims[3];
  const nt = ndim >= 4 ? header.dims[4] : 1;
  if (ndim < 4 || nt < 16) {
    throw new Error(`Expected a 4D BOLD NIfTI with at least 16 volumes (got ${nx}×${ny}×${nz}×${nt}).`);
  }
  const trSec = readHeaderTrSec(header);
  return { dims: [nx, ny, nz, nt], pixDims: header.pixDims.slice(1, 4), trSec };
}

function setUiBusy(busy) {
  $("imageInput").disabled = busy;
  maskField.disabled = busy;
  regressorField.disabled = busy;
  exampleControl.setDisabled(busy);
  $("runButton").disabled = busy || !boldFile;
}

async function loadBoldFiles(filesPromise, signal, { fallbackTrSec = null } = {}) {
  if (runningAbort || runningWorker) {
    throw new Error("Rapidtide is already running; wait or cancel before loading another dataset.");
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  loading = controller;
  setUiBusy(true);
  progress.begin("Loading BOLD series…");
  status("Loading BOLD series…");

  try {
    const rawFiles = await filesPromise;
    controller.signal.throwIfAborted();
    if (!rawFiles?.length) throw new Error("Choose a 4D BOLD NIfTI or DICOM series.");

    let resolvedFile = null;
    if (rawFiles.length === 1 && /\.nii(\.gz)?$/i.test(rawFiles[0].name)) {
      resolvedFile = rawFiles[0];
    } else {
      const converted = await readImageFiles(rawFiles, {
        signal: controller.signal,
        onLog: (msg) => log.log(msg, "info"),
        onWarnings: (warnings) => {
          for (const w of warnings || []) log.log(w, "warn");
        },
      });
      controller.signal.throwIfAborted();
      const volumes = Array.isArray(converted) ? converted : converted?.volumes ?? [];
      if (volumes.length !== 1) {
        throw new Error(
          volumes.length === 0
            ? "Could not extract a 4D BOLD volume from the selected files."
            : `Expected a single 4D BOLD series, but found ${volumes.length} volumes. Select one run or echo at a time.`,
        );
      }
      resolvedFile = volumes[0]?.file ?? volumes[0];
    }

    if (!resolvedFile || !resolvedFile.size) {
      throw new Error("Could not extract a valid 4D BOLD volume from the selected files.");
    }

    const meta = await inspectBoldFile(resolvedFile);
    controller.signal.throwIfAborted();

    // Render preview BEFORE committing file state so cancellation or decode failure preserves prior state
    await showVolume({ file: resolvedFile }, { signal: controller.signal });
    controller.signal.throwIfAborted();

    boldFile = resolvedFile;
    boldMeta = meta;
    clearOutputs();
    clearFieldError($("trSec"));
    const displayTr =
      meta.trSec && Number.isFinite(meta.trSec)
        ? meta.trSec
        : Number.isFinite(Number(fallbackTrSec)) && Number(fallbackTrSec) > 0
          ? Number(fallbackTrSec)
          : null;
    $("trSec").value = displayTr ? String(Number(displayTr.toFixed(4))) : "";

    const [nx, ny, nz, nt] = meta.dims;
    const trLabel = meta.trSec
      ? `TR ${meta.trSec.toFixed(2)} s`
      : displayTr
        ? `TR ${displayTr.toFixed(2)} s (example)`
        : "TR uncoded — enter TR";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${boldFile.name} · ${nx}×${ny}×${nz}×${nt} (${trLabel})`;
    $("dropZone").classList.add("has-files");
    $("emptyState").hidden = true;

    progress.reset();
    status(`${boldFile.name} loaded (${nx}×${ny}×${nz}×${nt})`);
    return { file: boldFile, meta: boldMeta };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (loading === controller) loading = null;
    setUiBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

function importBoldFiles(filesPromise) {
  exampleControl.cancel();
  return enqueueLoad(() =>
    loadBoldFiles(filesPromise).catch((error) => {
      if (error?.name === "AbortError") status("Loading cancelled");
      else status(error.message || String(error), true);
    }),
  );
}

$("imageInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  if (files.length) void importBoldFiles(Promise.resolve(files));
});
bindFileDrop($("dropZone"), (files) => importBoldFiles(Promise.resolve(files)));

// Optional brain mask handling via createFileField's onFiles contract (handles both picker & drop)
maskField.onFiles(async (filesPromise) => {
  try {
    const files = await filesPromise;
    if (!files?.length) return;
    if (files.length > 1) {
      throw new Error("Select a single 3D brain mask NIfTI file.");
    }
    const candidate = files[0];
    if (!/\.nii(\.gz)?$/i.test(candidate.name)) {
      throw new Error(`Brain mask must be a NIfTI file (.nii or .nii.gz), got ${candidate.name}.`);
    }
    maskFile = candidate;
    $("maskInfo").hidden = false;
    $("maskInfo").textContent = maskFile.name;
    $("clearMask").hidden = false;
    status(`Brain mask ${maskFile.name} selected`);
  } catch (error) {
    status(error.message || String(error), true);
  }
});
$("clearMask").addEventListener("click", () => {
  maskFile = null;
  $("maskInfo").hidden = true;
  $("maskInfo").textContent = "";
  $("clearMask").hidden = true;
  status("Optional brain mask removed");
});

// Optional external probe regressor handling via createFileField's onFiles contract
regressorField.onFiles(async (filesPromise) => {
  try {
    const files = await filesPromise;
    if (!files?.length) return;
    if (files.length > 1) {
      throw new Error("Select a single 1D probe regressor file.");
    }
    const text = await files[0].text();
    const parsed = parseRegressorText(text);
    regressorFile = files[0];
    regressorValues = parsed;
    $("regressorInfo").hidden = false;
    $("regressorInfo").textContent = `${regressorFile.name} (${parsed.length} samples)`;
    $("clearRegressor").hidden = false;
    status(`Probe regressor ${regressorFile.name} loaded (${parsed.length} samples)`);
  } catch (error) {
    status(error.message || String(error), true);
  }
});
$("clearRegressor").addEventListener("click", () => {
  regressorFile = null;
  regressorValues = null;
  $("regressorInfo").hidden = true;
  $("regressorInfo").textContent = "";
  $("clearRegressor").hidden = true;
  status("External probe regressor removed");
});

// Example selector (serialized through loadQueue)
const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await enqueueLoad(() =>
      loadBoldFiles(Promise.resolve(files), signal, {
        fallbackTrSec: example?.parameters?.trSec ?? null,
      }),
    );
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

function readUiOptions() {
  clearFieldError($("trSec"));
  clearFieldError($("lagMinSec"));
  clearFieldError($("lagMaxSec"));
  clearFieldError($("lowerPassHz"));
  clearFieldError($("upperPassHz"));

  try {
    return validateRapidtideOptions({
      filterBand: $("filterBand").value,
      lowerPassHz: $("lowerPassHz").value,
      upperPassHz: $("upperPassHz").value,
      trSec: $("trSec").value,
      lagMinSec: $("lagMinSec").value,
      lagMaxSec: $("lagMaxSec").value,
      passes: $("passes").value,
      corrWeighting: $("corrWeighting").value,
      peakFitType: $("peakFitType").value,
      refineType: $("refineType").value,
      despecklePasses: $("despecklePasses").value,
      spatialSigmaMm: $("spatialSigmaMm").value,
      doDenoise: $("doDenoise").checked,
      externalRegressor: regressorValues ? Array.from(regressorValues) : null,
    });
  } catch (error) {
    if (error?.field && $(error.field)) {
      showFieldError($(error.field), error.message);
    }
    throw error;
  }
}

function renderDiagnostics(summary, diagnostics) {
  const denoiseNote = summary.denoised
    ? ` · GLM sLFO variance removed: ${summary.varianceExplainedPct.toFixed(1)}%`
    : "";
  const probeLabel = summary.regressorSource === "external" ? "external probe" : "global mean probe";
  $("diagnosticsSummary").textContent =
    `${summary.fittedVoxels.toLocaleString()} / ${summary.brainVoxels.toLocaleString()} brain voxels fitted (${summary.fittedPct.toFixed(1)}%) · ${probeLabel} · Peak lag ${summary.peakLagSec.toFixed(2)} s · Median r = ${summary.corr.median.toFixed(3)}${denoiseNote}`;

  $("diagnosticsCharts").innerHTML = [
    renderHistogramSvg(diagnostics.lagHistogram),
    renderRegressorSvg(diagnostics.timeSec, diagnostics.passRegressors),
    renderSpectrumSvg(diagnostics.initialSpectrum, diagnostics.finalSpectrum),
  ].join("");

  const metricRows = [
    ["Lag time maxtime (s)", summary.lag],
    ["Correlation maxcorr (r)", summary.corr],
    ["Peak width maxwidth (s)", summary.width],
    [summary.denoised ? "GLM variance explained (R²)" : "Correlation squared (R²)", summary.r2],
  ];
  $("summaryBody").innerHTML = metricRows
    .map(
      ([label, st]) =>
        `<tr><td>${label}</td><td class="nd-numeric">${st.median.toFixed(3)}</td><td class="nd-numeric">${st.iqr.toFixed(3)}</td><td class="nd-numeric">${st.mean.toFixed(3)}</td><td class="nd-numeric">${st.std.toFixed(3)}</td></tr>`,
    )
    .join("");

  $("passBody").innerHTML = diagnostics.passHistory
    .map(
      (p) =>
        `<tr><td class="nd-numeric">${p.pass}</td><td class="nd-numeric">${p.fittedVoxels.toLocaleString()} (${p.fittedPct.toFixed(1)}%)</td><td class="nd-numeric">${p.despeckledVoxels.toLocaleString()}</td><td class="nd-numeric">${p.medianLagSec.toFixed(3)}</td><td class="nd-numeric">${p.medianCorr.toFixed(3)}</td><td class="nd-numeric">${p.refineVoxels.toLocaleString()}</td><td class="nd-numeric">${p.regressorMse == null ? "—" : p.regressorMse.toFixed(4)}</td></tr>`,
    )
    .join("");

  setDiagnosticsTabEnabled(true);
}

async function runAnalysis(options, signal, runInputs = null) {
  const activeBoldFile = runInputs ? runInputs.boldFile : boldFile;
  const activeMaskFile = runInputs ? runInputs.maskFile : maskFile;
  if (!activeBoldFile) throw new Error("Load a 4D BOLD image before running Rapidtide.");
  if (runningAbort || runningWorker) throw new Error("Rapidtide is already running.");

  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  runningAbort = controller;

  setUiBusy(true);
  clearOutputs();
  progress.begin("Starting Rapidtide…");
  progress.setCancellable(true);
  status("Running Rapidtide…");

  try {
    const boldBuffer = await activeBoldFile.arrayBuffer();
    controller.signal.throwIfAborted();
    const maskBuffer = activeMaskFile ? await activeMaskFile.arrayBuffer() : null;
    controller.signal.throwIfAborted();

    const workerResult = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      runningWorker = worker;
      const runId = Date.now();

      const cleanup = () => {
        if (runningWorker === worker) runningWorker = null;
        worker.terminate();
      };

      controller.signal.addEventListener(
        "abort",
        () => {
          cleanup();
          reject(new DOMException("Processing cancelled", "AbortError"));
        },
        { once: true },
      );

      worker.onmessage = (event) => {
        const msg = event.data;
        if (msg.id !== runId) return;
        if (msg.type === "progress") {
          progress.setProgress(msg.fraction);
          $("statusText").textContent = msg.message;
          log.log(msg.message, "info");
        } else if (msg.type === "result") {
          cleanup();
          resolve(msg);
        } else if (msg.type === "error") {
          cleanup();
          reject(new Error(msg.message));
        }
      };

      worker.onerror = (err) => {
        cleanup();
        reject(new Error(err.message || "Rapidtide worker failed."));
      };

      const transfers = [boldBuffer];
      if (maskBuffer) transfers.push(maskBuffer);
      worker.postMessage({ id: runId, boldBuffer, maskBuffer, options }, transfers);
    });

    controller.signal.throwIfAborted();
    progress.setProgress(0.98);
    status("Compressing NIfTI & TSV outputs…");

    const stem = stemName(activeBoldFile.name);
    const { niftiBuffers, diagnostics, summary } = workerResult;
    const r2Desc = summary.denoised ? "lfofilterR2" : "R2";

    const [meanBoldFile, maxTimeFile, maxCorrFile, maxWidthFile, r2File, fitMaskFile, denoisedFile] =
      await Promise.all([
        gzipFile(niftiBuffers.meanBold, outputFileName(stem, "mean", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.maxTime, outputFileName(stem, "maxtime", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.maxCorr, outputFileName(stem, "maxcorr", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.maxWidth, outputFileName(stem, "maxwidth", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.r2, outputFileName(stem, r2Desc, "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.fitMask, outputFileName(stem, "corrfit", "mask.nii.gz"), controller.signal),
        niftiBuffers.denoisedBold
          ? gzipFile(niftiBuffers.denoisedBold, outputFileName(stem, "lfofilterCleaned", "bold.nii.gz"), controller.signal)
          : Promise.resolve(null),
      ]);

    controller.signal.throwIfAborted();

    const regressorsFile = new File(
      [formatRegressorsTsv(diagnostics.timeSec, diagnostics.passRegressors)],
      outputFileName(stem, "movingregressor", "timeseries.tsv"),
      { type: "text/tab-separated-values" },
    );
    const histogramFile = new File(
      [formatLagHistogramTsv(diagnostics.lagHistogram)],
      outputFileName(stem, "globallag", "hist.tsv"),
      { type: "text/tab-separated-values" },
    );
    const summaryFile = new File(
      [formatSummaryTsv(summary, diagnostics.passHistory)],
      outputFileName(stem, "summary", "metrics.tsv"),
      { type: "text/tab-separated-values" },
    );

    const lagSpan = Math.max(2, Math.min(10, Math.abs(summary.lag.iqr * 1.5) || 5));

    const entries = {
      maxtime: {
        description: "Lag time (maxtime, s)",
        file: maxTimeFile,
        overlayOn: meanBoldFile,
        overlayOptions: {
          colormap: "warm",
          colormapNegative: "winter",
          calMin: 0.25,
          calMax: lagSpan,
          calMinNeg: -lagSpan,
          calMaxNeg: -0.25,
          opacity: 0.75,
        },
      },
      maxcorr: {
        description: "Max correlation (maxcorr, r)",
        file: maxCorrFile,
        overlayOn: meanBoldFile,
        overlayOptions: { colormap: "hot", calMin: 0.1, calMax: 0.9, opacity: 0.75 },
      },
      maxwidth: {
        description: "Peak width (maxwidth, s)",
        file: maxWidthFile,
        overlayOn: meanBoldFile,
        overlayOptions: { colormap: "viridis", calMin: 0.5, calMax: 5.0, opacity: 0.75 },
      },
      r2: {
        description: summary.denoised ? "GLM sLFO R²" : "Correlation R²",
        file: r2File,
        overlayOn: meanBoldFile,
        overlayOptions: { colormap: "inferno", calMin: 0.02, calMax: 0.5, opacity: 0.75 },
      },
      fitmask: {
        description: "Fitted voxel mask",
        file: fitMaskFile,
        overlayOn: meanBoldFile,
        overlayOptions: { colormap: "green", calMin: 0, calMax: 1, opacity: 0.4 },
      },
      ...(denoisedFile
        ? {
            denoised_bold: {
              description: "Denoised 4D BOLD",
              file: denoisedFile,
            },
          }
        : {}),
      summary: {
        description: "Diagnostics & summary (TSV)",
        file: summaryFile,
        viewable: true,
      },
      regressors: {
        description: "sLFO regressors (TSV)",
        file: regressorsFile,
        viewable: false,
      },
      lag_histogram: {
        description: "Lag histogram (TSV)",
        file: histogramFile,
        viewable: false,
      },
    };

    // Preview BEFORE publishing results so cancellation during preview leaves no stale output
    await showVolume(
      { file: meanBoldFile, overlay: { file: maxTimeFile } },
      { ...entries.maxtime.overlayOptions, signal: controller.signal },
    );
    controller.signal.throwIfAborted();

    latestOutputs = { entries, summary, diagnostics, regressorsFile, histogramFile };
    results.render(entries);
    renderDiagnostics(summary, diagnostics);
    $("outputSection").open = true;
    results.setActive("maxtime");

    progress.end("Rapidtide complete");
    status(
      `Rapidtide complete · ${summary.fittedVoxels.toLocaleString()} fitted voxels · median lag ${summary.lag.median.toFixed(2)} s · median r ${summary.corr.median.toFixed(3)}`,
    );

    const artifacts = [
      { role: "maxtime", file: maxTimeFile },
      { role: "maxcorr", file: maxCorrFile },
      { role: "maxwidth", file: maxWidthFile },
      { role: "r2", file: r2File },
      { role: "fitmask", file: fitMaskFile },
      ...(denoisedFile ? [{ role: "denoised_bold", file: denoisedFile }] : []),
      { role: "regressors", file: regressorsFile },
      { role: "lag_histogram", file: histogramFile },
      { role: "summary", file: summaryFile },
    ];

    return {
      artifacts,
      provenance: {
        method: "rapidtide-3.2-port",
        r2Metric: summary.denoised ? "glm_r2" : "corr_r2",
        regressorSource: summary.regressorSource,
        summary,
        passHistory: diagnostics.passHistory,
      },
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    if (runningAbort === controller) runningAbort = null;
    setUiBusy(false);
    progress.stopTimer();
    progress.setCancellable(false);
  }
}

$("downloadRegressorsTsv").addEventListener("click", () => {
  if (latestOutputs?.regressorsFile) downloadFile(latestOutputs.regressorsFile);
});
$("downloadHistogramTsv").addEventListener("click", () => {
  if (latestOutputs?.histogramFile) downloadFile(latestOutputs.histogramFile);
});

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  loading?.abort();
  runningAbort?.abort();
};

$("runButton").addEventListener("click", () => {
  if (!boldFile || loading || runningAbort || runningWorker) return;
  void enqueueLoad(() => {
    if (!boldFile || loading || runningAbort || runningWorker) return;
    let options;
    try {
      options = readUiOptions();
    } catch (error) {
      status(error.message || String(error), true);
      return;
    }
    return runAnalysis(options).catch((error) => {
      if (error?.name === "AbortError") {
        progress.reset();
        status("Processing cancelled");
      } else {
        status(error.message || String(error), true);
      }
    });
  });
});

// WebMCP automation registration — entire load + parse + run serialized through loadQueue
registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    analyze: ({ inputs, inputDetails, parameters = {}, signal }) => {
      if (runningAbort || runningWorker) {
        return Promise.reject(new Error("Rapidtide is already running."));
      }
      return enqueueLoad(async () => {
        if (runningAbort || runningWorker) {
          throw new Error("Rapidtide is already running.");
        }
        const loaded = await loadBoldFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal, {
          fallbackTrSec: parameters.trSec ?? null,
        });
        signal?.throwIfAborted();
        const runMaskFile = inputs.mask?.length ? inputs.mask[0] : null;
        const runRegressorValues = inputs.regressor?.length
          ? Array.from(parseRegressorText(await inputs.regressor[0].text()))
          : null;
        signal?.throwIfAborted();
        const resolvedTrSec =
          parameters.trSec !== undefined && parameters.trSec !== null
            ? parameters.trSec
            : loaded.meta.trSec;
        if (!Number.isFinite(Number(resolvedTrSec)) || Number(resolvedTrSec) <= 0) {
          throw new Error(
            "Repetition time TR is not coded in the NIfTI header; pass trSec in seconds.",
          );
        }
        const validated = validateRapidtideOptions({
          filterBand: parameters.filterBand ?? "lfo",
          lowerPassHz: parameters.lowerPassHz ?? 0.01,
          upperPassHz: parameters.upperPassHz ?? 0.15,
          trSec: resolvedTrSec,
          lagMinSec: parameters.lagMinSec ?? -15,
          lagMaxSec: parameters.lagMaxSec ?? 15,
          passes: parameters.passes ?? 3,
          corrWeighting: parameters.corrWeighting ?? "phat",
          peakFitType: parameters.peakFitType ?? "gauss",
          refineType: parameters.refineType ?? "pca",
          despecklePasses: parameters.despecklePasses ?? 2,
          spatialSigmaMm: parameters.spatialSigmaMm ?? -1,
          doDenoise: parameters.doDenoise ?? true,
          externalRegressor: runRegressorValues,
        });
        return runAnalysis(validated, signal, {
          boldFile: loaded.file,
          maskFile: runMaskFile,
        });
      });
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  runningAbort?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
