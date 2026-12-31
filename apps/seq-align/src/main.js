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
import { previewMsaFile } from "@neurodesk/genomics-core/msa";
import { canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawIdentityMatrix, drawMsaAlignment } from "@neurodesk/genomics-core/plots-wave2";
import { createInputPreviewController, renderMsaPreviewResult } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "seq-align";
const APP_TITLE = "Seq Align";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Inspect existing FASTA and Clustal multiple sequence alignments locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "alignment", label: "Alignment", active: true },
    { id: "identity", label: "Identity Matrix" },
    { id: "report", label: "Summary" },
  ],
  viewsLabel: "Seq Align view",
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
let activeView = "alignment";

const preview = createInputPreviewController({
  onUpdate: () => renderActiveView(),
});

function activeAlignmentResult() {
  if (currentRun?.result) return currentRun.result;
  if (preview.hasPreview()) {
    const vd = preview.getState().viewerData;
    if (vd?.kind === "seq-align" && vd.result) return vd.result;
  }
  return null;
}

function updateWindowNav(alignmentResult) {
  const prevBtn = $("prevWindowBtn");
  const nextBtn = $("nextWindowBtn");
  if (!alignmentResult || alignmentResult.columnCount <= 60) {
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    return;
  }
  const maxStart = Math.max(1, alignmentResult.columnCount - 59);
  const currentStart = Math.max(1, Math.min(maxStart, Math.round(Number($("windowStart").value) || 1)));
  prevBtn.disabled = currentStart <= 1;
  nextBtn.disabled = currentStart >= maxStart;
}

