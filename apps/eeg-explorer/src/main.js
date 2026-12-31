// EEG Explorer browser workspace: EDF/BDF inspection, zero-phase filtering, Welch PSD,
// STFT spectrogram, Perrin spherical spline topomaps, and WebMCP automation.

import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createFileField,
  createInfoDialog,
  createResultList,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { APP } from "./config.js";
import {
  renderMetricsReport,
  renderPsdView,
  renderSpectrogramView,
  renderTopomapView,
  renderTracesView,
} from "./render.js";
import contract from "../automation.json";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PARAM_IDS = Object.keys(contract.operations.analyze.parameters);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// Contextual viewer toolbar controls (traces scrub/scale/page, topomap band selector)
const bandSelect = document.createElement("select");
bandSelect.setAttribute("aria-label", "Topomap band");
for (const [val, label] of [
  ["alpha", "Alpha (8–13 Hz)"],
  ["delta", "Delta (1–4 Hz)"],
  ["theta", "Theta (4–8 Hz)"],
  ["beta", "Beta (13–30 Hz)"],
  ["gamma", "Gamma (30–45 Hz)"],
  ["iaf", "IAF peak (Hz)"],
]) {
  bandSelect.add(new Option(label, val));
}
bandSelect.hidden = true;

const traceScaleSelect = document.createElement("select");
traceScaleSelect.setAttribute("aria-label", "Trace amplitude scale");
for (const uv of [25, 50, 100, 200]) {
  traceScaleSelect.add(new Option(`±${uv} µV`, String(uv)));
}
traceScaleSelect.value = "50";
traceScaleSelect.hidden = true;

const tracePageSelect = document.createElement("select");
tracePageSelect.setAttribute("aria-label", "Channel group");
tracePageSelect.hidden = true;

const traceScrub = document.createElement("input");
Object.assign(traceScrub, { type: "range", min: "0", max: "0", step: "0.25", value: "0" });
traceScrub.setAttribute("aria-label", "Trace time offset");
traceScrub.hidden = true;

const toolbar = createViewerToolbar({
  views: [
    { id: "traces", label: "Traces", active: true },
    { id: "psd", label: "PSD" },
    { id: "spectrogram", label: "Spectrogram" },
    { id: "topomap", label: "Topomap" },
    { id: "metrics", label: "Band power" },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [traceScrub, tracePageSelect, traceScaleSelect, bandSelect],
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));
bindInfoTooltips(document);

const recordingField = createFileField({
  id: "recordingInput",
  label: "EEG recording (EDF / BDF)",
  text: "Drop EDF / BDF file",
  kind: "dataset",
  accept: ".edf,.bdf,.edf.gz,.bdf.gz",
  multiple: false,
});
$("recordingSlot").append(recordingField);

let currentFile = null;
let currentHeader = null;
let currentPreview = null;
let currentRun = null;
let activeController = null;
let activeMode = null; // "inspect" | "analyze" | null
let activeAutomationRun = false;
let loadGeneration = 0;
let beforeExampleParams = null;
let userEditedSinceExample = false;
let autoSwitchedReference = false;

const viewState = {
  activeView: "traces",
  traceWindowSec: 8,
  traceOffsetSec: 0,
  uvPerDiv: 50,
  channelsPerPage: 16,
  channelPage: 0,
  focusChannelIdx: 0,
  topomapBand: "alpha",
};

function callWorker(message, { signal, onProgress } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (e) => {
      cleanup();
      reject(new Error(e.message || "Worker could not start."));
    };
    worker.onmessage = ({ data }) => {
      if (data.progress !== undefined) {
        onProgress?.(data.progress, data.message);
        return;
      }
      cleanup();
      if (data.error) reject(new Error(data.error));
      else resolve(data.result);
    };
    worker.postMessage(message);
  });
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (stage === "psd" || stage === "psd_plot") setView("psd");
    else if (stage === "topomap") setView("topomap");
    else if (stage === "annotations") setView("traces");
    else setView("metrics");
    if (window.matchMedia("(max-width: 760px)").matches) $("viewer").scrollIntoView({ block: "start" });
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

