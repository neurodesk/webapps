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
import { sendHandoff } from "@neurodesk/webapp-components/handoff";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { buildFilteredVcf, classifyAllele, extractFormatDepth, parseInfoField } from "@neurodesk/genomics-core/vcf";
import { clearCanvas, drawBarHistogram, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards, truncateAllele } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController, createHandoffActions } from "@neurodesk/genomics-core/runner";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "vcf-inspect";
const APP_TITLE = "VCF Inspector";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Streaming VCF variant filtering, Ts/Tv, and sample summaries",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "table", label: "Variants", active: true },
    { id: "qual", label: "QUAL" },
    { id: "dp", label: "Depth" },
    { id: "chroms", label: "Chroms" },
  ],
  viewsLabel: "VCF Inspector view",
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
let activeView = "table";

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

function stemName(name) {
  return name.replace(/\.vcf(?:\.gz)?$/i, "").replace(/\.gz$/i, "") || "variants";
}

function normalizeParams(raw = {}) {
  const minQualRaw = raw.minQual !== undefined ? Number(raw.minQual) : Number($("minQual").value);
  const minDepthRaw = raw.minDepth !== undefined ? Number(raw.minDepth) : Number($("minDepth").value);
  const passOnly = raw.passOnly !== undefined ? Boolean(raw.passOnly) : $("passOnly").checked;
  const chrom = String(raw.chrom ?? $("chromFilter").value).trim();
  return {
    passOnly,
    includeUnfiltered: raw.includeUnfiltered !== undefined ? Boolean(raw.includeUnfiltered) : true,
    minQual: Number.isFinite(minQualRaw) && minQualRaw > 0 ? minQualRaw : null,
    minDepth: Number.isFinite(minDepthRaw) && minDepthRaw > 0 ? Math.round(minDepthRaw) : null,
    chrom,
  };
}