function shiftWindow(delta) {
  const alignmentResult = activeAlignmentResult();
  if (!alignmentResult) return;
  const maxStart = Math.max(1, alignmentResult.columnCount - 59);
  const current = Math.max(1, Math.min(maxStart, Math.round(Number($("windowStart").value) || 1)));
  const next = Math.max(1, Math.min(maxStart, current + delta));
  $("windowStart").value = String(next);
  renderActiveView();
}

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
  const alphabet = raw.alphabet ?? $("alphabetSelect").value;
  const thresh = raw.consensusThreshold !== undefined ? Number(raw.consensusThreshold) : Number($("consensusThreshold").value);
  const scheme = raw.colorScheme ?? $("schemeSelect").value;
  const winStart = raw.windowStart !== undefined ? Number(raw.windowStart) : Number($("windowStart").value);
  return {
    alphabet: ["auto", "dna", "protein"].includes(alphabet) ? alphabet : "auto",
    consensusThreshold: Number.isFinite(thresh) ? Math.max(0.1, Math.min(1, thresh)) : 0.5,
    colorScheme: ["chemistry", "conservation", "mismatch"].includes(scheme) ? scheme : "chemistry",
    windowStart: Number.isFinite(winStart) ? Math.max(1, Math.min(50000, Math.round(winStart))) : 1,
  };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Sequences", value: result.sequenceCount.toLocaleString() },
    { label: "Columns", value: result.columnCount.toLocaleString() },
    { label: "Alphabet", value: result.alphabet.toUpperCase() },
    { label: "Mean conservation", value: `${(result.meanConservation * 100).toFixed(1)}%` },
    { label: "Mean pairwise ID", value: `${result.meanPairwiseIdentity.toFixed(1)}%` },
    { label: "Invariant sites", value: result.invariantSites.toLocaleString() },
  ]);
  const seqTable = renderDataTable(
    ["Sequence", "Ungapped len", "Gap %", "Identity to consensus %"],
    result.seqStats.slice(0, 200).map((s) => [
      s.id,
      s.length.toLocaleString(),
      `${s.gapPercent.toFixed(1)}%`,
      `${s.consensusIdentityPercent.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3]) },
  );
  return `${warningsHtml}${cards}<h3>Consensus (first 120 cols)</h3><pre>${escapeHtml(result.consensus.slice(0, 120))}</pre><h3>Per-Sequence Statistics</h3>${seqTable}<p class="nd-hint">For research use only; displays pre-aligned FASTA or Clustal alignments.</p>`;
}

function renderActiveView() {
  const canvas = $("canvas");
  const reportEl = $("report");
  const emptyEl = $("emptyState");
  const hasRun = Boolean(currentRun);
  if (!hasRun) {
    if (preview.hasPreview()) {
      const pv = preview.getState();
      const vd = pv.viewerData;
      emptyEl.hidden = true;
      if (vd && vd.kind === "seq-align" && vd.result && activeView !== "report") {
        const palette = readGenomicsPalette(document);
        canvas.hidden = false;
        reportEl.hidden = true;
        if (activeView === "identity") {
          drawIdentityMatrix(canvas, vd.result, { palette });
        } else {
          const maxStart = Math.max(1, vd.result.columnCount - 59);
          const startCol = Math.max(1, Math.min(maxStart, Math.round(Number($("windowStart").value) || 1)));
          drawMsaAlignment(canvas, vd.result, {
            windowStart: startCol,
            windowWidth: Math.min(60, vd.result.columnCount),
            colorScheme: $("schemeSelect").value,
            palette,
          });
        }
        updateWindowNav(vd.result);
      } else {
        canvas.hidden = true;
        reportEl.hidden = false;
        reportEl.innerHTML = pv.html;
        updateWindowNav(vd?.kind === "seq-align" ? vd.result : null);
      }
      $("viewerPrimary").textContent = pv.primaryText || (currentFile ? currentFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentFile ? `${currentFile.size.toLocaleString()} bytes` : "");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    updateWindowNav(null);
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentFile ? `${currentFile.size.toLocaleString()} bytes` : "";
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
  } else if (activeView === "identity") {
    drawIdentityMatrix(canvas, result, { palette });
  } else {
    const maxStart = Math.max(1, result.columnCount - 59);
    const startCol = Math.max(1, Math.min(maxStart, Math.round(Number($("windowStart").value) || 1)));
    drawMsaAlignment(canvas, result, {
      windowStart: startCol,
      windowWidth: Math.min(60, result.columnCount),
      colorScheme: $("schemeSelect").value,
      palette,
    });
  }
  updateWindowNav(result);

  $("viewerPrimary").textContent = `${result.sequenceCount} seqs × ${result.columnCount} cols (${result.alphabet.toUpperCase()}) · ${result.invariantSites} invariant`;
  $("viewerSecondary").textContent = `Mean ID ${result.meanPairwiseIdentity.toFixed(1)}% · Mean conservation ${(result.meanConservation * 100).toFixed(1)}%`;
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
  $("windowStart").value = "1";
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("runButton").disabled = !currentFile;
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile) {
    void preview.load([currentFile], {
      kind: "msa",
      actionLabel: "Inspect alignment",
      parseViewer: async (files, { signal, maxDecompressedBytes }) => {
        const stagedFile = files[0];
        if (!stagedFile) return null;
        try {
          signal?.throwIfAborted();
          const result = await previewMsaFile(stagedFile, {
            alphabet: "auto",
            maxDecompressedBytes: Math.min(maxDecompressedBytes ?? (1024 * 1024), 1024 * 1024),
            maxSequences: 120,
            maxColumns: 2000,
            signal,
          });
          signal?.throwIfAborted();
          const summary = renderMsaPreviewResult(result, stagedFile, { actionLabel: "Inspect alignment" });
          return {
            viewerData: { kind: "seq-align", result },
            ...summary,
          };
        } catch (err) {
          if (signal?.aborted) throw err;
          return null;
        }
      },
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load an aligned FASTA or Clustal file first.");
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

    const maxStart = Math.max(1, result.columnCount - 59);
    const effectiveWindowStart = Math.max(1, Math.min(maxStart, params.windowStart));
    params.windowStart = effectiveWindowStart;
    $("windowStart").value = String(effectiveWindowStart);

    const stem = runFile.name.replace(/\.(?:afa|aln|clustal|fa|fasta|fna|faa)(?:\.gz)?$/i, "") || "msa";
    const consensusFile = new File([`>${stem}_consensus\n${result.consensus}\n`], `${stem}_consensus.fasta`, { type: "text/plain" });
    const consCsv = serializeDelimited(
      ["column", "consensus", "modalResidue", "modalFrequency", "gapFraction", "conservation"],
      result.columns.map((c) => [c.position, c.consensus, c.modalChar, c.modalFreq.toFixed(4), c.gapFraction.toFixed(4), c.conservation.toFixed(4)]),
      ",",
    );
    const conservationFile = new File([consCsv], `${stem}_conservation.csv`, { type: "text/csv" });
    const idCsv = serializeDelimited(
      ["sequence", ...result.identityMatrix.ids],
      result.identityMatrix.ids.map((id, i) => [id, ...result.identityMatrix.values[i].map((v) => v.toFixed(2))]),
      ",",
    );
    const identityFile = new File([idCsv], `${stem}_pairwise_identity.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
      parameters: params,
      summary: {
        format: result.format,
        alphabet: result.alphabet,
        sequenceCount: result.sequenceCount,
        columnCount: result.columnCount,
        invariantSites: result.invariantSites,
        meanConservation: Number(result.meanConservation.toFixed(4)),
        meanPairwiseIdentity: Number(result.meanPairwiseIdentity.toFixed(2)),
        overallGapPercent: Number(result.overallGapPercent.toFixed(2)),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "alignment";
    toolbar.setActive("alignment");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_alignment.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        consensus: { description: "Consensus sequence (FASTA)", viewable: true, view: "report", file: consensusFile },
        conservation: { description: "Column conservation (CSV)", viewable: true, view: "report", file: conservationFile },
        identity: { description: "Pairwise identity (CSV)", viewable: true, view: "identity", file: identityFile },
        plot: { description: "Alignment view (PNG)", viewable: true, view: "alignment", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const doneMsg = `Alignment ready · ${result.sequenceCount} seqs × ${result.columnCount} cols · ${result.invariantSites} invariant`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "consensus", file: consensusFile },
        { role: "conservation", file: conservationFile },
        { role: "identity", file: identityFile },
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

$("schemeSelect").addEventListener("change", () => renderActiveView());
$("windowStart").addEventListener("input", () => renderActiveView());
$("windowStart").addEventListener("change", () => renderActiveView());
$("prevWindowBtn").addEventListener("click", () => shiftWindow(-30));
$("nextWindowBtn").addEventListener("click", () => shiftWindow(30));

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
    inspect: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing alignment input");
      setFile(files[0]);
      const params = normalizeParams(parameters);
      $("alphabetSelect").value = params.alphabet;
      $("consensusThreshold").value = String(params.consensusThreshold);
      $("schemeSelect").value = params.colorScheme;
      $("windowStart").value = String(params.windowStart);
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
