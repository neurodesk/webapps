// EMG Explorer browser workspace: SENIAM zero-phase conditioning, RMS/rectified-LP/Hilbert
// envelopes, TKEO burst onset/offset detection, Welch PSD fatigue tracking, atomic Undo,
// and WebMCP schemaVersion 2 automation.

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
  renderAllChannelsOverview,
  renderMetricsReport,
  renderPreviewPlot,
  renderSignalAndBursts,
  renderSpectrumAndFatigue,
} from "./render.js";
import contract from "../automation.json";
import examples from "../examples.json";

const $ = (id) => document.getElementById(id);
const PARAM_IDS = Object.keys(contract.operations.analyze.parameters);
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

const EXAMPLE_UNIT_PROVENANCE = {
  "hipbridge-prone-hip-extension":
    "Input unit mV is inferred from BTS FREEEMG hardware amplitude range (~0.002 mV rest, ~0.5–1.0 mV peak); Zenodo 17465228 metadata does not state voltage units explicitly.",
  "biceps-pushups-fatigue":
    "Source Zenodo 18023374 values were scaled from inferred Volts to microvolts (×1e6) during deterministic Set 4 extraction; Zenodo metadata does not state voltage units explicitly.",
};

const EXAMPLE_FOCUS_CHANNEL = {
  "hipbridge-prone-hip-extension": 7, // Right Biceps femoris caput longus
  "biceps-pushups-fatigue": 0, // biceps_ch4_uV
};

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP.title,
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

// Contextual viewer toolbar: channel selector
const channelSelect = document.createElement("select");
channelSelect.id = "channelSelect";
channelSelect.setAttribute("aria-label", "Focused EMG channel");
const channelControl = document.createElement("label");
channelControl.className = "nd-opacity-control";
channelControl.hidden = true;
channelControl.append("Channel", channelSelect);

const toolbar = createViewerToolbar({
  views: [
    { id: "signal", label: "Signal & Bursts", active: true },
    { id: "spectrum", label: "Spectrum & Fatigue" },
    { id: "channels", label: "All Channels" },
    { id: "metrics", label: "Metrics" },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [channelControl],
});
$("viewer").prepend(toolbar);

const log = createConsole({ id: "technicalLog", resizable: true });
$("viewer").append(log);
const progress = new ProgressManager();
const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP.title}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyTemplate"));
bindInfoTooltips(document);

const primaryField = createFileField({
  id: "primaryInput",
  label: "Surface EMG table",
  text: "Drop CSV, TSV, TXT, or .csv.gz",
  kind: "dataset",
  accept: ".csv,.tsv,.txt,.csv.gz,.tsv.gz,.gz",
  multiple: false,
});
$("primarySlot").append(primaryField);

// State
let currentPrimaryFile = null;
let currentExampleId = null;
let currentPreview = null;
let currentAnalysis = null;
let currentResultFiles = {};
let activeView = "signal";
let focusedChannelIndex = 0;
let activeController = null;
let activeMode = null; // 'inspect' | 'analyze' | null
let activeAutomationRun = false;
let loadGeneration = 0;
let undoSnapshot = null;
let restoringUndo = false;
let unitAutoDetected = false;
let workerInstance = null;
let workerJobId = 0;

function reportFieldFiles(inputId, files) {
  const input = $(inputId);
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files } }));
}

function defaultParams() {
  const out = {};
  for (const [k, spec] of Object.entries(contract.operations.analyze.parameters)) {
    out[k] = spec.default;
  }
  return out;
}

function applyParamsToUi(params) {
  for (const id of PARAM_IDS) {
    const el = $(id);
    if (!el || !(id in params)) continue;
    el.value = params[id] === null || params[id] === undefined ? "" : String(params[id]);
  }
  syncConditionalControls();
}

function readRawUiParams() {
  const out = {};
  for (const id of PARAM_IDS) {
    const el = $(id);
    if (el) out[id] = el.value;
  }
  return out;
}

