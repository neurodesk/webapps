import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  ProgressManager,
  bindInfoTooltips,
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  createViewerToolbar,
} from "@neurodesk/webapp-components/ui";
import { downloadFile } from "@neurodesk/webapp-components/file-io";
import { sendHandoff } from "@neurodesk/webapp-components/handoff";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { parseBamHeader } from "@neurodesk/genomics-core/indexed";
import { canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawCoveragePlot } from "@neurodesk/genomics-core/plots-wave3";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { createGenomicsRunController, createHandoffActions } from "@neurodesk/genomics-core/runner";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "coverage-qc";
const APP_TITLE = "Coverage QC";
const $ = (id) => document.getElementById(id);

mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore sequencing depth and coverage distributions locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "profile", label: "Depth Profile", active: true },
    { id: "breadth", label: "Breadth Curve" },
    { id: "report", label: "Summary" },
  ],
  viewsLabel: "Coverage QC view",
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

let currentFiles = [];
let currentTargetFile = null;
let targetFromExample = false;
const exampleTargetFiles = new WeakSet();
let currentRun = null;
let activeView = "profile";
let exportVersion = 0;
let activeAnalysisRunId = 0;

const preview = createInputPreviewController({
  onUpdate: () => renderActiveView(),
});

function logScaleForMode(mode) {
  if (mode === "log") return true;
  if (mode === "linear") return false;
  return "auto";
}

function currentLogScale() {
  return logScaleForMode($("depthScale")?.value);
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

function normalizeParams(raw = {}) {
  const minMapq = raw.minMapq !== undefined ? Number(raw.minMapq) : Number($("minMapq").value);
  const targetDepth = raw.targetDepth !== undefined ? Number(raw.targetDepth) : Number($("targetDepth").value);
  const excludeDups = raw.excludeDups !== undefined ? Boolean(raw.excludeDups) : $("excludeDups").checked;
  const rawScale = raw.depthScale !== undefined ? String(raw.depthScale) : $("depthScale").value;
  const depthScale = ["auto", "linear", "log"].includes(rawScale) ? rawScale : "auto";
  if (!Number.isFinite(minMapq) || minMapq < 0 || minMapq > 60) throw new Error("Min MAPQ must be between 0 and 60.");
  if (!Number.isFinite(targetDepth) || targetDepth < 1 || targetDepth > 500) throw new Error("Target depth must be between 1 and 500.");
  return { minMapq: Math.round(minMapq), targetDepth: Math.round(targetDepth), excludeDups, depthScale };
}

function renderReportHtml(result) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const isTargeted = result.qcScope === "targets";
  const td = result.targetDepth ?? 20;
  const targetBreadth = result.breadthTarget ?? result.breadth20x;
  const cards = renderStatCards([
    { label: "Mean depth", value: `${result.meanDepth.toFixed(1)}×` },
    { label: "Median depth", value: `${result.medianDepth}×` },
    { label: "Breadth ≥1×", value: `${result.breadth1x.toFixed(1)}%` },
    { label: `Breadth ≥${td}×`, value: `${targetBreadth.toFixed(1)}%` },
    {
      label: isTargeted ? "Target reads" : "Mapped reads",
      value: isTargeted
        ? result.mappedReads.toLocaleString()
        : `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()}`,
    },
    { label: isTargeted ? "Target mean MAPQ" : "Mean MAPQ", value: result.meanMapq.toFixed(1) },
  ]);
  const rows = result.hasTargets ? result.perTarget : result.perContig;
  const tableTitle = result.hasTargets ? "Per-Target BED Coverage" : "Per-Contig Coverage";
  const table = renderDataTable(
    ["Region", "Chrom", "Length (bp)", "Reads", "Mean depth", "Median", "≥1× (%)", "≥10× (%)", `≥${td}× (%)`],
    rows.slice(0, 200).map((r) => [
      r.name,
      r.chrom,
      r.length.toLocaleString(),
      (r.reads ?? 0).toLocaleString(),
      r.meanDepth.toFixed(2),
      String(r.medianDepth),
      r.breadth1x.toFixed(1),
      r.breadth10x.toFixed(1),
      (r.breadthTarget ?? r.breadth20x).toFixed(1),
    ]),
    { numericColumns: new Set([2, 3, 4, 5, 6, 7, 8]) },
  );
  return `${warningsHtml}${cards}<h3>${tableTitle}</h3>${table}<p class="nd-hint">For research use only; not validated for clinical diagnostic sequencing QA.</p>`;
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
      $("viewerPrimary").textContent = pv.primaryText || (currentFiles.length ? currentFiles.map((f) => f.name).join(" + ") : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentTargetFile ? `Targets: ${currentTargetFile.name}` : "");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFiles.length ? currentFiles.map((f) => f.name).join(" + ") : "";
    $("viewerSecondary").textContent = currentTargetFile ? `Targets: ${currentTargetFile.name}` : "";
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
    drawCoveragePlot(canvas, result, {
      mode: activeView === "breadth" ? "breadth" : "profile",
      palette,
      logScale: currentLogScale(),
    });
  }

  const td = result.targetDepth ?? 20;
  const targetBreadth = result.breadthTarget ?? result.breadth20x;
  $("viewerPrimary").textContent = `Mean ${result.meanDepth.toFixed(1)}× · Median ${result.medianDepth}× · ≥${td}× ${targetBreadth.toFixed(1)}%`;
  const readScopeLabel = result.qcScope === "targets" ? "target reads" : "mapped";
  const dupScopeLabel = result.qcScope === "targets" ? "target dup" : "dup";
  $("viewerSecondary").textContent = `${result.mappedReads.toLocaleString()} ${readScopeLabel} · ${result.duplicateReads.toLocaleString()} ${dupScopeLabel} · ${result.hasTargets ? `${result.perTarget.length} BED targets` : `${result.perContig.length} contigs`}`;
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
  source: { app: APP_ID, title: "Coverage QC" },
  sendHandoff,
  progress,
  onStatus: status,
  runButton: $("runButton"),
  isAnalysisRunning: () => runner.isRunning,
  actions: [
    {
      target: "genome-tracks",
      targetTitle: "Genome Tracks",
      label: () => {
        const hasBai = currentFiles.some((f) => /\.bai$/i.test(f.name));
        const parts = ["BAM"];
        if (hasBai) parts.push("BAI");
        if (currentTargetFile) {
          const clean = currentTargetFile.name.replace(/\.gz$/i, "");
          if (/\.gff3?$/i.test(clean)) parts.push("GFF");
          else if (/\.gtf$/i.test(clean)) parts.push("GTF");
          else parts.push("BED");
        }
        return `Open ${parts.join("+")} in Genome Tracks`;
      },
      getFiles: () => (currentRun ? [...new Set([...currentFiles, ...(currentTargetFile ? [currentTargetFile] : [])])].filter(Boolean) : []),
    },
  ],
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

