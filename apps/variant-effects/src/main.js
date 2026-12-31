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
import { canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawVariantEffectsPlot } from "@neurodesk/genomics-core/plots-wave3";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards, truncateAllele } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "variant-effects";
const APP_TITLE = "Variant Effects";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore VEP and SnpEff functional variant annotations locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "consequences", label: "Consequences", active: true },
    { id: "genes", label: "Top Genes" },
    { id: "report", label: "Variants" },
  ],
  viewsLabel: "Variant Effects view",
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
let activeView = "consequences";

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
  createWorker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
  fileInput: $("datasetInput"),
  onStatus: (msg) => status(msg, false, "technical"),
  onLog: (msg, level) => log.log(msg, level, "analysis"),
});

function normalizeParams(raw = {}) {
  const impactFilter = raw.impactFilter ?? $("impactSelect").value;
  if (!["ALL", "HIGH_MODERATE", "HIGH", "MODERATE", "LOW", "MODIFIER"].includes(impactFilter)) {
    throw new Error(`Unsupported impactFilter "${impactFilter}".`);
  }
  const geneQuery = raw.geneQuery !== undefined ? String(raw.geneQuery).trim() : $("geneQuery").value.trim();
  const passOnly = raw.passOnly !== undefined ? Boolean(raw.passOnly) : $("passOnly").checked;
  const pickWorst = raw.pickWorst !== undefined ? Boolean(raw.pickWorst) : $("pickWorst").checked;
  return { impactFilter, geneQuery, passOnly, pickWorst };
}

function formatAlleleChange(ref, alt) {
  const full = `${ref}>${alt}`;
  if (full.length <= 28) return full;
  const rPart = truncateAllele(ref, 12);
  const aPart = truncateAllele(alt, 12);
  const rText = typeof rPart === "string" ? rPart : `${ref.slice(0, 12)}…`;
  const aText = typeof aPart === "string" ? aPart : `${alt.slice(0, 12)}…`;
  return { text: `${rText}>${aText} (${ref.length}/${alt.length} bp)`, title: full };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Annotation source", value: result.annotationSource },
    { label: "Matched annotations", value: result.matchedCount.toLocaleString() },
    { label: "HIGH impact", value: result.impactCounts.HIGH.toLocaleString() },
    { label: "MODERATE impact", value: result.impactCounts.MODERATE.toLocaleString() },
    { label: "LOW impact", value: result.impactCounts.LOW.toLocaleString() },
    { label: "MODIFIER", value: result.impactCounts.MODIFIER.toLocaleString() },
  ]);
  const table = renderDataTable(
    ["Chrom", "Pos", "Change", "Gene", "Impact", "Consequence", "HGVSp / HGVSc", "Filter"],
    result.records.slice(0, 200).map((r) => [
      r.chrom,
      r.pos.toLocaleString(),
      formatAlleleChange(r.ref, r.alt),
      r.gene,
      r.impact,
      r.consequence,
      r.hgvsp || r.hgvsc || "—",
      r.filter,
    ]),
    { numericColumns: new Set([1]) },
  );
  return `${warningsHtml}${cards}<h3>Annotated Variants (${Math.min(200, result.records.length)} of ${result.records.length.toLocaleString()})</h3>${table}<p class="nd-hint">Strictly for research use only; displays existing VEP/SnpEff annotations without clinical classification.</p>`;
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
      $("viewerPrimary").textContent = pv.primaryText || (currentFile ? currentFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentFile ? `${currentFile.size.toLocaleString()} bytes` : "");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = "";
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
    drawVariantEffectsPlot(canvas, result, { mode: activeView === "genes" ? "genes" : "consequences", palette });
  }

  $("viewerPrimary").textContent = `${result.annotationSource} · ${result.matchedCount.toLocaleString()} annotations · ${result.impactCounts.HIGH} HIGH · ${result.impactCounts.MODERATE} MODERATE`;
  $("viewerSecondary").textContent = `${result.topGenes.length} gene(s) · ${result.consequences.length} SO term(s)`;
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
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("runButton").disabled = !currentFile;
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile) {
    preview.load([currentFile], { kind: "vcf", actionLabel: "Analyze annotations" });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a VEP or SnpEff annotated VCF file first.");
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

    const stem = runFile.name.replace(/\.vcf(?:\.gz)?$/i, "") || "variants";
    const csvText = serializeDelimited(
      ["chrom", "pos", "id", "ref", "alt", "allele", "filter", "source", "impact", "consequence", "gene", "feature", "biotype", "hgvsc", "hgvsp", "af"],
      result.records.map((r) => [
        r.chrom, r.pos, r.id, r.ref, r.alt, r.allele ?? "", r.filter, r.source,
        r.impact, r.consequence, r.gene, r.feature, r.biotype, r.hgvsc, r.hgvsp, r.af ?? "",
      ]),
      ",",
    );
    const variantsCsv = new File([csvText], `${stem}_effects.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
      parameters: params,
      summary: {
        annotationSource: result.annotationSource,
        totalVariants: result.totalVariants,
        annotatedVariants: result.annotatedVariants,
        matchedCount: result.matchedCount,
        impactCounts: result.impactCounts,
        topGenes: result.topGenes.slice(0, 10),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_effects_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "consequences";
    toolbar.setActive("consequences");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_consequences.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        variantsCsv: { description: "Annotated variants (CSV)", viewable: true, view: "report", file: variantsCsv },
        plot: { description: "Consequences plot (PNG)", viewable: true, view: "consequences", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const doneMsg = `Effects ready · ${result.matchedCount} matched · ${result.impactCounts.HIGH} HIGH · ${result.impactCounts.MODERATE} MODERATE`;
    for (const w of result.warnings ?? []) log.log(`Notice: ${w}`, "warn", "analysis");
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "variantsCsv", file: variantsCsv },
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
    const params = example.automation?.parameters;
    $("impactSelect").value = params?.impactFilter !== undefined ? String(params.impactFilter) : "ALL";
    $("geneQuery").value = params?.geneQuery !== undefined ? String(params.geneQuery) : "";
    $("pickWorst").checked = params?.pickWorst !== undefined ? Boolean(params.pickWorst) : true;
    $("passOnly").checked = params?.passOnly !== undefined ? Boolean(params.passOnly) : false;
    setFile(files[0], { announce: true });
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
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing annotated VCF input");
      const params = normalizeParams(parameters);
      $("impactSelect").value = params.impactFilter;
      $("geneQuery").value = params.geneQuery;
      $("passOnly").checked = params.passOnly;
      $("pickWorst").checked = params.pickWorst;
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
  preview.cancel();
  exampleControl.cancel();
  if (event.persisted) {
    runner.cancelActive();
  } else {
    runner.supersedeActive();
    exampleControl.destroy();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});
