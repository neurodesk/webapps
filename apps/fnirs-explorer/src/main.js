// fNIRS Explorer browser workspace: SNIRF HDF5 inspection, cardiac-band SCI QC, TDDR motion repair,
// wavelength-matched short-channel regression, Modified Beer-Lambert Law, HRF block averaging, and WebMCP.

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
import { renderHrfView, renderMetricsReport, renderMontageView, renderTracesView } from "./render.js";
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

// Contextual viewer toolbar controls
const hrfChannelSelect = document.createElement("select");
hrfChannelSelect.setAttribute("aria-label", "HRF channel");
hrfChannelSelect.hidden = true;

const montageMetricSelect = document.createElement("select");
montageMetricSelect.setAttribute("aria-label", "Montage color metric");
montageMetricSelect.add(new Option("Task ΔHbO (µM)", "hbo"));
montageMetricSelect.add(new Option("Scalp Coupling Index (SCI)", "sci"));
montageMetricSelect.hidden = true;

const tracePageSelect = document.createElement("select");
tracePageSelect.setAttribute("aria-label", "Channel group");
tracePageSelect.hidden = true;

const traceScrub = document.createElement("input");
Object.assign(traceScrub, { type: "range", min: "0", max: "0", step: "1", value: "0" });
traceScrub.setAttribute("aria-label", "Trace time offset");
traceScrub.hidden = true;

const toolbar = createViewerToolbar({
  views: [
    { id: "hrf", label: "HRF", active: true },
    { id: "montage", label: "Montage" },
    { id: "traces", label: "Traces" },
    { id: "metrics", label: "Metrics" },
  ],
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
  actions: [hrfChannelSelect, montageMetricSelect, tracePageSelect, traceScrub],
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
  label: "fNIRS recording (SNIRF)",
  text: "Drop SNIRF file",
  kind: "dataset",
  accept: ".snirf,.snirf.gz",
  multiple: false,
});
$("recordingSlot").append(recordingField);

let currentFile = null;
let currentPreview = null;
let currentRun = null;
let activeController = null;
let activeMode = null; // "inspect" | "analyze" | null
let activeAutomationRun = false;
let loadGeneration = 0;
let activeExampleId = null;
let beforeExampleParams = null;
let undoSnapshot = null;
let restoringUndo = false;
let lastMontageHits = [];

const viewState = {
  activeView: "hrf",
  condition: null,
  hrfChannel: "grand",
  montageMetric: "hbo",
  traceWindowSec: 60,
  traceOffsetSec: 0,
  tracePage: 0,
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
    if (stage === "hrf_curves" || stage === "hrf_plot") setView("hrf");
    else if (stage === "montage_plot") setView("montage");
    else if (stage === "events") setView("traces");
    else setView("metrics");
    if (window.matchMedia("(max-width: 760px)").matches) $("viewer").scrollIntoView({ block: "start" });
  },
  onDownload: (_stage, item) => downloadFile(item.file),
});

function reportRecordingFiles(files, extra = {}) {
  const input = $("recordingInput");
  if (!input) return;
  input.dispatchEvent(new CustomEvent("nd-files", { bubbles: true, detail: { files, ...extra } }));
}

function readFormParameters() {
  const out = {};
  for (const id of PARAM_IDS) {
    const el = $(id);
    if (!el) continue;
    const spec = contract.operations.analyze.parameters[id];
    if (spec.type === "boolean") out[id] = Boolean(el.checked);
    else if (spec.type === "integer" || spec.type === "number") out[id] = Number(el.value);
    else out[id] = el.value;
  }
  return out;
}

const INITIAL_FORM_PARAMS = readFormParameters();

function writeFormParameters(values) {
  if (!values) return;
  for (const [id, val] of Object.entries(values)) {
    const el = $(id);
    if (!el || val === undefined) continue;
    if (el.type === "checkbox") el.checked = Boolean(val);
    else {
      if (el.tagName === "SELECT" && ![...el.options].some((o) => o.value === String(val))) {
        el.add(new Option(String(val), String(val)));
      }
      el.value = String(val);
    }
  }
}

function populateConditionOptions(conditions, selected = null) {
  const sel = $("selectedCondition");
  const prev = selected ?? sel.value;
  sel.replaceChildren(new Option("Auto (primary task)", "auto"));
  for (const cond of conditions || []) {
    sel.add(new Option(cond, cond));
  }
  sel.value = [...sel.options].some((o) => o.value === prev) ? prev : "auto";
}

