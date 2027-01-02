// HistoQC webapp: local browser digital pathology quality control, artifact masking,
// H&E stain deconvolution, interactive overlay inspection, and report exports.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./histoqc.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createResultArchive,
  showFieldError,
  clearFieldError,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  PRESETS,
  SettingsError,
  applySettingsToForm,
  readSettings,
  validateSettings,
} from "./config.js";
import {
  buildBinaryMaskRgba,
  buildMaskOverlayRgba,
  buildStainCompositeRgba,
  describePixelClass,
  renderQcReport,
} from "./display.js";
import { buildOutputFiles, buildReportJson } from "./outputs.js";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  subtitle: APP.subtitle,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  deferUntilImage: true,
  views: [
    { id: "overlay", label: "Overlay", active: true },
    { id: "usable", label: "Usable mask" },
    { id: "stain", label: "H&E stains" },
    { id: "original", label: "Original" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "HistoQC view",
  window: false,
  overlay: true,
  colormap: false,
  download: false,
  screenshot: false,
});
$("viewer").prepend(toolbar);

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);

const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

// ---------------------------------------------------------------------------------------------
// Application state

let input = null; // { file, width, height, rgba, slideInfo, loadedMaxDim }
let run = null;
let outputs = null;
let loading = null;
let running = null;
let activeView = "overlay";
let overlayOpacity = 0.55;
let worker = null;
let workerMsgId = 0;
let pendingWorker = null;

function status(message, error = false, channel = "analysis") {
  $("statusText").textContent = message;
  $("statusText").classList.toggle("error", error);
  log.log(message, error ? "error" : "info", channel);
}

function clearAllFieldErrors() {
  for (const field of $("controls").querySelectorAll('[aria-invalid="true"]')) {
    clearFieldError(field);
  }
}

function reportError(error) {
  if (error instanceof SettingsError) {
    showFieldError($(error.field), error.message);
  }
  const cancelled = error?.name === "AbortError";
  status(cancelled ? "Cancelled" : error?.message || String(error), !cancelled);
}

function syncCommittedFiles(cancelPending = false) {
  $("imageInput").dispatchEvent(
    new CustomEvent("nd-files", {
      bubbles: true,
      detail: {
        files: input ? [input.file] : [],
        ...(cancelPending ? { cancelPending: true } : {}),
      },
    }),
  );
}

function updateControls() {
  const busy = Boolean(loading || running);
  results.inert = busy;
  for (const el of $("taskSection").querySelectorAll("input, select")) {
    el.disabled = busy;
  }
  $("runButton").disabled = busy || !input;
}

function overlayVisibility() {
  return {
    usable: $("showUsable")?.checked ?? true,
    pen: $("showPen")?.checked ?? true,
    blur: $("showBlur")?.checked ?? true,
    fold: $("showFold")?.checked ?? true,
    dark: $("showDark")?.checked ?? true,
    smooth: $("showSmooth")?.checked ?? true,
    fatlike: $("showFatlike")?.checked ?? true,
  };
}

// ---------------------------------------------------------------------------------------------
// Worker lifecycle

function resetWorker(reason = "Cancelled") {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  if (pendingWorker) {
    const stale = pendingWorker;
    pendingWorker = null;
    const err = new Error(reason);
    err.name = "AbortError";
    stale.reject(err);
  }
}

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(workerUrl, { type: "module" });
  worker.onmessage = (event) => {
    const msg = event.data;
    if (!pendingWorker || msg.id !== pendingWorker.id) return;
    if (msg.type === "progress") {
      pendingWorker.onProgress?.(msg.fraction, msg.message);
      return;
    }
    const { resolve, reject } = pendingWorker;
    pendingWorker = null;
    if (msg.type === "error") {
      const err = new Error(msg.message);
      err.name = msg.name || "Error";
      reject(err);
      return;
    }
    resolve(msg);
  };
  worker.onerror = (event) => {
    const err = new Error(event.message || "Worker execution failed");
    if (pendingWorker) {
      const { reject } = pendingWorker;
      pendingWorker = null;
      reject(err);
    }
    worker?.terminate();
    worker = null;
  };
  return worker;
}