function readFormParameters() {
  return {
    reference: $("reference").value,
    highpassHz: $("highpassHz").valueAsNumber,
    lowpassHz: $("lowpassHz").valueAsNumber,
    notchHz: Number($("notchHz").value),
    spectrogramChannel: $("spectrogramChannel").value,
    filterOrder: $("filterOrder").valueAsNumber,
    welchWindowSec: $("welchWindowSec").valueAsNumber,
    welchOverlapPct: $("welchOverlapPct").valueAsNumber,
    excludeBadFromCar: $("excludeBadFromCar").checked,
    startSec: $("startSec").valueAsNumber,
    durationSec: $("durationSec").valueAsNumber,
  };
}

function writeFormParameters(params = {}) {
  const defaults = contract.operations.analyze.parameters;
  for (const key of PARAM_IDS) {
    const val = params[key] ?? defaults[key].default;
    const el = $(key);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = Boolean(val);
    else el.value = String(val);
  }
}

function syncUi() {
  const busy = Boolean(activeController);
  const analyzing = activeMode === "analyze";
  // Keep the recording input enabled during file inspection so pageDrop Undo can immediately
  // restore the prior recording and cancel an in-flight inspection.
  recordingField.disabled = analyzing;
  recordingField.setHasFiles(Boolean(currentFile));
  exampleControl.setDisabled(analyzing);
  for (const key of PARAM_IDS) {
    const el = $(key);
    if (el) el.disabled = busy;
  }
  $("runButton").disabled = busy || !currentFile;
  $("recordingFiles").hidden = !currentFile;
  $("recordingFiles").textContent = currentFile ? currentFile.name : "";
  if (currentHeader && currentFile) {
    $("fileInfo").hidden = false;
    $("fileInfo").textContent = `${currentHeader.format} · ${currentHeader.eegCount} EEG ch (${currentHeader.mapped1010Count} 10-10) · ${currentHeader.sampleRateHz} Hz · ${currentHeader.durationSec.toFixed(1)} s`;
  } else {
    $("fileInfo").hidden = true;
    $("fileInfo").textContent = "";
  }
}

function syncTraceControls(source) {
  const totalPages = Math.max(1, Math.ceil(source.traces.labels.length / viewState.channelsPerPage));
  tracePageSelect.replaceChildren();
  for (let p = 0; p < totalPages; p++) {
    const a = p * viewState.channelsPerPage + 1;
    const b = Math.min(source.traces.labels.length, (p + 1) * viewState.channelsPerPage);
    tracePageSelect.add(new Option(`Ch ${a}–${b}`, String(p)));
  }
  const maxOffset = Math.max(0, source.recording.windowDurationSec - viewState.traceWindowSec);
  traceScrub.max = String(maxOffset);
  traceScrub.value = "0";
}

function clearResults() {
  currentRun = null;
  results.setActive(null);
  results.render();
  $("outputSection").open = false;
  $("report").hidden = true;
  $("report").replaceChildren();
  if (currentPreview) {
    viewState.activeView = "traces";
    viewState.traceOffsetSec = 0;
    viewState.channelPage = 0;
    syncTraceControls(currentPreview);
    renderActiveView();
    return;
  }
  $("gl1").hidden = true;
  $("emptyState").hidden = false;
  $("emptyState").textContent = currentFile ? "Recording ready · Analyze EEG" : "Choose an EDF or BDF recording or an example.";
  $("location").textContent = "";
  bandSelect.hidden = true;
  traceScaleSelect.hidden = true;
  tracePageSelect.hidden = true;
  traceScrub.hidden = true;
}

