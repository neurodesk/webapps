import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  ProgressManager,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { sendHandoff } from "@neurodesk/webapp-components/handoff";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawDePlot } from "@neurodesk/genomics-core/plots-wave4";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController, createHandoffActions } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "expression-de";
const APP_TITLE = "Expression DE";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Differential gene expression from raw counts locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "volcano", label: "Volcano", active: true },
    { id: "ma", label: "MA Plot" },
    { id: "report", label: "Top Genes" },
  ],
  viewsLabel: "Expression DE view",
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

let currentCountsFile = null;
let currentDesignFile = null;
let designFromExample = false;
const exampleDesignFiles = new WeakSet();
let currentRun = null;
let activeView = "volcano";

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

const preview = createInputPreviewController({
  onUpdate: () => {
    if (!currentRun) renderActiveView();
  },
});

function csvCell(v, { text = false } = {}) {
  let s = String(v ?? "");
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function buildDeCsv(result) {
  const header = "gene,baseMean,log2FoldChange,lfcSE,stat,pvalue,padj,direction";
  const rows = result.genes.map((g) => [
    csvCell(g.gene, { text: true }),
    csvCell(g.baseMean.toFixed(4)),
    csvCell(g.log2FoldChange.toFixed(6)),
    csvCell(g.lfcSE.toFixed(6)),
    csvCell(g.stat.toFixed(6)),
    csvCell(g.pvalue.toExponential(6)),
    csvCell(g.padj.toExponential(6)),
    csvCell(g.direction, { text: true }),
  ].join(","));
  return `${[header, ...rows].join("\n")}\n`;
}

function formatPval(p) {
  if (!Number.isFinite(p)) return "—";
  return p < 1e-3 ? p.toExponential(2) : p.toFixed(4);
}

function normalizeParams(raw = {}) {
  const normalization = raw.normalization !== undefined ? String(raw.normalization) : $("normalization").value;
  const fdrThreshold = raw.fdrThreshold !== undefined ? Number(raw.fdrThreshold) : Number($("fdrThreshold").value);
  const lfcThreshold = raw.lfcThreshold !== undefined ? Number(raw.lfcThreshold) : Number($("lfcThreshold").value);
  const minTotalCount = raw.minTotalCount !== undefined ? Number(raw.minTotalCount) : Number($("minTotalCount").value);
  const groupColumn = raw.groupColumn !== undefined ? String(raw.groupColumn).trim() : $("groupColumn").value.trim();
  const controlGroup = raw.controlGroup !== undefined ? String(raw.controlGroup).trim() : $("controlGroup").value.trim();
  const treatedGroup = raw.treatedGroup !== undefined ? String(raw.treatedGroup).trim() : $("treatedGroup").value.trim();
  if (normalization !== "median-of-ratios" && normalization !== "cpm") {
    throw new Error("Normalization must be 'median-of-ratios' or 'cpm'.");
  }
  if (!Number.isFinite(fdrThreshold) || fdrThreshold <= 0 || fdrThreshold > 0.5) {
    throw new Error("FDR cutoff must be between 0.0001 and 0.5.");
  }
  if (!Number.isFinite(lfcThreshold) || lfcThreshold < 0 || lfcThreshold > 10) {
    throw new Error("|log2FC| threshold must be between 0 and 10.");
  }
  if (!Number.isFinite(minTotalCount) || minTotalCount < 0 || minTotalCount > 10000) {
    throw new Error("Min total count must be between 0 and 10000.");
  }
  return {
    normalization,
    fdrThreshold,
    lfcThreshold,
    minTotalCount: Math.round(minTotalCount),
    groupColumn,
    controlGroup,
    treatedGroup,
  };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Contrast", value: result.contrastLabel },
    { label: "Tested genes", value: `${result.testedGeneCount.toLocaleString()} / ${result.totalInputGenes.toLocaleString()}` },
    { label: "Up-regulated", value: result.upRegulated.toLocaleString() },
    { label: "Down-regulated", value: result.downRegulated.toLocaleString() },
    { label: "Prior df (d₀)", value: Number.isFinite(result.priorDf) ? result.priorDf.toFixed(2) : "∞" },
    { label: "Normalization", value: result.normalization },
  ]);

  const sampleTable = renderDataTable(
    ["Sample", "Group", "Library size", "Size factor"],
    result.samples.map((s) => [
      s.sample,
      s.group,
      Math.round(s.librarySize).toLocaleString(),
      s.sizeFactor.toFixed(3),
    ]),
    { numericColumns: new Set([2, 3]) },
  );

  const topGenes = result.genes.slice(0, 150);
  const geneTable = renderDataTable(
    ["Gene", "Direction", "log2FC", "SE", "baseMean", "t-stat", "p-value", "FDR (padj)"],
    topGenes.map((g) => [
      g.gene,
      g.direction,
      g.log2FoldChange.toFixed(3),
      g.lfcSE.toFixed(3),
      g.baseMean.toFixed(1),
      g.stat.toFixed(2),
      formatPval(g.pvalue),
      formatPval(g.padj),
    ]),
    { numericColumns: new Set([2, 3, 4, 5, 6, 7]) },
  );

  return `${warningsHtml}${cards}<h3>Sample Size Factors (${result.samples.length})</h3>${sampleTable}<h3>Top Differential Genes (${topGenes.length} of ${result.genes.length.toLocaleString()})</h3>${geneTable}<p class="nd-hint">For research use only; not validated for clinical diagnostic use.</p>`;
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
      $("viewerPrimary").textContent = pv.primaryText || (currentCountsFile ? currentCountsFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentDesignFile ? `Design: ${currentDesignFile.name}` : "");
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentCountsFile ? currentCountsFile.name : "";
    $("viewerSecondary").textContent = currentDesignFile ? `Design: ${currentDesignFile.name}` : "";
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
    drawDePlot(canvas, result, { mode: activeView === "ma" ? "ma" : "volcano", palette });
  }

  const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
  $("viewerPrimary").textContent = `${result.contrastLabel} · ${result.upRegulated} up · ${result.downRegulated} down (FDR ≤ ${result.fdrThreshold}, |log2FC| ≥ ${result.lfcThreshold})`;
  $("viewerSecondary").textContent = `${warnTag}${result.testedGeneCount.toLocaleString()} tested · ${result.normalization} · d₀ = ${Number.isFinite(result.priorDf) ? result.priorDf.toFixed(1) : "∞"}`;
}

