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
import { canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawIntervalSummary } from "@neurodesk/genomics-core/plots-wave2";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "interval-tools";
const APP_TITLE = "Interval Tools";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Intersect, merge, subtract, complement, and score genomic intervals locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "chroms", label: "Chromosomes", active: true },
    { id: "lengths", label: "Lengths" },
    { id: "report", label: "Intervals" },
  ],
  viewsLabel: "Interval Tools view",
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

let currentFileA = null;
let currentFileB = null;
let trackBFromExample = false;
const exampleTrackBFiles = new WeakSet();
let currentRun = null;
let activeView = "chroms";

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
  createWorker: () => new Worker(workerUrl, { type: "module" }),
  fileInput: $("datasetInput"),
  onStatus: (msg) => status(msg, false, "technical"),
  onLog: (msg, level) => log.log(msg, level, "analysis"),
});

function normalizeParams(raw = {}) {
  const op = raw.operation ?? $("opSelect").value;
  const dist = raw.mergeDistance !== undefined ? Number(raw.mergeDistance) : Number($("mergeDist").value);
  const minOv = raw.minOverlapBp !== undefined ? Number(raw.minOverlapBp) : Number($("minOverlap").value);
  return {
    operation: ["intersect", "jaccard", "subtract", "merge", "complement"].includes(op) ? op : "intersect",
    mergeDistance: Number.isFinite(dist) ? Math.max(0, Math.round(dist)) : 0,
    minOverlapBp: Number.isFinite(minOv) ? Math.max(1, Math.round(minOv)) : 1,
    strandSpecific: raw.strandSpecific !== undefined ? Boolean(raw.strandSpecific) : $("strandSpecific").checked,
  };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Operation", value: result.operation.toUpperCase() },
    { label: "Track A intervals", value: result.trackACount.toLocaleString() },
    { label: "Track B intervals", value: result.trackBCount.toLocaleString() },
    { label: "Output intervals", value: result.resultCount.toLocaleString() },
    { label: "Output bp", value: result.totalResultBp.toLocaleString() },
    { label: "Jaccard index", value: result.jaccard ? result.jaccard.jaccard.toFixed(4) : "—" },
  ]);
  const chromTable = renderDataTable(
    ["Chrom", "Track A bp", "Track B bp", "Result bp", "Jaccard"],
    result.byChrom.map((c) => [
      c.chrom,
      c.bpA.toLocaleString(),
      c.bpB.toLocaleString(),
      c.bpResult.toLocaleString(),
      c.jaccard !== null ? c.jaccard.toFixed(4) : "—",
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  const ivTable = renderDataTable(
    ["Chrom", "Start (0-based)", "End", "Length", "Name", "Strand"],
    result.intervals.slice(0, 200).map((iv) => [
      iv.chrom,
      iv.start.toLocaleString(),
      iv.end.toLocaleString(),
      (iv.end - iv.start).toLocaleString(),
      iv.name || "—",
      iv.strand || ".",
    ]),
    { numericColumns: new Set([1, 2, 3]) },
  );
  return `${warningsHtml}${cards}<h3>Per-Chromosome Summary</h3>${chromTable}<h3>Result Intervals (${Math.min(200, result.intervals.length)} shown of ${result.resultCount.toLocaleString()})</h3>${ivTable}<p class="nd-hint">For research use only; coordinates follow 0-based half-open BED conventions.</p>`;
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
      $("viewerPrimary").textContent = pv.primaryText || (currentFileA ? currentFileA.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentFileB ? `Track B: ${currentFileB.name}` : "");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFileA ? currentFileA.name : "";
    $("viewerSecondary").textContent = currentFileB ? `Track B: ${currentFileB.name}` : "";
    return;
  }
  emptyEl.hidden = true;

  const { result } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else {
    drawIntervalSummary(canvas, result, { mode: activeView === "lengths" ? "lengths" : "chroms", palette });
  }

  const jacText = result.jaccard ? ` · Jaccard ${result.jaccard.jaccard.toFixed(4)}` : "";
  const warnSuffix = result.warnings?.length ? ` · Notice: ${result.warnings[0]}` : "";
  $("viewerPrimary").textContent = `${result.operation.toUpperCase()} · ${result.resultCount.toLocaleString()} intervals · ${result.totalResultBp.toLocaleString()} bp${jacText}`;
  $("viewerSecondary").textContent = `${result.byChrom.length} contig(s)${warnSuffix}`;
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

function updateInputUi() {
  $("fileInfo").textContent = currentFileA ? `${currentFileA.name} (${currentFileA.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFileA;
  $("trackBInfo").textContent = currentFileB ? `${currentFileB.name} (${currentFileB.size.toLocaleString()} B)` : "";
  $("trackBInfo").hidden = !currentFileB;
  $("runButton").disabled = !currentFileA;
}

function announceTrackB(file, { restoreWithUndo = false } = {}) {
  const el = $("maskInput");
  if (!el || typeof CustomEvent !== "function") return;
  const detail = { files: file ? [file] : [] };
  if (restoreWithUndo) detail.restoreWithUndo = true;
  el.dispatchEvent(new CustomEvent("nd-files", {
    detail,
    bubbles: true,
  }));
}

function setInputs(fileA, fileB, { announcePrimary = true, announceSecondary = false, restoreSecondaryWithUndo = false, fromExample = false } = {}) {
  runner.supersedeActive();
  currentFileA = fileA ?? null;
  currentFileB = fileB ?? null;
  if (fromExample && currentFileB) exampleTrackBFiles.add(currentFileB);
  trackBFromExample = Boolean(currentFileB && (fromExample || exampleTrackBFiles.has(currentFileB)));
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  updateInputUi();
  progress.reset(currentFileA ? "Ready" : "Drag and drop files");
  if (currentFileA || currentFileB) {
    preview.load(currentFileA ? [currentFileA] : [], {
      kind: "intervals",
      secondaryFiles: currentFileB ? [currentFileB] : [],
      actionLabel: "Run operation",
      missingNote: !currentFileA ? "Attach Track A (.bed or .gff3) to run interval operations." : "",
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announcePrimary) runner.announceFiles(currentFileA ? [currentFileA] : []);
  if (announceSecondary) announceTrackB(currentFileB, { restoreWithUndo: restoreSecondaryWithUndo });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFileA) throw new Error("Load Track A (.bed or .gff3) first.");
  const runA = currentFileA;
  const runB = currentFileB;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Running interval algebra on ${runA.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ fileA: runA, fileB: runB, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runA.name.replace(/\.(?:bed|gff3?|gtf)(?:\.gz)?$/i, "") || "intervals";
    const bedFile = new File([result.bedText], `${stem}_${params.operation}.bed`, { type: "text/tab-separated-values" });
    const chromCsv = serializeDelimited(
      ["chrom", "countA", "bpA", "countB", "bpB", "countResult", "bpResult", "jaccard"],
      result.byChrom.map((c) => [c.chrom, c.countA, c.bpA, c.countB, c.bpB, c.countResult, c.bpResult, c.jaccard !== null ? c.jaccard.toFixed(6) : ""]),
      ",",
    );
    const chromFile = new File([chromCsv], `${stem}_${params.operation}_by_chrom.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runB ? `${runA.name}, ${runB.name}` : runA.name,
      parameters: params,
      summary: {
        operation: result.operation,
        trackACount: result.trackACount,
        trackBCount: result.trackBCount,
        resultCount: result.resultCount,
        totalResultBp: result.totalResultBp,
        intersectionBp: result.jaccard?.intersectionBp ?? null,
        unionBp: result.jaccard?.unionBp ?? null,
        jaccard: result.jaccard ? Number(result.jaccard.jaccard.toFixed(6)) : null,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "chroms";
    toolbar.setActive("chroms");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_${params.operation}.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        resultBed: { description: "Result intervals (BED)", viewable: true, view: "report", file: bedFile },
        chromSummary: { description: "Per-chromosome summary (CSV)", viewable: true, view: "report", file: chromFile },
        plot: { description: "Coverage plot (PNG)", viewable: true, view: "chroms", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const jacStr = result.jaccard ? ` · Jaccard ${result.jaccard.jaccard.toFixed(4)}` : "";
    const warnTag = result.warnings?.length ? ` · Notice: ${result.warnings[0]}` : "";
    const doneMsg = `Intervals ready · ${result.resultCount} output · ${result.totalResultBp} bp${jacStr}${warnTag}`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "resultBed", file: bedFile },
        { role: "chromSummary", file: chromFile },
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
      progress.reset(currentFileA ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      $("runButton").disabled = !currentFileA;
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
    const looksLikeGenome = (f) => /\.(?:genome|fai|sizes|txt)(?:\.gz)?$/i.test(f.name || "");
    const trackB = files.find(looksLikeGenome) ?? files[1];
    const trackA = files.find((f) => f !== trackB) ?? files[0];
    setInputs(trackA, trackB, { announcePrimary: true, announceSecondary: true, restoreSecondaryWithUndo: true, fromExample: false });
    const extra = files.length > 2 ? ` (${files.length - 2} extra ignored)` : "";
    status(`Loaded Track A: ${trackA.name} + Track B: ${trackB.name}${extra}`, false, "technical");
    return;
  }
  const clearExampleB = trackBFromExample;
  const keepB = clearExampleB ? null : currentFileB;
  setInputs(files[0], keepB, { announcePrimary: true, announceSecondary: clearExampleB, restoreSecondaryWithUndo: clearExampleB });
  status(`Loaded Track A: ${files[0].name}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  const clearExampleB = trackBFromExample;
  const keepB = clearExampleB ? null : currentFileB;
  setInputs(null, keepB, { announcePrimary: false, announceSecondary: clearExampleB, restoreSecondaryWithUndo: clearExampleB });
});

$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setInputs(currentFileA, files[0], { announcePrimary: false, announceSecondary: true, fromExample: false });
  status(`Loaded Track B: ${files[0].name}`, false, "technical");
});

$("maskInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setInputs(currentFileA, null, { announcePrimary: false, announceSecondary: false });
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
    compute: async ({ inputs, parameters, signal }) => {
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing Track A dataset");
      const trackB = (inputs.mask ?? [])[0] ?? null;
      setInputs(ds[0], trackB);
      const params = normalizeParams(parameters);
      $("opSelect").value = params.operation;
      $("mergeDist").value = String(params.mergeDistance);
      $("minOverlap").value = String(params.minOverlapBp);
      $("strandSpecific").checked = params.strandSpecific;
      return runAnalysis(signal, params);
    },
  },
});

window.addEventListener("pagehide", () => {
  preview.cancel();
  exampleControl.destroy();
  runner.supersedeActive();
  stopThemeWatch();
  resizeObserver?.disconnect();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