function callWorker(payload, { signal, onProgress, transfer = [] } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Cancelled");
      err.name = "AbortError";
      reject(err);
      return;
    }
    // Never leak or overwrite an in-flight worker call; supersede cleanly
    if (pendingWorker) {
      resetWorker("Superseded by newer request");
    }
    const w = ensureWorker();
    const id = ++workerMsgId;
    const onAbort = () => {
      if (pendingWorker?.id === id) {
        resetWorker("Cancelled");
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pendingWorker = {
      id,
      onProgress,
      resolve(val) {
        signal?.removeEventListener("abort", onAbort);
        resolve(val);
      },
      reject(err) {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    };
    w.postMessage({ ...payload, id }, transfer);
  });
}

// ---------------------------------------------------------------------------------------------
// Canvas layers and rendering

const canvas = $("canvas");
const context = canvas.getContext("2d");
const layers = {
  original: document.createElement("canvas"),
  overlay: document.createElement("canvas"),
  usable: document.createElement("canvas"),
  stain: document.createElement("canvas"),
};
let viewTransform = { scale: 1, x: 0, y: 0, width: 0, height: 0 };

function paintCanvas(target, rgba, width, height) {
  target.width = width;
  target.height = height;
  target.getContext("2d").putImageData(new ImageData(rgba, width, height), 0, 0);
}

function refreshOverlayLayer() {
  if (!run) return;
  paintCanvas(
    layers.overlay,
    buildMaskOverlayRgba(run.masks, run.width, run.height, overlayVisibility(), overlayOpacity),
    run.width,
    run.height,
  );
}

function refreshResultLayers() {
  if (!run) return;
  refreshOverlayLayer();
  paintCanvas(
    layers.usable,
    buildBinaryMaskRgba(run.masks.usable, run.width, run.height),
    run.width,
    run.height,
  );
  paintCanvas(
    layers.stain,
    buildStainCompositeRgba(run.deconvMaps, run.masks.usable, run.width, run.height),
    run.width,
    run.height,
  );
}

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive(viewId);
  results.setActive(
    run ? { overlay: "overlay", usable: "usableMask", report: "tsv" }[viewId] ?? null : null,
  );
  const showReport = viewId === "report" && Boolean(run);
  $("report").hidden = !showReport;
  canvas.hidden = showReport;
  if (!showReport) draw();
}

function draw() {
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * ratio));
  canvas.height = Math.max(1, Math.round(rect.height * ratio));
  context.clearRect(0, 0, canvas.width, canvas.height);

  if (!input) return;
  const imgW = layers.original.width;
  const imgH = layers.original.height;
  if (!imgW || !imgH) return;

  const scale = Math.min(canvas.width / imgW, canvas.height / imgH);
  const x = (canvas.width - imgW * scale) / 2;
  const y = (canvas.height - imgH * scale) / 2;
  viewTransform = { scale, x, y, width: imgW, height: imgH };

  context.imageSmoothingEnabled = true;

  if (run && activeView === "usable") {
    context.drawImage(layers.usable, x, y, imgW * scale, imgH * scale);
    return;
  }
  if (run && activeView === "stain") {
    context.drawImage(layers.stain, x, y, imgW * scale, imgH * scale);
    return;
  }

  context.drawImage(layers.original, x, y, imgW * scale, imgH * scale);
  if (run && activeView === "overlay" && overlayOpacity > 0) {
    context.drawImage(layers.overlay, x, y, imgW * scale, imgH * scale);
  }
}

new ResizeObserver(() => draw()).observe(canvas);

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (detail.value !== "original" && detail.value !== "overlay" && !run) {
    status("Run quality control to inspect masks, stains, and report");
    toolbar.setActive(activeView);
    return;
  }
  setView(detail.value);
});

toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
  overlayOpacity = detail.value;
  if (run) {
    refreshOverlayLayer();
    draw();
  }
});

for (const id of ["showUsable", "showPen", "showBlur", "showFold", "showDark", "showSmooth", "showFatlike"]) {
  $(id)?.addEventListener("change", () => {
    if (!run) return;
    refreshOverlayLayer();
    if (activeView !== "overlay") setView("overlay");
    else draw();
  });
}

canvas.addEventListener("pointermove", (event) => {
  if (!input || !viewTransform.width) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = canvas.width / rect.width;
  const ix = Math.floor(((event.clientX - rect.left) * ratio - viewTransform.x) / viewTransform.scale);
  const iy = Math.floor(((event.clientY - rect.top) * ratio - viewTransform.y) / viewTransform.scale);
  if (ix < 0 || ix >= viewTransform.width || iy < 0 || iy >= viewTransform.height) {
    $("location").textContent = "";
    return;
  }
  const idx = iy * input.width + ix;
  const o = idx * 4;
  const rgbText = `RGB(${input.rgba[o]}, ${input.rgba[o + 1]}, ${input.rgba[o + 2]})`;
  if (!run || activeView === "original" || run.width !== input.width || run.height !== input.height) {
    $("location").textContent = `x ${ix} · y ${iy} · ${rgbText}`;
    return;
  }
  $("location").textContent = `x ${ix} · y ${iy} · ${rgbText} · ${describePixelClass(run.masks, idx)}`;
});

// ---------------------------------------------------------------------------------------------
// Results list & downloads

const results = createResultList({
  element: $("resultList"),
  archive: createResultArchive("histoqc_outputs.zip", (err) => reportError(err)),
  onView(stage) {
    if (!run) return;
    if (stage === "overlay") setView("overlay");
    else if (stage === "usableMask") setView("usable");
    else if (stage === "tsv") setView("report");
  },
  onDownload(_stage, result) {
    if (result?.file) downloadFile(result.file);
  },
});

function clearResults() {
  run = null;
  outputs = null;
  results.render();
  $("report").replaceChildren();
  $("report").hidden = true;
  canvas.hidden = false;
  $("outputSection").open = false;
  $("overlaySection").open = false;
}

function populateResults(_qcRun, files) {
  results.render({
    overlay: {
      description: "QC overlay",
      file: files.overlay,
      viewable: true,
    },
    usableMask: {
      description: "Usable tissue mask",
      file: files.usableMask,
      viewable: true,
    },
    artifactMask: {
      description: "Artifact union mask",
      file: files.artifactMask,
      viewable: false,
    },
    tsv: {
      description: "HistoQC metrics",
      file: files.tsv,
      viewable: true,
    },
    json: {
      description: "QC provenance report",
      file: files.json,
      viewable: false,
    },
  });
  $("outputSection").open = true;
  $("overlaySection").open = true;
  results.setActive("overlay");
}

function formatFileInfo(file, width, height, s) {
  const mppText = s.mppX ? ` · ${s.mppX} µm/px` : "";
  const levelText = s.levels > 1 ? ` · ${s.levels} pyramid levels` : "";
  return `${file.name} (${s.baseWidth} × ${s.baseHeight} → ${width} × ${height} px${mppText}${levelText})`;
}

// ---------------------------------------------------------------------------------------------
// Slide loading & pipeline execution