function parseRequiredNumber(id, label) {
  const el = $(id);
  if (el?.validity?.badInput) {
    throw new Error(`${label} is not a valid number`);
  }
  const raw = (el?.value ?? "").trim();
  if (raw === "" || !STRICT_NUMBER_RE.test(raw)) {
    throw new Error(`${label} must be a finite number (got "${raw}")`);
  }
  const v = Number(raw);
  if (!Number.isFinite(v)) {
    throw new Error(`${label} must be finite`);
  }
  const spec = contract.operations.analyze.parameters[id];
  if (spec?.minimum !== undefined && v < spec.minimum) {
    throw new Error(`${label} must be >= ${spec.minimum} (got ${v})`);
  }
  if (spec?.maximum !== undefined && v > spec.maximum) {
    throw new Error(`${label} must be <= ${spec.maximum} (got ${v})`);
  }
  return v;
}

function parseOptionalNumber(id, label) {
  const el = $(id);
  if (el?.validity?.badInput) {
    throw new Error(`${label} is not a valid number`);
  }
  const raw = (el?.value ?? "").trim();
  if (raw === "") return null;
  if (!STRICT_NUMBER_RE.test(raw)) {
    throw new Error(`${label} must be a valid number or left blank (got "${raw}")`);
  }
  const v = Number(raw);
  if (!Number.isFinite(v)) {
    throw new Error(`${label} must be finite`);
  }
  return v;
}

function readValidatedParams() {
  const inputUnit = $("inputUnit").value;
  const sampleRateNum = parseOptionalNumber("sampleRateHz", "Sample rate (Hz)");
  const lowCutHz = parseRequiredNumber("lowCutHz", "High-pass cutoff (Hz)");
  const highCutHz = parseRequiredNumber("highCutHz", "Low-pass cutoff (Hz)");
  const notchHz = parseRequiredNumber("notchHz", "Mains notch (Hz)");
  const envelopeMode = $("envelopeMode").value;
  const filterOrder = parseRequiredNumber("filterOrder", "Bandpass order");
  const notchQ = parseRequiredNumber("notchQ", "Notch Q");
  const rmsWindowMs = parseRequiredNumber("rmsWindowMs", "RMS window (ms)");
  const envelopeCutoffHz = parseRequiredNumber("envelopeCutoffHz", "Rectified LP cutoff (Hz)");
  const normalizationMode = $("normalizationMode").value;
  const mvcAmplitude = parseOptionalNumber("mvcAmplitude", "MVC reference amplitude");
  const tkeoSmoothHz = parseRequiredNumber("tkeoSmoothHz", "TKEO smoothing (Hz)");
  const tkeoK = parseRequiredNumber("tkeoK", "TKEO threshold k");
  const mergeGapMs = parseRequiredNumber("mergeGapMs", "Merge gap (ms)");
  const minBurstMs = parseRequiredNumber("minBurstMs", "Minimum burst duration (ms)");
  const baselineMode = $("baselineMode").value;
  const baselineStartSec = parseOptionalNumber("baselineStartSec", "Baseline start (s)");
  const baselineEndSec = parseOptionalNumber("baselineEndSec", "Baseline end (s)");
  const fatigueWindowSec = parseRequiredNumber("fatigueWindowSec", "Fatigue window (s)");
  const fatigueStepSec = parseRequiredNumber("fatigueStepSec", "Fatigue step (s)");

  if (normalizationMode === "mvc" && !(mvcAmplitude > 0)) {
    throw new Error("MVC normalization requires a positive MVC reference amplitude.");
  }
  if (baselineMode === "window" && (baselineStartSec === null || baselineEndSec === null)) {
    throw new Error("Explicit baseline window requires both Start (s) and End (s).");
  }

  return {
    inputUnit,
    sampleRateHz: sampleRateNum === null ? "auto" : sampleRateNum,
    lowCutHz,
    highCutHz,
    notchHz,
    envelopeMode,
    filterOrder,
    notchQ,
    rmsWindowMs,
    envelopeCutoffHz,
    normalizationMode,
    mvcAmplitude,
    tkeoSmoothHz,
    tkeoK,
    mergeGapMs,
    minBurstMs,
    baselineMode,
    baselineStartSec,
    baselineEndSec,
    fatigueWindowSec,
    fatigueStepSec,
  };
}

function syncConditionalControls() {
  $("baselineWindowRow").hidden = $("baselineMode").value !== "window";
}

