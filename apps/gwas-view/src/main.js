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
import { canvasToPngBlob, drawManhattanPlot, drawQqPlot, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { buildProvenanceReport, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "gwas-view";
const APP_TITLE = "GWAS View";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Manhattan plots, QQ plots, and genomic inflation from GWAS summary stats",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "manhattan", label: "Manhattan", active: true },
    { id: "qq", label: "QQ Plot" },
    { id: "report", label: "Top Hits" },
  ],
  viewsLabel: "GWAS View mode",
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
let activeView = "manhattan";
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
  const gw = Number($("genomeWideP").value);
  const sug = Number($("suggestiveP").value);
  return {
    genomeWideP: Number.isFinite(gw) && gw > 0 && gw <= 0.05 ? gw : 5e-8,
    suggestiveP: Number.isFinite(sug) && sug > 0 && sug <= 0.1 ? sug : 1e-5,
  };
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Variants plotted", value: result.validRows.toLocaleString() },
    { label: "Chromosomes", value: String(result.chromosomes.length) },
    { label: "Genome-wide hits", value: result.genomeWideCount.toLocaleString() },
    { label: "Suggestive hits", value: result.suggestiveCount.toLocaleString() },
    { label: "Genomic inflation λGC", value: result.lambdaGc.toFixed(3) },
  ]);
  const hitTable = renderDataTable(
    ["SNP", "CHR", "BP", "P", "-log10(P)", "Tier"],
    result.topHits.slice(0, 200).map((h) => [
      h.snp,
      h.chrom,
      h.pos.toLocaleString(),
      h.p.toExponential(2),
      h.negLog10P.toFixed(2),
      h.p <= result.genomeWideP ? "Genome-wide" : "Suggestive",
    ]),
    {
      numericColumns: new Set([2, 3, 4]),
      rowFlags: result.topHits.slice(0, 200).map((h) => (h.p <= result.genomeWideP ? "warning" : "")),
    },
  );
  return `${cards}<h3>Lead association hits</h3>${hitTable}`;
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
  } else if (activeView === "qq") {
    drawQqPlot(canvas, result, { palette });
  } else {
    drawManhattanPlot(canvas, result, { palette, showLabels: $("showLabels").checked });
  }

  $("viewerPrimary").textContent = `${result.validRows.toLocaleString()} SNPs · ${result.genomeWideCount} genome-wide hits`;
  $("viewerSecondary").textContent = `λGC = ${result.lambdaGc.toFixed(3)} · Lead: ${result.topHits[0]?.snp ?? "none"}`;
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
  if (!currentFile) throw new Error("Load a GWAS summary statistics file first.");
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const params = overrideParams ?? readParams();
  $("runButton").disabled = true;
  progress.begin(`Analyzing ${currentFile.name}…`);

  try {
    const result = await runWorker(currentFile, params, controller.signal);
    const stem = currentFile.name.replace(/\.(?:tsv|csv|txt)(?:\.gz)?$/i, "") || "gwas";
    const hitsCsv = serializeDelimited(
      ["SNP", "CHR", "BP", "P", "negLog10P"],
      result.topHits.map((h) => [h.snp, h.chrom, h.pos, h.p, h.negLog10P.toFixed(4)]),
      ",",
    );
    const hitsFile = new File([hitsCsv], `${stem}_top_hits.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: currentFile.name,
      parameters: params,
      summary: {
        validRows: result.validRows,
        chromosomes: result.chromosomes.length,
        genomeWideCount: result.genomeWideCount,
        suggestiveCount: result.suggestiveCount,
        lambdaGc: result.lambdaGc,
        leadSnp: result.topHits[0]?.snp ?? null,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "manhattan";
    toolbar.setActive("manhattan");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    const plotFile = new File([plotBlob], `${stem}_manhattan.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        hits: { description: "Top hits (CSV)", viewable: true, view: "report", file: hitsFile },
        plot: { description: "Manhattan plot (PNG)", viewable: true, view: "manhattan", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "qq", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const doneMsg = `GWAS ready · ${result.validRows.toLocaleString()} SNPs · ${result.genomeWideCount} hits · λGC ${result.lambdaGc.toFixed(3)}`;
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
      if (parameters?.genomeWideP !== undefined) $("genomeWideP").value = String(parameters.genomeWideP);
      if (parameters?.suggestiveP !== undefined) $("suggestiveP").value = String(parameters.suggestiveP);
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
