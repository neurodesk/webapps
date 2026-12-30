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
  decodeNiftiBuffer,
  downloadFile,
  parseNiftiHeader,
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
  text: "Drop optional 3D brain mask NIfTI",
});
$("maskField").append(maskField);

const regressorField = createFileField({
  id: "regressorInput",
  label: "Probe regressor",
  kind: "dataset",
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
  setDiagnosticsVisible(false);
  const activeTab = toolbar.querySelector('.nd-view-tab[aria-pressed="true"]');
  if (activeTab?.dataset.view === "diagnostics") {
    toolbar.querySelector('.nd-view-tab[data-view="multiplanar"]')?.click();
  }
  await viewerReady();
  const res = await preview(volume, options);
  if (viewer.volumes?.length > 1 && options) {
    const patch = {};
    if (options.colormap) patch.colormap = options.colormap;
    if (Number.isFinite(options.opacity)) patch.opacity = options.opacity;
    if (Number.isFinite(options.calMin)) patch.calMin = options.calMin;
    if (Number.isFinite(options.calMax)) patch.calMax = options.calMax;
    if (Object.keys(patch).length) {
      await viewer.setVolume(1, patch);
    }
  }
  return res;
}

const results = createResultList({
  element: $("resultList"),
  archive: createResultArchive("rapidtide_results.zip", (error) => status(error.message, true)),
  onView: (stage, result) => {
    if (stage === "diagnostics") {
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
  if (timeCode === 0 && rawTr <= 30) return rawTr;
  return null;
}

async function inspectBoldFile(file) {
  const buf = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 1024 * 1024 * 1024 });
  const header = parseNiftiHeader(buf);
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
  $("maskInput").disabled = busy;
  $("regressorInput").disabled = busy;
  exampleControl.setDisabled(busy);
  $("runButton").disabled = busy || !boldFile;
}

async function loadBoldFiles(filesPromise, signal) {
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
        onStatus: (msg) => status(msg),
      });
      controller.signal.throwIfAborted();
      const volumes = converted?.volumes ?? converted ?? [];
      const firstVol = Array.isArray(volumes) ? volumes[0] : volumes;
      resolvedFile = firstVol?.file ?? firstVol;
    }

    if (!resolvedFile || !resolvedFile.size) {
      throw new Error("Could not extract a valid 4D BOLD volume from the selected files.");
    }

    const meta = await inspectBoldFile(resolvedFile);
    controller.signal.throwIfAborted();

    boldFile = resolvedFile;
    boldMeta = meta;
    clearOutputs();
    clearFieldError($("trSec"));
    if (meta.trSec && Number.isFinite(meta.trSec)) {
      $("trSec").value = String(Number(meta.trSec.toFixed(4)));
    }

    const [nx, ny, nz, nt] = meta.dims;
    const trLabel = meta.trSec ? `TR ${meta.trSec.toFixed(2)} s` : "TR uncoded";
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${boldFile.name} · ${nx}×${ny}×${nz}×${nt} (${trLabel})`;
    $("dropZone").classList.add("has-files");
    $("emptyState").hidden = true;

    await showVolume({ file: boldFile }, { signal: controller.signal });
    progress.reset();
    status(`${boldFile.name} loaded (${nx}×${ny}×${nz}×${nt})`);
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

// Optional brain mask handling
$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  if (!files.length) return;
  maskFile = files[0];
  $("maskInfo").hidden = false;
  $("maskInfo").textContent = maskFile.name;
  $("clearMask").hidden = false;
  status(`Brain mask ${maskFile.name} selected`);
});
$("clearMask").addEventListener("click", () => {
  maskFile = null;
  $("maskInfo").hidden = true;
  $("maskInfo").textContent = "";
  $("clearMask").hidden = true;
  status("Optional brain mask removed");
});

// Optional external probe regressor handling
$("regressorInput").addEventListener("change", async (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  if (!files.length) return;
  try {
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

// Example selector
const exampleControl = createExampleSelector({
  examples,
  onStatus: status,
  onLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    await loadBoldFiles(Promise.resolve(files), signal);
    assertCurrent();
  },
});
$("exampleControl").append(exampleControl);

function readUiOptions() {
  const trSec = Number($("trSec").value);
  const lagMinSec = Number($("lagMinSec").value);
  const lagMaxSec = Number($("lagMaxSec").value);
  const passes = Number($("passes").value);
  const lowerPassHz = Number($("lowerPassHz").value);
  const upperPassHz = Number($("upperPassHz").value);
  const filterBand = $("filterBand").value;

  clearFieldError($("trSec"));
  clearFieldError($("lagMinSec"));
  clearFieldError($("lagMaxSec"));
  clearFieldError($("lowerPassHz"));
  clearFieldError($("upperPassHz"));

  if (!Number.isFinite(trSec) || trSec <= 0) {
    showFieldError($("trSec"), "Enter a positive TR in seconds.");
    throw new Error("Enter a positive TR in seconds.");
  }
  if (!Number.isFinite(lagMinSec) || !Number.isFinite(lagMaxSec) || lagMinSec >= lagMaxSec) {
    showFieldError($("lagMaxSec"), "Lag max must be greater than lag min.");
    throw new Error("Lag max must be greater than lag min.");
  }
  if (filterBand === "arb" && (!Number.isFinite(lowerPassHz) || !Number.isFinite(upperPassHz) || lowerPassHz >= upperPassHz)) {
    showFieldError($("upperPassHz"), "High cutoff must exceed low cutoff.");
    throw new Error("High cutoff must exceed low cutoff.");
  }

  return {
    filterBand,
    lowerPassHz,
    upperPassHz,
    trSec,
    lagMinSec,
    lagMaxSec,
    passes: Math.max(1, Math.min(6, Math.round(passes || 3))),
    corrWeighting: $("corrWeighting").value,
    peakFitType: $("peakFitType").value,
    refineType: $("refineType").value,
    despecklePasses: Math.max(0, Math.min(4, Math.round(Number($("despecklePasses").value) || 0))),
    spatialSigmaMm: Number($("spatialSigmaMm").value),
    doDenoise: $("doDenoise").checked,
    externalRegressor: regressorValues ? Array.from(regressorValues) : null,
  };
}

function renderDiagnostics(summary, diagnostics) {
  const denoiseNote = summary.denoised
    ? ` · GLM sLFO variance removed: ${summary.varianceExplainedPct.toFixed(1)}%`
    : "";
  $("diagnosticsSummary").textContent =
    `${summary.fittedVoxels.toLocaleString()} / ${summary.brainVoxels.toLocaleString()} brain voxels fitted (${summary.fittedPct.toFixed(1)}%) · Peak lag ${summary.peakLagSec.toFixed(2)} s · Median r = ${summary.corr.median.toFixed(3)}${denoiseNote}`;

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

async function runAnalysis(options, signal) {
  if (!boldFile) throw new Error("Load a 4D BOLD image before running Rapidtide.");
  if (runningWorker) throw new Error("Rapidtide is already running.");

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
    const boldBuffer = await boldFile.arrayBuffer();
    const maskBuffer = maskFile ? await maskFile.arrayBuffer() : null;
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

    const stem = stemName(boldFile.name);
    const { niftiBuffers, diagnostics, summary } = workerResult;

    const [meanBoldFile, maxTimeFile, maxCorrFile, maxWidthFile, r2File, fitMaskFile, denoisedFile] =
      await Promise.all([
        gzipFile(niftiBuffers.meanBold, outputFileName(stem, "mean", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.maxTime, outputFileName(stem, "maxtime", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.maxCorr, outputFileName(stem, "maxcorr", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.maxWidth, outputFileName(stem, "maxwidth", "map.nii.gz"), controller.signal),
        gzipFile(niftiBuffers.r2, outputFileName(stem, "lfofilterR2", "map.nii.gz"), controller.signal),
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
        overlayOptions: { colormap: "warm", calMin: -lagSpan, calMax: lagSpan, opacity: 0.75 },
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
      diagnostics: {
        description: "Lag histogram & sLFO plots",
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
      summary: {
        description: "Summary metrics (TSV)",
        file: summaryFile,
        viewable: false,
      },
    };

    latestOutputs = { entries, summary, diagnostics, regressorsFile, histogramFile };
    results.render(entries);
    renderDiagnostics(summary, diagnostics);
    $("outputSection").open = true;

    await showVolume(
      { file: meanBoldFile, overlay: { file: maxTimeFile } },
      entries.maxtime.overlayOptions,
    );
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
  if (!boldFile || loading || runningWorker) return;
  let options;
  try {
    options = readUiOptions();
  } catch (error) {
    status(error.message || String(error), true);
    return;
  }
  void runAnalysis(options).catch((error) => {
    if (error?.name === "AbortError") {
      progress.reset();
      status("Processing cancelled");
    } else {
      status(error.message || String(error), true);
    }
  });
});

// WebMCP automation registration
registerAppAutomation({
  app: APP.id,
  convertDicom: runDcm2niix,
  operations: {
    analyze: async ({ inputs, inputDetails, parameters = {}, signal }) => {
      await loadBoldFiles(Promise.resolve(imageFiles(inputs, inputDetails)), signal);
      if (inputs.mask?.length) {
        maskFile = inputs.mask[0];
      }
      if (inputs.regressor?.length) {
        regressorFile = inputs.regressor[0];
        regressorValues = parseRegressorText(await regressorFile.text());
      }
      const uiDefaults = readUiOptions();
      const merged = { ...uiDefaults, ...parameters };
      return runAnalysis(merged, signal);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  loading?.abort();
  runningAbort?.abort();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