async function loadFile(file, { signal, maxDim, extraCount = 0 } = {}) {
  const targetMaxDim = maxDim ?? Number($("maxDim")?.value || 2048);

  // Supersede any in-flight load or run; only the new active controller owns UI cleanup
  const prevRunning = running;
  running = null;
  prevRunning?.abort();

  const prevLoading = loading;
  const controller = new AbortController();
  loading = controller;
  prevLoading?.abort();

  const linkedAbort = () => controller.abort();
  signal?.addEventListener("abort", linkedAbort, { once: true });

  updateControls();
  progress.begin(`Loading ${file.name}…`);
  log.log(`Loading slide ${file.name} (max working dimension ${targetMaxDim} px)`, "info", "technical");

  try {
    const decoded = await callWorker(
      { type: "load", file, maxDim: targetMaxDim },
      { signal: controller.signal },
    );
    if (controller.signal.aborted || loading !== controller) {
      const err = new Error("Cancelled");
      err.name = "AbortError";
      throw err;
    }

    clearResults();
    input = {
      file,
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.rgba,
      slideInfo: decoded.slideInfo,
      loadedMaxDim: targetMaxDim,
    };

    paintCanvas(layers.original, input.rgba, input.width, input.height);
    $("emptyState").hidden = true;
    const s = input.slideInfo;
    $("fileInfo").textContent = formatFileInfo(file, input.width, input.height, s);
    $("fileInfo").hidden = false;

    setView("overlay");
    draw();
    syncCommittedFiles();
    const extraNote = extraCount > 0 ? ` (${extraCount} extra file${extraCount === 1 ? "" : "s"} ignored)` : "";
    progress.end(`Ready${extraNote}`);
    log.log(
      `Loaded ${file.name}: ${s.baseWidth}×${s.baseHeight} (${s.vendor}) -> working ${input.width}×${input.height}${extraNote}`,
      "info",
      "analysis",
    );
    return input;
  } catch (error) {
    // Only the active controller may update shared footer/status UI
    if (loading === controller) {
      if (error?.name === "AbortError") {
        progress.reset(input ? "Ready" : "Drag and drop files");
      } else {
        resetWorker("Slide load failed");
        const msg = error?.message || "Slide load failed";
        progress.end(msg, { success: false });
        progress.setError(msg);
        log.log(`Load error: ${msg}`, "error", "technical");
      }
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", linkedAbort);
    if (loading === controller) {
      loading = null;
      updateControls();
    }
  }
}

async function executeQc(customSettings = null, externalSignal = null) {
  if (loading) {
    const err = new Error("Wait for slide loading to finish before running quality control.");
    reportError(err);
    throw err;
  }
  if (!input) {
    const err = new Error("Load a histology slide first.");
    reportError(err);
    throw err;
  }
  clearAllFieldErrors();

  let settings;
  try {
    settings = customSettings ? validateSettings(customSettings) : readSettings(document);
  } catch (error) {
    reportError(error);
    throw error;
  }

  const prevRunning = running;
  const controller = new AbortController();
  running = controller;
  prevRunning?.abort();

  const linkedAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", linkedAbort, { once: true });
  updateControls();

  try {
    // Work on a local copy when working resolution changed; commit atomically only on success
    let workInput = input;
    if (workInput.loadedMaxDim !== settings.maxDim) {
      progress.begin(`Reloading slide at ${settings.maxDim} px…`);
      const decoded = await callWorker(
        { type: "load", file: workInput.file, maxDim: settings.maxDim },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || running !== controller) {
        const err = new Error("Cancelled");
        err.name = "AbortError";
        throw err;
      }
      workInput = {
        file: workInput.file,
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba,
        slideInfo: decoded.slideInfo,
        loadedMaxDim: settings.maxDim,
      };
    }

    progress.begin("Running HistoQC pipeline…");
    log.log(
      `Starting HistoQC (${settings.tissueMethod}, maxDim=${settings.maxDim}, blur=${settings.detectBlur}, pen=${settings.detectPen}, folds=${settings.detectFolds})`,
      "info",
      "technical",
    );

    const rgbaCopy = new Uint8ClampedArray(workInput.rgba);
    const response = await callWorker(
      {
        type: "run",
        rgba: rgbaCopy,
        width: workInput.width,
        height: workInput.height,
        settings,
        slideInfo: workInput.slideInfo,
      },
      {
        signal: controller.signal,
        transfer: [rgbaCopy.buffer],
        onProgress(fraction, message) {
          if (running === controller) {
            progress.setProgress(fraction, message);
          }
        },
      },
    );

    if (controller.signal.aborted || running !== controller) {
      const err = new Error("Cancelled");
      err.name = "AbortError";
      throw err;
    }

    // Commit resized input (if any) and results atomically together
    if (workInput !== input) {
      input = workInput;
      paintCanvas(layers.original, input.rgba, input.width, input.height);
      $("fileInfo").textContent = formatFileInfo(input.file, input.width, input.height, input.slideInfo);
    }

    run = response.run;
    outputs = buildOutputFiles(run, input.rgba);
    refreshResultLayers();
    renderQcReport($("report"), run);
    populateResults(run, outputs);

    const m = run.metrics;
    const summary = `QC complete · ${m.usable_tissue_percent.toFixed(1)}% usable tissue · pen ${m.pen_percent_of_tissue.toFixed(1)}% · blur ${m.blur_percent_of_tissue.toFixed(1)}%`;
    progress.end(summary);
    log.log(
      `${summary} · folds ${m.fold_percent_of_tissue.toFixed(1)}% · dark ${m.dark_excluded_percent_of_tissue.toFixed(1)}% · Tenengrad ${m.tenenGrad_contrast === -100 ? "NA" : m.tenenGrad_contrast.toExponential(2)} (${run.elapsedMs} ms)`,
      "info",
      "analysis",
    );
    if (run.warnings.length) {
      for (const w of run.warnings) log.log(w, "warn", "analysis");
    }

    setView("overlay");
    return { run, outputs };
  } catch (error) {
    if (running === controller) {
      if (error?.name === "AbortError") {
        progress.reset(input ? "Ready" : "Drag and drop files");
        log.log("HistoQC run cancelled", "info", "technical");
      } else {
        const msg = error?.message || "Quality control failed";
        progress.end(msg, { success: false });
        reportError(error);
      }
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", linkedAbort);
    if (running === controller) {
      running = null;
      updateControls();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// UI event wiring

$("preset").addEventListener("change", () => {
  const preset = PRESETS[$("preset").value];
  if (preset) {
    clearAllFieldErrors();
    applySettingsToForm(document, preset.params);
  }
});

$("cancelButton").onclick = () => {
  exampleSelector.cancel();
  loading?.abort();
  running?.abort();
};

$("runButton").addEventListener("click", () => {
  executeQc().catch(() => {});
});

$("imageInput").addEventListener("change", async (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleSelector.cancel();
  try {
    await loadFile(files[0], { extraCount: Math.max(0, files.length - 1) });
  } catch {
    // Error already surfaced through progress.end(..., { success: false }) and console
  }
});

const exampleSelector = createExampleSelector({
  examples,
  scope: $("controls"),
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { signal, fetchFiles, assertCurrent }) => {
    const fetched = await fetchFiles();
    assertCurrent();
    if (!fetched?.length) throw new Error("Example contains no slide file.");
    if (example.parameters) {
      applySettingsToForm(document, example.parameters);
    }
    await loadFile(fetched[0], { signal, maxDim: example.parameters?.maxDim });
    assertCurrent();
  },
});
$("exampleControl").append(exampleSelector);

// ---------------------------------------------------------------------------------------------
// WebMCP / neurodeskAutomation registration

registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: async ({ inputs, parameters = {}, signal }) => {
      const files = inputs?.image ?? [];
      if (!files.length) throw new Error("Provide a histology slide image file.");
      const merged = validateSettings({ ...readSettings(document), ...parameters });
      applySettingsToForm(document, merged);
      await loadFile(files[0], { signal, maxDim: merged.maxDim });
      const { run: qcRun, outputs: outFiles } = await executeQc(merged, signal);
      return {
        artifacts: Object.entries(outFiles).map(([role, file]) => ({ role, file })),
        provenance: buildReportJson(qcRun),
      };
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleSelector.destroy();
  loading?.abort();
  running?.abort();
});

updateControls();

export default Object.freeze({ workspace, toolbar, log, info, results });
