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
import { MAX_GENBANK_BYTES, parseSequenceRecord, serializeGenBank } from "@neurodesk/genomics-core/genbank";
import { readBoundedText } from "@neurodesk/genomics-core/io";
import { canvasToPngBlob, clearCanvas, drawPlasmidMap, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { MAX_VIEWER_PREVIEW_BYTES, createInputPreviewController, renderGenbankPreviewResult } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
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
let userPickedView = false;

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
  onUpdate: (pv) => {
    if (!currentRun) {
      if (pv.status === "ready" && pv.viewerData?.record && !userPickedView) {
        activeView = pv.viewerData.record.topology === "circular" ? "circular" : "linear";
        toolbar.setActive(activeView);
      }
      renderActiveView();
    }
  },
});

function normalizeParams(raw = {}) {
  const minOrfNum = Number(raw.minOrfAa ?? $("minOrfAa").value);
  const codeNum = Number(raw.geneticCode ?? $("geneticCode").value);
  const rawTopo = String(raw.topology ?? $("topology").value).toLowerCase();
  const topology = ["auto", "circular", "linear"].includes(rawTopo) ? rawTopo : "auto";
  const uniqueCuttersOnly = raw.uniqueCuttersOnly !== undefined
    ? Boolean(raw.uniqueCuttersOnly)
    : $("uniqueCuttersOnly").checked;
  return {
    minOrfAa: Number.isFinite(minOrfNum) ? Math.max(20, Math.min(1000, Math.round(minOrfNum))) : 100,
    geneticCode: codeNum === 1 ? 1 : 11,
    topology,
    uniqueCuttersOnly,
  };
}

function renderReportHtml(result) {
  const { record, gcPercent, orfs, restrictionSites, enzymeDigests = [] } = result;
  const skippedNotice = record.skippedFeatures > 0
    ? `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(String(record.skippedFeatures))} feature(s) with unsupported GenBank location syntax were skipped and omitted from export.</p>`
    : "";
  const cards = renderStatCards([
    { label: "Construct", value: record.name },
    { label: "Length", value: `${record.length.toLocaleString()} bp` },
    { label: "Topology", value: record.topology },
    { label: "GC content", value: `${gcPercent.toFixed(1)}%` },
    { label: "Features / ORFs", value: `${record.features.length} / ${orfs.length}` },
    { label: "Restriction sites", value: String(restrictionSites.length) },
  ]);
  const shownFeatures = record.features.slice(0, 200);
  const featTable = renderDataTable(
    ["Label", "Type", "Location", "Span (bp)", "Strand"],
    shownFeatures.map((f) => [
      f.label,
      f.type,
      f.rawLocation || `${f.start}..${f.end}`,
      f.spanBp ?? (f.end - f.start + 1),
      f.strand >= 0 ? "+" : "-",
    ]),
    { numericColumns: new Set([3]) },
  );
  const shownSites = restrictionSites.slice(0, 200);
  const siteTable = renderDataTable(
    ["Enzyme", "Recognition", "Cut pos", "Strand", "Overhang", "Total cuts"],
    shownSites.map((s) => [s.enzyme, s.motif, s.cutPos, s.strand ?? "+", s.overhang, s.cutCount]),
    { numericColumns: new Set([2, 5]) },
  );
  const shownDigests = enzymeDigests.slice(0, 50);
  const digestSection = shownDigests.length
    ? `<h3>Virtual single-enzyme digests</h3>${renderDataTable(
      ["Enzyme", "Cuts", "Fragment sizes (bp)"],
      shownDigests.map((d) => [d.enzyme, d.cutCount, d.fragments.map((bp) => bp.toLocaleString()).join(", ")]),
      { numericColumns: new Set([1]) },
    )}`
    : "";
  const shownOrfs = orfs.slice(0, 50);
  const orfTable = renderDataTable(
    ["Frame", "Start", "End", "Length (aa)", "Start codon"],
    shownOrfs.map((o) => [o.frame > 0 ? `+${o.frame}` : String(o.frame), o.start, o.end, o.lengthAa, o.startCodon]),
    { numericColumns: new Set([1, 2, 3]) },
  );
  return `${skippedNotice}${cards}<h3>Annotated features (${shownFeatures.length} of ${record.features.length})</h3>${featTable}<h3>Restriction sites (${shownSites.length} of ${restrictionSites.length})</h3>${siteTable}${digestSection}<h3>Detected ORFs (${shownOrfs.length} of ${orfs.length})</h3>${orfTable}<p class="nd-hint">For research use only; verify constructs experimentally.</p>`;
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
      if (pv.viewerData?.record && activeView !== "report") {
        canvas.hidden = false;
        reportEl.hidden = true;
        drawPlasmidMap(canvas, pv.viewerData.record, {
          palette,
          mode: activeView === "linear" ? "linear" : "circular",
          orfs: [],
          restrictionSites: [],
          showOrfs: false,
          showSites: false,
        });
      } else {
        canvas.hidden = true;
        reportEl.hidden = false;
        reportEl.innerHTML = pv.html;
      }
      $("viewerPrimary").textContent = pv.primaryText || (currentFile ? currentFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentFile ? `${currentFile.size.toLocaleString()} bytes` : "");
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette });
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
  userPickedView = true;
  activeView = detail.value;
  renderActiveView();
});