function syncToolbarControls() {
  const data = currentRun || currentPreview;
  const view = viewState.activeView;
  hrfChannelSelect.hidden = !(currentRun?.summary?.hrfAvailable && view === "hrf");
  montageMetricSelect.hidden = !(data && view === "montage");
  tracePageSelect.hidden = !(data?.traces && view === "traces");
  traceScrub.hidden = !(data?.traces && view === "traces");
}

function renderActiveView() {
  const data = currentRun || currentPreview;
  const canvas = $("gl1");
  const report = $("report");
  const empty = $("emptyState");
  const loc = $("location");
  syncToolbarControls();

  if (!data) {
    canvas.hidden = true;
    report.hidden = true;
    empty.hidden = false;
    loc.textContent = "";
    lastMontageHits = [];
    return;
  }

  empty.hidden = true;
  if (viewState.activeView === "metrics") {
    canvas.hidden = true;
    report.hidden = false;
    renderMetricsReport(report, data, viewState);
    loc.textContent = `${data.channels.length} source-detector pairs`;
    lastMontageHits = [];
    return;
  }

  report.hidden = true;
  canvas.hidden = false;
  if (viewState.activeView === "hrf" && currentRun) {
    renderHrfView(canvas, loc, currentRun, viewState);
    lastMontageHits = [];
  } else if (viewState.activeView === "montage") {
    lastMontageHits = renderMontageView(canvas, loc, data, viewState);
  } else {
    renderTracesView(canvas, loc, data, viewState);
    lastMontageHits = [];
  }
}

function setView(viewId) {
  viewState.activeView = viewId;
  toolbar.setActive(viewId);
  renderActiveView();
}

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  if (!currentRun && detail?.value === "hrf") {
    toolbar.setActive(viewState.activeView);
    return;
  }
  if (detail?.value) setView(detail.value);
});

hrfChannelSelect.onchange = () => {
  viewState.hrfChannel = hrfChannelSelect.value;
  renderActiveView();
};
montageMetricSelect.onchange = () => {
  viewState.montageMetric = montageMetricSelect.value;
  renderActiveView();
};
tracePageSelect.onchange = () => {
  viewState.tracePage = Number(tracePageSelect.value) || 0;
  renderActiveView();
};
traceScrub.oninput = () => {
  viewState.traceOffsetSec = Number(traceScrub.value) || 0;
  renderActiveView();
};

$("gl1").addEventListener("click", (event) => {
  if (viewState.activeView !== "montage" || !lastMontageHits.length || !currentRun?.summary?.hrfAvailable) return;
  const rect = $("gl1").getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  let best = null;
  let bestDist = 16;
  for (const hit of lastMontageHits) {
    const d = Math.hypot(hit.x - x, hit.y - y);
    if (d < bestDist) {
      bestDist = d;
      best = hit;
    }
  }
  if (best) {
    viewState.hrfChannel = best.id;
    hrfChannelSelect.value = best.id;
    setView("hrf");
  }
});

function populateViewerSelectors(data) {
  // Trace pages (8 channels per page)
  tracePageSelect.replaceChildren();
  const nCh = data.traces?.channels?.length ?? 0;
  const pages = Math.max(1, Math.ceil(nCh / 8));
  for (let p = 0; p < pages; p += 1) {
    const a = p * 8 + 1;
    const b = Math.min(nCh, (p + 1) * 8);
    tracePageSelect.add(new Option(`Ch ${a}–${b}`, String(p)));
  }
  tracePageSelect.value = "0";
  viewState.tracePage = 0;

  const maxOffset = Math.max(0, Math.floor((data.traces?.durationSec ?? 0) - viewState.traceWindowSec));
  traceScrub.max = String(maxOffset);
  traceScrub.value = "0";
  viewState.traceOffsetSec = 0;

  // HRF channel selector
  hrfChannelSelect.replaceChildren();
  if (data.mode === "analyze" && data.summary.hrfAvailable) {
    hrfChannelSelect.add(new Option("Cortical grand average", "grand"));
    const condData = data.hrf.resultsByCondition[data.activeCondition];
    const sorted = [...(condData?.channels ?? [])].sort((a, b) => {
      if (a.isShort !== b.isShort) return a.isShort ? 1 : -1;
      return (b.taskMeanHbo ?? -Infinity) - (a.taskMeanHbo ?? -Infinity);
    });
    for (const ch of sorted) {
      const tag = ch.isShort ? " [short]" : ch.qc !== "good" ? " [bad SCI]" : "";
      hrfChannelSelect.add(new Option(`${ch.id}${tag}`, ch.id));
    }
    const defaultCh = data.summary.topChannelId || "grand";
    viewState.hrfChannel = defaultCh;
    hrfChannelSelect.value = defaultCh;
  }
}

