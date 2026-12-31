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
import { MAX_AB1_BYTES, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { canvasToPngBlob, clearCanvas, drawSangerTrace, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { createInputPreviewController, renderAb1PreviewResult } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "sanger-trace";
const APP_TITLE = "Sanger Trace";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "AB1 chromatogram viewer, Mott trimming, and reference alignment",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "trace", label: "Trace", active: true },
    { id: "report", label: "Calls & Alignment" },
  ],
  viewsLabel: "Sanger Trace view",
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

let ab1File = null;
let refFile = null;
let currentRun = null;
let activeView = "trace";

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

function splitBundle(files) {
  const traces = [];
  const refs = [];
  for (const file of files) {
    if (/\.ab1$/i.test(file.name)) traces.push(file);
    else if (/\.(?:fa|fasta|fna|gb|gbk|genbank|txt)$/i.test(file.name)) refs.push(file);
    else traces.push(file);
  }
  if (traces.length > 1) {
    throw new Error(`Ambiguous upload: selected ${traces.length} chromatogram files. Drop one .ab1 trace (and at most one optional reference).`);
  }
  if (refs.length > 1) {
    throw new Error(`Ambiguous upload: selected ${refs.length} reference files. Drop at most one FASTA or GenBank reference.`);
  }
  return { trace: traces[0] ?? null, ref: refs[0] ?? null };
}

function normalizeParams(raw = {}) {
  const trimNum = Number(raw.trimCutoff ?? $("trimCutoff").value);
  const ratioNum = Number(raw.secondaryRatio ?? $("secondaryRatio").value);
  return {
    trimCutoff: Number.isFinite(trimNum) ? Math.max(0.001, Math.min(0.25, trimNum)) : 0.05,
    secondaryRatio: Number.isFinite(ratioNum) ? Math.max(0.1, Math.min(0.9, ratioNum)) : 0.33,
  };
}

function renderReportHtml(result) {
  const mixed = result.secondaryCalls.filter((c) => c.isMixed);
  const meanQLabel = result.trim.meanQuality === null ? "Unavailable (no PCON)" : `Q${result.trim.meanQuality.toFixed(1)}`;
  const refStatus = result.alignment
    ? `${(result.alignment.identity * 100).toFixed(1)}% (${result.alignment.strand})`
    : result.alignmentSkippedReason
      ? "Skipped"
      : "No reference";
  const cards = renderStatCards([
    { label: "Sample", value: result.ab1.sampleName || "Unnamed" },
    { label: "Raw / Trimmed", value: `${result.ab1.sequence.length} / ${result.trim.trimmedLength} bp` },
    { label: "Trimmed mean Q", value: meanQLabel },
    { label: "Mixed peaks", value: String(mixed.length) },
    { label: "Ref identity", value: refStatus },
  ]);
  const seqBlock = result.trim.trimmedLength > 0
    ? `<h3>Trimmed sequence (raw bases ${result.trim.start + 1}..${result.trim.end})</h3><pre class="nd-sequence-block">${escapeHtml(result.trimmedSequence)}</pre>`
    : `<p class="nd-hint"><strong>Notice:</strong> ${
      result.trim.status === "unavailable"
        ? "No PCON quality scores were present in the AB1 file; quality trimming is unavailable."
        : "No bases passed the selected Mott quality cutoff (0 trimmed bases)."
    }</p>`;
  const mixedSection = mixed.length
    ? `<h3>Secondary / heterozygous peaks (raw trace coordinates)</h3>${renderDataTable(
      ["Raw base #", "Primary", "Secondary", "IUPAC", "Ratio", "Q"],
      mixed.map((m) => [m.index, m.primaryBase, m.secondaryBase, m.iupac, m.ratio.toFixed(2), m.quality ?? "—"]),
      { numericColumns: new Set([0, 4, 5]) },
    )}`
    : "<p class=\"nd-hint\">No secondary peaks above threshold.</p>";
  let alnSection = "";
  if (result.alignment) {
    const queryCoordLabel = result.alignment.strand === "-" ? "Trimmed rev-comp pos" : "Trimmed query pos";
    const alnNoteHtml = result.alignment.alignmentNote
      ? `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(result.alignment.alignmentNote)}</p>`
      : "";
    alnSection = `<h3>Reference alignment (${escapeHtml(result.referenceName || "reference")}, strand ${result.alignment.strand}, ${result.alignment.mismatches.length} mismatches)</h3>${alnNoteHtml}${
      result.alignment.mismatches.length
        ? renderDataTable(
          ["Ref pos", queryCoordLabel, "Ref", "Query", "Kind"],
          result.alignment.mismatches.map((m) => [m.refPos, m.queryPos, m.refBase, m.queryBase, m.kind]),
          { numericColumns: new Set([0, 1]) },
        )
        : "<p class=\"nd-hint\">Exact match across aligned region.</p>"
    }`;
  } else if (result.alignmentSkippedReason) {
    alnSection = `<h3>Reference alignment (${escapeHtml(result.referenceName || "reference")})</h3><p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(result.alignmentSkippedReason)}</p>`;
  }
  return `${cards}${seqBlock}${mixedSection}${alnSection}<p class="nd-hint">For research use only; not validated for clinical diagnosis.</p>`;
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
    const palette = readGenomicsPalette(document);
    if (hasPreview) {
      if (pv.viewerData?.ab1 && activeView !== "report") {
        const maxStart = Math.max(0, pv.viewerData.ab1.sequence.length - 40);
        $("windowStart").max = String(maxStart);
        if (Number($("windowStart").value) > maxStart) $("windowStart").value = "0";
        $("windowStart").disabled = false;
        canvas.hidden = false;
        reportEl.hidden = true;
        drawSangerTrace(canvas, pv.viewerData.ab1, {
          palette,
          windowStart: Number($("windowStart").value) || 0,
          windowBases: 80,
          title: `${pv.viewerData.ab1.sampleName || ab1File?.name || "Trace"} (${pv.viewerData.ab1.sequence.length} bp · preview)`,
        });
      } else {
        if (!pv.viewerData?.ab1) $("windowStart").disabled = true;
        canvas.hidden = true;
        reportEl.hidden = false;
        reportEl.innerHTML = pv.html;
      }
      $("viewerPrimary").textContent = pv.primaryText || (ab1File ? ab1File.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (refFile ? `Ref: ${refFile.name}` : "");
      return;
    }
    $("windowStart").disabled = true;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette });
    $("viewerPrimary").textContent = ab1File ? ab1File.name : "";
    $("viewerSecondary").textContent = refFile ? `Ref: ${refFile.name}` : "";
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
    drawSangerTrace(canvas, result.ab1, {
      palette,
      trim: result.trim,
      secondaryCalls: result.secondaryCalls,
      windowStart: Number($("windowStart").value) || 0,
      windowBases: 80,
      title: `${result.ab1.sampleName || ab1File?.name || "Trace"} (${result.ab1.sequence.length} bp)`,
    });
  }

  const mixedCount = result.secondaryCalls.filter((c) => c.isMixed).length;
  const qSummary = result.trim.meanQuality === null ? "No Q" : `Mean Q${result.trim.meanQuality.toFixed(1)}`;
  $("viewerPrimary").textContent = `${result.trim.trimmedLength} trimmed bp · ${qSummary}`;
  const refPart = result.alignment
    ? ` · ${result.alignment.mismatches.length} ref mismatch(es)`
    : result.alignmentSkippedReason
      ? " · ref alignment skipped"
      : "";
  $("viewerSecondary").textContent = `${mixedCount} mixed peak(s)${refPart}`;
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

