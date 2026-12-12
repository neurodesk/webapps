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
import { buildFilteredVcf } from "@neurodesk/genomics-core/vcf";
import { drawBarHistogram, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { buildProvenanceReport, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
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
let activeAbort = null;
let activeWorker = null;
let jobId = 0;

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

function stemName(name) {
  return name.replace(/\.vcf(?:\.gz)?$/i, "").replace(/\.gz$/i, "") || "variants";
}

function readParams() {
  const minQualRaw = Number($("minQual").value);
  const minDepthRaw = Number($("minDepth").value);
  return {
    passOnly: $("passOnly").checked,
    minQual: Number.isFinite(minQualRaw) && minQualRaw > 0 ? minQualRaw : null,
    minDepth: Number.isFinite(minDepthRaw) && minDepthRaw > 0 ? Math.round(minDepthRaw) : null,
    chrom: $("chromFilter").value.trim(),
  };
}

function renderReportHtml(result) {
  const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
  const cards = renderStatCards([
    { label: "Matched / Total", value: `${result.matchedRecords.toLocaleString()} / ${result.totalRecords.toLocaleString()}` },
    { label: "Ts / Tv ratio", value: `${tstv} (${result.transitions}/${result.transversions})` },
    { label: "SNVs", value: result.typeCounts.snv.toLocaleString() },
    { label: "Indels (Ins / Del)", value: `${result.typeCounts.ins} / ${result.typeCounts.del}` },
    { label: "Samples", value: String(result.sampleCount) },
    { label: "Format", value: result.fileFormat },
  ]);
  const sampleSection = result.samples.length
    ? `<h3>Per-sample genotypes</h3>${renderDataTable(
      ["Sample", "Het", "HomAlt", "HomRef", "Missing", "Het/Hom", "Mean DP"],
      result.samples.map((s) => [
        s.name,
        s.het,
        s.homAlt,
        s.homRef,
        s.missing,
        s.hetHomRatio === null ? "—" : s.hetHomRatio.toFixed(2),
        s.meanDp === null ? "—" : s.meanDp.toFixed(1),
      ]),
      { numericColumns: new Set([1, 2, 3, 4, 5, 6]) },
    )}`
    : "";
  const previewRows = result.preview.slice(0, 200);
  const variantTable = renderDataTable(
    ["CHROM", "POS", "ID", "REF", "ALT", "Type", "QUAL", "FILTER", "DP"],
    previewRows.map((v) => [
      v.chrom,
      v.pos.toLocaleString(),
      v.id,
      v.ref,
      v.alt,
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
  return `${cards}${sampleSection}<h3>Variants (showing ${previewRows.length} of ${result.matchedRecords.toLocaleString()})</h3>${variantTable}<p class="nd-hint">For research use only; not validated for clinical variant interpretation.</p>`;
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
    const ctx = canvas.getContext("2d");
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentFile ? `${currentFile.size.toLocaleString()} bytes` : "";
    return;
  }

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
      result.qualHistogram.map((b) => ({ label: String(b.binStart), value: b.count })),
      { palette, title: "Variant QUAL distribution", xLabel: "QUAL bin", yLabel: "Variants", color: palette.primary },
    );
  } else if (activeView === "dp") {
    drawBarHistogram(
      canvas,
      result.dpHistogram.map((b) => ({ label: String(b.binStart), value: b.count })),
      { palette, title: "Read depth (INFO/DP) distribution", xLabel: "Depth (DP)", yLabel: "Variants", color: palette.strandFwd },
    );
  } else {
    drawBarHistogram(
      canvas,
      result.chromosomes.map((c) => ({ label: c.chrom, value: c.count })),
      { palette, title: "Variants per chromosome", xLabel: "Chromosome", yLabel: "Variants", color: palette.qualityHigh },
    );
  }

  const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
  $("viewerPrimary").textContent = `${result.matchedRecords.toLocaleString()} variants · Ts/Tv ${tstv}`;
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

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

function setFile(file) {
  currentFile = file;
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = file ? `${file.name} (${file.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !file;
  $("runButton").disabled = !file;
  renderActiveView();
}

function runWorker(file, options, signal) {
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
    worker.postMessage({ id, file, options });
  });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a VCF file first.");
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const params = overrideParams ?? readParams();
  $("runButton").disabled = true;
  progress.begin(`Inspecting ${currentFile.name}…`);

  try {
    const result = await runWorker(currentFile, params, controller.signal);
    const stem = stemName(currentFile.name);
    const filteredVcfFile = new File([buildFilteredVcf(result)], `${stem}_filtered.vcf`, { type: "text/plain" });
    const tsv = serializeDelimited(
      ["CHROM", "POS", "ID", "REF", "ALT", "TYPE", "QUAL", "FILTER", "DP", "AF"],
      result.preview.map((v) => [v.chrom, v.pos, v.id, v.ref, v.alt, v.type, v.qual ?? ".", v.filter, v.dp ?? ".", v.af ?? "."]),
      "\t",
    );
    const tableFile = new File([tsv], `${stem}_variants.tsv`, { type: "text/tab-separated-values" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: currentFile.name,
      parameters: params,
      summary: {
        totalRecords: result.totalRecords,
        matchedRecords: result.matchedRecords,
        transitions: result.transitions,
        transversions: result.transversions,
        tsTvRatio: result.tsTvRatio,
        typeCounts: result.typeCounts,
        sampleCount: result.sampleCount,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = {
      result,
      files: {
        filteredVcf: { description: "Filtered VCF", viewable: true, view: "table", file: filteredVcfFile },
        table: { description: "Variant table (TSV)", viewable: true, view: "table", file: tableFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "qual", file: summaryFile },
      },
    };
    activeView = "table";
    toolbar.setActive("table");
    renderActiveView();
    results.render(currentRun.files);
    $("outputSection").open = true;

    const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
    const doneMsg = `VCF ready · ${result.matchedRecords.toLocaleString()} variants · Ts/Tv ${tstv}`;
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
    currentRun = null;
    results.render();
    $("outputSection").open = false;
    progress.reset(currentFile ? "Ready" : "Drag and drop files");
    if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
    else status("Cancelled", false, "technical");
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (activeAbort === controller) activeAbort = null;
    $("runButton").disabled = !currentFile;
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  activeAbort?.abort();
};

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setFile(files[0]);
  status(`Loaded ${files[0].name}`, false, "technical");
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
      if (!files.length) throw new Error("Missing dataset input");
      setFile(files[0]);
      if (parameters?.passOnly !== undefined) $("passOnly").checked = Boolean(parameters.passOnly);
      if (parameters?.minQual !== undefined) $("minQual").value = String(parameters.minQual);
      if (parameters?.minDepth !== undefined) $("minDepth").value = String(parameters.minDepth);
      if (parameters?.chrom !== undefined) $("chromFilter").value = String(parameters.chrom);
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