function clearResults({ keepView = false } = {}) {
  currentRun = null;
  results.render({});
  $("outputSection").open = false;
  $("report").replaceChildren();
  if (!keepView) {
    if (currentPreview && viewState.activeView === "hrf") {
      setView("traces");
    } else {
      renderActiveView();
    }
  }
}

function setExamplePickerValue(id) {
  const sel = exampleControl?.querySelector?.("select[data-neurodesk-example]");
  if (sel) sel.value = id || "";
}

function clearWorkspace({ fromUndo = false } = {}) {
  exampleControl.cancel();
  activeController?.abort(new DOMException("Cleared", "AbortError"));
  loadGeneration += 1;
  const prevParams = readFormParameters();
  if (!fromUndo && currentFile) {
    undoSnapshot = {
      params: prevParams,
      exampleId: activeExampleId,
      beforeExampleParams,
    };
  }
  currentFile = null;
  currentPreview = null;
  activeExampleId = null;
  if (fromUndo && undoSnapshot) {
    writeFormParameters(undoSnapshot.params);
    beforeExampleParams = undoSnapshot.beforeExampleParams;
  } else if (beforeExampleParams) {
    writeFormParameters(beforeExampleParams);
    beforeExampleParams = null;
  }
  setExamplePickerValue("");
  clearResults({ keepView: true });
  populateConditionOptions([]);
  if (!fromUndo) reportRecordingFiles([], { cancelPending: true });
  progress.reset("Drag and drop files");
  syncUi();
  renderActiveView();
}

function syncUi() {
  const busy = Boolean(activeController);
  const analyzing = activeMode === "analyze";
  const hasFile = Boolean(currentFile);
  recordingField.disabled = analyzing;
  recordingField.setHasFiles(hasFile);
  exampleControl.setDisabled(analyzing);
  $("recordingFiles").hidden = !hasFile;
  $("recordingFiles").textContent = hasFile ? currentFile.name : "";
  $("recordingClear").hidden = !hasFile || analyzing;
  $("fileInfo").hidden = !hasFile;
  const infoData = currentRun || currentPreview;
  $("fileInfo").textContent = infoData
    ? `${infoData.summary.totalPairs} fNIRS pairs (${infoData.summary.shortPairs} short) · ${infoData.summary.sfreq.toFixed(2)} Hz`
    : hasFile
      ? "1 file selected"
      : "";
  for (const id of PARAM_IDS) {
    const el = $(id);
    if (el) el.disabled = busy;
  }
  $("runButton").disabled = busy || !hasFile;
}

