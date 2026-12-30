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
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, drawVolcanoOrMa, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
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
  const fcRaw = raw.fcThreshold !== undefined ? Number(raw.fcThreshold) : Number($("fcThreshold").value);
  const pRaw = raw.pThreshold !== undefined ? Number(raw.pThreshold) : Number($("pThreshold").value);
  return {
    fcThreshold: Number.isFinite(fcRaw) ? Math.max(0, Math.min(20, fcRaw)) : 1,
    pThreshold: Number.isFinite(pRaw) && pRaw > 0 ? Math.max(1e-12, Math.min(1, pRaw)) : 0.05,
  };
}

function updateMaTabState(hasBaseMean) {
  const maBtn = toolbar.querySelector('button[data-view="ma"], button[value="ma"]');
  if (maBtn) {
    maBtn.disabled = !hasBaseMean;
    maBtn.title = hasBaseMean ? "Switch to MA plot" : "MA plot requires a baseMean, AveExpr, or logCPM column";
  }
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Features tested", value: `${result.validRows.toLocaleString()}${result.truncated ? " (partial)" : ""}` },
    { label: "Up-regulated", value: result.upCount.toLocaleString() },
    { label: "Down-regulated", value: result.downCount.toLocaleString() },
    { label: "Not significant", value: result.nsCount.toLocaleString() },
    { label: "Skipped / NA", value: result.skippedRows.toLocaleString() },
    { label: "p-value column", value: `${result.columns.pvalue} (${result.pvalueType})` },
  ]);
  const sigRows = result.points
    .filter((p) => p.direction !== "ns")
    .sort((a, b) => a.pvalue - b.pvalue)
    .slice(0, 200);
  const table = renderDataTable(
    ["Gene", "Direction", "log2FC", `${result.columns.pvalue}`, "-log10(p)", result.columns.baseMean || "baseMean"],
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
  return `${warningsHtml}${cards}<h3>Significant features (${sigRows.length} shown of ${result.upCount + result.downCount})</h3>${table}<p class="nd-hint">For research use only; precomputed differential statistics are not re-estimated here.</p>`;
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
  if (activeView === "ma" && !result.hasBaseMean) {
    activeView = "volcano";
    toolbar.setActive("volcano");
    status("MA plot unavailable: input table lacks a baseMean/AveExpr/logCPM column.", false, "technical");
  }
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else {
    const plotMode = activeView === "ma" && result.hasBaseMean ? "ma" : "volcano";
    canvas.dataset.plotMode = plotMode;
    drawVolcanoOrMa(canvas, result, {
      palette,
      mode: plotMode,
      showLabels: $("showLabels").checked,
    });
  }

  const modeLabel = activeView === "ma" ? "MA" : activeView === "report" ? "Table" : "Volcano";
  const partialTag = result.truncated ? " (partial)" : "";
  const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
  $("viewerPrimary").textContent = `${modeLabel} · ${result.upCount} up · ${result.downCount} down · ${result.nsCount} ns${partialTag}`;
  $("viewerSecondary").textContent = `${warnTag}|log2FC| ≥ ${result.fcThreshold} · ${result.columns.pvalue} (${result.pvalueType}) ≤ ${result.pThreshold}`;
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
    return `${warnTag}|log2FC| ≥ ${result.fcThreshold} · ${result.columns.pvalue} (${result.pvalueType}) ≤ ${result.pThreshold}`;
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
  updateMaTabState(true);
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile) {
    void preview.load([currentFile], { kind: "table", actionLabel: "Plot Volcano & MA", skipHashComments: false });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a CSV or TSV table first.");
  const runFile = currentFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Plotting ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ file: runFile, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const stem = runFile.name.replace(/\.(?:tsv|csv|txt)(?:\.gz)?$/i, "") || "de";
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
      inputName: runFile.name,
      parameters: params,
      summary: {
        validRows: result.validRows,
        skippedRows: result.skippedRows,
        truncated: result.truncated,
        hasBaseMean: result.hasBaseMean,
        baseMeanScale: result.baseMeanScale,
        pvalueType: result.pvalueType,
        columns: result.columns,
        upCount: result.upCount,
        downCount: result.downCount,
        nsCount: result.nsCount,
        topGene: result.topHits[0]?.gene ?? null,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    updateMaTabState(result.hasBaseMean);
    currentRun = { result, files: {} };
    activeView = "volcano";
    toolbar.setActive("volcano");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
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

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const partialMsg = result.truncated ? ` · partial: first ${result.totalRows.toLocaleString()} rows` : "";
    const doneMsg = `Plot ready · ${result.upCount} up · ${result.downCount} down${partialMsg}`;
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
      const params = normalizeParams(parameters);
      $("fcThreshold").value = String(params.fcThreshold);
      $("pThreshold").value = String(params.pThreshold);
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