function populateChannelSelector(eegChannels) {
  const sel = $("spectrogramChannel");
  const prev = sel.value;
  sel.replaceChildren(new Option("Auto (occipital / peak alpha)", "auto"));
  for (const ch of eegChannels) {
    sel.add(new Option(ch.label, ch.label));
  }
  if (Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
}

function renderActiveView() {
  const source = currentRun || currentPreview;
  if (!source) return;
  const view = currentRun ? viewState.activeView : "traces";
  toolbar.setActive(view);
  const isTable = view === "metrics";
  $("gl1").hidden = isTable;
  $("report").hidden = !isTable;
  $("emptyState").hidden = true;

  bandSelect.hidden = view !== "topomap" || !currentRun?.topomaps;
  traceScaleSelect.hidden = view !== "traces";
  tracePageSelect.hidden = view !== "traces" || source.traces.labels.length <= viewState.channelsPerPage;
  const maxOffset = Math.max(0, source.recording.windowDurationSec - viewState.traceWindowSec);
  traceScrub.hidden = view !== "traces" || maxOffset <= 0;

  if (view === "traces") renderTracesView($("gl1"), $("location"), source, viewState);
  else if (view === "psd") renderPsdView($("gl1"), $("location"), currentRun, viewState);
  else if (view === "spectrogram") renderSpectrogramView($("gl1"), $("location"), currentRun);
  else if (view === "topomap") renderTopomapView($("gl1"), $("location"), currentRun, viewState);
  else if (view === "metrics") {
    renderMetricsReport($("report"), currentRun);
    $("location").textContent = `Band power · ${currentRun.recording.eegChannelCount} EEG channels`;
  }
}

function setView(view) {
  viewState.activeView = view;
  renderActiveView();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (!currentRun) {
    toolbar.setActive(viewState.activeView);
    return;
  }
  setView(detail.value);
});

bandSelect.addEventListener("change", () => {
  viewState.topomapBand = bandSelect.value;
  renderActiveView();
});
traceScaleSelect.addEventListener("change", () => {
  viewState.uvPerDiv = Number(traceScaleSelect.value);
  renderActiveView();
});
tracePageSelect.addEventListener("change", () => {
  viewState.channelPage = Number(tracePageSelect.value);
  renderActiveView();
});
traceScrub.addEventListener("input", () => {
  viewState.traceOffsetSec = traceScrub.valueAsNumber;
  renderActiveView();
});

new ResizeObserver(() => {
  if ((currentRun || currentPreview) && viewState.activeView !== "metrics") renderActiveView();
}).observe($("viewer"));

// Re-render canvas when theme toggles between dark and light
new MutationObserver(() => {
  if ((currentRun || currentPreview) && viewState.activeView !== "metrics") renderActiveView();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-neurodesk-theme"] });

async function loadRecording(file, { signal, fromExample = false } = {}) {
  const gen = ++loadGeneration;
  if (activeController) {
    activeController.abort();
    activeController = null;
  }
  const ctrl = new AbortController();
  const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
  activeController = ctrl;
  activeMode = "inspect";
  syncUi();
  progress.begin(`Reading ${file.name}…`);
  progress.setCancellable(true);

  try {
    const header = await callWorker({ type: "inspect", file }, { signal: combined });
    combined.throwIfAborted();
    if (gen !== loadGeneration) return;

    if (!fromExample && beforeExampleParams) {
      if (!userEditedSinceExample) writeFormParameters(beforeExampleParams);
      beforeExampleParams = null;
      userEditedSinceExample = false;
    }

    currentFile = file;
    currentHeader = header;
    currentPreview = header.preview ?? null;
    populateChannelSelector(header.eegChannels);
    const monopolarCount = header.eegChannels.filter((c) => !c.isBipolar).length;
    let refNote = null;
    if (!fromExample) {
      if ($("reference").value === "car" && monopolarCount < 2) {
        $("reference").value = "none";
        autoSwitchedReference = true;
        refNote = `Switched spatial reference to "As recorded" (${monopolarCount} monopolar EEG channel(s); CAR requires at least 2).`;
      } else if (autoSwitchedReference && monopolarCount >= 2 && $("reference").value === "none") {
        $("reference").value = "car";
        autoSwitchedReference = false;
        refNote = `Restored spatial reference to Common average (CAR) (${monopolarCount} monopolar EEG channels).`;
      }
    } else {
      autoSwitchedReference = false;
    }
    clearResults();
    // Always report the committed recording to pageDrop so replacing either a user file or a
    // loaded example offers Undo back to this recording.
    $("recordingInput").dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files: [file] } }));
    progress.reset(`Loaded ${file.name}`);
    log.log(`Loaded ${header.format}: ${header.eegCount} EEG ch (${header.mapped1010Count} 10-10), ${header.sampleRateHz} Hz, ${header.durationSec.toFixed(1)} s`);
    if (refNote) log.log(refNote, "warn");
    for (const w of header.warnings) log.log(w, "warn");
  } catch (error) {
    if (gen === loadGeneration) {
      const msg = error.name === "AbortError" ? "Cancelled" : error.message;
      // Roll back pageDrop's tracked file list to the last valid recording so a rejected file
      // never enters the Undo history.
      if (error.name !== "AbortError") {
        $("recordingInput").dispatchEvent(
          new CustomEvent("nd-files", { bubbles: true, detail: { files: currentFile ? [currentFile] : [] } })
        );
      }
      progress.end(msg, { success: false });
      if (error.name !== "AbortError") progress.setError(msg);
      log.log(msg, "error");
    }
    throw error;
  } finally {
    if (activeController === ctrl) {
      activeController = null;
      activeMode = null;
    }
    progress.setCancellable(false);
    syncUi();
  }
}

