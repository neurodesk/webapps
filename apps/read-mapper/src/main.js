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
import { sendHandoff } from "@neurodesk/webapp-components/handoff";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { MAX_AB1_BYTES, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { MAX_GENBANK_BYTES, parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawReadMapperPlot } from "@neurodesk/genomics-core/plots-wave4";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController, createHandoffActions } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "read-mapper";
const APP_TITLE = "Read Mapper";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Map sequencing reads to small references locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "coverage", label: "Depth Profile", active: true },
    { id: "identity", label: "Identity / MAPQ" },
    { id: "report", label: "Alignments" },
  ],
  viewsLabel: "Read Mapper view",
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

let currentReadFiles = [];
let currentRefFile = null;
let refFromExample = false;
const exampleRefFiles = new WeakSet();
let currentRun = null;
let activeView = "coverage";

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
  const k = raw.k !== undefined ? Number(raw.k) : Number($("kmerSize").value);
  const minMapq = raw.minMapq !== undefined ? Number(raw.minMapq) : Number($("minMapq").value);
  const circular = raw.circular !== undefined ? Boolean(raw.circular) : $("circularRef").checked;
  if (!Number.isFinite(k) || k < 7 || k > 15) throw new Error("Seed k-mer must be between 7 and 15.");
  if (!Number.isFinite(minMapq) || minMapq < 0 || minMapq > 60) throw new Error("Min MAPQ must be between 0 and 60.");
  return { k: Math.round(k), minMapq: Math.round(minMapq), circular };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Mapped reads", value: `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()}` },
    { label: "Mapping rate", value: `${result.mappingRatePct.toFixed(1)}%` },
    { label: "Mean identity", value: `${result.meanIdentity.toFixed(2)}%` },
    { label: "Mean MAPQ", value: result.meanMapq.toFixed(1) },
    { label: "Mean depth", value: `${result.meanDepth.toFixed(1)}×` },
    { label: "Breadth ≥1×", value: `${result.breadth1x.toFixed(1)}%` },
  ]);
  const contigTable = renderDataTable(
    ["Contig", "Length (bp)", "Mapped reads", "Mean depth", "Max depth", "≥1× (%)", "≥10× (%)"],
    result.perContig.map((c) => [
      c.name,
      c.length.toLocaleString(),
      c.reads.toLocaleString(),
      c.meanDepth.toFixed(2),
      String(c.maxDepth),
      c.breadth1x.toFixed(1),
      c.breadth10x.toFixed(1),
    ]),
    { numericColumns: new Set([1, 2, 3, 4, 5, 6]) },
  );
  const alnTable = renderDataTable(
    ["Read", "Contig", "Pos (1-based)", "Strand", "MAPQ", "Identity", "CIGAR"],
    result.alignments.slice(0, 150).map((a) => [
      a.name,
      a.mapped ? a.refName : "*",
      a.mapped ? (a.pos + 1).toLocaleString() : "—",
      a.mapped ? a.strand : "—",
      String(a.mapq),
      a.mapped ? `${(a.identity * 100).toFixed(1)}%` : "Unmapped",
      a.cigarStr,
    ]),
    { numericColumns: new Set([2, 4, 5]) },
  );
  return `${warningsHtml}${cards}<h3>Per-Contig Coverage</h3>${contigTable}<h3>Read Alignments (${Math.min(150, result.alignments.length)} of ${result.alignments.length.toLocaleString()})</h3>${alnTable}<p class="nd-hint">For research use only; not validated for clinical diagnostic sequencing.</p>`;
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
      $("viewerPrimary").textContent = pv.primaryText || (currentReadFiles.length ? currentReadFiles.map((f) => f.name).join(", ") : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentRefFile ? `Reference: ${currentRefFile.name}` : "");
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentReadFiles.length ? currentReadFiles.map((f) => f.name).join(", ") : "";
    $("viewerSecondary").textContent = currentRefFile ? `Reference: ${currentRefFile.name}` : "";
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
    drawReadMapperPlot(canvas, result, { mode: activeView === "identity" ? "identity" : "coverage", palette });
  }

  $("viewerPrimary").textContent = `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()} mapped (${result.mappingRatePct.toFixed(1)}%) · ${result.meanIdentity.toFixed(1)}% identity`;
  $("viewerSecondary").textContent = `${result.profileContig} · mean ${result.meanDepth.toFixed(1)}× · breadth ≥1× ${result.breadth1x.toFixed(1)}%`;
}