async function loadRecording(file, { signal, fromExample = false, exampleId = null, presetParams = null, isUndo = false } = {}) {
  activeController?.abort(new DOMException("Superseded", "AbortError"));
  const gen = ++loadGeneration;
  const prevFile = currentFile;
  const prevPreview = currentPreview;
  const prevRun = currentRun;
  const prevParams = readFormParameters();
  const prevExampleId = activeExampleId;
  const prevBeforeExample = beforeExampleParams;
  const prevUndoSnapshot = undoSnapshot;

  let targetParams;
  let nextExampleId;
  let nextBeforeExample;
  if (isUndo && undoSnapshot) {
    targetParams = { ...undoSnapshot.params };
    nextExampleId = undoSnapshot.exampleId;
    nextBeforeExample = undoSnapshot.beforeExampleParams;
  } else if (fromExample) {
    nextBeforeExample = prevBeforeExample ?? prevParams;
    targetParams = { ...INITIAL_FORM_PARAMS, ...(presetParams || {}) };
    nextExampleId = exampleId;
  } else {
    targetParams = prevBeforeExample ? { ...prevBeforeExample } : prevParams;
    nextBeforeExample = null;
    nextExampleId = null;
  }

  writeFormParameters(targetParams);

  const ctrl = new AbortController();
  const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
  activeController = ctrl;
  activeMode = "inspect";
  syncUi();
  if (!fromExample) {
    progress.begin("Reading SNIRF recording…");
    progress.setCancellable(true);
  }
  try {
    const preview = await callWorker(
      {
        type: "inspect",
        file,
        lengthUnit: targetParams.lengthUnit,
        shortChannelMaxMm: targetParams.shortChannelMaxMm,
      },
      { signal: combined, onProgress: (f, m) => progress.setProgress(f, m) }
    );
    combined.throwIfAborted();
    if (gen !== loadGeneration) return;
    if (!isUndo) {
      undoSnapshot = {
        params: prevParams,
        exampleId: prevExampleId,
        beforeExampleParams: prevBeforeExample,
      };
    }
    currentFile = file;
    currentPreview = preview;
    activeExampleId = nextExampleId;
    beforeExampleParams = nextBeforeExample;
    setExamplePickerValue(nextExampleId);
    clearResults({ keepView: true });
    if (!fromExample && !isUndo) reportRecordingFiles([file]);
    populateConditionOptions(preview.summary.conditions, targetParams.selectedCondition);
    populateViewerSelectors(preview);
    viewState.montageMetric = "sci";
    montageMetricSelect.value = "sci";
    setView("traces");
    if (!fromExample) {
      progress.reset(`Loaded ${file.name} (${preview.summary.totalPairs} pairs · ${preview.summary.sfreq.toFixed(2)} Hz)`);
    }
    log.log(
      `Loaded ${file.name} · ${preview.summary.totalPairs} pairs (${preview.summary.shortPairs} short, ${preview.summary.longPairs} long) · ${preview.summary.sfreq.toFixed(2)} Hz · ${preview.summary.durationSec.toFixed(1)} s`
    );
    for (const w of preview.warnings) log.log(w, "warn");
  } catch (error) {
    if (gen === loadGeneration) {
      writeFormParameters(prevParams);
      currentFile = prevFile;
      currentPreview = prevPreview;
      currentRun = prevRun;
      activeExampleId = prevExampleId;
      beforeExampleParams = prevBeforeExample;
      undoSnapshot = prevUndoSnapshot;
      setExamplePickerValue(prevExampleId);
      if (prevFile) {
        reportRecordingFiles([prevFile], { cancelPending: true });
      }
      const msg = error.name === "AbortError" ? "Cancelled" : error.message;
      progress.end(msg, { success: false });
      if (error.name !== "AbortError") progress.setError(msg);
      log.log(msg, "error");
      renderActiveView();
    }
    throw error;
  } finally {
    if (activeController === ctrl) {
      activeController = null;
      activeMode = null;
      progress.setCancellable(false);
    }
    syncUi();
  }
}

function buildResultFiles(run) {
  const files = {};
  files.metrics = {
    description: "Channel QC & HRF metrics (CSV)",
    file: new File([run.artifacts.metricsCsv], `${APP.id}_metrics.csv`, { type: "text/csv" }),
    viewable: true,
  };
  if (run.artifacts.hrfCurvesCsv) {
    files.hrf_curves = {
      description: "HRF curves (CSV)",
      file: new File([run.artifacts.hrfCurvesCsv], `${APP.id}_hrf_curves.csv`, { type: "text/csv" }),
      viewable: true,
    };
  }
  files.montage_plot = {
    description: "Optode montage (SVG)",
    file: new File([run.artifacts.montageSvg], `${APP.id}_montage.svg`, { type: "image/svg+xml" }),
    viewable: true,
  };
  if (run.artifacts.hrfSvg) {
    files.hrf_plot = {
      description: "HRF plot (SVG)",
      file: new File([run.artifacts.hrfSvg], `${APP.id}_hrf.svg`, { type: "image/svg+xml" }),
      viewable: true,
    };
  }
  if (run.artifacts.eventsCsv) {
    files.events = {
      description: `Stimulus events (${run.events.length})`,
      file: new File([run.artifacts.eventsCsv], `${APP.id}_events.csv`, { type: "text/csv" }),
      viewable: true,
    };
  }
  files.provenance = {
    description: "Provenance & summary (JSON)",
    file: new File([JSON.stringify(run.provenance, null, 2) + "\n"], `${APP.id}_provenance.json`, {
      type: "application/json",
    }),
    viewable: false,
  };
  return files;
}