function buildResultFiles(result) {
  const exp = result.exports;
  const map = {
    metrics: {
      file: new File([exp.metricsCsv], `${APP.id}_metrics.csv`, { type: "text/csv" }),
      description: "Band power & QC (CSV)",
      viewable: true,
    },
    psd: {
      file: new File([exp.psdCsv], `${APP.id}_psd.csv`, { type: "text/csv" }),
      description: "Welch PSD spectrum (CSV)",
      viewable: true,
    },
    psd_plot: {
      file: new File([exp.psdSvg], `${APP.id}_psd_plot.svg`, { type: "image/svg+xml" }),
      description: "Welch PSD figure (SVG)",
      viewable: true,
    },
  };
  if (exp.topomapSvg) {
    map.topomap = {
      file: new File([exp.topomapSvg], `${APP.id}_topomap.svg`, { type: "image/svg+xml" }),
      description: "Scalp topomaps (SVG)",
      viewable: true,
    };
  }
  if (exp.annotationsCsv) {
    map.annotations = {
      file: new File([exp.annotationsCsv], `${APP.id}_annotations.csv`, { type: "text/csv" }),
      description: `Events & triggers (${result.annotations.length})`,
      viewable: true,
    };
  }
  map.provenance = {
    file: new File([exp.provenanceJson], `${APP.id}_provenance.json`, { type: "application/json" }),
    description: "Run settings (JSON)",
    viewable: false,
  };
  return map;
}

async function runAnalysis(request = {}) {
  const isAutomation = Boolean(request.signal);
  if (activeController) {
    const err = new Error("An operation is already in progress.");
    if (!isAutomation) {
      progress.setError(err.message);
      log.log(err.message, "error");
    }
    throw err;
  }
  request.signal?.throwIfAborted();

  if (request.inputs?.recording?.length) {
    await loadRecording(request.inputs.recording[0], { signal: request.signal, fromExample: false });
    if (request.parameters) writeFormParameters(request.parameters);
  }

  let params;
  try {
    if (!currentFile) throw new Error("Choose an EDF or BDF recording before analyzing.");
    params = request.parameters ? { ...readFormParameters(), ...request.parameters } : readFormParameters();
    if (!Number.isFinite(params.highpassHz) || params.highpassHz < 0 || params.highpassHz > 40) {
      throw new Error("High-pass cutoff must be between 0 and 40 Hz.");
    }
    if (!Number.isFinite(params.lowpassHz) || params.lowpassHz < 0 || params.lowpassHz > 500) {
      throw new Error("Low-pass cutoff must be between 0 and 500 Hz.");
    }
    if (!Number.isInteger(params.filterOrder) || params.filterOrder < 1 || params.filterOrder > 6) {
      throw new Error("Butterworth order must be an integer between 1 and 6.");
    }
    if (!Number.isFinite(params.welchWindowSec) || params.welchWindowSec < 0.5 || params.welchWindowSec > 30) {
      throw new Error("Welch window must be between 0.5 and 30 s.");
    }
    if (!Number.isFinite(params.welchOverlapPct) || params.welchOverlapPct < 0 || params.welchOverlapPct > 90) {
      throw new Error("Welch overlap must be between 0 and 90%.");
    }
  } catch (error) {
    progress.setError(error.message);
    log.log(error.message, "error");
    throw error;
  }

  const gen = ++loadGeneration;
  const ctrl = new AbortController();
  const signal = request.signal ? AbortSignal.any([ctrl.signal, request.signal]) : ctrl.signal;
  activeController = ctrl;
  activeMode = "analyze";
  activeAutomationRun = isAutomation;
  clearResults();
  syncUi();
  progress.begin("Analyzing EEG…");
  progress.setCancellable(true);

  try {
    const result = await callWorker(
      { type: "analyze", file: currentFile, parameters: params },
      { signal, onProgress: (frac, msg) => progress.setProgress(frac, msg) }
    );
    signal.throwIfAborted();
    if (gen !== loadGeneration) return null;

    currentRun = result;
    viewState.focusChannelIdx = result.spectrogram.channelIndex;
    viewState.traceOffsetSec = 0;
    viewState.channelPage = 0;

    syncTraceControls(result);

    const filesMap = buildResultFiles(result);
    results.render(filesMap);
    $("outputSection").open = true;
    setView("traces");

    progress.end("Analysis complete");
    const alphaMed = result.summary.bands.alpha.relMedianPct;
    const iaf = result.summary.iafPeakMedianHz;
    log.log(
      `Analysis complete · ${result.recording.goodChannelCount}/${result.recording.eegChannelCount} good ch · α median ${
        alphaMed !== null ? alphaMed.toFixed(1) + "%" : "n/a"
      }${iaf !== null ? ` · IAF ${iaf.toFixed(2)} Hz` : ""}`
    );
    for (const w of result.warnings) log.log(w, "warn");

    return {
      artifacts: Object.entries(filesMap).map(([role, item]) => ({ role, file: item.file })),
      provenance: result.provenance,
    };
  } catch (error) {
    if (gen === loadGeneration) {
      const msg = error.name === "AbortError" ? "Cancelled" : error.message;
      progress.end(msg, { success: false });
      if (error.name !== "AbortError") progress.setError(msg);
      log.log(msg, "error");
    }
    throw error;
  } finally {
    if (activeController === ctrl) {
      activeController = null;
      activeMode = null;
      activeAutomationRun = false;
    }
    progress.setCancellable(false);
    syncUi();
  }
}

