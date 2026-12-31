import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  ProgressManager,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawSingleCellPlot } from "@neurodesk/genomics-core/plots-wave3";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "cell-atlas";
const APP_TITLE = "Cell Atlas";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore single-cell embeddings and marker genes locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "embedding", label: "Embedding", active: true },
    { id: "dotplot", label: "Marker Dotplot" },
    { id: "report", label: "Clusters" },
  ],
  viewsLabel: "Cell Atlas view",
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

let currentFiles = [];
let currentRun = null;
let activeView = "embedding";

const preview = createInputPreviewController({
  onUpdate: () => renderActiveView(),
});

function atlasSecondaryText() {
  if (currentRun?.result) {
    const { result } = currentRun;
    if (result.warnings?.length) {
      return `Notice: ${result.warnings[0]} · Selected gene: ${result.selectedGene}`;
    }
    return `Selected gene: ${result.selectedGene} · ${result.nnz.toLocaleString()} non-zero entries`;
  }
  if (preview.hasPreview()) {
    const pv = preview.getState();
    if (pv.secondaryText) return pv.secondaryText;
  }
  return currentFiles.map((f) => f.name).join(", ");
}

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

const runner = createGenomicsRunController({
  createWorker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
  fileInput: $("datasetInput"),
  onStatus: (msg) => status(msg, false, "technical"),
  onLog: (msg, level) => log.log(msg, level, "analysis"),
});

