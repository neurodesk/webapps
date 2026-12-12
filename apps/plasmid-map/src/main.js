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
import { serializeGenBank } from "@neurodesk/genomics-core/genbank";
import { canvasToPngBlob, drawPlasmidMap, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { buildProvenanceReport, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "plasmid-map";
const APP_TITLE = "Plasmid Map";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Annotated circular and linear plasmid maps, ORFs, and restriction sites",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "circular", label: "Circular", active: true },
    { id: "linear", label: "Linear" },
    { id: "report", label: "Features & Sites" },
  ],
  viewsLabel: "Plasmid Map view",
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
let activeView = "circular";
let activeAbort = null;
let activeWorker = null;
let jobId = 0;

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

function readParams() {
  return {
    minOrfAa: Math.max(20, Math.min(1000, Math.round(Number($("minOrfAa").value) || 100))),
    geneticCode: Number($("geneticCode").value) === 1 ? 1 : 11,
    uniqueCuttersOnly: $("uniqueCuttersOnly").checked,
  };
}

function renderReportHtml(result) {
  const { record, gcPercent, orfs, restrictionSites } = result;
  const cards = renderStatCards([
    { label: "Construct", value: record.name },
    { label: "Length", value: `${record.length.toLocaleString()} bp` },
    { label: "Topology", value: record.topology },
    { label: "GC content", value: `${gcPercent.toFixed(1)}%` },
    { label: "Features / ORFs", value: `${record.features.length} / ${orfs.length}` },
    { label: "Restriction sites", value: String(restrictionSites.length) },
  ]);
  const featTable = renderDataTable(
    ["Label", "Type", "Start", "End", "Length (bp)", "Strand"],
    record.features.map((f) => [f.label, f.type, f.start, f.end, f.end - f.start + 1, f.strand >= 0 ? "+" : "-"]),
    { numericColumns: new Set([2, 3, 4]) },
  );
  const siteTable = renderDataTable(
    ["Enzyme", "Site", "Cut pos", "Overhang", "Total cuts"],
    restrictionSites.map((s) => [s.enzyme, s.site, s.cutPos, s.overhang, s.cutCount]),
    { numericColumns: new Set([2, 4]) },
  );
  const orfTable = renderDataTable(
    ["Frame", "Start", "End", "Length (aa)", "Start codon"],
    orfs.slice(0, 30).map((o) => [o.frame > 0 ? `+${o.frame}` : String(o.frame), o.start, o.end, o.lengthAa, o.startCodon]),
    { numericColumns: new Set([1, 2, 3]) },
  );
  return `${cards}<h3>Annotated features</h3>${featTable}<h3>Restriction sites</h3>${siteTable}<h3>Detected ORFs</h3>${orfTable}`;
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
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentFile ? `${currentFile.size.toLocaleString()} bytes` : "";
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
    drawPlasmidMap(canvas, result.record, {
      palette,
      mode: activeView === "linear" ? "linear" : "circular",
      orfs: result.orfs,
      restrictionSites: result.restrictionSites,
    });
  }

  $("viewerPrimary").textContent = `${result.record.name} · ${result.record.length.toLocaleString()} bp · GC ${result.gcPercent.toFixed(1)}%`;
  $("viewerSecondary").textContent = `${result.record.features.length} features · ${result.orfs.length} ORFs · ${result.restrictionSites.length} cut sites`;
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
  if (!currentFile) throw new Error("Load a GenBank or FASTA file first.");
  activeAbort?.abort();
  const controller = new AbortController();
  activeAbort = controller;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const params = overrideParams ?? readParams();
  $("runButton").disabled = true;
  progress.begin(`Mapping ${currentFile.name}…`);

  try {
    const result = await runWorker(currentFile, params, controller.signal);
    const stem = result.record.name || "plasmid";
    const gbText = serializeGenBank(result.record);
    const genbankFile = new File([gbText], `${stem}_annotated.gb`, { type: "text/plain" });
    const featTsv = serializeDelimited(
      ["kind", "name", "start", "end", "strand", "detail"],
      [
        ...result.record.features.map((f) => ["feature", f.label, f.start, f.end, f.strand >= 0 ? "+" : "-", f.type]),
        ...result.restrictionSites.map((s) => ["restriction", s.enzyme, s.start, s.cutPos, "+", s.site]),
        ...result.orfs.map((o, idx) => ["orf", `ORF_${idx + 1}`, o.start, o.end, o.strand >= 0 ? "+" : "-", `${o.lengthAa} aa`]),
      ],
      "\t",
    );
    const featuresFile = new File([featTsv], `${stem}_features.tsv`, { type: "text/tab-separated-values" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: currentFile.name,
      parameters: params,
      summary: {
        name: result.record.name,
        length: result.record.length,
        topology: result.record.topology,
        gcPercent: result.gcPercent,
        featureCount: result.record.features.length,
        orfCount: result.orfs.length,
        restrictionSiteCount: result.restrictionSites.length,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = result.record.topology === "circular" ? "circular" : "linear";
    toolbar.setActive(activeView);
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    const plotFile = new File([plotBlob], `${stem}_map.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        genbank: { description: "Annotated GenBank (.gb)", viewable: true, view: "report", file: genbankFile },
        features: { description: "Features & sites (TSV)", viewable: true, view: "report", file: featuresFile },
        plot: { description: "Plasmid map (PNG)", viewable: true, view: activeView, file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const doneMsg = `Map ready · ${result.record.name} (${result.record.length.toLocaleString()} bp) · ${result.restrictionSites.length} cut sites`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "genbank", file: genbankFile },
        { role: "features", file: featuresFile },
        { role: "plot", file: plotFile },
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
    map: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing dataset input");
      setFile(files[0]);
      if (parameters?.minOrfAa !== undefined) $("minOrfAa").value = String(parameters.minOrfAa);
      if (parameters?.geneticCode !== undefined) $("geneticCode").value = String(parameters.geneticCode);
      if (parameters?.uniqueCuttersOnly !== undefined) $("uniqueCuttersOnly").checked = Boolean(parameters.uniqueCuttersOnly);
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