async function refreshDepthScaleExport() {
  if (!currentRun?.result || !currentRun.files?.plot || !currentRun.files?.summary || !currentRun.provenance) return;
  const ver = ++exportVersion;
  const runRef = currentRun;
  const rawScale = $("depthScale").value;
  const depthScale = ["auto", "linear", "log"].includes(rawScale) ? rawScale : "auto";
  const logScale = logScaleForMode(depthScale);

  let exportCanvas = $("canvas");
  if (activeView !== "profile") {
    exportCanvas = document.createElement("canvas");
    drawCoveragePlot(exportCanvas, runRef.result, {
      mode: "profile",
      palette: readGenomicsPalette(document),
      logScale,
    });
  }

  try {
    const plotBlob = await canvasToPngBlob(exportCanvas);
    if (ver !== exportVersion || currentRun !== runRef) return;
    const plotFile = new File([plotBlob], runRef.files.plot.file.name, { type: "image/png" });
    const updatedProvenance = {
      ...runRef.provenance,
      parameters: {
        ...runRef.provenance.parameters,
        depthScale,
      },
    };
    const summaryFile = new File(
      [JSON.stringify(updatedProvenance, null, 2)],
      runRef.files.summary.file.name,
      { type: "application/json" },
    );
    runRef.provenance = updatedProvenance;
    runRef.files = {
      ...runRef.files,
      plot: { ...runRef.files.plot, file: plotFile },
      summary: { ...runRef.files.summary, file: summaryFile },
    };
    results.render(runRef.files);
  } catch (error) {
    if (ver !== exportVersion || currentRun !== runRef) return;
    status(`Could not update coverage PNG: ${error?.message || String(error)}`, true, "technical");
  }
}

$("depthScale").addEventListener("change", () => {
  if (activeAnalysisRunId !== 0) return;
  renderActiveView();
  void refreshDepthScaleExport();
});

function updateInputUi() {
  $("fileInfo").textContent = currentFiles.length
    ? currentFiles.map((f) => `${f.name} (${f.size.toLocaleString()} B)`).join(" · ")
    : "";
  $("fileInfo").hidden = !currentFiles.length;
  $("targetInfo").textContent = currentTargetFile
    ? `${currentTargetFile.name} (${currentTargetFile.size.toLocaleString()} B)`
    : "";
  $("targetInfo").hidden = !currentTargetFile;
  $("runButton").disabled = !currentFiles.length;
}

