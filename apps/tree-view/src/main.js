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
import { GenomicsLimitError } from "@neurodesk/genomics-core/io";
import { analyzeTree, parseNewick } from "@neurodesk/genomics-core/newick";
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawPhylogeneticTree } from "@neurodesk/genomics-core/plots-wave2";
import { createInputPreviewController, renderNewickPreviewResult, renderStagedFilesPreviewHtml } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, formatStatusWithNotice, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "tree-view";
const APP_TITLE = "Tree View";
const PREVIEW_MAX_NODES = 5000;

function formatPreviewBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildMetaPreviewFromResult(result) {
  const cols = result?.metadata?.columns;
  if (!Array.isArray(cols) || !cols.length || !Array.isArray(result.tips)) return null;
  const shownCols = cols.slice(0, 7);
  const matchedTips = result.tips.filter((t) => t?.attributes && Object.keys(t.attributes).length > 0);
  if (!matchedTips.length) return null;
  const displayHeaders = ["Taxon", ...shownCols];
  const rows = matchedTips.slice(0, 10).map((tip) => [
    String(tip.name ?? ""),
    ...shownCols.map((col) => {
      const val = String(tip.attributes?.[col] ?? "").trim();
      return val.length > 48 ? `${val.slice(0, 47)}…` : val;
    }),
  ]);
  const numericColumns = new Set();
  for (let c = 1; c < displayHeaders.length; c++) {
    let seen = 0;
    let nums = 0;
    for (const row of rows) {
      const val = row[c];
      if (!val || /^(?:na|nan|null|\.|—|-)$/i.test(val)) continue;
      seen += 1;
      if (Number.isFinite(Number(val))) nums += 1;
    }
    if (seen > 0 && nums / seen >= 0.7) numericColumns.add(c);
  }
  return { displayHeaders, rows, numericColumns };
}

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore, reroot, and annotate Newick phylogenetic trees locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "rectangular", label: "Rectangular", active: true },
    { id: "radial", label: "Radial" },
    { id: "report", label: "Tips Table" },
  ],
  viewsLabel: "Tree View layout",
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
let currentMetaFile = null;
let metaFromExample = false;
const exampleMetaFiles = new WeakSet();
let currentRun = null;
let activeView = "rectangular";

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

function normalizeParams(raw = {}) {
  const rooting = raw.rooting ?? $("rootingSelect").value;
  return {
    rooting: ["as-is", "midpoint", "outgroup"].includes(rooting) ? rooting : "as-is",
    outgroupTip: raw.outgroupTip !== undefined ? String(raw.outgroupTip).trim() : $("outgroupInput").value.trim(),
    showBranchLengths: raw.showBranchLengths !== undefined ? Boolean(raw.showBranchLengths) : $("useLengths").checked,
  };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const cards = renderStatCards([
    { label: "Tips (taxa)", value: result.tipCount.toLocaleString() },
    { label: "Total nodes", value: result.nodeCount.toLocaleString() },
    { label: "Rooting", value: result.rooting },
    { label: "Max root-to-tip", value: result.hasBranchLengths ? result.maxDepth.toFixed(4) : "cladogram" },
    { label: "Total branch len", value: result.hasBranchLengths ? result.totalBranchLength.toFixed(4) : "—" },
    { label: "Metadata matched", value: result.metadata ? `${result.metadata.matchedCount}/${result.tipCount}` : "none" },
  ]);
  const table = renderDataTable(
    ["Taxon", "Group", "Terminal length", "Root-to-tip"],
    result.tips.slice(0, 250).map((t) => [
      t.name,
      t.group || "—",
      t.branchLength !== null ? t.branchLength.toFixed(5) : "—",
      t.rootToTipDistance.toFixed(5),
    ]),
    { numericColumns: new Set([2, 3]) },
  );
  return `${warningsHtml}${cards}<h3>Taxa (${result.tips.length})</h3>${table}<p class="nd-hint">For research use only; displays existing Newick topologies.</p>`;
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
      if (pv.viewerData?.result && activeView !== "report") {
        canvas.hidden = false;
        reportEl.hidden = true;
        drawPhylogeneticTree(canvas, pv.viewerData.result, {
          layoutMode: activeView === "radial" ? "radial" : "rectangular",
          showSupport: $("showSupport").checked,
          palette,
        });
      } else {
        canvas.hidden = true;
        reportEl.hidden = false;
        reportEl.innerHTML = pv.html;
      }
      $("viewerPrimary").textContent = pv.primaryText || (currentFile ? currentFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "");
      return;
    }
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette });
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "";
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
    drawPhylogeneticTree(canvas, result, {
      layoutMode: activeView === "radial" ? "radial" : "rectangular",
      showSupport: $("showSupport").checked,
      palette,
    });
  }

  $("viewerPrimary").textContent = `${result.tipCount} taxa · ${result.rooting} rooting`;
  const secBase = result.hasBranchLengths
    ? `Max depth ${result.maxDepth.toFixed(3)} · total length ${result.totalBranchLength.toFixed(3)}`
    : "Cladogram (no branch lengths)";
  $("viewerSecondary").textContent = formatStatusWithNotice(secBase, result.warnings);
}

