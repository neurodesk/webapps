import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { canvasToPngBlob, drawSangerTrace, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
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
let activeAbort = null;
let activeWorker = null;
let jobId = 0;

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

function splitBundle(files) {
  let trace = null;
  let ref = null;
  for (const file of files) {
    if (/\.ab1$/i.test(file.name)) trace = file;
    else if (/\.(?:fa|fasta|fna|txt)$/i.test(file.name)) ref = file;
    else if (!trace) trace = file;
  }
  return { trace, ref };
}

function readParams() {
  return {
    trimCutoff: Math.max(0.001, Math.min(0.25, Number($("trimCutoff").value) || 0.05)),
    secondaryRatio: Math.max(0.1, Math.min(0.9, Number($("secondaryRatio").value) || 0.33)),
  };
}

function renderReportHtml(result) {
  const mixed = result.secondaryCalls.filter((c) => c.isMixed);
  const cards = renderStatCards([
    { label: "Sample", value: result.ab1.sampleName || "Unnamed" },
    { label: "Raw / Trimmed", value: `${result.ab1.sequence.length} / ${result.trim.trimmedLength} bp` },
    { label: "Trimmed mean Q", value: `Q${result.trim.meanQuality.toFixed(1)}` },
    { label: "Mixed peaks", value: String(mixed.length) },
    { label: "Ref identity", value: result.alignment ? `${(result.alignment.identity * 100).toFixed(1)}% (${result.alignment.strand})` : "No reference" },
  ]);
  const seqBlock = `<h3>Trimmed sequence (${result.trim.start + 1}..${result.trim.end})</h3><pre class="nd-sequence-block">${escapeHtml(result.trimmedSequence)}</pre>`;
  const mixedSection = mixed.length
    ? `<h3>Secondary / heterozygous peaks</h3>${renderDataTable(
      ["Base #", "Primary", "Secondary", "IUPAC", "Ratio", "Q"],
      mixed.map((m) => [m.index, m.primaryBase, m.secondaryBase, m.iupac, m.ratio.toFixed(2), m.quality]),
      { numericColumns: new Set([0, 4, 5]) },
    )}`
    : "<p class=\"nd-hint\">No secondary peaks above threshold.</p>";
  const alnSection = result.alignment
    ? `<h3>Reference alignment (${escapeHtml(result.referenceName || "reference")}, ${result.alignment.mismatches.length} mismatches)</h3>${
      result.alignment.mismatches.length
        ? renderDataTable(
          ["Ref pos", "Query pos", "Ref", "Query", "Kind"],
          result.alignment.mismatches.map((m) => [m.refPos, m.queryPos, m.refBase, m.queryBase, m.kind]),
          { numericColumns: new Set([0, 1]) },
        )
        : "<p class=\"nd-hint\">Exact match across aligned region.</p>"
    }`
    : "";
  return `${cards}${seqBlock}${mixedSection}${alnSection}<p class="nd-hint">For research use only; not validated for clinical diagnosis.</p>`;
}

function renderActiveView() {
  const canvas = $("canvas");
  const reportEl = $("report");
  const emptyEl = $("emptyState");
  const hasRun = Boolean(currentRun);
  emptyEl.hidden = hasRun;
  if (!hasRun) {
    canvas.hidden = false;
    reportEl.hidden = true;
    canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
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
  $("viewerPrimary").textContent = `${result.trim.trimmedLength} trimmed bp · Mean Q${result.trim.meanQuality.toFixed(1)}`;
  $("viewerSecondary").textContent = `${mixedCount} mixed peak(s)${result.alignment ? ` · ${result.alignment.mismatches.length} ref mismatch(es)` : ""}`;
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

function setFiles(files) {
  const { trace, ref } = splitBundle(files);
  ab1File = trace;
  refFile = ref;
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("windowStart").disabled = true;
  $("windowStart").value = "0";
  const parts = [ab1File?.name, refFile ? `Ref: ${refFile.name}` : null].filter(Boolean);
  $("fileInfo").textContent = parts.join(" · ");
  $("fileInfo").hidden = !ab1File;
  $("runButton").disabled = !ab1File;
  renderActiveView();
}

function runWorker(trace, ref, options, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(workerUrl, { type: "module" });
    activeWorker = worker;
    const id = ++jobId;
    const cleanup = () => {
      if (activeWorker === worker) activeWorker = null;
      worker.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.id !== id) return;
      signal?.removeEventListener("abort", onAbort);
      cleanup();
      if (msg.type === "done") resolve(msg.result);
      else reject(new Error(msg.message));
    };
    worker.onerror = (err) => {
      signal?.removeEventListener("abort", onAbort);
      cleanup();
      reject(new Error(err.message || "Worker error"));
    };
    worker.postMessage({ id, ab1File: trace, refFile: ref, options });
  });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!ab1File) throw new Error("Load an .ab1 chromatogram first.");
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const params = overrideParams ?? readParams();
  $("runButton").disabled = true;
  progress.begin(`Analyzing ${ab1File.name}…`);

  try {
    const result = await runWorker(ab1File, refFile, params, controller.signal);
    const stem = ab1File.name.replace(/\.ab1$/i, "") || "trace";
    const fastaText = `>${result.ab1.sampleName || stem} trimmed=${result.trim.start + 1}..${result.trim.end} meanQ=${result.trim.meanQuality.toFixed(1)}\n${result.trimmedSequence}\n`;
    const trimmedFastaFile = new File([fastaText], `${stem}_trimmed.fasta`, { type: "text/plain" });
    const callsTsv = serializeDelimited(
      ["position", "called", "primary", "secondary", "iupac", "quality", "ratio", "mixed"],
      result.secondaryCalls.map((c) => [c.index, c.calledBase, c.primaryBase, c.secondaryBase ?? "", c.iupac, c.quality, c.ratio.toFixed(3), c.isMixed ? "yes" : "no"]),
      "\t",
    );
    const callsFile = new File([callsTsv], `${stem}_calls.tsv`, { type: "text/tab-separated-values" });
    const mixedCount = result.secondaryCalls.filter((c) => c.isMixed).length;
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: ab1File.name,
      parameters: params,
      summary: {
        rawLength: result.ab1.sequence.length,
        trimmedStart: result.trim.start,
        trimmedEnd: result.trim.end,
        trimmedLength: result.trim.trimmedLength,
        trimmedMeanQuality: result.trim.meanQuality,
        mixedPeaks: mixedCount,
        referenceMismatches: result.alignment ? result.alignment.mismatches.length : null,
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

    const doneMsg = `Trace ready · ${result.trim.trimmedLength} trimmed bp · ${mixedCount} mixed peak(s)`;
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
    currentRun = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(ab1File ? "Ready" : "Drag and drop files");
    if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
    else status("Cancelled", false, "technical");
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (activeAbort === controller) activeAbort = null;
    $("runButton").disabled = !ab1File;
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeAbort?.abort();
};

$("windowStart").addEventListener("input", () => renderActiveView());

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setFiles(files);
  status(`Loaded ${ab1File ? ab1File.name : files[0].name}`, false, "technical");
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
      setFiles(files);
      if (parameters?.trimCutoff !== undefined) $("trimCutoff").value = String(parameters.trimCutoff);
      if (parameters?.secondaryRatio !== undefined) $("secondaryRatio").value = String(parameters.secondaryRatio);
      return runAnalysis(signal, readParams());
    },
  },
});

window.addEventListener("pagehide", () => {
  exampleControl.destroy();
  activeAbort?.abort();
  activeWorker?.terminate();
  stopThemeWatch();
  resizeObserver?.disconnect();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