function syncChannelSelect(names) {
  channelSelect.replaceChildren();
  names.forEach((name, idx) => {
    const opt = document.createElement("option");
    opt.value = String(idx);
    opt.textContent = name;
    channelSelect.append(opt);
  });
  if (focusedChannelIndex >= names.length) focusedChannelIndex = 0;
  channelSelect.value = String(focusedChannelIndex);
  channelControl.hidden = names.length <= 1;
}

function syncUi() {
  const busy = activeMode === "analyze" || activeMode === "inspect" || restoringUndo;
  $("runButton").disabled = busy || !currentPrimaryFile;
  $("primaryClear").hidden = !currentPrimaryFile || busy;
  if (currentPrimaryFile) {
    $("primaryFiles").textContent = `${currentPrimaryFile.name} (${(currentPrimaryFile.size / 1024).toFixed(1)} KB)`;
    $("primaryFiles").hidden = false;
  } else {
    $("primaryFiles").hidden = true;
    $("fileInfo").hidden = true;
  }
  syncConditionalControls();
}

function updateLocationSummary() {
  const loc = $("location");
  if (currentAnalysis) {
    const ch = currentAnalysis.summary.channels[focusedChannelIndex];
    const unit = currentAnalysis.summary.metadata.outputUnit;
    if (ch) {
      const fatStr = ch.fatigue.mdf
        ? ` · MDF slope ${ch.fatigue.mdf.slopePerSec.toFixed(3)} Hz/s`
        : "";
      loc.textContent =
        `${ch.name}: SNR ${ch.qc.snrDb?.toFixed(1) ?? "—"} dB · ` +
        `Peak RMS ${ch.summary.peakRms.toFixed(1)} ${unit} · ` +
        `${ch.bursts.length} bursts · MDF ${ch.summary.wholeMdfHz?.toFixed(1) ?? "—"} Hz${fatStr}`;
      return;
    }
  }
  if (currentPreview) {
    loc.textContent =
      `${currentPreview.nChannels} ch · ${currentPreview.sampleRateHz} Hz · ` +
      `${currentPreview.durationSec.toFixed(2)} s (${currentPreview.nSamples.toLocaleString()} samples)`;
    return;
  }
  loc.textContent = "";
}

function setView(viewId) {
  activeView = viewId;
  toolbar.setActive?.(viewId);
  renderActiveView();
}

toolbar.addEventListener("nd-view", (event) => {
  if (event.detail?.view) setView(event.detail.view);
});
toolbar.addEventListener("click", (event) => {
  const btn = event.target?.closest?.("[data-view]");
  if (btn?.dataset?.view) setView(btn.dataset.view);
});

channelSelect.addEventListener("change", () => {
  focusedChannelIndex = Number(channelSelect.value) || 0;
  renderActiveView();
});

function renderActiveView() {
  const canvas = $("gl1");
  const report = $("report");
  const empty = $("emptyState");

  if (!currentAnalysis && !currentPreview) {
    empty.hidden = false;
    report.hidden = true;
    canvas.hidden = false;
    const ctx = canvas.getContext("2d");
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    updateLocationSummary();
    return;
  }

  empty.hidden = true;
  if (activeView === "metrics" && currentAnalysis) {
    canvas.hidden = true;
    report.hidden = false;
    renderMetricsReport(report, currentAnalysis, focusedChannelIndex);
  } else {
    report.hidden = true;
    canvas.hidden = false;
    if (currentAnalysis) {
      if (activeView === "spectrum") {
        renderSpectrumAndFatigue(canvas, currentAnalysis, focusedChannelIndex);
      } else if (activeView === "channels") {
        renderAllChannelsOverview(canvas, currentAnalysis, focusedChannelIndex);
      } else {
        renderSignalAndBursts(canvas, currentAnalysis, focusedChannelIndex);
      }
    } else if (currentPreview) {
      renderPreviewPlot(canvas, currentPreview, focusedChannelIndex);
    }
  }
  updateLocationSummary();
}

// Worker RPC with clean AbortSignal cancellation (terminates worker immediately on abort)
function ensureWorker() {
  if (!workerInstance) {
    workerInstance = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  }
  return workerInstance;
}

