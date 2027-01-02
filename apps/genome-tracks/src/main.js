import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { parseTrackFile, resolveGenomeRegion, serializeBed } from "@neurodesk/genomics-core/intervals";
import { parseBamHeader, parseBigWigHeader, parseVcfContigLengths, sameChromName } from "@neurodesk/genomics-core/indexed";
import { canvasToPngBlob, readGenomicsPalette } from "@neurodesk/genomics-core/plots";
import { drawGenomeTracks } from "@neurodesk/genomics-core/plots-wave2";
import { MAX_VIEWER_PREVIEW_BYTES, renderTracksPreviewResult } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, formatStatusWithNotice, renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "genome-tracks";
const APP_TITLE = "Genome Tracks";
const $ = (id) => document.getElementById(id);
const PREVIEW_BINARY_OR_VCF_RE = /\.(?:bw|bigwig|bam|bai|tbi|vcf\.gz|vcf\.bgz|vcf|csi|cram|crai)$/i;
const PREVIEW_MAX_TRACK_INTERVALS = 25_000;

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Browse BED, bedGraph, GFF3, and FASTA genomic tracks locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "tracks", label: "Tracks", active: true },
  { id: "report", label: "Features" },
], "Genome Tracks view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

let activeRegion = null;
let exportVersion = 0;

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