function buildExportTsv(result) {
  const rows = [];
  for (const line of result.filteredLines) {
    const cols = line.split("\t");
    const chrom = cols[0];
    const pos = cols[1];
    const id = cols[2];
    const ref = cols[3];
    const alt = cols[4];
    const qual = cols[5];
    const filter = cols[6];
    const infoMap = parseInfoField(cols[7]);
    const infoDp = infoMap.DP !== undefined && infoMap.DP !== "." ? Number(infoMap.DP) : NaN;
    const formatDp = cols.length >= 10 ? extractFormatDepth(cols[8], cols.slice(9)) : null;
    const dp = Number.isFinite(infoDp) && infoDp >= 0 ? infoDp : (formatDp ?? ".");
    const af = infoMap.AF !== undefined ? String(infoMap.AF).split(",")[0] : ".";
    rows.push([chrom, pos, id, ref, alt, classifyAllele(ref, alt.split(",")[0]), qual, filter, dp, af]);
  }
  return serializeDelimited(
    ["CHROM", "POS", "ID", "REF", "ALT", "TYPE", "QUAL", "FILTER", "DP", "AF"],
    rows,
    "\t",
  );
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
  const cards = renderStatCards([
    { label: "Matched / Scanned", value: `${result.matchedRecords.toLocaleString()} / ${result.totalRecords.toLocaleString()}${result.truncatedByLimit ? " (partial)" : ""}` },
    { label: "Ts / Tv ratio", value: `${tstv} (${result.transitions}/${result.transversions})` },
    { label: "SNVs", value: result.typeCounts.snv.toLocaleString() },
    { label: "Indels (Ins / Del)", value: `${result.typeCounts.ins} / ${result.typeCounts.del}` },
    { label: "Samples", value: String(result.sampleCount) },
    { label: "Format", value: result.fileFormat },
  ]);
  const displayedSamples = result.samples.slice(0, 100);
  const sampleSection = displayedSamples.length
    ? `<h3>Per-sample genotypes (${displayedSamples.length} of ${result.samples.length})</h3>${renderDataTable(
      ["Sample", "Het", "HomAlt", "HomRef", "HapAlt", "Missing", "Het/Hom", "Mean DP"],
      displayedSamples.map((s) => [
        s.name,
        s.het,
        s.homAlt,
        s.homRef,
        s.haploidAlt,
        s.missing,
        s.hetHomRatio === null ? "—" : s.hetHomRatio.toFixed(2),
        s.meanDp === null ? "—" : s.meanDp.toFixed(1),
      ]),
      { numericColumns: new Set([1, 2, 3, 4, 5, 6, 7]) },
    )}`
    : "";
  const previewRows = result.preview.slice(0, 200);
  const variantTable = renderDataTable(
    ["CHROM", "POS", "ID", "REF", "ALT", "Type", "QUAL", "FILTER", "DP"],
    previewRows.map((v) => [
      v.chrom,
      v.pos.toLocaleString(),
      v.id,
      truncateAllele(v.ref),
      truncateAllele(v.alt),
      v.type.toUpperCase(),
      v.qual === null ? "." : v.qual.toFixed(1),
      v.filter,
      v.dp === null ? "." : String(v.dp),
    ]),
    {
      numericColumns: new Set([1, 6, 8]),
      rowFlags: previewRows.map((v) => (v.filter !== "PASS" && v.filter !== "." ? "warning" : "")),
    },
  );
  return `${warningsHtml}${cards}${sampleSection}<h3>Variants (showing ${previewRows.length} of ${result.matchedRecords.toLocaleString()} matched · ${result.exportedRecords.toLocaleString()} exported)</h3>${variantTable}<p class="nd-hint">For research use only; not validated for clinical variant interpretation.</p>`;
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
    $("viewerSecondary").textContent = currentFile ? `${currentFile.size.toLocaleString()} bytes` : "";
    return;
  }
  emptyEl.hidden = true;

  const { result } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "table";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else if (activeView === "qual") {
    drawBarHistogram(
      canvas,
      result.qualHistogram.map((b) => ({ label: b.label ?? String(b.binStart), value: b.count })),
      {
        palette,
        title: "Variant QUAL distribution",
        xLabel: "QUAL bin",
        yLabel: "Variants",
        color: palette.primary,
        emptyMessage: result.matchedRecords === 0
          ? "No variants matched the active filters."
          : "No QUAL scores present among matched variants (all QUAL = '.').",
      },
    );
  } else if (activeView === "dp") {
    drawBarHistogram(
      canvas,
      result.dpHistogram.map((b) => ({ label: b.label ?? String(b.binStart), value: b.count })),
      {
        palette,
        title: "Read depth (INFO/DP or FORMAT/DP) distribution",
        xLabel: "Depth (DP)",
        yLabel: "Variants",
        color: palette.strandFwd,
        emptyMessage: result.matchedRecords === 0
          ? "No variants matched the active filters."
          : "No depth values (INFO/DP or FORMAT/DP) present among matched variants.",
      },
    );
  } else {
    drawBarHistogram(
      canvas,
      result.chromosomes.map((c) => ({ label: c.chrom, value: c.count })),
      {
        palette,
        title: "Variants per chromosome",
        xLabel: "Chromosome",
        yLabel: "Variants",
        color: palette.qualityHigh,
        emptyMessage: result.matchedRecords === 0
          ? "No variants matched the active filters."
          : "No variants to display.",
      },
    );
  }

  const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
  const partialTag = result.truncatedByLimit ? " (partial)" : "";
  $("viewerPrimary").textContent = `${result.matchedRecords.toLocaleString()} variants${partialTag} · Ts/Tv ${tstv}`;
  $("viewerSecondary").textContent = `SNV ${result.typeCounts.snv} · Indel ${result.typeCounts.ins + result.typeCounts.del}`;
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

