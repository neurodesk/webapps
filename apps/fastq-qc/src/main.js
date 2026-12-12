import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import {
  canvasToPngBlob,
  drawBarHistogram,
  drawBaseComposition,
  drawPerBaseQuality,
  readGenomicsPalette,
  watchThemeChange,
} from "@neurodesk/genomics-core/plots";
import { buildProvenanceReport, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "fastq-qc";
const APP_TITLE = "FASTQ QC";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Streaming FASTQ read quality, GC, and adapter report",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "quality", label: "Quality", active: true },
    { id: "composition", label: "Bases" },
    { id: "gc", label: "GC%" },
    { id: "report", label: "Report" },
  ],
  viewsLabel: "FASTQ QC view",
  contrast: false,
  window: false,
  overlay: false,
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
$("aboutBtn").onclick = () => info.open(`About ${APP_TITLE}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

let currentFile = null;
let currentRun = null;
let activeView = "quality";
let activeAbort = null;
let activeWorker = null;
let jobId = 0;

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function stemName(name) {
  return name.replace(/\.(?:fastq|fq)(?:\.gz)?$/i, "").replace(/\.gz$/i, "") || "reads";
}

function readParams() {
  const maxReads = Math.max(100, Math.min(2000000, Math.round(Number($("maxReads").value) || 250000)));
  const rawOffset = $("phredOffset").value;
  const phredOffset = rawOffset === "33" ? 33 : rawOffset === "64" ? 64 : "auto";
  return { maxReads, phredOffset };
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Total reads", value: result.totalReads.toLocaleString() },
    { label: "Total bases", value: result.totalBases.toLocaleString() },
    { label: "Read length N50", value: `${result.n50.toLocaleString()} bp` },
    { label: "Mean quality", value: `Q${result.meanQuality.toFixed(1)} (Phred+${result.phredOffset})` },
    { label: "Q20 / Q30 bases", value: `${(result.q20Rate * 100).toFixed(1)}% / ${(result.q30Rate * 100).toFixed(1)}%` },
    { label: "GC / N content", value: `${(result.gcRate * 100).toFixed(1)}% / ${(result.nBaseRate * 100).toFixed(2)}%` },
  ]);
  const moduleTable = renderDataTable(
    ["Module", "Status", "Summary"],
    result.modules.map((m) => [m.label, m.status.toUpperCase(), m.detail]),
    { rowFlags: result.modules.map((m) => (m.status === "fail" ? "error" : m.status === "warn" ? "warning" : "")) },
  );
  const adapterTable = renderDataTable(
    ["Adapter", "Sequence", "Hits", "Rate (%)"],
    result.adapters.map((a) => [a.name, a.sequence, a.count.toLocaleString(), (a.rate * 100).toFixed(2)]),
    { numericColumns: new Set([2, 3]) },
  );
  return `${cards}<h3>QC Modules</h3>${moduleTable}<h3>Adapter Screening</h3>${adapterTable}<p class="nd-hint">For research use only; not validated for clinical diagnosis.</p>`;
}

function renderActiveView() {
  const canvas = $("canvas");
  const reportEl = $("report");
  const emptyEl = $("emptyState");
  const hasRun = Boolean(currentRun);
  emptyEl.hidden = hasRun;
  if (!hasRun) {
    canvas.hidden = false;
    reportEl.hidden = true;
    const ctx = canvas.getContext("2d");
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentFile ? formatBytes(currentFile.size) : "";
    return;
  }

  const { result } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else if (activeView === "composition") {
    drawBaseComposition(canvas, result.perBaseComposition, { palette });
  } else if (activeView === "gc") {
    const bars = result.gcDistribution
      .filter((d) => d.count > 0)
      .map((d) => ({ label: `${d.gcPercent}%`, value: d.count }));
    drawBarHistogram(canvas, bars, {
      palette,
      title: "Per-read GC content distribution",
      xLabel: "GC (%)",
      yLabel: "Reads",
      color: palette.strandFwd,
    });
  } else {
    drawPerBaseQuality(canvas, result.perBaseQuality, { palette });
  }

  $("viewerPrimary").textContent = `${result.totalReads.toLocaleString()} reads · N50 ${result.n50} bp · Mean Q${result.meanQuality.toFixed(1)}`;
  $("viewerSecondary").textContent = `GC ${(result.gcRate * 100).toFixed(1)}% · Phred+${result.phredOffset}`;
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    const view = currentRun?.files?.[stage]?.view;
    if (!view) return;
    activeView = view;
    toolbar.setActive(activeView);
    renderActiveView();
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

function setFile(file) {
  currentFile = file;
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = file ? `${file.name} (${formatBytes(file.size)})` : "";
  $("fileInfo").hidden = !file;
  $("runButton").disabled = !file;
  renderActiveView();
}

function runWorker(file, options, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(workerUrl, { type: "module" });
    activeWorker = worker;
    const id = ++jobId;
    const cleanup = () => {
      if (activeWorker === worker) activeWorker = null;
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.id !== id) return;
      if (msg.type === "progress") {
        status(`Scanned ${msg.readsProcessed.toLocaleString()} reads…`);
      } else if (msg.type === "done") {
        signal?.removeEventListener("abort", onAbort);
        cleanup();
        resolve(msg.result);
      } else if (msg.type === "error") {
        signal?.removeEventListener("abort", onAbort);
        cleanup();
        reject(new Error(msg.message));
      }
    };
    worker.onerror = (err) => {
      signal?.removeEventListener("abort", onAbort);
      cleanup();
      reject(new Error(err.message || "Worker error"));
    };
    worker.postMessage({ id, file, options });
  });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a FASTQ file first.");
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const params = overrideParams ?? readParams();
  const start = performance.now();
  $("runButton").disabled = true;
  progress.begin(`Analyzing ${currentFile.name}…`);

  try {
    const result = await runWorker(currentFile, params, controller.signal);
    const stem = stemName(currentFile.name);
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: currentFile.name,
      parameters: params,
      summary: {
        totalReads: result.totalReads,
        totalBases: result.totalBases,
        n50: result.n50,
        meanQuality: result.meanQuality,
        q20Rate: result.q20Rate,
        q30Rate: result.q30Rate,
        gcRate: result.gcRate,
        duplicationRate: result.duplicationRate,
        phredOffset: result.phredOffset,
        modules: result.modules,
        adapters: result.adapters,
      },
    });
    const reportFile = new File([JSON.stringify({ ...provenance, result }, null, 2)], `${stem}_fastq_qc.json`, { type: "application/json" });
    const perBaseTsv = serializeDelimited(
      ["position", "count", "mean_q", "q25", "median_q", "q75", "frac_a", "frac_c", "frac_g", "frac_t", "frac_n"],
      result.perBaseQuality.map((q, idx) => {
        const b = result.perBaseComposition[idx] ?? { a: 0, c: 0, g: 0, t: 0, n: 0 };
        return [q.position, q.count, q.mean.toFixed(3), q.q25, q.median, q.q75, b.a.toFixed(4), b.c.toFixed(4), b.g.toFixed(4), b.t.toFixed(4), b.n.toFixed(4)];
      }),
      "\t",
    );
    const perBaseFile = new File([perBaseTsv], `${stem}_per_base_qc.tsv`, { type: "text/tab-separated-values" });

    currentRun = { result, files: {} };
    activeView = "quality";
    renderActiveView();
    const pngBlob = await canvasToPngBlob($("canvas"));
    const plotFile = new File([pngBlob], `${stem}_quality_plot.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        qcReport: { description: "QC report (JSON)", viewable: true, view: "report", file: reportFile },
        perBase: { description: "Per-base metrics (TSV)", viewable: true, view: "composition", file: perBaseFile },
        plot: { description: "Quality plot (PNG)", viewable: true, view: "quality", file: plotFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const elapsed = ((performance.now() - start) / 1000).toFixed(2);
    const doneMsg = `QC complete · ${result.totalReads.toLocaleString()} reads · Mean Q${result.meanQuality.toFixed(1)} · N50 ${result.n50} bp`;
    log.log(`${doneMsg} (${elapsed}s)`, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "qcReport", file: reportFile },
        { role: "perBase", file: perBaseFile },
        { role: "plot", file: plotFile },
      ],
      provenance,
    };
  } catch (error) {
    currentRun = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(currentFile ? "Ready" : "Drag and drop files");
    if (error?.name !== "AbortError") {
      status(error?.message || String(error), true, "analysis");
    } else {
      status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (activeAbort === controller) activeAbort = null;
    $("runButton").disabled = !currentFile;
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeAbort?.abort();
};

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setFile(files[0]);
  status(`Loaded ${files[0].name}`, false, "technical");
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (!files.length) throw new Error("Example returned no files");
    setFile(files[0]);
    status(`Ready · ${files[0].name}`, false, "technical");
  },
});
$("exampleControl").append(exampleControl);

$("runButton").addEventListener("click", () => {
  void runAnalysis().catch(() => {});
});

const stopThemeWatch = watchThemeChange(() => renderActiveView(), document);
const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => renderActiveView()) : null;
resizeObserver?.observe($("viewer"));

registerAppAutomation({
  app: APP_ID,
  operations: {
    analyze: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing dataset input");
      setFile(files[0]);
      if (parameters?.maxReads !== undefined) $("maxReads").value = String(parameters.maxReads);
      if (parameters?.phredOffset !== undefined) $("phredOffset").value = String(parameters.phredOffset);
      return runAnalysis(signal, readParams());
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  activeAbort?.abort();
  activeWorker?.terminate();
  stopThemeWatch();
  resizeObserver?.disconnect();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
