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
import {
  canvasToPngBlob,
  clearCanvas,
  drawBarHistogram,
  drawBaseComposition,
  drawPerBaseQuality,
  readGenomicsPalette,
  watchThemeChange,
} from "@neurodesk/genomics-core/plots";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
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

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function stemName(name) {
  return name.replace(/\.(?:fastq|fq)(?:\.gz)?$/i, "").replace(/\.gz$/i, "") || "reads";
}

function normalizeParams(raw = {}) {
  const maxReadsNum = Number(raw.maxReads ?? $("maxReads").value);
  const maxReads = Number.isFinite(maxReadsNum)
    ? Math.max(100, Math.min(2000000, Math.round(maxReadsNum)))
    : 250000;
  const rawOffset = String(raw.phredOffset ?? $("phredOffset").value);
  const phredOffset = rawOffset === "33" ? 33 : rawOffset === "64" ? 64 : "auto";
  return { maxReads, phredOffset };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Total reads", value: `${result.totalReads.toLocaleString()}${result.truncatedByLimit ? " (partial)" : ""}` },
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
  return `${warningsHtml}${cards}<h3>QC Modules</h3>${moduleTable}<h3>Adapter Screening</h3>${adapterTable}<p class="nd-hint">For research use only; not validated for clinical diagnosis.</p>`;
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
      $("viewerSecondary").textContent = pv.secondaryText || (currentFile ? formatBytes(currentFile.size) : "");
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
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

  const partialTag = result.truncatedByLimit ? " (partial)" : "";
  $("viewerPrimary").textContent = `${result.totalReads.toLocaleString()} reads${partialTag} · N50 ${result.n50} bp · Mean Q${result.meanQuality.toFixed(1)}`;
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

function setFile(file, { announce = true } = {}) {
  runner.supersedeActive();
  currentFile = file ?? null;
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${formatBytes(currentFile.size)})` : "";
  $("fileInfo").hidden = !currentFile;
  $("runButton").disabled = !currentFile;
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile) {
    void preview.load([currentFile], { kind: "fastq", actionLabel: "Run FASTQ QC" });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a FASTQ file first.");
  const runFile = currentFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  const start = performance.now();
  $("runButton").disabled = true;
  progress.begin(`Analyzing ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker(
      { file: runFile, options: params },
      {
        onProgress(msg) {
          if (!run.isActive()) return;
          if (msg.totalBytes > 0 && typeof msg.rawBytes === "number") {
            progress.setProgress(Math.min(0.99, msg.rawBytes / msg.totalBytes));
          }
          if (typeof msg.readsProcessed === "number") {
            $("statusText").textContent = `Scanned ${msg.readsProcessed.toLocaleString()} reads…`;
          }
        },
      },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const stem = stemName(runFile.name);
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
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
        phredAmbiguous: result.phredAmbiguous,
        truncatedByLimit: result.truncatedByLimit,
        maxReadsLimit: result.maxReadsLimit,
        warnings: result.warnings,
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
    toolbar.setActive("quality");
    renderActiveView();
    const pngBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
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
    const partialNote = result.truncatedByLimit ? ` · partial: first ${result.totalReads.toLocaleString()}` : "";
    const doneMsg = `QC complete · ${result.totalReads.toLocaleString()} reads${partialNote} · Mean Q${result.meanQuality.toFixed(1)} · N50 ${result.n50} bp`;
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
    analyze: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing dataset input");
      setFile(files[0]);
      const params = normalizeParams(parameters);
      $("maxReads").value = String(params.maxReads);
      $("phredOffset").value = String(params.phredOffset);
      return runAnalysis(signal, params);
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  preview.cancel();
  runner.abortActive();
  stopThemeWatch();
  resizeObserver?.disconnect();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
