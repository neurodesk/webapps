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
import { drawPlasmidVerifyPlot } from "@neurodesk/genomics-core/plots-wave4";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards, truncateAllele } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController, createHandoffActions } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "plasmid-verify";
const APP_TITLE = "Plasmid Verify";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Verify circular or linear plasmids against Sanger or sequencing reads",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "circle", label: "Circular Map", active: true },
    { id: "coverage", label: "Coverage Track" },
    { id: "report", label: "Discrepancies" },
  ],
  viewsLabel: "Plasmid Verify view",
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
let activeView = "circle";

const preview = createInputPreviewController({
  onUpdate: () => renderActiveView(),
});

function currentIdleSecondary() {
  if (currentRun?.result) {
    const { result } = currentRun;
    return `${result.variants.length} discrepancy(ies) · ${result.dropoutRegions.length} dropout(s) · mean ${result.meanDepth.toFixed(1)}× · ${result.originSpanningReads} origin-spanning`;
  }
  if (preview.hasPreview()) {
    const pv = preview.getState();
    if (pv.secondaryText) return pv.secondaryText;
  }
  return currentRefFile ? `Plasmid: ${currentRefFile.name}` : "";
}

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

function csvCell(v, { text = false } = {}) {
  let s = String(v ?? "");
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function buildVariantsCsv(result) {
  const header = "plasmid,pos_1based,type,ref,alt,depth,alt_count,alt_fraction,features";
  const rows = result.variants.map((v) => [
    csvCell(result.plasmidName, { text: true }),
    csvCell(v.pos),
    csvCell(v.type, { text: true }),
    csvCell(v.ref, { text: true }),
    csvCell(v.alt, { text: true }),
    csvCell(v.depth),
    csvCell(v.altCount),
    csvCell(v.altFraction.toFixed(4)),
    csvCell(v.features.join(";"), { text: true }),
  ].join(","));
  return `${[header, ...rows].join("\n")}\n`;
}

function normalizeParams(raw = {}) {
  const minDepth = raw.minDepth !== undefined ? Number(raw.minDepth) : Number($("minDepth").value);
  const minAltFraction = raw.minAltFraction !== undefined ? Number(raw.minAltFraction) : Number($("minAltFraction").value);
  const circular = raw.circular !== undefined ? Boolean(raw.circular) : $("circularToggle").checked;
  if (!Number.isFinite(minDepth) || minDepth < 1 || minDepth > 100) throw new Error("Min depth must be between 1 and 100.");
  if (!Number.isFinite(minAltFraction) || minAltFraction < 0.05 || minAltFraction > 1) {
    throw new Error("Min alt allele fraction must be between 0.05 and 1.0.");
  }
  return { minDepth: Math.round(minDepth), minAltFraction, circular };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Status", value: result.verdict },
    { label: "Plasmid length", value: `${result.length.toLocaleString()} bp` },
    { label: "Mapped reads", value: `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()}` },
    { label: "Origin-spanning", value: String(result.originSpanningReads) },
    { label: "Mean depth", value: `${result.meanDepth.toFixed(1)}×` },
    { label: `Covered ≥${result.minDepth}×`, value: `${result.coveredMinDepthPct.toFixed(1)}%` },
    { label: "Discrepancies", value: String(result.variants.length) },
    { label: "Dropouts", value: String(result.dropoutRegions.length) },
  ]);

  const variantTable = result.variants.length
    ? renderDataTable(
      ["Pos (1-based)", "Type", "Ref", "Alt", "Depth", "Alt AF", "Features"],
      result.variants.map((v) => [
        v.pos.toLocaleString(),
        v.type,
        truncateAllele(v.ref),
        truncateAllele(v.alt),
        String(v.depth),
        `${(v.altFraction * 100).toFixed(1)}%`,
        v.features.length ? v.features.join(", ") : "—",
      ]),
      { numericColumns: new Set([0, 4, 5]) },
    )
    : `<p class="nd-hint">No SNP or indel discrepancies detected at min depth ${result.minDepth}× and min alt AF ${(result.minAltFraction * 100).toFixed(0)}%.</p>`;

  const dropoutTable = result.dropoutRegions.length
    ? renderDataTable(
      ["Start (1-based)", "End (1-based)", "Length (bp)", "Features"],
      result.dropoutRegions.map((d) => [
        (d.start + 1).toLocaleString(),
        d.end.toLocaleString(),
        (d.end - d.start).toLocaleString(),
        d.features?.length ? d.features.join(", ") : "—",
      ]),
      { numericColumns: new Set([0, 1, 2]) },
    )
    : `<p class="nd-hint">No coverage dropout regions below ${result.minDepth}×.</p>`;

  const structuralAlerts = result.structuralAlerts ?? [];
  const structuralSection = structuralAlerts.length
    ? `<h3>Structural Discrepancy Signals (${structuralAlerts.length})</h3>${renderDataTable(
      ["Pos (1-based)", "Signal", "Support reads", "Depth", "Support %", "Est. size / clip (bp)", "Features"],
      structuralAlerts.map((a) => [
        a.pos.toLocaleString(),
        a.kind === "ANCHOR_INS"
          ? "Insertion (split)"
          : a.kind === "ANCHOR_DEL"
            ? "Deletion (split)"
            : a.kind === "MIXED_INS"
              ? "Mixed insertions"
              : `Soft-clip (${a.side})`,
        String(a.clipCount),
        String(a.depth),
        `${(a.clipFraction * 100).toFixed(1)}%`,
        a.estimatedSize ? `~${a.estimatedSize}` : String(a.medianClipLength),
        a.features?.length ? a.features.join(", ") : "—",
      ]),
      { numericColumns: new Set([0, 2, 3, 4, 5]) },
    )}`
    : "";

  return `${warningsHtml}${cards}<h3>Discrepancies (${result.variants.length})</h3>${variantTable}${structuralSection}<h3>Coverage Dropouts (${result.dropoutRegions.length})</h3>${dropoutTable}<p class="nd-hint">For research use only; not validated for GMP or clinical construct release.</p>`;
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
      $("viewerPrimary").textContent = pv.primaryText || (currentReadFiles.length
        ? currentReadFiles.map((f) => f.name).join(", ")
        : (currentRefFile ? currentRefFile.name : ""));
      $("viewerSecondary").textContent = pv.secondaryText || (currentRefFile ? `Plasmid: ${currentRefFile.name}` : "");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentReadFiles.length ? currentReadFiles.map((f) => f.name).join(", ") : "";
    $("viewerSecondary").textContent = currentRefFile ? `Plasmid: ${currentRefFile.name}` : "";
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
    drawPlasmidVerifyPlot(canvas, result, { mode: activeView === "coverage" ? "coverage" : "circle", palette });
  }

  $("viewerPrimary").textContent = `${result.plasmidName} (${result.length.toLocaleString()} bp) · ${result.verdict}`;
  $("viewerSecondary").textContent = currentIdleSecondary();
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
      target: "plasmid-map",
      targetTitle: "Plasmid Map",
      label: "Open consensus FASTA in Plasmid Map",
      getFiles: () => [currentRun?.files?.consensusFasta?.file].filter(Boolean),
    },
    {
      target: "vcf-inspect",
      targetTitle: "VCF Inspector",
      label: "Open discrepancies VCF in VCF Inspector",
      getFiles: () => [currentRun?.files?.variantsVcf?.file].filter(Boolean),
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
    void preview.load(currentReadFiles, {
      kind: "reads-ref",
      secondaryFiles: currentRefFile ? [currentRefFile] : [],
      actionLabel: "Verify plasmid",
      missingNote: !currentRefFile
        ? "Attach a reference plasmid (.gb or .fasta) to enable verification."
        : !currentReadFiles.length
          ? "Attach sequencing reads (.fastq, .fasta, or .ab1) to enable verification."
          : "",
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
  if (!currentRefFile) throw new Error("Load a reference plasmid (.gb or .fasta) first.");
  const runReads = [...currentReadFiles];
  const runRef = currentRefFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  handoffActions.setBusy(true);
  $("runButton").disabled = true;
  progress.begin(`Verifying ${runRef.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker(
      { readFiles: runReads, referenceFile: runRef, options: params },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = (result.plasmidName || runRef.name.replace(/\.(?:gb|gbk|gbff|fasta|fa|fna)(?:\.gz)?$/i, "")) || "plasmid";
    const consensusFile = new File([result.consensusFasta], `${stem}_consensus.fasta`, { type: "text/plain" });
    const vcfFile = new File([result.variantsVcf], `${stem}_discrepancies.vcf`, { type: "text/plain" });
    const csvFile = new File([buildVariantsCsv(result)], `${stem}_discrepancies.csv`, { type: "text/csv" });

    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: `${runRef.name} <- ${runReads.map((f) => f.name).join(", ")}`,
      parameters: params,
      summary: {
        plasmidName: result.plasmidName,
        length: result.length,
        circular: result.circular,
        verdict: result.verdict,
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        originSpanningReads: result.originSpanningReads,
        meanDepth: Number(result.meanDepth.toFixed(2)),
        coveredMinDepthPct: Number(result.coveredMinDepthPct.toFixed(2)),
        variantCount: result.variants.length,
        dropoutCount: result.dropoutRegions.length,
        structuralAlertCount: result.structuralAlerts?.length ?? 0,
        variants: result.variants,
        dropoutRegions: result.dropoutRegions,
        structuralAlerts: result.structuralAlerts ?? [],
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_verification_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "circle";
    toolbar.setActive("circle");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_verification.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        consensusFasta: { description: "Consensus sequence (FASTA)", viewable: true, view: "circle", file: consensusFile },
        variantsVcf: { description: "Discrepancies (VCF)", viewable: true, view: "report", file: vcfFile },
        variantsCsv: { description: "Discrepancies (CSV)", viewable: true, view: "report", file: csvFile },
        plot: { description: "Circular map (PNG)", viewable: true, view: "circle", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    handoffActions.render();
    $("outputSection").open = true;

    const alertTag = result.structuralAlerts?.length
      ? `, ${result.structuralAlerts.length} structural alert(s)`
      : "";
    const doneMsg = `Verified ${result.plasmidName}: ${result.variants.length} discrepancy(ies), ${result.dropoutRegions.length} dropout(s)${alertTag}`;
    for (const w of result.warnings ?? []) log.log(`Notice: ${w}`, "warn", "analysis");
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "consensusFasta", file: consensusFile },
        { role: "variantsVcf", file: vcfFile },
        { role: "variantsCsv", file: csvFile },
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
  const looksLikeNamedRef = (f) => isFasta(f) && /(?:ref|plasmid|vector|construct)/i.test(f.name || "");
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
  status(`Loaded plasmid ${files[0].name}`, false, "technical");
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
    if (files.length < 2) throw new Error("Example requires both reads and plasmid reference files.");
    const reads = files.filter((_, i) => example.files[i]?.role === "dataset");
    const ref = files.find((_, i) => example.files[i]?.role === "mask") ?? files[files.length - 1];
    setInputs(reads.length ? reads : [files[0]], ref, { announcePrimary: true, announceSecondary: true, fromExample: true });
    status(`Ready · ${ref.name}`, false, "technical");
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
    verify: async ({ inputs, parameters, signal }) => {
      const ds = inputs.dataset ?? [];
      const ref = inputs.mask?.[0] ?? null;
      if (!ds.length) throw new Error("Missing sequencing reads input");
      if (!ref) throw new Error("Missing reference plasmid input");
      const params = normalizeParams(parameters);
      $("minDepth").value = String(params.minDepth);
      $("minAltFraction").value = String(params.minAltFraction);
      $("circularToggle").checked = params.circular;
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
  preview.cancel();
  exampleControl.cancel();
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