const handoffActions = createHandoffActions({
  container: $("handoffActions"),
  source: { app: APP_ID, title: "VCF Inspector" },
  sendHandoff,
  progress,
  onStatus: status,
  runButton: $("runButton"),
  isAnalysisRunning: () => runner.isRunning,
  actions: [
    {
      target: "variant-effects",
      targetTitle: "Variant Effects",
      label: "Open filtered VCF in Variant Effects",
      getFiles: () => [currentRun?.files?.filteredVcf?.file].filter(Boolean),
    },
  ],
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

function setFile(file, { announce = true } = {}) {
  runner.supersedeActive();
  currentFile = file ?? null;
  currentRun = null;
  handoffActions.cancel();
  results.render();
  handoffActions.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("runButton").disabled = !currentFile;
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile) {
    preview.load([currentFile], { kind: "vcf", actionLabel: "Inspect VCF" });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a VCF file first.");
  const runFile = currentFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  handoffActions.setBusy(true);
  $("runButton").disabled = true;
  progress.begin(`Inspecting ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ file: runFile, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const stem = stemName(runFile.name);
    const filteredVcfFile = new File([buildFilteredVcf(result)], `${stem}_filtered.vcf`, { type: "text/plain" });
    const tableFile = new File([buildExportTsv(result)], `${stem}_variants.tsv`, { type: "text/tab-separated-values" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
      parameters: params,
      summary: {
        totalRecords: result.totalRecords,
        matchedRecords: result.matchedRecords,
        exportedRecords: result.exportedRecords,
        truncatedByLimit: result.truncatedByLimit,
        exportTruncated: result.exportTruncated,
        transitions: result.transitions,
        transversions: result.transversions,
        tsTvRatio: result.tsTvRatio,
        typeCounts: result.typeCounts,
        sampleCount: result.sampleCount,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    const partialSuffix = result.exportTruncated || result.truncatedByLimit ? " (partial)" : "";
    currentRun = {
      result,
      files: {
        filteredVcf: { description: `Filtered VCF${partialSuffix}`, viewable: true, view: "table", file: filteredVcfFile },
        table: { description: `Variant table (TSV)${partialSuffix}`, viewable: true, view: "table", file: tableFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "table", file: summaryFile },
      },
    };
    activeView = "table";
    toolbar.setActive("table");
    renderActiveView();
    results.render(currentRun.files);
    handoffActions.render();
    $("outputSection").open = true;

    const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
    const partialMsg = result.truncatedByLimit ? ` · partial: first ${result.totalRecords.toLocaleString()}` : "";
    const doneMsg = `VCF ready · ${result.matchedRecords.toLocaleString()} variants${partialMsg} · Ts/Tv ${tstv}`;
    for (const w of result.warnings ?? []) log.log(`Notice: ${w}`, "warn", "analysis");
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "filteredVcf", file: filteredVcfFile },
        { role: "table", file: tableFile },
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
      progress.reset(currentFile ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      handoffActions.setBusy(false);
      $("runButton").disabled = !currentFile;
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
    const params = example.automation?.parameters;
    $("passOnly").checked = params?.passOnly !== undefined ? Boolean(params.passOnly) : true;
    $("minQual").value = params?.minQual !== undefined ? String(params.minQual) : "0";
    $("minDepth").value = params?.minDepth !== undefined ? String(params.minDepth) : "0";
    $("chromFilter").value = params?.chrom !== undefined ? String(params.chrom) : "";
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
      if (!files.length) throw new Error("Missing dataset input");
      setFile(files[0]);
      const params = normalizeParams(parameters);
      $("passOnly").checked = params.passOnly;
      $("minQual").value = params.minQual !== null ? String(params.minQual) : "0";
      $("minDepth").value = params.minDepth !== null ? String(params.minDepth) : "0";
      $("chromFilter").value = params.chrom;
      return runAnalysis(signal, params);
    },
  },
});

window.addEventListener("pagehide", (event) => {
  preview.cancel();
  exampleControl.cancel();
  handoffActions.onPageHide(event);
  if (event.persisted) {
    runner.cancelActive();
  } else {
    exampleControl.destroy();
    runner.abortActive();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});

export default Object.freeze({ workspace, toolbar, log, info, results });
