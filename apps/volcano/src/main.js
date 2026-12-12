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
import { canvasToPngBlob, drawVolcanoOrMa, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { buildProvenanceReport, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "volcano";
const APP_TITLE = "Volcano & MA";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Interactive Volcano and MA plots from differential expression tables",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "volcano", label: "Volcano", active: true },
    { id: "ma", label: "MA" },
    { id: "report", label: "Hits Table" },
  ],
  viewsLabel: "Volcano & MA view",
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
let activeView = "volcano";
let activeAbort = null;
let activeWorker = null;
let jobId = 0;

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

function readParams() {
  return {
    fcThreshold: Math.max(0, Math.min(20, Number($("fcThreshold").value) || 1)),
    pThreshold: Math.max(1e-12, Math.min(1, Number($("pThreshold").value) || 0.05)),
  };
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Features tested", value: result.validRows.toLocaleString() },
    { label: "Up-regulated", value: result.upCount.toLocaleString() },
    { label: "Down-regulated", value: result.downCount.toLocaleString() },
    { label: "Not significant", value: result.nsCount.toLocaleString() },
    { label: "Skipped / NA", value: result.skippedRows.toLocaleString() },
  ]);
  const sigRows = result.points
    .filter((p) => p.direction !== "ns")
    .sort((a, b) => a.pvalue - b.pvalue)
    .slice(0, 200);
  const table = renderDataTable(
    ["Gene", "Direction", "log2FC", "p-value / FDR", "-log10(p)", "baseMean"],
    sigRows.map((p) => [
      p.gene,
      p.direction.toUpperCase(),
      p.log2fc.toFixed(3),
      p.pvalue.toExponential(2),
      p.negLog10P.toFixed(2),
      p.baseMean === null ? "—" : p.baseMean.toFixed(1),
    ]),
    { numericColumns: new Set([2, 3, 4, 5]) },
  );
  return `${cards}<h3>Significant features (${sigRows.length} shown of ${result.upCount + result.downCount})</h3>${table}`;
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
    canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentFile ? `${currentFile.size.toLocaleString()} bytes` : "";
    return;
  }

  const { result } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else {
    drawVolcanoOrMa(canvas, result, {
      palette,
      mode: activeView === "ma" ? "ma" : "volcano",
      showLabels: $("showLabels").checked,
    });
  }

  $("viewerPrimary").textContent = `${result.upCount} up · ${result.downCount} down · ${result.nsCount} ns`;
  $("viewerSecondary").textContent = `|log2FC| ≥ ${result.fcThreshold} · p ≤ ${result.pThreshold}`;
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
  $("fileInfo").textContent = file ? `${file.name} (${file.size.toLocaleString()} B)` : "";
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
      signal?.removeEventListener("abort", onAbort);
      cleanup();
      if (msg.type === "done") resolve(msg.result);
      else reject(new Error(msg.message));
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
  if (!currentFile) throw new Error("Load a CSV or TSV table first.");
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const params = overrideParams ?? readParams();
  $("runButton").disabled = true;
  progress.begin(`Plotting ${currentFile.name}…`);

  try {
    const result = await runWorker(currentFile, params, controller.signal);
    const stem = currentFile.name.replace(/\.(?:tsv|csv|txt)(?:\.gz)?$/i, "") || "de";
    const sigRows = result.points.filter((p) => p.direction !== "ns").sort((a, b) => a.pvalue - b.pvalue);
    const hitsCsv = serializeDelimited(
      ["gene", "direction", "log2fc", "pvalue", "negLog10P", "baseMean"],
      sigRows.map((p) => [p.gene, p.direction, p.log2fc, p.pvalue, p.negLog10P.toFixed(4), p.baseMean ?? ""]),
      ",",
    );
    const hitsFile = new File([hitsCsv], `${stem}_significant_hits.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: currentFile.name,
      parameters: params,
      summary: {
        validRows: result.validRows,
        upCount: result.upCount,
        downCount: result.downCount,
        nsCount: result.nsCount,
        topGene: result.topHits[0]?.gene ?? null,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "volcano";
    toolbar.setActive("volcano");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    const plotFile = new File([plotBlob], `${stem}_volcano.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        hits: { description: "Significant hits (CSV)", viewable: true, view: "report", file: hitsFile },
        plot: { description: "Volcano plot (PNG)", viewable: true, view: "volcano", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const doneMsg = `Plot ready · ${result.upCount} up · ${result.downCount} down`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "hits", file: hitsFile },
        { role: "plot", file: plotFile },
        { role: "summary", file: summaryFile },
      ],
      provenance,
    };
  } catch (error) {
    currentRun = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(currentFile ? "Ready" : "Drag and drop files");
    if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
    else status("Cancelled", false, "technical");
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

$("showLabels").addEventListener("change", () => renderActiveView());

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
    plot: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing dataset input");
      setFile(files[0]);
      if (parameters?.fcThreshold !== undefined) $("fcThreshold").value = String(parameters.fcThreshold);
      if (parameters?.pThreshold !== undefined) $("pThreshold").value = String(parameters.pThreshold);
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