function currentIdleSecondary() {
  if (currentRun?.result) {
    const { result } = currentRun;
    const secBase = result.hasBranchLengths
      ? `Max depth ${result.maxDepth.toFixed(3)} · total length ${result.totalBranchLength.toFixed(3)}`
      : "Cladogram (no branch lengths)";
    return formatStatusWithNotice(secBase, result.warnings);
  }
  if (preview.hasPreview()) {
    return preview.getState().secondaryText || (currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "");
  }
  return currentMetaFile ? `Metadata: ${currentMetaFile.name}` : "";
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

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

function updateInputUi() {
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("metaInfo").textContent = currentMetaFile ? `${currentMetaFile.name} (${currentMetaFile.size.toLocaleString()} B)` : "";
  $("metaInfo").hidden = !currentMetaFile;
  $("runButton").disabled = !currentFile;
}

function announceMeta(file, { restoreWithUndo = false } = {}) {
  const el = $("metadataInput");
  if (!el || typeof CustomEvent !== "function") return;
  const detail = { files: file ? [file] : [] };
  if (restoreWithUndo) detail.restoreWithUndo = true;
  el.dispatchEvent(new CustomEvent("nd-files", {
    detail,
    bubbles: true,
  }));
}

function setInputs(file, metaFile, { announcePrimary = true, announceSecondary = false, restoreSecondaryWithUndo = false, fromExample = false } = {}) {
  runner.supersedeActive();
  currentFile = file ?? null;
  currentMetaFile = metaFile ?? null;
  if (fromExample && currentMetaFile) exampleMetaFiles.add(currentMetaFile);
  metaFromExample = Boolean(currentMetaFile && (fromExample || exampleMetaFiles.has(currentMetaFile)));
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  updateInputUi();
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  if (currentFile || currentMetaFile) {
    const missingNote = !currentFile && currentMetaFile ? "Drop a Newick tree (.nwk or .tre) to render." : "";
    void preview.load(currentFile ? [currentFile] : [], {
      kind: "newick",
      secondaryFiles: currentMetaFile ? [currentMetaFile] : [],
      actionLabel: "Render tree",
      missingNote,
      parsers: {
        maxNodes: PREVIEW_MAX_NODES,
        parseNewick: (text, opts) => parseNewick(text, { ...opts, maxNodes: PREVIEW_MAX_NODES }),
      },
      parseViewer: currentFile
        ? async (allFiles, { signal, maxDecompressedBytes }) => {
          const treeFile = allFiles[0] ?? null;
          const metaFile = allFiles[1] ?? null;
          if (!treeFile) return null;
          try {
            signal?.throwIfAborted();
            const result = await analyzeTree(treeFile, {
              metadataFile: metaFile,
              rooting: "as-is",
              maxDecompressedBytes,
              maxNodes: PREVIEW_MAX_NODES,
              signal,
            });
            signal?.throwIfAborted();
            const metaPreview = metaFile ? buildMetaPreviewFromResult(result) : null;
            const summary = renderNewickPreviewResult(result, treeFile, metaPreview, metaFile, {
              actionLabel: "Render tree",
              missingNote,
            });
            return {
              viewerData: { kind: "tree-view", result },
              ...summary,
            };
          } catch (err) {
            if (signal?.aborted) throw err;
            const isNodeLimit = /exceeds .* nodes/i.test(err?.message || "");
            const isByteLimit = err instanceof GenomicsLimitError || err?.name === "GenomicsLimitError";
            if (isNodeLimit || isByteLimit) {
              const previewCard = {
                label: "Preview",
                value: isNodeLimit
                  ? "Large tree (>5,000 nodes — click Render tree)"
                  : "Large input (>2 MB — click Render tree)",
              };
              const renderHtml = (extraCards = []) => renderStagedFilesPreviewHtml(allFiles, {
                actionLabel: "Render tree",
                missingNote,
                extraCards: [previewCard, ...(Array.isArray(extraCards) ? extraCards : [])],
              });
              const totalBytes = allFiles.reduce((sum, f) => sum + (Number(f?.size) || 0), 0);
              const sizeText = formatPreviewBytes(totalBytes);
              return {
                viewerData: null,
                html: renderHtml(),
                renderHtml,
                primaryText: `${treeFile.name} · large tree staged`,
                secondaryText: metaFile ? `${sizeText} · Meta: ${metaFile.name}` : sizeText,
              };
            }
            return null;
          }
        }
        : undefined,
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announcePrimary) runner.announceFiles(currentFile ? [currentFile] : []);
  if (announceSecondary) announceMeta(currentMetaFile, { restoreWithUndo: restoreSecondaryWithUndo });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a Newick tree file first.");
  const runFile = currentFile;
  const runMeta = currentMetaFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Parsing ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ file: runFile, metadataFile: runMeta, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runFile.name.replace(/\.(?:nwk|newick|tre|tree|txt)(?:\.gz)?$/i, "") || "tree";
    const newickFile = new File([result.newick], `${stem}_${result.rooting}.nwk`, { type: "text/plain" });
    const tipCsv = serializeDelimited(
      ["taxon", "group", "branchLength", "rootToTipDistance"],
      result.tips.map((t) => [t.name, t.group || "", t.branchLength ?? "", t.rootToTipDistance.toFixed(6)]),
      ",",
    );
    const tipsFile = new File([tipCsv], `${stem}_tips.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runMeta ? `${runFile.name}, ${runMeta.name}` : runFile.name,
      parameters: params,
      summary: {
        tipCount: result.tipCount,
        nodeCount: result.nodeCount,
        rooting: result.rooting,
        hasBranchLengths: result.hasBranchLengths,
        maxDepth: Number(result.maxDepth.toFixed(6)),
        totalBranchLength: Number(result.totalBranchLength.toFixed(6)),
        metadataMatched: result.metadata?.matchedCount ?? 0,
        groups: result.groups,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });

    currentRun = { result, files: {} };
    activeView = "rectangular";
    toolbar.setActive("rectangular");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_tree.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        newick: { description: "Rerooted tree (Newick)", viewable: true, view: "rectangular", file: newickFile },
        tips: { description: "Tip annotations (CSV)", viewable: true, view: "report", file: tipsFile },
        plot: { description: "Tree image (PNG)", viewable: true, view: "rectangular", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const doneMsg = formatStatusWithNotice(`Tree ready · ${result.tipCount} tips · ${result.rooting} rooting`, result.warnings);
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "newick", file: newickFile },
        { role: "tips", file: tipsFile },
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

$("showSupport").addEventListener("change", () => renderActiveView());

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  const clearExampleMeta = metaFromExample;
  const keepMeta = clearExampleMeta ? null : currentMetaFile;
  setInputs(files[0], keepMeta, { announcePrimary: true, announceSecondary: clearExampleMeta, restoreSecondaryWithUndo: clearExampleMeta });
  status(`Loaded ${files[0].name}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  const clearExampleMeta = metaFromExample;
  const keepMeta = clearExampleMeta ? null : currentMetaFile;
  setInputs(null, keepMeta, { announcePrimary: false, announceSecondary: clearExampleMeta, restoreSecondaryWithUndo: clearExampleMeta });
});

$("metadataInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setInputs(currentFile, files[0], { announcePrimary: false, announceSecondary: true, fromExample: false });
  status(`Attached metadata ${files[0].name}`, false, "technical");
});

$("metadataInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setInputs(currentFile, null, { announcePrimary: false, announceSecondary: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (!files.length) throw new Error("Example returned no files");
    setInputs(files[0], files[1] ?? null, { announcePrimary: true, announceSecondary: true, fromExample: true });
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
    render: async ({ inputs, parameters, signal }) => {
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing Newick tree input");
      const meta = (inputs.metadata ?? [])[0] ?? null;
      setInputs(ds[0], meta);
      const params = normalizeParams(parameters);
      $("rootingSelect").value = params.rooting;
      $("outgroupInput").value = params.outgroupTip;
      $("useLengths").checked = params.showBranchLengths;
      return runAnalysis(signal, params);
    },
  },
});

window.addEventListener("pagehide", (event) => {
  exampleControl.cancel();
  preview.cancel();
  if (event.persisted) {
    runner.cancelActive();
  } else {
    exampleControl.destroy();
    runner.supersedeActive();
    stopHover();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});

export default Object.freeze({ workspace, toolbar, log, info, results });