function currentIdleSecondary() {
  if (currentRun?.result) {
    const { result } = currentRun;
    return `${result.profileContig} · mean ${result.meanDepth.toFixed(1)}× · breadth ≥1× ${result.breadth1x.toFixed(1)}%`;
  }
  if (preview.hasPreview()) {
    return preview.getState().secondaryText || (currentRefFile ? `Reference: ${currentRefFile.name}` : "");
  }
  return currentRefFile ? `Reference: ${currentRefFile.name}` : "";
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
      target: "coverage-qc",
      targetTitle: "Coverage QC",
      label: "Open BAM+BAI in Coverage QC",
      getFiles: () => [currentRun?.files?.bam?.file, currentRun?.files?.bai?.file].filter(Boolean),
    },
    {
      target: "genome-tracks",
      targetTitle: "Genome Tracks",
      label: "Open BAM+BAI in Genome Tracks",
      getFiles: () => [currentRun?.files?.bam?.file, currentRun?.files?.bai?.file].filter(Boolean),
    },
  ],
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

function updateInputUi() {
  $("fileInfo").textContent = currentReadFiles.length
    ? currentReadFiles.map((f) => `${f.name} (${f.size.toLocaleString()} B)`).join(" · ")
    : "";
  $("fileInfo").hidden = !currentReadFiles.length;
  $("refInfo").textContent = currentRefFile
    ? `${currentRefFile.name} (${currentRefFile.size.toLocaleString()} B)`
    : "";
  $("refInfo").hidden = !currentRefFile;
  $("runButton").disabled = !(currentReadFiles.length && currentRefFile);
}

function announceRef(file, { restoreWithUndo = false } = {}) {
  const el = $("maskInput");
  if (!el || typeof CustomEvent !== "function") return;
  const detail = { files: file ? [file] : [] };
  if (restoreWithUndo) detail.restoreWithUndo = true;
  el.dispatchEvent(new CustomEvent("nd-files", { detail, bubbles: true }));
}