function resetWorker() {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
}

function callWorker(type, payload, { signal, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const worker = ensureWorker();
    const id = ++workerJobId;

    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      resetWorker();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const onError = (err) => {
      cleanup();
      resetWorker();
      reject(new Error(err?.message || "Worker execution error"));
    };
    const onMessage = (event) => {
      const msg = event.data;
      if (msg.id !== id) return;
      if (typeof msg.progress === "number") {
        onProgress?.(msg.progress, msg.message);
        return;
      }
      cleanup();
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error || "Worker error"));
    };

    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.postMessage({ id, type, payload });
  });
}

async function sha256Hex(buffer) {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Result list
const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    if (stage === "envelopes" || stage === "bursts") setView("signal");
    else if (stage === "fatigue") setView("spectrum");
    else setView("metrics");
    if (window.matchMedia("(max-width: 760px)").matches) {
      $("viewer").scrollIntoView({ block: "start" });
    }
  },
  onDownload: (_stage, item) => {
    if (item?.file) downloadFile(item.file, item.file.name);
  },
});

function clearResults() {
  currentAnalysis = null;
  currentResultFiles = {};
  results.render({});
  $("outputSection").open = false;
  if (activeView === "metrics") setView("signal");
}

function buildResultFiles(out, provenanceObj) {
  const stem = "emg-explorer";
  const makeTextFile = (name, text, type) => new File([text], name, { type });
  return {
    channels: {
      description: "Channel summary (CSV)",
      file: makeTextFile(`${stem}_channels.csv`, out.exports.channelsCsv, "text/csv"),
      viewable: true,
    },
    bursts: {
      description: "TKEO bursts (CSV)",
      file: makeTextFile(`${stem}_bursts.csv`, out.exports.burstsCsv, "text/csv"),
      viewable: true,
    },
    fatigue: {
      description: "Fatigue trajectory (CSV)",
      file: makeTextFile(`${stem}_fatigue.csv`, out.exports.fatigueCsv, "text/csv"),
      viewable: true,
    },
    envelopes: {
      description: "Envelopes (CSV)",
      file: makeTextFile(`${stem}_envelopes.csv`, out.exports.envelopesCsv, "text/csv"),
      viewable: true,
    },
    summary: {
      description: "Summary (JSON)",
      file: makeTextFile(
        `${stem}_summary.json`,
        `${JSON.stringify(out.summary, null, 2)}\n`,
        "application/json",
      ),
      viewable: false,
    },
    provenance: {
      description: "Provenance (JSON)",
      file: makeTextFile(
        `${stem}_provenance.json`,
        `${JSON.stringify(provenanceObj, null, 2)}\n`,
        "application/json",
      ),
      viewable: false,
    },
  };
}

function getExampleSelect() {
  return document.querySelector("select[data-neurodesk-example]");
}

function findExampleIdBySha256(sha256) {
  for (const ex of examples) {
    for (const f of ex.files || []) {
      if (f.sha256 && f.sha256.toLowerCase() === sha256.toLowerCase()) {
        return ex.id;
      }
    }
  }
  return null;
}

// Undo support (atomic snapshot of file + raw UI params + example identity + select value + channel)
function captureUndoSnapshot() {
  if (!currentPrimaryFile) return null;
  return {
    primaryFile: currentPrimaryFile,
    exampleId: currentExampleId,
    exampleSelectValue: getExampleSelect()?.value ?? "",
    params: readRawUiParams(),
    focusedChannelIndex,
  };
}

function showUndoAction(message) {
  const statusEl = $("statusText");
  statusEl.textContent = `${message} `;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "nd-btn nd-btn-secondary nd-btn-sm";
  btn.textContent = "Undo";
  statusEl.append(btn);
}

function hideUndoBanner() {
  const btn = $("statusText").querySelector("button");
  if (btn) btn.remove();
}