function setFile(file, { announce = true } = {}) {
  runner.supersedeActive();
  currentFile = file ?? null;
  currentRun = null;
  userPickedView = false;
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("runButton").disabled = !currentFile;
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile) {
    void preview.load([currentFile], {
      kind: "genbank",
      actionLabel: "Build plasmid map",
      parsers: { parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
      parseViewer: async (files, { signal, maxDecompressedBytes }) => {
        const stagedFile = files[0];
        if (!stagedFile) return null;
        try {
          const cap = Math.min(maxDecompressedBytes ?? MAX_VIEWER_PREVIEW_BYTES, MAX_VIEWER_PREVIEW_BYTES);
          const text = await readBoundedText(stagedFile, { maxDecompressedBytes: cap, signal });
          signal?.throwIfAborted();
          const record = parseSequenceRecord(text);
          const summary = renderGenbankPreviewResult(record, stagedFile, { actionLabel: "Build plasmid map" });
          return {
            viewerData: { kind: "plasmid-map", record },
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
  if (!currentFile) throw new Error("Load a GenBank or FASTA file first.");
  const runFile = currentFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Mapping ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ file: runFile, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const stem = result.record.name || "plasmid";
    const orfFeatures = result.orfs.map((o, idx) => ({
      type: "CDS",
      start: o.start,
      end: o.end,
      strand: o.strand,
      segments: o.segments,
      label: `ORF_${idx + 1}`,
      qualifiers: {
        label: `ORF_${idx + 1}`,
        note: `Detected ORF (${o.lengthAa} aa, frame ${o.frame > 0 ? `+${o.frame}` : o.frame}, start ${o.startCodon})`,
      },
    }));
    const gbText = serializeGenBank(result.record, orfFeatures);
    const genbankFile = new File([gbText], `${stem}_annotated.gb`, { type: "text/plain" });
    const featTsv = serializeDelimited(
      ["kind", "name", "start", "end", "strand", "detail"],
      [
        ...result.record.features.map((f) => ["feature", f.label, f.start, f.end, f.strand >= 0 ? "+" : "-", f.rawLocation || f.type]),
        ...result.restrictionSites.map((s) => ["restriction", s.enzyme, s.start, s.cutPos, s.strand ?? "+", s.motif]),
        ...result.orfs.map((o, idx) => ["orf", `ORF_${idx + 1}`, o.start, o.end, o.strand >= 0 ? "+" : "-", `${o.lengthAa} aa`]),
      ],
      "\t",
    );
    const featuresFile = new File([featTsv], `${stem}_features.tsv`, { type: "text/tab-separated-values" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
      parameters: params,
      summary: {
        name: result.record.name,
        length: result.record.length,
        topology: result.record.topology,
        gcPercent: result.gcPercent,
        featureCount: result.record.features.length,
        skippedFeatures: result.record.skippedFeatures ?? 0,
        orfCount: result.orfs.length,
        restrictionSiteCount: result.restrictionSites.length,
        enzymeDigestCount: result.enzymeDigests?.length ?? 0,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = result.record.topology === "circular" ? "circular" : "linear";
    toolbar.setActive(activeView);
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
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

    const skippedTag = result.record.skippedFeatures > 0 ? ` · ${result.record.skippedFeatures} unsupported feature(s) skipped` : "";
    const doneMsg = `Map ready · ${result.record.name} (${result.record.length.toLocaleString()} bp) · ${result.restrictionSites.length} cut sites${skippedTag}`;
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
  setFile(files[0]);
  status(`Loaded ${files[0].name}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  preview.clear();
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
    map: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing dataset input");
      setFile(files[0]);
      const params = normalizeParams(parameters);
      $("minOrfAa").value = String(params.minOrfAa);
      $("geneticCode").value = String(params.geneticCode);
      $("topology").value = params.topology;
      $("uniqueCuttersOnly").checked = params.uniqueCuttersOnly;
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