function currentIdleSecondary() {
  if (!currentRun?.result) {
    if (preview.hasPreview()) return preview.getState().secondaryText || (currentDesignFile ? `Design: ${currentDesignFile.name}` : "");
    return currentDesignFile ? `Design: ${currentDesignFile.name}` : "";
  }
  const { result } = currentRun;
  const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
  return `${warnTag}${result.testedGeneCount.toLocaleString()} tested · ${result.normalization} · d₀ = ${Number.isFinite(result.priorDf) ? result.priorDf.toFixed(1) : "∞"}`;
}

const stopHover = bindCanvasHoverInspector($("canvas"), {
  targetEl: $("viewerSecondary"),
  getIdleText: currentIdleSecondary,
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

const handoffActions = createHandoffActions({
  container: $("handoffActions"),
  source: { app: APP_ID, title: APP_TITLE },
  sendHandoff,
  progress,
  onStatus: status,
  runButton: $("runButton"),
  isAnalysisRunning: () => runner.isRunning,
  actions: [
    {
      target: "volcano",
      targetTitle: "Volcano Plot",
      label: "Open DE CSV in Volcano Plot",
      getFiles: () => [currentRun?.files?.deTableCsv?.file].filter(Boolean),
    },
  ],
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

function updateInputUi() {
  $("fileInfo").textContent = currentCountsFile
    ? `${currentCountsFile.name} (${currentCountsFile.size.toLocaleString()} B)`
    : "";
  $("fileInfo").hidden = !currentCountsFile;
  $("designInfo").textContent = currentDesignFile
    ? `${currentDesignFile.name} (${currentDesignFile.size.toLocaleString()} B)`
    : "";
  $("designInfo").hidden = !currentDesignFile;
  $("runButton").disabled = !(currentCountsFile && currentDesignFile);
}

function announceDesign(file, { restoreWithUndo = false } = {}) {
  const el = $("maskInput");
  if (!el || typeof CustomEvent !== "function") return;
  const detail = { files: file ? [file] : [] };
  if (restoreWithUndo) detail.restoreWithUndo = true;
  el.dispatchEvent(new CustomEvent("nd-files", { detail, bubbles: true }));
}

function setInputs(countsFile, designFile, { announcePrimary = true, announceSecondary = false, restoreSecondaryWithUndo = false, fromExample = false } = {}) {
  runner.supersedeActive();
  currentCountsFile = countsFile ?? null;
  currentDesignFile = designFile ?? null;
  if (fromExample && currentDesignFile) exampleDesignFiles.add(currentDesignFile);
  designFromExample = Boolean(currentDesignFile && (fromExample || exampleDesignFiles.has(currentDesignFile)));
  currentRun = null;
  handoffActions.cancel();
  results.render();
  handoffActions.render();
  $("outputSection").open = false;
  updateInputUi();
  progress.reset(currentCountsFile && currentDesignFile ? "Ready" : "Drag and drop files");
  if (currentCountsFile || currentDesignFile) {
    const missingNote = currentCountsFile && !currentDesignFile
      ? "Attach a sample design table (.tsv or .csv) to run DE."
      : !currentCountsFile && currentDesignFile
        ? "Attach a gene count matrix (.tsv or .csv) to run DE."
        : "";
    void preview.load(currentCountsFile ? [currentCountsFile] : [], {
      kind: "counts-design",
      secondaryFiles: currentDesignFile ? [currentDesignFile] : [],
      actionLabel: "Run DE analysis",
      missingNote,
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announcePrimary) runner.announceFiles(currentCountsFile ? [currentCountsFile] : []);
  if (announceSecondary) announceDesign(currentDesignFile, { restoreWithUndo: restoreSecondaryWithUndo });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentCountsFile) throw new Error("Load a gene count matrix (.tsv or .csv) first.");
  if (!currentDesignFile) throw new Error("Load a sample design table (.tsv or .csv) first.");
  const runCounts = currentCountsFile;
  const runDesign = currentDesignFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  handoffActions.setBusy(true);
  $("runButton").disabled = true;
  progress.begin(`Analyzing ${runCounts.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker(
      { countsFile: runCounts, designFile: runDesign, options: params },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runCounts.name.replace(/\.(?:tsv|csv|txt)(?:\.gz)?$/i, "") || "expression_de";
    const csvFile = new File([buildDeCsv(result)], `${stem}_de_results.csv`, { type: "text/csv" });

    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: `${runCounts.name} + ${runDesign.name}`,
      parameters: params,
      summary: {
        contrastLabel: result.contrastLabel,
        normalization: result.normalization,
        totalInputGenes: result.totalInputGenes,
        testedGeneCount: result.testedGeneCount,
        filteredLowCount: result.filteredLowCount,
        upRegulated: result.upRegulated,
        downRegulated: result.downRegulated,
        priorDf: Number.isFinite(result.priorDf) ? Number(result.priorDf.toFixed(4)) : null,
        priorVar: Number(result.priorVar.toFixed(6)),
        samples: result.samples,
        topGenes: result.genes.slice(0, 20),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_de_summary.json`, { type: "application/json" });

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
        deTableCsv: { description: "DE results table (CSV)", viewable: true, view: "report", file: csvFile },
        plot: { description: "Volcano plot (PNG)", viewable: true, view: "volcano", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    handoffActions.render();
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const doneMsg = `${result.contrastLabel}: ${result.upRegulated} up, ${result.downRegulated} down (${result.testedGeneCount.toLocaleString()} tested)`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "deTableCsv", file: csvFile },
        { role: "plot", file: plotFile },
        { role: "summary", file: summaryFile },
      ],
      provenance,
    };
  } catch (error) {
    if (run.isOwner()) {
      currentRun = null;
      results.render();
      handoffActions.render();
      $("outputSection").open = false;
      if (error?.name !== "AbortError") {
        preview.suppress();
      } else if (previewWasLoading) {
        void preview.reload();
      }
      renderActiveView();
      progress.reset(currentCountsFile && currentDesignFile ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      handoffActions.setBusy(false);
      $("runButton").disabled = !(currentCountsFile && currentDesignFile);
    }
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  handoffActions.cancel({ resetProgress: true });
  runner.cancelActive();
};

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  if (files.length >= 2) {
    const looksLikeCounts = (f) => /(?:counts?|matrix|expr|tpm|fpkm|reads)/i.test(f.name || "");
    const looksLikeDesign = (f) => !looksLikeCounts(f)
      && /(?:design|coldata|samplesheet|sample_sheet|metadata|meta|pheno|group|manifest|annot)/i.test(f.name || "");
    const design = files.find(looksLikeDesign)
      ?? (files.find(looksLikeCounts) ? files.find((f) => !looksLikeCounts(f)) : null)
      ?? (files[0].size < files[1].size ? files[0] : files[1]);
    const counts = files.find((f) => f !== design) ?? files[0];
    setInputs(counts, design, {
      announcePrimary: true,
      announceSecondary: true,
      restoreSecondaryWithUndo: true,
      fromExample: false,
    });
    status(`Loaded ${counts.name} + ${design.name}`, false, "technical");
    return;
  }
  const clearExDesign = designFromExample;
  const keepDesign = clearExDesign ? null : currentDesignFile;
  setInputs(files[0], keepDesign, { announcePrimary: true, announceSecondary: clearExDesign, restoreSecondaryWithUndo: clearExDesign });
  status(`Loaded ${files[0].name}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  const clearExDesign = designFromExample;
  const keepDesign = clearExDesign ? null : currentDesignFile;
  setInputs(null, keepDesign, { announcePrimary: false, announceSecondary: clearExDesign, restoreSecondaryWithUndo: clearExDesign });
});

$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setInputs(currentCountsFile, files[0], { announcePrimary: false, announceSecondary: true, fromExample: false });
  status(`Loaded design ${files[0].name}`, false, "technical");
});

$("maskInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setInputs(currentCountsFile, null, { announcePrimary: false, announceSecondary: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (files.length < 2) throw new Error("Example requires both counts and sample design files.");
    const counts = files.find((_, i) => example.files[i]?.role === "dataset") ?? files[0];
    const design = files.find((_, i) => example.files[i]?.role === "mask") ?? files[1];
    $("groupColumn").value = example.automation?.parameters?.groupColumn ?? "";
    $("controlGroup").value = example.automation?.parameters?.controlGroup ?? "";
    $("treatedGroup").value = example.automation?.parameters?.treatedGroup ?? "";
    setInputs(counts, design, { announcePrimary: true, announceSecondary: true, fromExample: true });
    status(`Ready · ${counts.name}`, false, "technical");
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
      const counts = inputs.dataset?.[0] ?? null;
      const design = inputs.mask?.[0] ?? null;
      if (!counts) throw new Error("Missing gene count matrix input");
      if (!design) throw new Error("Missing sample design table input");
      const params = normalizeParams(parameters);
      $("normalization").value = params.normalization;
      $("fdrThreshold").value = String(params.fdrThreshold);
      $("lfcThreshold").value = String(params.lfcThreshold);
      $("minTotalCount").value = String(params.minTotalCount);
      $("groupColumn").value = params.groupColumn;
      $("controlGroup").value = params.controlGroup;
      $("treatedGroup").value = params.treatedGroup;
      setInputs(counts, design, { announcePrimary: true, announceSecondary: true });
      return runAnalysis(signal, params);
    },
  },
  reset: () => {
    exampleControl.cancel();
    setInputs(null, null, { announcePrimary: true, announceSecondary: true });
  },
});

window.addEventListener("pagehide", (event) => {
  exampleControl.cancel();
  preview.cancel();
  handoffActions.onPageHide(event);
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