function setFiles(files, { announce = true, requireTrace = false } = {}) {
  if (!files || !files.length) {
    runner.supersedeActive();
    ab1File = null;
    refFile = null;
    currentRun = null;
    results.render();
    $("outputSection").open = false;
    $("windowStart").disabled = true;
    $("windowStart").value = "0";
    $("fileInfo").textContent = "";
    $("fileInfo").hidden = true;
    $("runButton").disabled = true;
    progress.reset("Drag and drop files");
    preview.clear();
    renderActiveView();
    if (announce) runner.announceFiles([]);
    return;
  }
  const { trace, ref } = splitBundle(files);
  if (requireTrace && !trace) {
    throw new Error("Missing .ab1 chromatogram in dataset input.");
  }
  // Interactively, dropping only a reference file while a valid trace is loaded attaches the reference.
  const nextTrace = requireTrace ? trace : (trace ?? ab1File);
  const nextRef = requireTrace ? ref : (trace ? ref : (ref ?? refFile));
  if (!nextTrace) {
    throw new Error("Load an .ab1 chromatogram file (optionally alongside a FASTA or GenBank reference).");
  }
  runner.supersedeActive();
  ab1File = nextTrace;
  refFile = nextRef;
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("windowStart").disabled = true;
  $("windowStart").value = "0";
  const parts = [ab1File?.name, refFile ? `Ref: ${refFile.name}` : null].filter(Boolean);
  $("fileInfo").textContent = parts.join(" · ");
  $("fileInfo").hidden = !ab1File;
  $("runButton").disabled = !ab1File;
  progress.reset("Ready");
  void preview.load([ab1File], {
    kind: "ab1",
    secondaryFiles: refFile ? [refFile] : [],
    actionLabel: "Analyze trace",
    parsers: { parseAb1, maxAb1Bytes: MAX_AB1_BYTES },
    parseViewer: async (allFiles, { signal, maxDecompressedBytes }) => {
      const traceFile = allFiles.find((f) => /\.ab1$/i.test(f.name || "")) ?? allFiles[0];
      const optionalRef = allFiles.find((f) => f !== traceFile) ?? null;
      const cap = Math.min(maxDecompressedBytes ?? MAX_AB1_BYTES, MAX_AB1_BYTES);
      if (!traceFile || (Number(traceFile.size) || 0) > cap) return null;
      try {
        signal?.throwIfAborted();
        const ab1 = parseAb1(await traceFile.arrayBuffer());
        signal?.throwIfAborted();
        const summary = renderAb1PreviewResult(ab1, traceFile, optionalRef, { actionLabel: "Analyze trace" });
        return {
          viewerData: { kind: "sanger-trace", ab1 },
          ...summary,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      }
    },
  });
  if (announce) runner.announceFiles([ab1File, ...(refFile ? [refFile] : [])]);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!ab1File) throw new Error("Load an .ab1 chromatogram first.");
  const runAb1 = ab1File;
  const runRef = refFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Analyzing ${runAb1.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ ab1File: runAb1, refFile: runRef, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const stem = runAb1.name.replace(/\.ab1$/i, "") || "trace";
    const fastaHeader = result.trim.trimmedLength > 0
      ? `>${result.ab1.sampleName || stem} trimmed=${result.trim.start + 1}..${result.trim.end} meanQ=${result.trim.meanQuality.toFixed(1)}`
      : `>${result.ab1.sampleName || stem} trimmed=none status=${result.trim.status}`;
    const fastaText = `${fastaHeader}\n${result.trimmedSequence}\n`;
    const trimmedFastaFile = new File([fastaText], `${stem}_trimmed.fasta`, { type: "text/plain" });
    const callsTsv = serializeDelimited(
      ["raw_position", "called", "primary", "secondary", "iupac", "quality", "ratio", "mixed"],
      result.secondaryCalls.map((c) => [c.index, c.calledBase, c.primaryBase, c.secondaryBase ?? "", c.iupac, c.quality ?? "", c.ratio.toFixed(3), c.isMixed ? "yes" : "no"]),
      "\t",
    );
    const callsFile = new File([callsTsv], `${stem}_calls.tsv`, { type: "text/tab-separated-values" });
    const mixedCount = result.secondaryCalls.filter((c) => c.isMixed).length;
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runAb1.name,
      parameters: params,
      summary: {
        rawLength: result.ab1.sequence.length,
        hasQualities: result.ab1.hasQualities,
        trimStatus: result.trim.status,
        trimmedStart: result.trim.start,
        trimmedEnd: result.trim.end,
        trimmedLength: result.trim.trimmedLength,
        trimmedMeanQuality: result.trim.meanQuality,
        mixedPeaks: mixedCount,
        referenceName: result.referenceName,
        referenceMismatches: result.alignment ? result.alignment.mismatches.length : null,
        alignmentSkippedReason: result.alignmentSkippedReason,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    $("windowStart").max = String(Math.max(0, result.ab1.sequence.length - 40));
    $("windowStart").value = "0";
    $("windowStart").disabled = false;

    currentRun = { result, files: {} };
    activeView = "trace";
    toolbar.setActive("trace");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_trace.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        trimmedFasta: { description: "Trimmed sequence (FASTA)", viewable: true, view: "report", file: trimmedFastaFile },
        calls: { description: "Base & peak calls (TSV)", viewable: true, view: "report", file: callsFile },
        plot: { description: "Chromatogram (PNG)", viewable: true, view: "trace", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const alnTag = result.alignment
      ? ` · ${result.alignment.mismatches.length} ref mismatch(es)`
      : result.alignmentSkippedReason
        ? " · ref alignment skipped"
        : "";
    const doneMsg = `Trace ready · ${result.trim.trimmedLength} trimmed bp · ${mixedCount} mixed peak(s)${alnTag}`;
    if (result.alignmentSkippedReason) {
      log.log(`Notice: ${result.alignmentSkippedReason}`, "warn", "analysis");
    }
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "trimmedFasta", file: trimmedFastaFile },
        { role: "calls", file: callsFile },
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
      progress.reset(ab1File ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      $("runButton").disabled = !ab1File;
    }
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  runner.cancelActive();
};

$("windowStart").addEventListener("input", () => renderActiveView());

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  try {
    setFiles(files);
    status(`Loaded ${ab1File ? ab1File.name : files[0].name}`, false, "technical");
  } catch (err) {
    status(err?.message || String(err), true, "analysis");
  }
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  preview.clear();
  setFiles([], { announce: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (!files.length) throw new Error("Example returned no files");
    setFiles(files);
    status(`Ready · ${ab1File.name}`, false, "technical");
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
      setFiles(files, { requireTrace: true });
      const params = normalizeParams(parameters);
      $("trimCutoff").value = String(params.trimCutoff);
      $("secondaryRatio").value = String(params.secondaryRatio);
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