async function restoreUndoSnapshot() {
  if (!undoSnapshot || activeMode === "analyze") return;
  const snap = undoSnapshot;
  undoSnapshot = null;
  restoringUndo = true;
  hideUndoBanner();
  syncUi();
  try {
    loadGeneration += 1;
    exampleControl.cancel();
    await loadPrimaryFile(snap.primaryFile, {
      fromExample: Boolean(snap.exampleId),
      exampleId: snap.exampleId,
      exampleSelectValue: snap.exampleSelectValue,
      exactParams: snap.params,
      preserveFocusIndex: snap.focusedChannelIndex ?? 0,
      skipUndoCapture: true,
    });
    if (restoringUndo) {
      progress.reset("Restored previous sEMG input");
    }
  } catch (err) {
    if (err?.name !== "AbortError") {
      progress.setError(err?.message || String(err));
    }
  } finally {
    restoringUndo = false;
    syncUi();
  }
}

function clearWorkspace() {
  if (activeMode === "analyze") return;
  undoSnapshot = captureUndoSnapshot();
  loadGeneration += 1;
  activeController?.abort(new DOMException("Cleared", "AbortError"));
  activeController = null;
  activeMode = null;
  exampleControl.cancel();
  currentPrimaryFile = null;
  currentExampleId = null;
  currentPreview = null;
  focusedChannelIndex = 0;
  clearResults();
  syncChannelSelect([]);
  reportFieldFiles("primaryInput", []);
  syncUi();
  renderActiveView();
  if (undoSnapshot) showUndoAction("Cleared input.");
  else progress.reset("Drag and drop files");
}

