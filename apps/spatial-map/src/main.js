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
import { drawSpatialPlot } from "@neurodesk/genomics-core/plots-wave3";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "spatial-map";
const APP_TITLE = "Spatial Map";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore spatial expression and tissue coordinates locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "tissue", label: "Tissue Map", active: true },
    { id: "domains", label: "Domain Summary" },
    { id: "report", label: "Spatial Genes" },
  ],
  viewsLabel: "Spatial Map view",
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

let currentCoordsFile = null;
let currentCountsFile = null;
let countsFromExample = false;
const exampleCountsFiles = new WeakSet();
let currentRun = null;
let activeView = "tissue";

const preview = createInputPreviewController({
  onUpdate: () => renderActiveView(),
});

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
  if (!["gene", "domain"].includes(colorBy)) throw new Error(`Unsupported colorBy "${colorBy}".`);
  const selectedGene = raw.selectedGene !== undefined ? String(raw.selectedGene).trim() : $("geneInput").value.trim();
  const kNeighbors = raw.kNeighbors !== undefined ? Number(raw.kNeighbors) : Number($("kNeighbors").value);
  if (!Number.isFinite(kNeighbors) || kNeighbors < 2 || kNeighbors > 30) throw new Error("Neighbors (k) must be between 2 and 30.");
  return { colorBy, selectedGene, kNeighbors: Math.round(kNeighbors) };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "In-tissue spots", value: result.nSpots.toLocaleString() },
    { label: "Genes", value: result.nGenes.toLocaleString() },
    { label: "Domains", value: String(result.domains.length) },
    { label: "Selected gene", value: result.selectedGene },
    { label: "Moran's I", value: Number.isFinite(result.moransI) ? result.moransI.toFixed(4) : "—" },
    { label: "Moran z-score", value: Number.isFinite(result.moranZ) ? result.moranZ.toFixed(2) : "—" },
  ]);
  const domainTable = renderDataTable(
    ["Domain", "Spots", "Mean expr", "Median expr", "% positive"],
    result.domains.map((d) => [
      d.domain,
      d.spotCount.toLocaleString(),
      d.meanExpr.toFixed(3),
      d.medianExpr.toFixed(3),
      `${d.pctPositive.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  const geneTable = renderDataTable(
    ["Gene", "Moran's I", "z-score", "Mean expr", "% positive"],
    result.spatialGenes.map((g) => [
      g.gene,
      Number.isFinite(g.moransI) ? g.moransI.toFixed(4) : "—",
      Number.isFinite(g.zScore) ? g.zScore.toFixed(2) : "—",
      g.meanExpr.toFixed(3),
      `${g.pctPositive.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  return `${warningsHtml}${cards}<h3>Domain Summary (${escapeHtml(result.selectedGene)})</h3>${domainTable}<h3>Spatially Autocorrelated Genes (k = ${result.kNeighbors})</h3>${geneTable}<p class="nd-hint">For research use only; exploratory spatial transcriptomics analysis only.</p>`;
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
      $("viewerPrimary").textContent = pv.primaryText || (currentCoordsFile ? currentCoordsFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentCountsFile ? `Expression: ${currentCountsFile.name}` : "");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentCoordsFile ? currentCoordsFile.name : "";
    $("viewerSecondary").textContent = currentCountsFile ? `Expression: ${currentCountsFile.name}` : "";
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
    drawSpatialPlot(canvas, result, {
      mode: activeView === "domains" ? "domains" : "tissue",
      colorBy: $("colorBySelect").value || params.colorBy,
      palette,
    });
  }

  const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
  $("viewerPrimary").textContent = `${result.nSpots.toLocaleString()} spots · ${result.selectedGene} · Moran's I ${Number.isFinite(result.moransI) ? result.moransI.toFixed(3) : "—"}`;
  $("viewerSecondary").textContent = `${warnTag}${result.domains.length} domain(s) · ${result.nGenes.toLocaleString()} gene(s)`;
}

const stopHover = bindCanvasHoverInspector($("canvas"), {
  targetEl: $("viewerSecondary"),
  getIdleText: () => {
    if (currentRun?.result) {
      const { result } = currentRun;
      const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
      return `${warnTag}${result.domains.length} domain(s) · ${result.nGenes.toLocaleString()} gene(s)`;
    }
    if (preview.hasPreview()) {
      const pv = preview.getState();
      if (pv.secondaryText) return pv.secondaryText;
    }
    return currentCountsFile ? `Expression: ${currentCountsFile.name}` : "";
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

$("colorBySelect").addEventListener("change", () => renderActiveView());

function updateInputUi() {
  $("fileInfo").textContent = currentCoordsFile ? `${currentCoordsFile.name} (${currentCoordsFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentCoordsFile;
  $("countsInfo").textContent = currentCountsFile ? `${currentCountsFile.name} (${currentCountsFile.size.toLocaleString()} B)` : "";
  $("countsInfo").hidden = !currentCountsFile;
  $("runButton").disabled = !currentCoordsFile;
}

function announceCounts(file, { restoreWithUndo = false } = {}) {
  const el = $("maskInput");
  if (!el || typeof CustomEvent !== "function") return;
  const detail = { files: file ? [file] : [] };
  if (restoreWithUndo) detail.restoreWithUndo = true;
  el.dispatchEvent(new CustomEvent("nd-files", { detail, bubbles: true }));
}

function setInputs(coordsFile, countsFile, { announcePrimary = true, announceSecondary = false, restoreSecondaryWithUndo = false, fromExample = false } = {}) {
  runner.supersedeActive();
  currentCoordsFile = coordsFile ?? null;
  currentCountsFile = countsFile ?? null;
  if (fromExample && currentCountsFile) exampleCountsFiles.add(currentCountsFile);
  countsFromExample = Boolean(currentCountsFile && (fromExample || exampleCountsFiles.has(currentCountsFile)));
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  updateInputUi();
  progress.reset(currentCoordsFile ? "Ready" : "Drag and drop files");
  if (currentCoordsFile || currentCountsFile) {
    preview.load(currentCoordsFile ? [currentCoordsFile] : [], {
      kind: "spatial",
      secondaryFiles: currentCountsFile ? [currentCountsFile] : [],
      actionLabel: "Map spatial tissue",
      missingNote: !currentCoordsFile ? "Attach a spatial spot coordinates TSV/CSV file to map tissue." : "",
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announcePrimary) runner.announceFiles(currentCoordsFile ? [currentCoordsFile] : []);
  if (announceSecondary) announceCounts(currentCountsFile, { restoreWithUndo: restoreSecondaryWithUndo });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentCoordsFile) throw new Error("Load a spatial spot coordinates TSV/CSV file first.");
  const runCoords = currentCoordsFile;
  const runCounts = currentCountsFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Mapping ${runCoords.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker(
      { coordsFile: runCoords, countsFile: runCounts, options: params },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runCoords.name.replace(/\.(?:tsv|csv|txt)(?:\.gz)?$/i, "") || "spatial";
    const domainsCsvText = serializeDelimited(
      ["domain", "spotCount", "meanExpr", "medianExpr", "pctPositive"],
      result.domains.map((d) => [d.domain, d.spotCount, d.meanExpr.toFixed(4), d.medianExpr.toFixed(4), d.pctPositive.toFixed(2)]),
      ",",
    );
    const genesCsvText = serializeDelimited(
      ["gene", "moransI", "zScore", "meanExpr", "pctPositive"],
      result.spatialGenes.map((g) => [
        g.gene,
        Number.isFinite(g.moransI) ? g.moransI.toFixed(5) : "",
        Number.isFinite(g.zScore) ? g.zScore.toFixed(3) : "",
        g.meanExpr.toFixed(4),
        g.pctPositive.toFixed(2),
      ]),
      ",",
    );
    const domainsCsv = new File([domainsCsvText], `${stem}_domains.csv`, { type: "text/csv" });
    const genesCsv = new File([genesCsvText], `${stem}_spatial_genes.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runCounts ? `${runCoords.name}, ${runCounts.name}` : runCoords.name,
      parameters: params,
      summary: {
        nSpots: result.nSpots,
        nGenes: result.nGenes,
        selectedGene: result.selectedGene,
        moransI: Number.isFinite(result.moransI) ? Number(result.moransI.toFixed(5)) : null,
        moranZ: Number.isFinite(result.moranZ) ? Number(result.moranZ.toFixed(3)) : null,
        domainCount: result.domains.length,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_spatial_summary.json`, { type: "application/json" });

    currentRun = { result, params, files: {} };
    activeView = "tissue";
    toolbar.setActive("tissue");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_tissue.png`, { type: "image/png" });

    currentRun = {
      result,
      params,
      files: {
        domainsCsv: { description: "Domain summary (CSV)", viewable: true, view: "domains", file: domainsCsv },
        genesCsv: { description: "Spatial genes (CSV)", viewable: true, view: "report", file: genesCsv },
        plot: { description: "Tissue map (PNG)", viewable: true, view: "tissue", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const doneMsg = `Spatial ready · ${result.nSpots} spots · ${result.selectedGene} · Moran's I ${Number.isFinite(result.moransI) ? result.moransI.toFixed(3) : "—"}`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "domainsCsv", file: domainsCsv },
        { role: "genesCsv", file: genesCsv },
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
      progress.reset(currentCoordsFile ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      $("runButton").disabled = !currentCoordsFile;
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
  if (files.length >= 2) {
    const looksLikeCounts = (f) => /(?:expr|count|matrix|gene)/i.test(f.name || "");
    const looksLikeCoords = (f) => /(?:coord|spot|pos|tissue)/i.test(f.name || "");
    let coords = files.find((f) => looksLikeCoords(f) && !looksLikeCounts(f)) ?? null;
    let counts = files.find((f) => looksLikeCounts(f) && f !== coords) ?? null;
    if (!coords) coords = files.find((f) => f !== counts) ?? files[0];
    if (!counts) counts = files.find((f) => f !== coords) ?? null;
    setInputs(coords, counts, { announcePrimary: true, announceSecondary: true, fromExample: false });
    status(`Loaded ${coords.name}${counts ? ` + ${counts.name}` : ""}`, false, "technical");
    return;
  }
  const clearExCounts = countsFromExample;
  const keepCounts = clearExCounts ? null : currentCountsFile;
  setInputs(files[0], keepCounts, { announcePrimary: true, announceSecondary: clearExCounts, restoreSecondaryWithUndo: clearExCounts });
  status(`Loaded ${files[0].name}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  const clearExCounts = countsFromExample;
  const keepCounts = clearExCounts ? null : currentCountsFile;
  setInputs(null, keepCounts, { announcePrimary: false, announceSecondary: clearExCounts, restoreSecondaryWithUndo: clearExCounts });
});

$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setInputs(currentCoordsFile, files[0], { announcePrimary: false, announceSecondary: true, fromExample: false });
  status(`Attached expression ${files[0].name}`, false, "technical");
});

$("maskInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setInputs(currentCoordsFile, null, { announcePrimary: false, announceSecondary: false });
});

const exampleControl = createExampleSelector({
  examples,
  footerStatus: true,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: runner.exampleLoader({
    progress,
    runButton: $("runButton"),
    hasInput: () => currentCoordsFile,
    applyFiles(files) {
      setInputs(files[0], files[1] ?? null, { announcePrimary: true, announceSecondary: true, fromExample: true });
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
    map: async ({ inputs, parameters, signal }) => {
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing spatial coordinates input");
      const mask = inputs.mask?.[0] ?? null;
      const params = normalizeParams(parameters);
      $("colorBySelect").value = params.colorBy;
      $("geneInput").value = params.selectedGene;
      $("kNeighbors").value = String(params.kNeighbors);
      setInputs(ds[0], mask, { announcePrimary: true, announceSecondary: true });
      return runAnalysis(signal, params);
    },
  },
  reset: () => {
    exampleControl.cancel();
    setInputs(null, null, { announcePrimary: true, announceSecondary: true });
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