function setInputs(readFiles, refFile, { announcePrimary = true, announceSecondary = false, restoreSecondaryWithUndo = false, fromExample = false } = {}) {
  runner.supersedeActive();
  currentReadFiles = Array.isArray(readFiles) ? readFiles.filter(Boolean) : [];
  currentRefFile = refFile ?? null;
  if (fromExample && currentRefFile) exampleRefFiles.add(currentRefFile);
  refFromExample = Boolean(currentRefFile && (fromExample || exampleRefFiles.has(currentRefFile)));
  currentRun = null;
  handoffActions.cancel();
  results.render();
  handoffActions.render();
  $("outputSection").open = false;
  updateInputUi();
  progress.reset(currentReadFiles.length && currentRefFile ? "Ready" : "Drag and drop files");
  if (currentReadFiles.length || currentRefFile) {
    const missingNote = currentReadFiles.length && !currentRefFile
      ? "Attach a reference sequence (.fasta or .gb) to map reads."
      : !currentReadFiles.length && currentRefFile
        ? "Attach sequencing reads (.fastq, .fasta, or .ab1) to map."
        : "";
    void preview.load(currentReadFiles, {
      kind: "reads-ref",
      secondaryFiles: currentRefFile ? [currentRefFile] : [],
      actionLabel: "Map reads",
      missingNote,
      parsers: {
        parseAb1,
        maxAb1Bytes: MAX_AB1_BYTES,
        parseSequenceRecord,
        maxGenbankBytes: MAX_GENBANK_BYTES,
      },
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announcePrimary) runner.announceFiles(currentReadFiles);
  if (announceSecondary) announceRef(currentRefFile, { restoreWithUndo: restoreSecondaryWithUndo });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentReadFiles.length) throw new Error("Load sequencing reads (.fastq, .fasta, or .ab1) first.");
  if (!currentRefFile) throw new Error("Load a reference sequence (.fasta or .gb) first.");
  const runReads = [...currentReadFiles];
  const runRef = currentRefFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  handoffActions.setBusy(true);
  $("runButton").disabled = true;
  progress.begin(`Mapping ${runReads[0].name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker(
      { readFiles: runReads, referenceFile: runRef, options: params },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runReads[0].name.replace(/\.(?:fastq|fq|fasta|fa|fna|ab1)(?:\.gz)?$/i, "") || "mapped";
    const bamFile = new File([result.bamBytes], `${stem}.bam`, { type: "application/octet-stream" });
    const baiFile = new File([result.baiBytes], `${stem}.bam.bai`, { type: "application/octet-stream" });
    const samFile = new File([result.samText], `${stem}.sam`, { type: "text/plain" });

    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: `${runReads.map((f) => f.name).join(", ")} -> ${runRef.name}`,
      parameters: params,
      summary: {
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        unmappedReads: result.unmappedReads,
        mappingRatePct: Number(result.mappingRatePct.toFixed(2)),
        meanIdentity: Number(result.meanIdentity.toFixed(2)),
        meanMapq: Number(result.meanMapq.toFixed(2)),
        meanDepth: Number(result.meanDepth.toFixed(3)),
        breadth1x: Number(result.breadth1x.toFixed(2)),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_mapping_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "coverage";
    toolbar.setActive("coverage");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_depth.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        bam: { description: "Aligned reads (BAM)", viewable: true, view: "coverage", file: bamFile },
        bai: { description: "BAM index (BAI)", viewable: false, file: baiFile },
        sam: { description: "Alignments (SAM)", viewable: true, view: "report", file: samFile },
        plot: { description: "Depth plot (PNG)", viewable: true, view: "coverage", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    handoffActions.render();
    $("outputSection").open = true;

    const doneMsg = `Mapped ${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()} reads (${result.mappingRatePct.toFixed(1)}%)`;
    for (const w of result.warnings ?? []) log.log(`Notice: ${w}`, "warn", "analysis");
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "bam", file: bamFile },
        { role: "bai", file: baiFile },
        { role: "sam", file: samFile },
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
      progress.reset(currentReadFiles.length && currentRefFile ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      handoffActions.setBusy(false);
      $("runButton").disabled = !(currentReadFiles.length && currentRefFile);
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
  const isGenbank = (f) => /\.(?:gb|gbk|gbff)(?:\.gz)?$/i.test(f.name || "");
  const isFasta = (f) => /\.(?:fasta|fa|fna)(?:\.gz)?$/i.test(f.name || "");
  const isFastqOrAb1 = (f) => /\.(?:fastq|fq|ab1)(?:\.gz)?$/i.test(f.name || "");
  const looksLikeNamedRef = (f) => isFasta(f) && /(?:ref|amplicon|genome|plasmid|target|chr)/i.test(f.name || "");
  if (files.length >= 2) {
    const droppedRef = files.find(isGenbank)
      ?? (files.some(isFastqOrAb1) ? files.find(isFasta) : null)
      ?? files.find(looksLikeNamedRef)
      ?? null;
    const droppedReads = files.filter((f) => f !== droppedRef);
    if (droppedRef && droppedReads.length > 0) {
      setInputs(droppedReads, droppedRef, {
        announcePrimary: true,
        announceSecondary: true,
        restoreSecondaryWithUndo: true,
        fromExample: false,
      });
      status(`Loaded ${droppedReads.length} read file(s) + ${droppedRef.name}`, false, "technical");
      return;
    }
  }
  const clearExRef = refFromExample;
  const keepRef = clearExRef ? null : currentRefFile;
  setInputs(files, keepRef, { announcePrimary: true, announceSecondary: clearExRef, restoreSecondaryWithUndo: clearExRef });
  status(`Loaded ${files.map((f) => f.name).join(", ")}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  const clearExRef = refFromExample;
  const keepRef = clearExRef ? null : currentRefFile;
  setInputs([], keepRef, { announcePrimary: false, announceSecondary: clearExRef, restoreSecondaryWithUndo: clearExRef });
});

$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setInputs(currentReadFiles, files[0], { announcePrimary: false, announceSecondary: true, fromExample: false });
  status(`Loaded reference ${files[0].name}`, false, "technical");
});

$("maskInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setInputs(currentReadFiles, null, { announcePrimary: false, announceSecondary: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (files.length < 2) throw new Error("Example requires both reads and reference files.");
    const reads = files.filter((_, i) => example.files[i]?.role === "dataset");
    const ref = files.find((_, i) => example.files[i]?.role === "mask") ?? files[files.length - 1];
    setInputs(reads.length ? reads : [files[0]], ref, { announcePrimary: true, announceSecondary: true, fromExample: true });
    status(`Ready · ${reads[0]?.name || files[0].name}`, false, "technical");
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
    map: async ({ inputs, parameters, signal }) => {
      const ds = inputs.dataset ?? [];
      const ref = inputs.mask?.[0] ?? null;
      if (!ds.length) throw new Error("Missing sequencing reads input");
      if (!ref) throw new Error("Missing reference sequence input");
      const params = normalizeParams(parameters);
      $("kmerSize").value = String(params.k);
      $("minMapq").value = String(params.minMapq);
      $("circularRef").checked = params.circular;
      setInputs(ds, ref, { announcePrimary: true, announceSecondary: true });
      return runAnalysis(signal, params);
    },
  },
  reset: () => {
    exampleControl.cancel();
    setInputs([], null, { announcePrimary: true, announceSecondary: true });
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
