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
import { parseTrackFile, resolveGenomeRegion, serializeBed } from "@neurodesk/genomics-core/intervals";
import { parseBamHeader, parseBigWigHeader, parseVcfContigLengths, sameChromName } from "@neurodesk/genomics-core/indexed";
import { bindCanvasHoverInspector, canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawGenomeTracks } from "@neurodesk/genomics-core/plots-wave2";
import { MAX_VIEWER_PREVIEW_BYTES, createInputPreviewController, renderTracksPreviewResult } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, formatStatusWithNotice, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController, createHandoffActions } from "@neurodesk/genomics-core/runner";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "genome-tracks";
const APP_TITLE = "Genome Tracks";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Browse BED, bedGraph, GFF3, and FASTA genomic tracks locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "tracks", label: "Tracks", active: true },
    { id: "report", label: "Features" },
  ],
  viewsLabel: "Genome Tracks view",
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
let currentRun = null;
let activeView = "tracks";
let activeRegion = null;
let exportVersion = 0;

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

function regionFeatures(result, region) {
  const out = [];
  for (const track of result.tracks) {
    const items = track.format === "gff"
      ? track.features
      : track.format === "bed"
        ? track.intervals
        : track.format === "vcf"
          ? track.variants
          : track.format === "bam"
            ? track.reads
            : [];
    for (const iv of items || []) {
      if (sameChromName(iv.chrom, region.chrom) && iv.end > region.start && iv.start < region.end) {
        out.push({ ...iv, track: track.name, format: track.format });
      }
    }
  }
  return out;
}

function setNavDisabled(disabled) {
  for (const id of ["zoomInBtn", "zoomOutBtn", "panLeftBtn", "panRightBtn"]) {
    $(id).disabled = disabled;
  }
}

function renderReportHtml(result, region) {
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const feats = regionFeatures(result, region);
  const totalBins = result.tracks.reduce((sum, t) => sum + (t.bins?.length || 0), 0);
  const cards = renderStatCards([
    { label: "Tracks loaded", value: String(result.tracks.length) },
    { label: "Contigs", value: String(result.chroms.length) },
    { label: "Features in view", value: feats.length.toLocaleString() },
    { label: "Signal bins", value: totalBins.toLocaleString() },
  ]);
  const table = renderDataTable(
    ["Track", "Name", "Type", "Chrom", "Start", "End", "Strand"],
    feats.slice(0, 200).map((f) => [
      f.track,
      f.name,
      f.type || f.format.toUpperCase(),
      f.chrom,
      (f.start + 1).toLocaleString(),
      f.end.toLocaleString(),
      f.strand || ".",
    ]),
    { numericColumns: new Set([4, 5]) },
  );
  return `${warningsHtml}${cards}<h3>Features in ${escapeHtml(region.chrom)}:${(region.start + 1).toLocaleString()}-${region.end.toLocaleString()}</h3>${table}<p class="nd-hint">For research use only; coordinates shown as 1-based inclusive display ranges.</p>`;
}

function renderActiveView() {
  const canvas = $("canvas");
  const reportEl = $("report");
  const emptyEl = $("emptyState");
  const hasRun = Boolean(currentRun && activeRegion);
  const hasReadyExports = Boolean(currentRun?.files?.regionBed?.file && activeRegion);
  setNavDisabled(!hasReadyExports);

  if (!hasRun) {
    if (preview.hasPreview()) {
      const pv = preview.getState();
      const palette = readGenomicsPalette(document);
      emptyEl.hidden = true;
      if (pv.viewerData && activeView !== "report") {
        canvas.hidden = false;
        reportEl.hidden = true;
        drawGenomeTracks(canvas, {
          tracks: pv.viewerData.tracks,
          region: pv.viewerData.region,
          palette,
        });
      } else {
        canvas.hidden = true;
        reportEl.hidden = false;
        reportEl.innerHTML = pv.html;
      }
      $("viewerPrimary").textContent = pv.primaryText || (currentFiles.length ? `${currentFiles.length} track(s) staged` : "");
      $("viewerSecondary").textContent = pv.secondaryText || currentFiles.map((f) => f.name).join(", ");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFiles.length ? `${currentFiles.length} track(s) staged` : "";
    $("viewerSecondary").textContent = currentFiles.map((f) => f.name).join(", ");
    return;
  }
  emptyEl.hidden = true;

  const { result } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result, activeRegion);
  } else {
    drawGenomeTracks(canvas, { tracks: result.tracks, region: activeRegion, palette });
  }

  const span = activeRegion.end - activeRegion.start;
  $("viewerPrimary").textContent = `${activeRegion.chrom}:${(activeRegion.start + 1).toLocaleString()}-${activeRegion.end.toLocaleString()} (${span.toLocaleString()} bp)`;
  $("viewerSecondary").textContent = formatStatusWithNotice(
    `${result.tracks.length} tracks · ${result.tracks.map((t) => t.format.toUpperCase()).join(" + ")}`,
    result.warnings,
  );
}