const exampleControl = createExampleSelector({
  examples,
  scope: $("controls"),
  fileActions: false,
  footerStatus: true,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    if (!files.length) throw new Error("Example bundle contained no EEG recording.");
    if (!beforeExampleParams) beforeExampleParams = readFormParameters();
    await loadRecording(files[0], { signal, fromExample: true });
    assertCurrent();
    writeFormParameters(example.automation?.parameters);
    userEditedSinceExample = false;
    syncUi();
  },
});
exampleControl.addEventListener("nd-example-status", ({ detail }) => {
  if (detail.state === "loading") {
    if (progress.isRunActive?.()) progress.setProgress(0, detail.message || "Loading example…");
    else progress.begin(detail.message || "Loading example…");
    progress.setCancellable(true);
  } else if (detail.state === "cancelled") {
    progress.end(detail.message || "Cancelled", { success: false });
    progress.setCancellable(false);
  } else if (detail.state === "error") {
    progress.end(detail.message || "Example failed to load.", { success: false });
    progress.setError(detail.message || "Example failed to load.");
    progress.setCancellable(false);
  } else if (detail.state === "ready") {
    progress.reset(detail.message || "Example loaded.");
    progress.setCancellable(false);
  }
});
$("exampleControl").append(exampleControl);

recordingField.onFiles(async (pending) => {
  exampleControl.cancel();
  try {
    const files = await pending;
    if (!files?.length) return;
    await loadRecording(files[0], { fromExample: false });
  } catch {
    // Error already reported to status bar and console by loadRecording
  }
});

$("taskSection").addEventListener("input", (event) => {
  userEditedSinceExample = true;
  if (event.target?.id === "reference") autoSwitchedReference = false;
  if (currentRun) {
    clearResults();
    progress.reset("Settings changed");
  }
});

const automation = registerAppAutomation({
  app: APP.id,
  operations: { analyze: runAnalysis },
});

$("runButton").onclick = () => runAnalysis().catch(() => {});
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  if (activeAutomationRun) {
    automation.dispatch("cancel").catch(() => {});
  }
  activeController?.abort(new DOMException("Cancelled", "AbortError"));
};
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  if (activeAutomationRun) {
    automation.dispatch("cancel").catch(() => {});
  }
  activeController?.abort(new DOMException("Cancelled", "AbortError"));
});

clearResults();
syncUi();