async function loadPrimaryFile(file, opts = {}) {
  const myGen = ++loadGeneration;
  const hadPrevious = Boolean(currentPrimaryFile);
  const prevSnap = !opts.skipUndoCapture && hadPrevious ? captureUndoSnapshot() : null;

  // Stage candidate parameters without mutating DOM until inspection succeeds (atomic commit)
  let nextParams;
  if (opts.exactParams) {
    nextParams = { ...defaultParams(), ...opts.exactParams };
  } else if (opts.presetParams) {
    nextParams = { ...defaultParams(), ...opts.presetParams };
  } else if (!opts.fromExample && !opts.skipUndoCapture && currentExampleId) {
    nextParams = defaultParams();
  } else {
    nextParams = readRawUiParams();
  }

  const ctrl = new AbortController();
  const signal = opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal;
  activeController?.abort(new DOMException("Superseded", "AbortError"));
  activeController = ctrl;
  activeMode = "inspect";
  syncUi();

  try {
    signal.throwIfAborted();
    const buffer = await file.arrayBuffer();
    signal.throwIfAborted();

    const rawFs = String(nextParams.sampleRateHz ?? "").trim();
    const inspectFs = rawFs === "" ? "auto" : Number(rawFs);
    const shouldDetectUnit = !opts.presetParams && !opts.exactParams;
    const preview = await callWorker(
      "inspect",
      {
        filename: file.name,
        buffer,
        inputUnit: shouldDetectUnit ? "auto" : nextParams.inputUnit ?? "uV",
        fallbackInputUnit: unitAutoDetected ? defaultParams().inputUnit : nextParams.inputUnit ?? "uV",
        sampleRateHz: Number.isFinite(inspectFs) && inspectFs > 0 ? inspectFs : "auto",
      },
      { signal },
    );

    if (myGen !== loadGeneration || activeController !== ctrl) return;

    let detectedUnitLog = null;
    if (shouldDetectUnit) {
      if (preview.detectedInputUnit) {
        nextParams = { ...nextParams, inputUnit: preview.detectedInputUnit };
        unitAutoDetected = true;
        detectedUnitLog = `Detected input unit "${preview.detectedInputUnit}" from column headers.`;
      } else if (unitAutoDetected) {
        nextParams = { ...nextParams, inputUnit: defaultParams().inputUnit };
        unitAutoDetected = false;
      }
    } else {
      unitAutoDetected = false;
    }

    // Auto-adapt default low-pass cutoff for personal files whose sampling rate puts highCutHz above 0.49*fs
    const candidateHigh = Number(nextParams.highCutHz);
    if (
      !opts.presetParams &&
      !opts.exactParams &&
      Number.isFinite(candidateHigh) &&
      candidateHigh > 0.49 * preview.sampleRateHz
    ) {
      const clampedHigh = Math.max(
        Number(nextParams.lowCutHz) + 5,
        Math.floor(0.45 * preview.sampleRateHz),
      );
      if (clampedHigh < 0.49 * preview.sampleRateHz) {
        nextParams = { ...nextParams, highCutHz: clampedHigh };
        log.log(
          `Adjusted low-pass cutoff to ${clampedHigh} Hz to stay below Nyquist (${(preview.sampleRateHz / 2).toFixed(1)} Hz) for ${file.name}.`,
          "warn",
        );
      }
    }

    // Atomic commit of file, settings, example identity, focus channel, and Undo snapshot
    clearResults();
    applyParamsToUi(nextParams);
    currentPrimaryFile = file;
    currentExampleId = opts.fromExample ? opts.exampleId ?? null : null;
    currentPreview = preview;
    const exSel = getExampleSelect();
    if (exSel) {
      if (opts.exampleSelectValue !== undefined) {
        exSel.value = opts.exampleSelectValue;
      } else if (!opts.fromExample) {
        exSel.value = "";
      }
    }
    if (typeof opts.preserveFocusIndex === "number") {
      focusedChannelIndex = Math.min(Math.max(0, opts.preserveFocusIndex), Math.max(0, preview.nChannels - 1));
    } else if (opts.fromExample && opts.exampleId in EXAMPLE_FOCUS_CHANNEL) {
      focusedChannelIndex = EXAMPLE_FOCUS_CHANNEL[opts.exampleId];
    } else {
      focusedChannelIndex = Math.min(focusedChannelIndex, Math.max(0, preview.nChannels - 1));
    }
    if (prevSnap) undoSnapshot = prevSnap;

    syncChannelSelect(preview.channelNames);
    $("fileInfo").textContent =
      `${preview.nChannels} ch · ${preview.sampleRateHz} Hz · ` +
      `${preview.durationSec.toFixed(2)} s (${preview.nSamples.toLocaleString()} samples)`;
    $("fileInfo").hidden = false;

    reportFieldFiles("primaryInput", [file]);
    log.log(
      `Loaded ${file.name}: ${preview.nChannels} ch, ${preview.sampleRateHz} Hz (${preview.sampleRateSource}), ${preview.durationSec.toFixed(2)} s.`,
    );
    if (detectedUnitLog) log.log(detectedUnitLog);
    for (const w of preview.warnings) log.log(w, "warn");

    renderActiveView();
    if (prevSnap && !opts.fromExample) {
      showUndoAction(`Loaded ${file.name}.`);
    } else if (!opts.fromExample && !opts.skipUndoCapture) {
      progress.reset(`Loaded ${file.name}`);
    }
  } catch (err) {
    if (err.name === "AbortError") return;
    const msg = err?.message || String(err);
    // Allow loading headerless/timeless or irregular-time files where user still needs to type sampleRateHz
    if (
      /(?:explicit positive sampling rate|Irregular sampling interval|Time column must be)/i.test(msg) &&
      myGen === loadGeneration &&
      activeController === ctrl
    ) {
      clearResults();
      applyParamsToUi(nextParams);
      currentPrimaryFile = file;
      currentExampleId = null;
      currentPreview = null;
      const exSel = getExampleSelect();
      if (exSel) exSel.value = "";
      if (prevSnap) undoSnapshot = prevSnap;
      syncChannelSelect([]);
      $("fileInfo").textContent = `${file.name} — enter Sample rate (Hz) before analyzing.`;
      $("fileInfo").hidden = false;
      reportFieldFiles("primaryInput", [file]);
      log.log(msg, "warn");
      if (prevSnap && !opts.skipUndoCapture) {
        showUndoAction(`Loaded ${file.name} (enter Sample rate Hz).`);
      } else {
        progress.reset("Enter Sample rate (Hz) to analyze");
      }
      renderActiveView();
      return;
    }
    if (myGen === loadGeneration && activeController === ctrl) {
      log.log(msg, "error");
      progress.setError(msg);
    }
    throw err;
  } finally {
    if (activeController === ctrl) {
      activeController = null;
      activeMode = null;
    }
    syncUi();
  }
}