function normalizeParams(raw = {}) {
  const colorBy = raw.colorBy ?? $("colorBySelect").value;
  if (!["cluster", "gene"].includes(colorBy)) throw new Error(`Unsupported colorBy "${colorBy}".`);
  const selectedGene = raw.selectedGene !== undefined ? String(raw.selectedGene).trim() : $("geneInput").value.trim();
  return { colorBy, selectedGene };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Cells", value: result.nCells.toLocaleString() },
    { label: "Genes", value: result.nGenes.toLocaleString() },
    { label: "Clusters", value: String(result.clusters.length) },
    { label: "Median UMI", value: Math.round(result.medianUmi).toLocaleString() },
    { label: "Median genes/cell", value: Math.round(result.medianGenes).toLocaleString() },
    { label: "Selected gene", value: result.selectedGene },
  ]);
  const clusterTable = renderDataTable(
    ["Cluster", "Cells", "Mean UMI", "Mean genes", "Mean %MT", "Top marker"],
    result.clusters.map((c) => [
      c.name,
      c.cellCount.toLocaleString(),
      c.meanUmi.toFixed(1),
      c.meanDetectedGenes.toFixed(1),
      `${c.meanMitoPct.toFixed(1)}%`,
      c.topMarker,
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  const markerTable = renderDataTable(
    ["Cluster", "Gene", "Mean in", "Mean out", "% expressing", "Welch t"],
    result.markers.slice(0, 60).map((m) => [
      m.cluster,
      m.gene,
      m.meanIn.toFixed(3),
      m.meanOut.toFixed(3),
      `${m.pctIn.toFixed(1)}%`,
      Number.isFinite(m.tStat) ? m.tStat.toFixed(2) : "—",
    ]),
    { numericColumns: new Set([2, 3, 4, 5]) },
  );
  return `${warningsHtml}${cards}<h3>Cluster Summary</h3>${clusterTable}<h3>Top Marker Genes</h3>${markerTable}<p class="nd-hint">For research use only; exploratory single-cell visualization only.</p>`;
}

function renderActiveView() {
  const canvas = $("canvas");
  const reportEl = $("report");
  const emptyEl = $("emptyState");
  const hasRun = Boolean(currentRun);
  if (!hasRun) {
    if (preview.hasPreview()) {
      const pv = preview.getState();
      emptyEl.hidden = true;
      canvas.hidden = true;
      reportEl.hidden = false;
      reportEl.innerHTML = pv.html;
      $("viewerPrimary").textContent = pv.primaryText || (currentFiles.length ? `${currentFiles.length} file(s) staged` : "");
      $("viewerSecondary").textContent = pv.secondaryText || currentFiles.map((f) => f.name).join(", ");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFiles.length ? `${currentFiles.length} file(s) staged` : "";
    $("viewerSecondary").textContent = currentFiles.map((f) => f.name).join(", ");
    return;
  }
  emptyEl.hidden = true;

  const { result, params } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else {
    drawSingleCellPlot(canvas, result, {
      mode: activeView === "dotplot" ? "dotplot" : "embedding",
      colorBy: $("colorBySelect").value || params.colorBy,
      palette,
    });
  }

  $("viewerPrimary").textContent = `${result.nCells.toLocaleString()} cells × ${result.nGenes.toLocaleString()} genes · ${result.clusters.length} clusters`;
  $("viewerSecondary").textContent = atlasSecondaryText();
}

const stopHover = bindCanvasHoverInspector($("canvas"), {
  targetEl: $("viewerSecondary"),
  getIdleText: atlasSecondaryText,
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

$("colorBySelect").addEventListener("change", () => renderActiveView());

function setFiles(files, { announce = true } = {}) {
  runner.supersedeActive();
  currentFiles = Array.isArray(files) ? files.filter(Boolean) : [];
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFiles.length
    ? currentFiles.map((f) => `${f.name} (${f.size.toLocaleString()} B)`).join(" · ")
    : "";
  $("fileInfo").hidden = !currentFiles.length;
  $("runButton").disabled = !currentFiles.length;
  progress.reset(currentFiles.length ? "Ready" : "Drag and drop files");
  if (currentFiles.length) {
    preview.load(currentFiles, { kind: "singlecell", actionLabel: "Explore atlas" });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFiles);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFiles.length) throw new Error("Load a single-cell MatrixMarket bundle or TSV table first.");
  const runFiles = [...currentFiles];
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Loading ${runFiles.length} single-cell file(s)…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker(
      { files: runFiles, options: params },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const clustersCsvText = serializeDelimited(
      ["cluster", "cellCount", "meanUmi", "meanDetectedGenes", "meanMitoPct", "topMarker"],
      result.clusters.map((c) => [c.name, c.cellCount, c.meanUmi.toFixed(3), c.meanDetectedGenes.toFixed(2), c.meanMitoPct.toFixed(2), c.topMarker]),
      ",",
    );
    const markersCsvText = serializeDelimited(
      ["cluster", "gene", "meanIn", "meanOut", "pctExpressing", "welchT"],
      result.markers.map((m) => [
        m.cluster,
        m.gene,
        m.meanIn.toFixed(4),
        m.meanOut.toFixed(4),
        m.pctIn.toFixed(2),
        Number.isFinite(m.tStat) ? m.tStat.toFixed(3) : "",
      ]),
      ",",
    );
    const clustersCsv = new File([clustersCsvText], "cell_atlas_clusters.csv", { type: "text/csv" });
    const markersCsv = new File([markersCsvText], "cell_atlas_markers.csv", { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFiles.map((f) => f.name).join(", "),
      parameters: params,
      summary: {
        nCells: result.nCells,
        nGenes: result.nGenes,
        nnz: result.nnz,
        clusterCount: result.clusters.length,
        selectedGene: result.selectedGene,
        topMarkersByCluster: Object.fromEntries(result.clusters.map((c) => [c.name, c.topMarker])),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], "cell_atlas_summary.json", { type: "application/json" });

    currentRun = { result, params, files: {} };
    activeView = "embedding";
    toolbar.setActive("embedding");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], "cell_atlas_embedding.png", { type: "image/png" });

    currentRun = {
      result,
      params,
      files: {
        clustersCsv: { description: "Cluster summary (CSV)", viewable: true, view: "report", file: clustersCsv },
        markersCsv: { description: "Top markers (CSV)", viewable: true, view: "report", file: markersCsv },
        plot: { description: "Embedding plot (PNG)", viewable: true, view: "embedding", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const warnTag = result.warnings?.length ? ` · Notice: ${result.warnings[0]}` : "";
    const doneMsg = `Atlas ready · ${result.nCells.toLocaleString()} cells · ${result.clusters.length} clusters · ${result.selectedGene}${warnTag}`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "clustersCsv", file: clustersCsv },
        { role: "markersCsv", file: markersCsv },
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
      progress.reset(currentFiles.length ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      $("runButton").disabled = !currentFiles.length;
    }
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  runner.cancelActive();
};

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setFiles(files, { announce: true });
  status(`Loaded ${files.length} file(s)`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setFiles([], { announce: false });
});

const exampleControl = createExampleSelector({
  examples,
  footerStatus: true,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: runner.exampleLoader({
    progress,
    runButton: $("runButton"),
    hasInput: () => currentFiles.length,
    applyFiles(files) {
      setFiles(files, { announce: true });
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
    explore: async ({ inputs, parameters, signal }) => {
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing single-cell dataset files");
      const params = normalizeParams(parameters);
      $("colorBySelect").value = params.colorBy;
      $("geneInput").value = params.selectedGene;
      setFiles(ds, { announce: true });
      return runAnalysis(signal, params);
    },
  },
  reset: () => {
    exampleControl.cancel();
    setFiles([], { announce: true });
  },
});

window.addEventListener("pagehide", (event) => {
  preview.cancel();
  exampleControl.cancel();
  if (event.persisted) {
    runner.cancelActive();
  } else {
    runner.supersedeActive();
    stopHover();
    exampleControl.destroy();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});
