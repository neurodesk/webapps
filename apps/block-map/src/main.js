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
import { drawSyntenyPlot } from "@neurodesk/genomics-core/plots-wave3";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, formatStatusWithNotice, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "block-map";
const APP_TITLE = "Block Map";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Visualize comparative genomic synteny blocks locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "dotplot", label: "Dotplot", active: true },
    { id: "ribbons", label: "Synteny Ribbons" },
    { id: "report", label: "Blocks" },
  ],
  viewsLabel: "Block Map view",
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
let activeView = "dotplot";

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

function normalizeParams(raw = {}) {
  const minMapq = raw.minMapq !== undefined ? Number(raw.minMapq) : Number($("minMapq").value);
  const minBlockLen = raw.minBlockLen !== undefined ? Number(raw.minBlockLen) : Number($("minBlockLen").value);
  const primaryOnly = raw.primaryOnly !== undefined ? Boolean(raw.primaryOnly) : $("primaryOnly").checked;
  if (!Number.isFinite(minMapq) || minMapq < 0 || minMapq > 60) throw new Error("Min MAPQ must be between 0 and 60.");
  if (!Number.isFinite(minBlockLen) || minBlockLen < 1) throw new Error("Min block length must be >= 1 bp.");
  return { minMapq: Math.round(minMapq), minBlockLen: Math.round(minBlockLen), primaryOnly };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Kept blocks", value: `${result.keptBlocks.toLocaleString()} / ${result.validLines.toLocaleString()}` },
    { label: "Weighted identity", value: `${result.weightedIdentity.toFixed(2)}%` },
    { label: "Inverted fraction", value: `${result.inversionPct.toFixed(1)}%` },
    { label: "Target contigs", value: String(result.targetContigs.length) },
    { label: "Query contigs", value: String(result.queryContigs.length) },
    { label: "Aligned block bp", value: result.totalBlockBp.toLocaleString() },
  ]);
  const table = renderDataTable(
    ["Target", "T start", "T end", "Strand", "Query", "Q start", "Q end", "Block bp", "Identity", "MAPQ"],
    result.blocks.slice(0, 200).map((b) => [
      b.tName,
      b.tStart.toLocaleString(),
      b.tEnd.toLocaleString(),
      b.strand,
      b.qName,
      b.qStart.toLocaleString(),
      b.qEnd.toLocaleString(),
      b.blockLen.toLocaleString(),
      `${(b.identity * 100).toFixed(2)}%`,
      b.mapq === 255 ? "Unavailable" : String(b.mapq),
    ]),
    { numericColumns: new Set([1, 2, 5, 6, 7, 8, 9]) },
  );
  return `${warningsHtml}${cards}<h3>Filtered Synteny Blocks (${Math.min(200, result.blocks.length)} of ${result.blocks.length.toLocaleString()})</h3>${table}<p class="nd-hint">For research use only; coordinates follow 0-based half-open PAF conventions.</p>`;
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
      $("viewerSecondary").textContent = pv.secondaryText || "";
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = "";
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
    drawSyntenyPlot(canvas, result, { mode: activeView === "ribbons" ? "ribbons" : "dotplot", palette });
  }

  $("viewerPrimary").textContent = `${result.keptBlocks.toLocaleString()} blocks · ${result.weightedIdentity.toFixed(2)}% identity · ${result.inversionPct.toFixed(1)}% inverted`;
  $("viewerSecondary").textContent = formatStatusWithNotice(
    `${result.targetContigs.length} target × ${result.queryContigs.length} query contigs`,
    result.warnings,
  );
}

const stopHover = bindCanvasHoverInspector($("canvas"), {
  targetEl: $("viewerSecondary"),
  getIdleText: () => {
    if (!currentRun?.result) return preview.hasPreview() ? preview.getState().secondaryText : "";
    const { result } = currentRun;
    return formatStatusWithNotice(
      `${result.targetContigs.length} target × ${result.queryContigs.length} query contigs`,
      result.warnings,
    );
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
    void preview.load([currentFile], { kind: "paf", actionLabel: "Plot synteny" });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a PAF alignment file first.");
  const runFile = currentFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Parsing ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker(
      { file: runFile, options: params },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runFile.name.replace(/\.paf(?:\.gz)?$/i, "") || "synteny";
    const tsvText = serializeDelimited(
      ["qName", "qLen", "qStart", "qEnd", "strand", "tName", "tLen", "tStart", "tEnd", "nMatch", "blockLen", "mapq", "identityPct", "tp"],
      result.blocks.map((b) => [
        b.qName, b.qLen, b.qStart, b.qEnd, b.strand,
        b.tName, b.tLen, b.tStart, b.tEnd, b.nMatch, b.blockLen, b.mapq, (b.identity * 100).toFixed(3), b.tp,
      ]),
      "\t",
    );
    const blocksTsv = new File([tsvText], `${stem}_blocks.tsv`, { type: "text/tab-separated-values" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
      parameters: params,
      summary: {
        validLines: result.validLines,
        keptBlocks: result.keptBlocks,
        targetContigs: result.targetContigs.length,
        queryContigs: result.queryContigs.length,
        weightedIdentity: Number(result.weightedIdentity.toFixed(3)),
        inversionPct: Number(result.inversionPct.toFixed(2)),
        totalBlockBp: result.totalBlockBp,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_synteny_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "dotplot";
    toolbar.setActive("dotplot");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_dotplot.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        blocksTsv: { description: "Filtered blocks (TSV)", viewable: true, view: "report", file: blocksTsv },
        plot: { description: "Synteny plot (PNG)", viewable: true, view: "dotplot", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const doneMsg = formatStatusWithNotice(
      `Synteny ready · ${result.keptBlocks} blocks · ${result.weightedIdentity.toFixed(1)}% identity · ${result.inversionPct.toFixed(1)}% inverted`,
      result.warnings,
    );
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "blocksTsv", file: blocksTsv },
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
  setFile(files[0], { announce: true });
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
      setFile(files[0], { announce: true });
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
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing PAF alignment input");
      const params = normalizeParams(parameters);
      $("minMapq").value = String(params.minMapq);
      $("minBlockLen").value = String(params.minBlockLen);
      $("primaryOnly").checked = params.primaryOnly;
      setFile(ds[0], { announce: true });
      return runAnalysis(signal, params);
    },
  },
  reset: () => {
    exampleControl.cancel();
    setFile(null, { announce: true });
  },
});

window.addEventListener("pagehide", (event) => {
  exampleControl.cancel();
  preview.cancel();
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