async function runAnalysis(request = {}) {
  const isAutomation = Boolean(request && (request.inputs || request.parameters || request.signal));
  if (isAutomation) activeAutomationRun = true;

  let runFile = currentPrimaryFile;
  if (isAutomation && request.inputs?.signal?.length) {
    runFile = request.inputs.signal[0];
    currentPrimaryFile = runFile;
    currentExampleId = null;
    currentPreview = null;
    reportFieldFiles("primaryInput", [runFile]);
  }
  if (!runFile) {
    const err = new Error("Load a surface EMG CSV/TSV file or example before analyzing.");
    progress.setError(err.message);
    activeAutomationRun = false;
    throw err;
  }

  if (isAutomation && request.parameters) {
    applyParamsToUi({ ...defaultParams(), ...request.parameters });
  }

  // Withdraw Undo once analysis starts so rollback can never split files & settings
  undoSnapshot = null;
  hideUndoBanner();

  let params;
  try {
    params = readValidatedParams();
  } catch (err) {
    progress.setError(err.message);
    log.log(err.message, "error");
    activeAutomationRun = false;
    throw err;
  }

  const ctrl = new AbortController();
  const signal = request.signal ? AbortSignal.any([ctrl.signal, request.signal]) : ctrl.signal;
  activeController?.abort(new DOMException("Superseded", "AbortError"));
  activeController = ctrl;
  activeMode = "analyze";
  clearResults();
  syncUi();
  progress.begin("Analyzing surface EMG…");
  progress.setCancellable(true);

  try {
    signal.throwIfAborted();
    const buffer = await runFile.arrayBuffer();
    signal.throwIfAborted();
    const sha256 = await sha256Hex(buffer);

    const out = await callWorker(
      "analyze",
      {
        filename: runFile.name,
        buffer,
        params,
      },
      {
        signal,
        onProgress: (p, msg) => {
          if (activeController === ctrl) progress.setProgress(p, msg);
        },
      },
    );
    signal.throwIfAborted();
    if (activeController !== ctrl) return null;

    currentAnalysis = out;
    const meta = out.summary.metadata;
    syncChannelSelect(meta.channelNames);
    $("fileInfo").textContent =
      `${meta.nChannels} ch · ${meta.sampleRateHz} Hz · ${meta.durationSec.toFixed(2)} s (${meta.nSamples.toLocaleString()} samples)`;
    $("fileInfo").hidden = false;

    const matchedExampleId = currentExampleId ?? findExampleIdBySha256(sha256);
    const unitNote = matchedExampleId ? EXAMPLE_UNIT_PROVENANCE[matchedExampleId] ?? null : null;
    const provenanceObj = {
      app: APP.id,
      version: APP.version,
      timestamp: new Date().toISOString(),
      input: {
        name: runFile.name,
        bytes: runFile.size,
        sha256,
        exampleId: matchedExampleId,
        unitProvenanceNote: unitNote,
      },
      parameters: out.summary.parameters,
      summary: out.summary,
    };

    currentResultFiles = buildResultFiles(out, provenanceObj);
    results.render(currentResultFiles);
    $("outputSection").open = true;

    for (const w of meta.warnings) log.log(w, "warn");
    const ch = out.summary.channels[focusedChannelIndex] ?? out.summary.channels[0];
    if (ch) {
      for (const w of ch.warnings) log.log(`${ch.name}: ${w}`, "warn");
      log.log(
        `Analyzed ${meta.nChannels} ch (${meta.sampleRateHz} Hz, ${meta.durationSec.toFixed(2)} s): ` +
          `${ch.name} SNR=${ch.qc.snrDb?.toFixed(1) ?? "—"} dB, ` +
          `${ch.bursts.length} bursts, MDF=${ch.summary.wholeMdfHz?.toFixed(1) ?? "—"} Hz, ` +
          `MNF=${ch.summary.wholeMnfHz?.toFixed(1) ?? "—"} Hz` +
          (ch.fatigue.mdf ? `, MDF slope=${ch.fatigue.mdf.slopePerSec.toFixed(3)} Hz/s` : ""),
      );
    }

    setView(activeView === "metrics" ? "metrics" : activeView);
    progress.end("Analysis complete");

    const artifacts = Object.entries(currentResultFiles).map(([role, item]) => ({
      role,
      file: item.file,
    }));
    return { artifacts, provenance: provenanceObj };
  } catch (err) {
    if (err.name === "AbortError") {
      if (activeController === ctrl) {
        progress.end("Cancelled", { success: false });
        log.log("Analysis cancelled.", "warn");
      }
      return null;
    }
    const msg = err?.message || String(err);
    if (activeController === ctrl) {
      progress.end(msg, { success: false });
      progress.setError(msg);
      log.log(msg, "error");
    }
    throw err;
  } finally {
    if (activeController === ctrl) {
      activeController = null;
      activeMode = null;
      activeAutomationRun = false;
      progress.setCancellable(false);
    }
    syncUi();
  }
}