function buildRegionExportArtifacts(result, region, inputName, plotFile) {
  const feats = regionFeatures(result, region);
  const bedFile = new File([serializeBed(feats, { includeEmptyHeader: true })], `${region.chrom}_region_features.bed`, { type: "text/tab-separated-values" });
  const provenance = buildProvenanceReport({
    app: APP_ID,
    version: pkg.version,
    inputName,
    parameters: { region: `${region.chrom}:${region.start + 1}-${region.end}` },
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

function renderReportHtml(result, region) {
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
      f.track, f.name, f.type || f.format.toUpperCase(), f.chrom,
      (f.start + 1).toLocaleString(), f.end.toLocaleString(), f.strand || ".",
    ]),
    { numericColumns: new Set([4, 5]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Features in ${escapeHtml(region.chrom)}:${(region.start + 1).toLocaleString()}-${region.end.toLocaleString()}</h3>${table}<p class="nd-hint">For research use only; coordinates shown as 1-based inclusive display ranges.</p>`;
}

const app = mountGenomicsWorkspace({
  app: APP_ID,
  title: APP_TITLE,
  version: pkg.version,
  workspace,
  toolbar,
  log,
  info,
  examples,
  workerUrl,
  operation: "browse",
  defaultView: "tracks",
  hoverInspector: true,
  inputs: {
    multiple: true,
    missingPrimaryError: "Load at least one BED, bedGraph, GFF3, or FASTA file first.",
    primaryLoadMessage: (files) => `Loaded ${files.length} track(s)`,
  },
  params: {
    region: { id: "regionInput", type: "string", trim: true, exampleDefault: "" },
  },
  preview: {
    kind: "tracks",
    actionLabel: "Render tracks",
    parsers: { parseBamHeader, parseBigWigHeader, parseVcfContigLengths },
    parseViewer: async (allFiles, { signal, maxDecompressedBytes }) => {
      if (!allFiles.length || allFiles.some((f) => PREVIEW_BINARY_OR_VCF_RE.test(f.name || ""))) return null;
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
          viewerData: { kind: "genome-tracks", tracks, chroms: chromOrder, region: resolved.region, warnings: resolved.warnings },
          ...summary,
          secondaryText: resolved.warnings.length ? resolved.warnings[0] : summary.secondaryText,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      }
    },
  },
  handoff: [
    {
      target: "interval-tools",
      targetTitle: "Interval Tools",
      label: "Open region BED in Interval Tools",
      getFiles: (ctx) => [ctx.getCurrentRun()?.files?.regionBed?.file].filter(Boolean),
    },
  ],
  beginMessage: ({ files }) => `Parsing ${files.length} track(s)…`,
  buildWorkerPayload: ({ files }, params) => ({ files, options: { region: params.region } }),
  onInputsChanged: () => { activeRegion = null; },
  onRunError: () => { activeRegion = null; },
  onBeforeRender: ({ currentRun }) => {
    setNavDisabled(!(currentRun?.files?.regionBed?.file && activeRegion));
  },
  onCommitted: () => setNavDisabled(false),
  renderPreviewCanvas: ({ canvas, preview: pv, activeView, palette }) => {
    if (!pv.viewerData || activeView === "report") return false;
    drawGenomeTracks(canvas, { tracks: pv.viewerData.tracks, region: pv.viewerData.region, palette });
    return true;
  },
  onResult: ({ result }) => {
    activeRegion = result.region;
    $("regionInput").value = `${activeRegion.chrom}:${activeRegion.start + 1}-${activeRegion.end}`;
  },
  plotExport: { fileName: () => `${activeRegion.chrom}_tracks.png`, view: "tracks" },
  drawPlot: ({ canvas, result, palette }) => {
    drawGenomeTracks(canvas, { tracks: result.tracks, region: activeRegion, palette });
  },
  renderReport: (result) => renderReportHtml(result, activeRegion),
  viewerInfoEmpty: ({ files }) => ({
    primary: files.length ? `${files.length} track(s) staged` : "",
    secondary: files.map((f) => f.name).join(", "),
  }),
  viewerInfo: (result) => {
    const span = activeRegion.end - activeRegion.start;
    return {
      primary: `${activeRegion.chrom}:${(activeRegion.start + 1).toLocaleString()}-${activeRegion.end.toLocaleString()} (${span.toLocaleString()} bp)`,
      secondary: formatStatusWithNotice(
        `${result.tracks.length} tracks · ${result.tracks.map((t) => t.format.toUpperCase()).join(" + ")}`,
        result.warnings,
      ),
    };
  },
  buildOutputs: ({ result, inputs, plotFile }) => {
    const inputName = inputs.files.map((f) => f.name).join(", ");
    const built = buildRegionExportArtifacts(result, activeRegion, inputName, plotFile);
    return {
      files: built.files,
      provenance: built.provenance,
      doneMessage: formatStatusWithNotice(`Tracks ready · ${result.tracks.length} tracks · ${built.feats.length} features in view`, result.warnings),
    };
  },
});

function adjustRegion(factor, shiftFraction = 0) {
  const runRef = app.getCurrentRun();
  if (!runRef?.files?.regionBed?.file || !activeRegion) return;
  app.handoffActions.cancel({ resetProgress: true });
  const maxEnd = Math.max(activeRegion.end, runRef.result.chromBounds[activeRegion.chrom] || activeRegion.end);
  const curSpan = Math.max(20, activeRegion.end - activeRegion.start);
  const mid = (activeRegion.start + activeRegion.end) / 2 + curSpan * shiftFraction;
  const nextSpan = Math.max(20, Math.min(maxEnd, Math.round(curSpan * factor)));
  const start = Math.max(0, Math.min(maxEnd - nextSpan, Math.round(mid - nextSpan / 2)));
  activeRegion = { chrom: activeRegion.chrom, start, end: Math.min(maxEnd, start + nextSpan) };
  const nextRegionStr = `${activeRegion.chrom}:${activeRegion.start + 1}-${activeRegion.end}`;
  $("regionInput").value = nextRegionStr;
  if (runRef.result.hasIndexedTracks) {
    void app.runAnalysis(undefined, { region: nextRegionStr }).catch(() => {});
    return;
  }
  app.renderActiveView();

  const myVersion = ++exportVersion;
  const regSnap = { ...activeRegion };
  const inputName = runRef.inputs.files.map((f) => f.name).join(", ");
  const updated = buildRegionExportArtifacts(runRef.result, regSnap, inputName, null);
  app.updateRunOutputs(updated.files, updated.provenance);
  const regionMsg = `Tracks ready · ${runRef.result.tracks.length} tracks · ${updated.feats.length} features in view`;
  app.progress.setText(regionMsg);
  log.log(regionMsg, "info", "technical");

  let exportCanvas = $("canvas");
  if (app.getActiveView() !== "tracks") {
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
    if (myVersion !== exportVersion || app.getCurrentRun() !== runRef) return;
    const plotFile = new File([blob], `${regSnap.chrom}_tracks.png`, { type: "image/png" });
    app.updateRunOutputs({
      regionBed: runRef.files.regionBed,
      plot: { description: "Tracks image (PNG)", viewable: true, view: "tracks", file: plotFile },
      summary: runRef.files.summary,
    });
  }).catch((error) => {
    if (myVersion !== exportVersion || app.getCurrentRun() !== runRef) return;
    app.status(`Could not update tracks PNG: ${error?.message || String(error)}`, true, "technical");
  });
}

$("zoomInBtn").addEventListener("click", () => adjustRegion(0.5, 0));
$("zoomOutBtn").addEventListener("click", () => adjustRegion(2.0, 0));
$("panLeftBtn").addEventListener("click", () => adjustRegion(1.0, -0.25));
$("panRightBtn").addEventListener("click", () => adjustRegion(1.0, 0.25));
$("regionInput").addEventListener("change", () => {
  if (!app.getCurrentRun() && app.getInputs().files.length) app.refreshPreview();
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