function currentIdleSecondary() {
  if (currentRun?.result) {
    const { result } = currentRun;
    return formatStatusWithNotice(
      `${result.tracks.length} tracks · ${result.tracks.map((t) => t.format.toUpperCase()).join(" + ")}`,
      result.warnings,
    );
  }
  if (preview.hasPreview()) {
    const pv = preview.getState();
    if (pv.secondaryText) return pv.secondaryText;
  }
  return currentFiles.map((f) => f.name).join(", ");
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
  source: { app: APP_ID, title: "Genome Tracks" },
  sendHandoff,
  progress,
  onStatus: status,
  runButton: $("runButton"),
  isAnalysisRunning: () => runner.isRunning,
  actions: [
    {
      target: "interval-tools",
      targetTitle: "Interval Tools",
      label: "Open region BED in Interval Tools",
      getFiles: () => [currentRun?.files?.regionBed?.file].filter(Boolean),
    },
  ],
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

const PREVIEW_BINARY_OR_VCF_RE = /\.(?:bw|bigwig|bam|bai|tbi|vcf\.gz|vcf\.bgz|vcf|csi|cram|crai)$/i;
const PREVIEW_MAX_TRACK_INTERVALS = 25_000;

function estimateTrackBytes(file, track) {
  let est = Number(file.size) || 0;
  if (track.format === "fasta") est = Math.max(est, Number(track.totalBp) || 0);
  else if (track.format === "gff") est = Math.max(est, (track.features?.length || 0) * 80);
  else if (track.format === "bedgraph") est = Math.max(est, (track.bins?.length || 0) * 28);
  else est = Math.max(est, (track.intervals?.length || 0) * 40);
  return est;
}

function trackItemCount(track) {
  if (track.format === "gff") return track.features?.length || 0;
  if (track.format === "bedgraph") return track.bins?.length || 0;
  if (track.format === "bed") return track.intervals?.length || 0;
  return 0;
}

function loadTracksPreview(files) {
  void preview.load(files, {
    kind: "tracks",
    actionLabel: "Render tracks",
    parsers: { parseBamHeader, parseBigWigHeader, parseVcfContigLengths },
    parseViewer: async (allFiles, { signal, maxDecompressedBytes }) => {
      if (!allFiles.length || allFiles.some((f) => PREVIEW_BINARY_OR_VCF_RE.test(f.name || ""))) {
        return null;
      }
      try {
        let remainingBytes = Math.min(maxDecompressedBytes ?? MAX_VIEWER_PREVIEW_BYTES, MAX_VIEWER_PREVIEW_BYTES);
        let remainingIntervals = PREVIEW_MAX_TRACK_INTERVALS;
        const tracks = [];
        const chromBounds = new Map();
        const chromOrder = [];
        for (const file of allFiles) {
          signal?.throwIfAborted();
          if (remainingBytes <= 0 || remainingIntervals <= 0) return null;
          const track = await parseTrackFile(file, {
            maxDecompressedBytes: remainingBytes,
            maxIntervals: remainingIntervals,
            maxBp: remainingBytes,
            signal,
          });
          if (track.truncated) return null;
          remainingBytes -= Number.isFinite(track.decompressedBytes)
            ? track.decompressedBytes
            : estimateTrackBytes(file, track);
          remainingIntervals -= trackItemCount(track);
          if (remainingBytes < 0 || remainingIntervals < 0) return null;
          tracks.push(track);
          for (const [chrom, len] of Object.entries(track.chromBounds || {})) {
            if (!chromBounds.has(chrom)) chromOrder.push(chrom);
            chromBounds.set(chrom, Math.max(chromBounds.get(chrom) || 0, len));
          }
        }
        if (!chromOrder.length) return null;
        const regionText = $("regionInput").value.trim();
        let resolved;
        try {
          resolved = resolveGenomeRegion(chromBounds, chromOrder, regionText);
        } catch (err) {
          const fallback = resolveGenomeRegion(chromBounds, chromOrder, "");
          resolved = {
            region: fallback.region,
            warnings: [err?.message || `Invalid region "${regionText}"; showing default contig.`],
          };
        }
        const summary = renderTracksPreviewResult(tracks, allFiles, {
          region: resolved.region,
          warnings: resolved.warnings,
          actionLabel: "Render tracks",
        });
        return {
          viewerData: {
            kind: "genome-tracks",
            tracks,
            chroms: chromOrder,
            region: resolved.region,
            warnings: resolved.warnings,
          },
          ...summary,
          secondaryText: resolved.warnings.length ? resolved.warnings[0] : summary.secondaryText,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      }
    },
  });
}

function setFiles(files, { announce = true } = {}) {
  runner.supersedeActive();
  currentFiles = Array.isArray(files) ? files.filter(Boolean) : [];
  currentRun = null;
  activeRegion = null;
  handoffActions.cancel();
  results.render();
  handoffActions.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFiles.length
    ? currentFiles.map((f) => `${f.name} (${f.size.toLocaleString()} B)`).join(" · ")
    : "";
  $("fileInfo").hidden = !currentFiles.length;
  $("runButton").disabled = !currentFiles.length;
  progress.reset(currentFiles.length ? "Ready" : "Drag and drop files");
  if (currentFiles.length) {
    loadTracksPreview(currentFiles);
  } else {
    preview.clear();
    renderActiveView();
  }
  if (announce) runner.announceFiles(currentFiles);
}

function buildRegionExportArtifacts(result, region, inputName, plotFile) {
  const feats = regionFeatures(result, region);
  const bedText = serializeBed(feats, { includeEmptyHeader: true });
  const regionLabel = `${region.chrom}:${region.start + 1}-${region.end}`;
  const bedFile = new File([bedText], `${region.chrom}_region_features.bed`, { type: "text/tab-separated-values" });
  const provenance = buildProvenanceReport({
    app: APP_ID,
    version: pkg.version,
    inputName,
    parameters: { region: regionLabel },
    summary: {
      trackCount: result.tracks.length,
      formats: result.tracks.map((t) => t.format),
      chroms: result.chroms,
      region,
      featuresInRegion: feats.length,
      warnings: result.warnings,
    },
  });
  const summaryFile = new File([JSON.stringify(provenance, null, 2)], "genome_tracks_summary.json", { type: "application/json" });
  const files = {
    regionBed: { description: "Region features (BED)", viewable: true, view: "report", file: bedFile },
    ...(plotFile ? { plot: { description: "Tracks image (PNG)", viewable: true, view: "tracks", file: plotFile } } : {}),
    summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
  };
  return { feats, bedFile, summaryFile, provenance, files };
}

function adjustRegion(factor, shiftFraction = 0) {
  if (!currentRun?.files?.regionBed?.file || !activeRegion) return;
  handoffActions.cancel({ resetProgress: true });
  const maxEnd = Math.max(activeRegion.end, currentRun.result.chromBounds[activeRegion.chrom] || activeRegion.end);
  const curSpan = Math.max(20, activeRegion.end - activeRegion.start);
  const mid = (activeRegion.start + activeRegion.end) / 2 + curSpan * shiftFraction;
  const nextSpan = Math.max(20, Math.min(maxEnd, Math.round(curSpan * factor)));
  const start = Math.max(0, Math.min(maxEnd - nextSpan, Math.round(mid - nextSpan / 2)));
  activeRegion = { chrom: activeRegion.chrom, start, end: Math.min(maxEnd, start + nextSpan) };
  const nextRegionStr = `${activeRegion.chrom}:${activeRegion.start + 1}-${activeRegion.end}`;
  $("regionInput").value = nextRegionStr;
  if (currentRun.result.hasIndexedTracks) {
    void runAnalysis(undefined, { region: nextRegionStr }).catch(() => {});
    return;
  }
  renderActiveView();

  // Keep downloadable BED, JSON provenance, and PNG image synchronized with the zoomed/panned window,
  // withholding the stale PNG until the fresh image finishes encoding (even on the Features tab).
  const myVersion = ++exportVersion;
  const runRef = currentRun;
  const regSnap = { ...activeRegion };
  const updated = buildRegionExportArtifacts(runRef.result, regSnap, runRef.inputName, null);
  runRef.files = updated.files;
  results.render(runRef.files);
  handoffActions.render();
  const regionMsg = `Tracks ready · ${runRef.result.tracks.length} tracks · ${updated.feats.length} features in view`;
  progress.setText(regionMsg);
  log.log(regionMsg, "info", "technical");
  let exportCanvas = $("canvas");
  if (activeView !== "tracks") {
    const viewerRect = $("viewer").getBoundingClientRect();
    exportCanvas = document.createElement("canvas");
    drawGenomeTracks(exportCanvas, {
      tracks: runRef.result.tracks,
      region: regSnap,
      palette: readGenomicsPalette(document),
      width: Math.max(240, Math.round(viewerRect.width || 720)),
      height: Math.max(180, Math.round(viewerRect.height || 380)),
    });
  }
  void canvasToPngBlob(exportCanvas).then((blob) => {
    if (myVersion !== exportVersion || currentRun !== runRef) return;
    const plotFile = new File([blob], `${regSnap.chrom}_tracks.png`, { type: "image/png" });
    runRef.files = {
      regionBed: runRef.files.regionBed,
      plot: { description: "Tracks image (PNG)", viewable: true, view: "tracks", file: plotFile },
      summary: runRef.files.summary,
    };
    results.render(runRef.files);
  }).catch((error) => {
    if (myVersion !== exportVersion || currentRun !== runRef) return;
    status(`Could not update tracks PNG: ${error?.message || String(error)}`, true, "technical");
  });
}

$("zoomInBtn").addEventListener("click", () => adjustRegion(0.5, 0));
$("zoomOutBtn").addEventListener("click", () => adjustRegion(2.0, 0));
$("panLeftBtn").addEventListener("click", () => adjustRegion(1.0, -0.25));
$("panRightBtn").addEventListener("click", () => adjustRegion(1.0, 0.25));

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFiles.length) throw new Error("Load at least one BED, bedGraph, GFF3, or FASTA file first.");
  const runFiles = [...currentFiles];
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  handoffActions.setBusy(true);
  $("runButton").disabled = true;
  progress.begin(`Parsing ${runFiles.length} track(s)…`);

  try {
    const regionParam = overrideParams?.region !== undefined ? String(overrideParams.region).trim() : $("regionInput").value.trim();
    const result = await run.executeWorker(
      { files: runFiles, options: { region: regionParam } },
      { onProgress: (msg) => progress.setProgress(msg.fraction ?? 0.5, msg.message) },
    );
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    activeRegion = result.region;
    $("regionInput").value = `${activeRegion.chrom}:${activeRegion.start + 1}-${activeRegion.end}`;
    const inputName = runFiles.map((f) => f.name).join(", ");

    currentRun = { result, inputName, files: {} };
    activeView = "tracks";
    toolbar.setActive("tracks");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${activeRegion.chrom}_tracks.png`, { type: "image/png" });

    const built = buildRegionExportArtifacts(result, activeRegion, inputName, plotFile);
    const { feats, bedFile, summaryFile, provenance } = built;
    currentRun = { result, inputName, files: built.files };
    setNavDisabled(false);
    results.render(currentRun.files);
    handoffActions.render();
    $("outputSection").open = true;

    if (result.warnings?.length) {
      for (const w of result.warnings) log.log(w, "warn", "analysis");
    }
    const doneMsg = formatStatusWithNotice(`Tracks ready · ${result.tracks.length} tracks · ${feats.length} features in view`, result.warnings);
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "regionBed", file: bedFile },
        { role: "plot", file: plotFile },
        { role: "summary", file: summaryFile },
      ],
      provenance,
    };
  } catch (error) {
    if (run.isOwner()) {
      currentRun = null;
      activeRegion = null;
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
    if (run.isOwner()) {
      handoffActions.setBusy(false);
      $("runButton").disabled = !currentFiles.length;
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
  setFiles(files);
  status(`Loaded ${files.length} track(s)`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setFiles([], { announce: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (!files.length) throw new Error("Example returned no files");
    $("regionInput").value = example.automation?.parameters?.region ?? "";
    setFiles(files);
    status(`Ready · ${files.length} tracks loaded`, false, "technical");
  },
});
$("exampleControl").append(exampleControl);

$("regionInput").addEventListener("change", () => {
  if (!currentRun && currentFiles.length) {
    loadTracksPreview(currentFiles);
  }
});

$("runButton").addEventListener("click", () => {
  void runAnalysis().catch(() => {});
});

const stopThemeWatch = watchThemeChange(() => renderActiveView(), document);
const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => renderActiveView()) : null;
resizeObserver?.observe($("viewer"));

registerAppAutomation({
  app: APP_ID,
  operations: {
    browse: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing dataset track files");
      setFiles(files);
      if (parameters?.region !== undefined) $("regionInput").value = String(parameters.region);
      return runAnalysis(signal, parameters);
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
    runner.supersedeActive();
    stopHover();
    exampleControl.destroy();
    stopThemeWatch();
    resizeObserver?.disconnect();
  }
});

export default Object.freeze({ workspace, toolbar, log, info, results });