// Shared example selector
const exampleControl = createExampleSelector({
  examples,
  scope: $("controls"),
  fileActions: false,
  footerStatus: true,
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    if (restoringUndo) {
      restoringUndo = false;
      activeController?.abort(new DOMException("Superseded by example", "AbortError"));
      activeController = null;
      activeMode = null;
    }
    if (activeMode === "analyze") {
      activeController?.abort(new DOMException("Switched example", "AbortError"));
      activeController = null;
      activeMode = null;
      activeAutomationRun = false;
      progress.setCancellable(false);
    }
    const files = await fetchFiles();
    assertCurrent();
    if (!files.length) throw new Error("Example bundle contained no sEMG file.");
    await loadPrimaryFile(files[0], {
      signal,
      fromExample: true,
      exampleId: example.id,
      presetParams: example.parameters,
    });
    assertCurrent();
    reportFieldFiles("primaryInput", [files[0]]);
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

// Footer Undo handler (capture phase, never fires during active analysis)
$("status").addEventListener(
  "click",
  (event) => {
    const btn = event.target?.closest?.("button");
    if (btn && btn.textContent?.trim() === "Undo") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (activeMode === "analyze") return;
      if (undoSnapshot) {
        restoreUndoSnapshot();
      } else {
        progress.reset("Nothing to undo");
      }
    }
  },
  true,
);

// Capture-phase change listener so picker replacement supersedes in-flight example inspection
$("primaryInput").addEventListener(
  "change",
  (event) => {
    if (event.target?.files?.length && activeMode !== "analyze" && !activeAutomationRun) {
      loadGeneration += 1;
    }
  },
  true,
);

primaryField.onFiles(async (pending) => {
  if (activeMode === "analyze" || activeAutomationRun) {
    log.log("Ignored input replacement while analysis is running.", "warn");
    return;
  }
  if (restoringUndo) {
    restoringUndo = false;
    activeController?.abort(new DOMException("Superseded by picker", "AbortError"));
  }
  try {
    const files = await pending;
    if (!files?.length) return;
    loadGeneration += 1;
    exampleControl.cancel();
    await loadPrimaryFile(files[0], { fromExample: false });
  } catch {
    // Reported by loadPrimaryFile
  }
});

$("primaryClear").onclick = () => clearWorkspace();

// Persistent footer cancel handler: cancels either an in-flight example download or an active analysis
$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeController?.abort(new DOMException("Cancelled by user", "AbortError"));
};

const onSettingChanged = (event) => {
  if (event?.target?.id === "inputUnit") {
    unitAutoDetected = false;
  }
  syncConditionalControls();
  if (activeMode === "analyze") {
    activeController?.abort(new DOMException("Settings changed", "AbortError"));
  }
  if (currentAnalysis) {
    clearResults();
    renderActiveView();
  }
};

for (const id of PARAM_IDS) {
  const el = $(id);
  if (!el) continue;
  el.addEventListener("change", onSettingChanged);
  el.addEventListener("input", onSettingChanged);
}

$("runButton").onclick = () => {
  runAnalysis().catch(() => {});
};

window.addEventListener("resize", () => renderActiveView());
new MutationObserver(() => renderActiveView()).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-neurodesk-theme"],
});

registerAppAutomation({
  app: APP.id,
  operations: {
    analyze: (req) => runAnalysis(req),
  },
});

syncUi();
renderActiveView();
