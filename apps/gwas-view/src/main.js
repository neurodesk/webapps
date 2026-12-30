import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, drawManhattanPlot, drawQqPlot, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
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

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

const runner = createGenomicsRunController({
  createWorker: () => new Worker(workerUrl, { type: "module" }),
  fileInput: $("datasetInput"),
  onStatus: (msg) => status(msg, false, "technical"),
  onLog: (msg, level) => log.log(msg, level, "analysis"),
});

const preview = createInputPreviewController({
  onUpdate: () => {
    if (!currentRun) renderActiveView();
  },
});

function normalizeParams(raw = {}) {
  const gwRaw = raw.genomeWideP !== undefined ? Number(raw.genomeWideP) : Number($("genomeWideP").value);
  const sugRaw = raw.suggestiveP !== undefined ? Number(raw.suggestiveP) : Number($("suggestiveP").value);
  const genomeWideP = Number.isFinite(gwRaw) && gwRaw > 0 && gwRaw <= 0.05 ? gwRaw : 5e-8;
  const suggestiveP = Number.isFinite(sugRaw) && sugRaw > 0 && sugRaw <= 0.1 ? sugRaw : 1e-5;
  if (suggestiveP < genomeWideP) {
    throw new Error(`Suggestive p-value (${suggestiveP}) must be >= genome-wide threshold (${genomeWideP}).`);
  }
  return { genomeWideP, suggestiveP };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Variants plotted", value: `${result.validRows.toLocaleString()}${result.truncated ? " (partial)" : ""}` },
    { label: "Chromosomes", value: String(result.chromosomes.length) },
    { label: "Genome-wide hits", value: result.genomeWideCount.toLocaleString() },
    { label: "Suggestive hits", value: result.suggestiveCount.toLocaleString() },
    { label: "Genomic inflation λGC", value: result.lambdaGc.toFixed(3) },
    { label: "Skipped / underflow", value: `${result.skippedRows.toLocaleString()} / ${result.underflowCount ?? 0}` },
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
  return `${warningsHtml}${cards}<h3>Lead association hits</h3>${hitTable}<p class="nd-hint">For research use only; does not compute polygenic risk scores or clinical assessments.</p>`;
}

function renderActiveView() {
  const canvas = $("canvas");
  const reportEl = $("report");
  const emptyEl = $("emptyState");
  const hasRun = Boolean(currentRun);
  const pv = preview.getState();
  const hasPreview = preview.hasPreview();
  emptyEl.hidden = hasRun || hasPreview;
  if (!hasRun) {
    if (hasPreview) {
      canvas.hidden = true;
      reportEl.hidden = false;
      reportEl.innerHTML = pv.html;
      $("viewerPrimary").textContent = pv.primaryText || (currentFile ? currentFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentFile ? `${currentFile.size.toLocaleString()} bytes` : "");
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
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
    canvas.dataset.plotMode = "qq";
    drawQqPlot(canvas, result, { palette });
  } else {
    canvas.dataset.plotMode = "manhattan";
    drawManhattanPlot(canvas, result, { palette, showLabels: $("showLabels").checked });
  }

  const partialTag = result.truncated ? " (partial)" : "";
  const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
  $("viewerPrimary").textContent = `${result.validRows.toLocaleString()} SNPs${partialTag} · ${result.genomeWideCount} genome-wide hit${result.genomeWideCount === 1 ? "" : "s"}`;
  $("viewerSecondary").textContent = `${warnTag}λGC = ${result.lambdaGc.toFixed(3)} · Lead: ${result.topHits[0]?.snp ?? "none"}`;
}

const stopHover = bindCanvasHoverInspector($("canvas"), {
  targetEl: $("viewerSecondary"),
  getIdleText: () => {
    if (!currentRun?.result) {
      if (preview.hasPreview()) return preview.getState().secondaryText || (currentFile ? `${currentFile.size.toLocaleString()} bytes` : "");
      return currentFile ? `${currentFile.size.toLocaleString()} bytes` : "";
    }
    const { result } = currentRun;
    const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
    return `${warnTag}λGC = ${result.lambdaGc.toFixed(3)} · Lead: ${result.topHits[0]?.snp ?? "none"}`;
  },
});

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

function setFile(file, { announce = true } = {}) {
  runner.supersedeActive();
  currentFile = file ?? null;
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("runButton").disabled = !currentFile;
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile) {
    void preview.load([currentFile], { kind: "table", actionLabel: "Plot Manhattan & QQ", skipHashComments: false });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a GWAS summary statistics file first.");
  const runFile = currentFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Analyzing ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ file: runFile, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const stem = runFile.name.replace(/\.(?:tsv|csv|txt)(?:\.gz)?$/i, "") || "gwas";
    const hitsCsv = serializeDelimited(
      ["SNP", "CHR", "BP", "P", "negLog10P"],
      result.topHits.map((h) => [h.snp, h.chrom, h.pos, h.p, h.negLog10P.toFixed(4)]),
      ",",
    );
    const hitsFile = new File([hitsCsv], `${stem}_top_hits.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
      parameters: params,
      summary: {
        validRows: result.validRows,
        skippedRows: result.skippedRows,
        underflowCount: result.underflowCount,
        truncated: result.truncated,
        chromosomes: result.chromosomes.length,
        genomeWideCount: result.genomeWideCount,
        suggestiveCount: result.suggestiveCount,
        lambdaGc: result.lambdaGc,
        leadSnp: result.topHits[0]?.snp ?? null,
        columns: result.columns,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "manhattan";
    toolbar.setActive("manhattan");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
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

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const partialMsg = result.truncated ? ` · partial: first ${result.totalRows.toLocaleString()} rows` : "";
    const doneMsg = `GWAS ready · ${result.validRows.toLocaleString()} SNPs${partialMsg} · ${result.genomeWideCount} hit${result.genomeWideCount === 1 ? "" : "s"} · λGC ${result.lambdaGc.toFixed(3)}`;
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
    if (run.isOwner()) {
      currentRun = null;
      results.render();
      $("outputSection").open = false;
      if (error?.name !== "AbortError") {
        preview.suppress();
      } else if (previewWasLoading) {
        void preview.reload();
      }
      renderActiveView();
      progress.reset(currentFile ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      $("runButton").disabled = !currentFile;
    }
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  runner.cancelActive();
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

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  preview.clear();
  setFile(null, { announce: false });
});

const exampleControl = createExampleSelector({
  examples,
  footerStatus: true,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: runner.exampleLoader({
    progress,
    runButton: $("runButton"),
    hasInput: () => currentFile,
    applyFiles(files) {
      setFile(files[0]);
    },
  }),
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
      const params = normalizeParams(parameters);
      $("genomeWideP").value = String(params.genomeWideP);
      $("suggestiveP").value = String(params.suggestiveP);
      return runAnalysis(signal, params);
    },
  },
});

window.addEventListener("pagehide", (event) => {
  exampleControl.cancel();
  preview.cancel();
  if (event.persisted) {
    runner.cancelActive();
  } else {
    exampleControl.destroy();
    runner.abortActive();
    stopHover();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});

export default Object.freeze({ workspace, toolbar, log, info, results });
