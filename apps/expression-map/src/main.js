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
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawExpressionHeatmap, drawSamplePca } from "@neurodesk/genomics-core/plots-wave2";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "expression-map";
const APP_TITLE = "Expression Map";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Clustered expression heatmaps and sample PCA in your browser",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "heatmap", label: "Heatmap", active: true },
    { id: "pca", label: "Sample PCA" },
    { id: "report", label: "Loadings" },
  ],
  viewsLabel: "Expression Map view",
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
let currentMetaFile = null;
let metaFromExample = false;
const exampleMetaFiles = new WeakSet();
let currentRun = null;
let activeView = "heatmap";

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
  const norm = raw.normalization ?? $("normSelect").value;
  const topRaw = raw.topGenes !== undefined ? Number(raw.topGenes) : Number($("topGenes").value);
  const scale = raw.scaleRows ?? $("scaleSelect").value;
  const linkage = raw.linkage ?? $("linkageSelect").value;
  return {
    normalization: ["log2cpm", "log2", "none"].includes(norm) ? norm : "log2cpm",
    topGenes: Number.isFinite(topRaw) ? Math.max(5, Math.min(500, Math.round(topRaw))) : 50,
    scaleRows: ["zscore", "none"].includes(scale) ? scale : "zscore",
    linkage: ["average", "complete"].includes(linkage) ? linkage : "average",
  };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const pc1 = (result.pca.varianceExplained[0] ?? 0).toFixed(1);
  const pc2 = (result.pca.varianceExplained[1] ?? 0).toFixed(1);
  const cards = renderStatCards([
    { label: "Genes parsed", value: result.totalGenes.toLocaleString() },
    { label: "Samples", value: String(result.totalSamples) },
    { label: "PC1 variance", value: `${pc1}%` },
    { label: "PC2 variance", value: `${pc2}%` },
    { label: "Normalization", value: result.normalization },
    { label: "Skipped rows", value: String(result.skippedRows) },
  ]);
  const sampleTable = renderDataTable(
    ["Sample", "Group", "PC1", "PC2", "Library size"],
    result.pca.scores.map((s, idx) => [
      s.sample,
      s.group,
      s.pc1.toFixed(3),
      s.pc2.toFixed(3),
      Math.round(result.librarySizes[idx] || 0).toLocaleString(),
    ]),
    { numericColumns: new Set([2, 3, 4]) },
  );
  const pc1Loadings = result.pca.topLoadings[0] || [];
  const loadTable = renderDataTable(
    ["Gene", "PC1 loading"],
    pc1Loadings.map((l) => [l.gene, l.loading.toFixed(4)]),
    { numericColumns: new Set([1]) },
  );
  return `${warningsHtml}${cards}<h3>Sample PCA Scores</h3>${sampleTable}<h3>Top PC1 Gene Loadings</h3>${loadTable}<p class="nd-hint">For research use only; exploratory clustering and PCA only.</p>`;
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
      $("viewerSecondary").textContent = pv.secondaryText || (currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "");
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "";
    return;
  }

  const { result } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else if (activeView === "pca") {
    drawSamplePca(canvas, result, { palette });
  } else {
    drawExpressionHeatmap(canvas, result, {
      colorScale: result.scaleRows === "zscore" ? "diverging" : "sequential",
      palette,
    });
  }

  const pc1 = (result.pca.varianceExplained[0] ?? 0).toFixed(1);
  const pc2 = (result.pca.varianceExplained[1] ?? 0).toFixed(1);
  const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
  $("viewerPrimary").textContent = `${result.heatmap.genes.length} genes × ${result.totalSamples} samples · PC1 ${pc1}% · PC2 ${pc2}%`;
  $("viewerSecondary").textContent = `${warnTag}${result.normalization} · ${result.scaleRows} · ${result.linkage} linkage`;
}