async function runAnalysis(request = {}) {
  const isAutomation = Boolean(request.inputs || request.parameters);
  if (request.inputs?.recording?.length) {
    await loadRecording(request.inputs.recording[0], { signal: request.signal, fromExample: false });
  }
  if (!currentFile) throw new Error("Choose a SNIRF recording first.");
  if (request.parameters) writeFormParameters(request.parameters);
  const params = readFormParameters();

  const gen = ++loadGeneration;
  const ctrl = new AbortController();
  const signal = request.signal ? AbortSignal.any([ctrl.signal, request.signal]) : ctrl.signal;
  activeController = ctrl;
  activeMode = "analyze";
  activeAutomationRun = isAutomation;
  clearResults();
  syncUi();
  progress.begin("Analyzing fNIRS…");
  progress.setCancellable(true);

  try {
    const result = await callWorker(
      { type: "analyze", file: currentFile, parameters: params },
      { signal, onProgress: (frac, msg) => progress.setProgress(frac, msg) }
    );
    signal.throwIfAborted();
    if (gen !== loadGeneration) return null;

    currentRun = result;
    viewState.condition = result.activeCondition;
    populateConditionOptions(result.summary.conditions, result.activeCondition ?? "auto");
    populateViewerSelectors(result);
    viewState.montageMetric = result.summary.hrfAvailable ? "hbo" : "sci";
    montageMetricSelect.value = viewState.montageMetric;

    const filesMap = buildResultFiles(result);
    results.render(filesMap);
    $("outputSection").open = true;
    setView(result.summary.hrfAvailable ? "hrf" : "montage");

    progress.end("Analysis complete");
    const s = result.summary;
    const hboNote =
      s.topChannelId && s.topChannelTaskMeanHbo != null
        ? ` · Top ${s.topChannelId} (${s.activeCondition}): HbO ${s.topChannelTaskMeanHbo >= 0 ? "+" : ""}${s.topChannelTaskMeanHbo.toFixed(3)} µM`
        : "";
    log.log(`Analysis complete · ${s.goodPairs}/${s.totalPairs} good pairs${hboNote}`);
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
      progress.setCancellable(false);
    }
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
    if (!files.length) throw new Error("Example bundle contained no SNIRF recording.");
    await loadRecording(files[0], {
      signal,
      fromExample: true,
      exampleId: example.id,
      presetParams: example.automation?.parameters,
    });
    assertCurrent();
    reportRecordingFiles([files[0]]);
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

$("status").addEventListener(
  "click",
  (event) => {
    const btn = event.target?.closest?.("button");
    if (btn && btn.textContent?.trim() === "Undo") {
      restoringUndo = true;
      setTimeout(() => {
        restoringUndo = false;
      }, 0);
    }
  },
  true
);

recordingField.addEventListener(
  "change",
  (event) => {
    if (event.isTrusted) return;
    const input = $("recordingInput");
    if (input && (input.files?.length ?? 0) === 0 && currentFile) {
      clearWorkspace({ fromUndo: true });
    }
  },
  true
);

recordingField.onFiles(async (pending) => {
  const isUndo = restoringUndo;
  if (!isUndo) exampleControl.cancel();
  try {
    const files = await pending;
    if (!files?.length) return;
    await loadRecording(files[0], { fromExample: false, isUndo });
  } catch {
    // Error already reported by loadRecording
  }
});

$("recordingClear").onclick = () => clearWorkspace({ fromUndo: false });

const onTaskSettingChanged = () => {
  if (currentRun) {
    clearResults();
    progress.reset("Settings changed");
  }
};
$("taskSection").addEventListener("input", onTaskSettingChanged);
$("taskSection").addEventListener("change", onTaskSettingChanged);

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
window.addEventListener("resize", () => renderActiveView());
window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  if (activeAutomationRun) {
    automation.dispatch("cancel").catch(() => {});
  }
  activeController?.abort(new DOMException("Cancelled", "AbortError"));
});

clearResults();
syncUi();
renderActiveView();