function announceTarget(file, { restoreWithUndo = false } = {}) {
  const el = $("maskInput");
  if (!el || typeof CustomEvent !== "function") return;
  const detail = { files: file ? [file] : [] };
  if (restoreWithUndo) detail.restoreWithUndo = true;
  el.dispatchEvent(new CustomEvent("nd-files", { detail, bubbles: true }));
}

function setInputs(files, targetFile, { announcePrimary = true, announceSecondary = false, restoreSecondaryWithUndo = false, fromExample = false } = {}) {
  runner.supersedeActive();
  activeAnalysisRunId = 0;
  $("depthScale").disabled = false;
  exportVersion += 1;
  currentFiles = Array.isArray(files) ? files.filter(Boolean) : [];
  currentTargetFile = targetFile ?? null;
  if (fromExample && currentTargetFile) exampleTargetFiles.add(currentTargetFile);
  targetFromExample = Boolean(currentTargetFile && (fromExample || exampleTargetFiles.has(currentTargetFile)));
  currentRun = null;
  handoffActions.cancel();
  results.render();
  handoffActions.render();
  $("outputSection").open = false;
  updateInputUi();
  progress.reset(currentFiles.length ? "Ready" : "Drag and drop files");
  if (currentFiles.length || currentTargetFile) {
    void preview.load(currentFiles, {
      kind: "bam",
      secondaryFiles: currentTargetFile ? [currentTargetFile] : [],
      actionLabel: "Compute coverage",
      missingNote: !currentFiles.length ? "Attach a BAM alignment file (.bam) to compute coverage." : "",
      parsers: { parseBamHeader },
    });
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announcePrimary) runner.announceFiles(currentFiles);
  if (announceSecondary) announceTarget(currentTargetFile, { restoreWithUndo: restoreSecondaryWithUndo });
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFiles.length) throw new Error("Load a BAM file first.");
  const runFiles = [...currentFiles];
  const runTarget = currentTargetFile;
  const run = runner.beginRun(externalSignal);
  activeAnalysisRunId = run.runId;
  exportVersion += 1;
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  handoffActions.setBusy(true);
  $("runButton").disabled = true;
  $("depthScale").disabled = true;
  progress.begin(`Analyzing ${runFiles[0].name}…`);
  let committedRun = null;
  let committedDepthScale = null;

  try {
    const params = normalizeParams(overrideParams);
    $("depthScale").value = params.depthScale;
    const result = await run.executeWorker(
      { files: runFiles, targetFile: runTarget, options: params },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const td = result.targetDepth ?? params.targetDepth;
    const targetBreadth = result.breadthTarget ?? result.breadth20x;
    const rows = result.hasTargets ? result.perTarget : result.perContig;
    const csvText = serializeDelimited(
      ["name", "chrom", "start", "end", "length", "reads", "meanDepth", "medianDepth", "breadth1x", "breadth10x", "breadth20x", "breadth30x", "breadthTarget"],
      rows.map((r) => [
        r.name, r.chrom, r.start, r.end, r.length, r.reads ?? 0,
        r.meanDepth.toFixed(4), r.medianDepth,
        r.breadth1x.toFixed(2), r.breadth10x.toFixed(2), r.breadth20x.toFixed(2), r.breadth30x.toFixed(2),
        (r.breadthTarget ?? r.breadth20x).toFixed(2),
      ]),
      ",",
    );
    const stem = (runFiles.find((f) => /\.bam$/i.test(f.name)) || runFiles[0]).name.replace(/\.bam$/i, "") || "coverage";
    const coverageCsv = new File([csvText], `${stem}_coverage.csv`, { type: "text/csv" });
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runTarget ? `${runFiles.map((f) => f.name).join(", ")}, ${runTarget.name}` : runFiles.map((f) => f.name).join(", "),
      parameters: params,
      summary: {
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        unmappedReads: result.unmappedReads,
        duplicateReads: result.duplicateReads,
        meanDepth: Number(result.meanDepth.toFixed(4)),
        medianDepth: result.medianDepth,
        targetDepth: td,
        breadth1x: Number(result.breadth1x.toFixed(2)),
        breadth20x: Number(result.breadth20x.toFixed(2)),
        breadth30x: Number(result.breadth30x.toFixed(2)),
        breadthTarget: Number(targetBreadth.toFixed(2)),
        hasTargets: result.hasTargets,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_coverage_summary.json`, { type: "application/json" });

    $("emptyState").hidden = true;
    $("canvas").hidden = false;
    $("report").hidden = true;
    drawCoveragePlot($("canvas"), result, {
      mode: "profile",
      palette: readGenomicsPalette(document),
      logScale: logScaleForMode(params.depthScale),
    });
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_coverage.png`, { type: "image/png" });

    exportVersion += 1;
    activeView = "profile";
    toolbar.setActive("profile");
    currentRun = {
      result,
      provenance,
      files: {
        coverageCsv: { description: "Coverage table (CSV)", viewable: true, view: "report", file: coverageCsv },
        plot: { description: "Coverage plot (PNG)", viewable: true, view: "profile", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    committedRun = currentRun;
    committedDepthScale = params.depthScale;
    renderActiveView();
    results.render(currentRun.files);
    handoffActions.render();
    $("outputSection").open = true;

    const doneMsg = `Coverage ready · mean ${result.meanDepth.toFixed(1)}× · ≥${td}× ${targetBreadth.toFixed(1)}%`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "coverageCsv", file: coverageCsv },
        { role: "plot", file: plotFile },
        { role: "summary", file: summaryFile },
      ],
      provenance,
    };
  } catch (error) {
    if (run.isOwner()) {
      exportVersion += 1;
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
      progress.reset(currentFiles.length ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (activeAnalysisRunId === run.runId) {
      activeAnalysisRunId = 0;
      $("depthScale").disabled = false;
    }
    if (run.isOwner()) {
      handoffActions.setBusy(false);
      $("runButton").disabled = !currentFiles.length;
      if (committedRun && currentRun === committedRun && $("depthScale").value !== committedDepthScale) {
        renderActiveView();
        void refreshDepthScaleExport();
      }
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
  const isTargetFile = (f) => /\.(?:bed|gff3?|gtf)(?:\.gz)?$/i.test(f.name || "");
  const droppedTarget = files.find(isTargetFile) ?? null;
  const bamFiles = files.filter((f) => !isTargetFile(f));
  if (droppedTarget && bamFiles.length > 0) {
    setInputs(bamFiles, droppedTarget, { announcePrimary: true, announceSecondary: true, fromExample: false });
    status(`Loaded ${bamFiles.map((f) => f.name).join(", ")} + ${droppedTarget.name}`, false, "technical");
    return;
  }
  if (droppedTarget && bamFiles.length === 0 && currentFiles.length > 0) {
    setInputs(currentFiles, droppedTarget, { announcePrimary: false, announceSecondary: true, fromExample: false });
    status(`Attached targets ${droppedTarget.name}`, false, "technical");
    return;
  }
  const clearExTarget = targetFromExample;
  const keepTarget = clearExTarget ? null : currentTargetFile;
  setInputs(files, keepTarget, { announcePrimary: true, announceSecondary: clearExTarget, restoreSecondaryWithUndo: clearExTarget });
  status(`Loaded ${files.map((f) => f.name).join(", ")}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  const clearExTarget = targetFromExample;
  const keepTarget = clearExTarget ? null : currentTargetFile;
  setInputs([], keepTarget, { announcePrimary: false, announceSecondary: clearExTarget, restoreSecondaryWithUndo: clearExTarget });
});

$("maskInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setInputs(currentFiles, files[0], { announcePrimary: false, announceSecondary: true, fromExample: false });
  status(`Attached targets ${files[0].name}`, false, "technical");
});

$("maskInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setInputs(currentFiles, null, { announcePrimary: false, announceSecondary: false });
});

const exampleControl = createExampleSelector({
  examples,
  footerStatus: true,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: runner.exampleLoader({
    progress,
    runButton: $("runButton"),
    hasInput: () => currentFiles.length,
    applyFiles(files) {
      const bamAndBai = files.filter((f) => /\.(?:bam|bai)$/i.test(f.name));
      const bed = files.find((f) => /\.(?:bed|gff3?|gtf)(?:\.gz)?$/i.test(f.name)) ?? null;
      setInputs(bamAndBai, bed, { announcePrimary: true, announceSecondary: true, fromExample: true });
    },
  }),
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
      const ds = inputs.dataset ?? [];
      if (!ds.length) throw new Error("Missing BAM dataset input");
      const mask = inputs.mask?.[0] ?? null;
      const params = normalizeParams(parameters);
      $("minMapq").value = String(params.minMapq);
      $("targetDepth").value = String(params.targetDepth);
      $("excludeDups").checked = params.excludeDups;
      $("depthScale").value = params.depthScale;
      setInputs(ds, mask, { announcePrimary: true, announceSecondary: true });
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
    exampleControl.destroy();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});