const stopHover = bindCanvasHoverInspector($("canvas"), {
  targetEl: $("viewerSecondary"),
  getIdleText: () => {
    if (!currentRun?.result) {
      if (preview.hasPreview()) return preview.getState().secondaryText || (currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "");
      return currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "";
    }
    const { result } = currentRun;
    const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
    return `${warnTag}${result.normalization} · ${result.scaleRows} · ${result.linkage} linkage`;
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

function updateInputUi() {
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("metaInfo").textContent = currentMetaFile ? `${currentMetaFile.name} (${currentMetaFile.size.toLocaleString()} B)` : "";
  $("metaInfo").hidden = !currentMetaFile;
  $("runButton").disabled = !currentFile;
}

function announceMeta(file, { restoreWithUndo = false } = {}) {
  const el = $("metadataInput");
  if (!el || typeof CustomEvent !== "function") return;
  const detail = { files: file ? [file] : [] };
  if (restoreWithUndo) detail.restoreWithUndo = true;
  el.dispatchEvent(new CustomEvent("nd-files", {
    detail,
    bubbles: true,
  }));
}

function setInputs(file, metaFile, { announcePrimary = true, announceSecondary = false, restoreSecondaryWithUndo = false, fromExample = false } = {}) {
  runner.supersedeActive();
  currentFile = file ?? null;
  currentMetaFile = metaFile ?? null;
  if (fromExample && currentMetaFile) exampleMetaFiles.add(currentMetaFile);
  metaFromExample = Boolean(currentMetaFile && (fromExample || exampleMetaFiles.has(currentMetaFile)));
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  updateInputUi();
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile || currentMetaFile) {
    void preview.load(currentFile ? [currentFile] : [], {
      kind: "counts-design",
      secondaryFiles: currentMetaFile ? [currentMetaFile] : [],
      actionLabel: "Analyze expression",
      missingNote: !currentFile && currentMetaFile ? "Drop an expression matrix (.tsv or .csv) to analyze." : "",
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announcePrimary) runner.announceFiles(currentFile ? [currentFile] : []);
  if (announceSecondary) announceMeta(currentMetaFile, { restoreWithUndo: restoreSecondaryWithUndo });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load an expression matrix TSV or CSV first.");
  const runFile = currentFile;
  const runMeta = currentMetaFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Clustering ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ file: runFile, metadataFile: runMeta, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runFile.name.replace(/\.(?:tsv|csv|txt)(?:\.gz)?$/i, "") || "expression";
    const pcaCsv = serializeDelimited(
      ["sample", "group", "pc1", "pc2", "pc3"],
      result.pca.scores.map((s) => [s.sample, s.group, s.pc1.toFixed(6), s.pc2.toFixed(6), s.pc3.toFixed(6)]),
      ",",
    );
    const pcaFile = new File([pcaCsv], `${stem}_pca_scores.csv`, { type: "text/csv" });
    const heatTsv = serializeDelimited(
      ["gene", ...result.heatmap.samples],
      result.heatmap.genes.map((g, ri) => [g, ...result.heatmap.values[ri].map((v) => v.toFixed(4))]),
      "\t",
    );
    const matrixFile = new File([heatTsv], `${stem}_clustered_matrix.tsv`, { type: "text/tab-separated-values" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runMeta ? `${runFile.name}, ${runMeta.name}` : runFile.name,
      parameters: params,
      summary: {
        totalGenes: result.totalGenes,
        totalSamples: result.totalSamples,
        heatmapGenes: result.heatmap.genes.length,
        normalization: result.normalization,
        pc1VariancePercent: Number((result.pca.varianceExplained[0] ?? 0).toFixed(2)),
        pc2VariancePercent: Number((result.pca.varianceExplained[1] ?? 0).toFixed(2)),
        metadataMatched: result.metadata?.matchedCount ?? 0,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "heatmap";
    toolbar.setActive("heatmap");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_heatmap.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        pcaScores: { description: "Sample PCA scores (CSV)", viewable: true, view: "pca", file: pcaFile },
        matrix: { description: "Clustered matrix (TSV)", viewable: true, view: "heatmap", file: matrixFile },
        plot: { description: "Heatmap image (PNG)", viewable: true, view: "heatmap", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const doneMsg = `Expression ready · ${result.totalGenes} genes · ${result.totalSamples} samples · PC1 ${(result.pca.varianceExplained[0] ?? 0).toFixed(1)}%`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "pcaScores", file: pcaFile },
        { role: "matrix", file: matrixFile },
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

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  if (files.length >= 2) {
    const looksLikeMeta = (f) => /(?:meta|design|sample|coldata|pheno|annot|sheet)/i.test(f.name || "");
    const looksLikeCounts = (f) => /(?:expr|count|matrix|gene|tpm|fpkm|cpm|rpkm)/i.test(f.name || "");
    let meta = files.find((f) => looksLikeMeta(f) && !looksLikeCounts(f)) ?? null;
    let counts = files.find((f) => looksLikeCounts(f) && f !== meta) ?? null;
    if (!counts) counts = files.find((f) => f !== meta) ?? files[0];
    if (!meta) meta = files.find((f) => f !== counts) ?? null;
    setInputs(counts, meta, { announcePrimary: true, announceSecondary: true, restoreSecondaryWithUndo: true, fromExample: false });
    const extra = files.length > 2 ? ` (${files.length - 2} extra ignored)` : "";
    status(`Loaded ${counts.name}${meta ? ` + ${meta.name}` : ""}${extra}`, false, "technical");
    return;
  }
  const clearExampleMeta = metaFromExample;
  const keepMeta = clearExampleMeta ? null : currentMetaFile;
  setInputs(files[0], keepMeta, { announcePrimary: true, announceSecondary: clearExampleMeta, restoreSecondaryWithUndo: clearExampleMeta });
  status(`Loaded ${files[0].name}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  const clearExampleMeta = metaFromExample;
  const keepMeta = clearExampleMeta ? null : currentMetaFile;
  setInputs(null, keepMeta, { announcePrimary: false, announceSecondary: clearExampleMeta, restoreSecondaryWithUndo: clearExampleMeta });
});

$("metadataInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setInputs(currentFile, files[0], { announcePrimary: false, announceSecondary: true, fromExample: false });
  status(`Attached metadata ${files[0].name}`, false, "technical");
});

$("metadataInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setInputs(currentFile, null, { announcePrimary: false, announceSecondary: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (!files.length) throw new Error("Example returned no files");
    setInputs(files[0], files[1] ?? null, { announcePrimary: true, announceSecondary: true, fromExample: true });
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
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing dataset matrix");
      const meta = (inputs.metadata ?? [])[0] ?? null;
      setInputs(ds[0], meta);
      const params = normalizeParams(parameters);
      $("normSelect").value = params.normalization;
      $("topGenes").value = String(params.topGenes);
      $("scaleSelect").value = params.scaleRows;
      $("linkageSelect").value = params.linkage;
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
    runner.supersedeActive();
    stopHover();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});

export default Object.freeze({ workspace, toolbar, log, info, results });
