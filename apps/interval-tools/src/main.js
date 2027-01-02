import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawIntervalSummary } from "@neurodesk/genomics-core/plots-wave2";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "interval-tools";
const APP_TITLE = "Interval Tools";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Intersect, merge, subtract, complement, and score genomic intervals locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "chroms", label: "Chromosomes", active: true },
  { id: "lengths", label: "Lengths" },
  { id: "report", label: "Intervals" },
], "Interval Tools view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Operation", value: result.operation.toUpperCase() },
    { label: "Track A intervals", value: result.trackACount.toLocaleString() },
    { label: "Track B intervals", value: result.trackBCount.toLocaleString() },
    { label: "Output intervals", value: result.resultCount.toLocaleString() },
    { label: "Output bp", value: result.totalResultBp.toLocaleString() },
    { label: "Jaccard index", value: result.jaccard ? result.jaccard.jaccard.toFixed(4) : "—" },
  ]);
  const chromTable = renderDataTable(
    ["Chrom", "Track A bp", "Track B bp", "Result bp", "Jaccard"],
    result.byChrom.map((c) => [
      c.chrom, c.bpA.toLocaleString(), c.bpB.toLocaleString(), c.bpResult.toLocaleString(),
      c.jaccard !== null ? c.jaccard.toFixed(4) : "—",
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  const ivTable = renderDataTable(
    ["Chrom", "Start (0-based)", "End", "Length", "Name", "Strand"],
    result.intervals.slice(0, 200).map((iv) => [
      iv.chrom, iv.start.toLocaleString(), iv.end.toLocaleString(),
      (iv.end - iv.start).toLocaleString(), iv.name || "—", iv.strand || ".",
    ]),
    { numericColumns: new Set([1, 2, 3]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Per-Chromosome Summary</h3>${chromTable}<h3>Result Intervals (${Math.min(200, result.intervals.length)} shown of ${result.resultCount.toLocaleString()})</h3>${ivTable}<p class="nd-hint">For research use only; coordinates follow 0-based half-open BED conventions.</p>`;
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
  operation: "compute",
  defaultView: "chroms",
  inputs: {
    missingPrimaryError: "Load Track A (.bed or .gff3) first.",
    primaryLoadMessage: (files) => `Loaded Track A: ${files[0].name}`,
    secondary: {
      inputId: "maskInput",
      infoId: "trackBInfo",
      role: "mask",
      label: "Track B",
      attachMessage: (f) => `Loaded Track B: ${f.name}`,
    },
    classifyDrop: (files) => {
      if (files.length < 2) return null;
      const looksLikeGenome = (f) => /\.(?:genome|fai|sizes|txt)(?:\.gz)?$/i.test(f.name || "");
      const trackB = files.find(looksLikeGenome) ?? files[1];
      const trackA = files.find((f) => f !== trackB) ?? files[0];
      const extra = files.length > 2 ? ` (${files.length - 2} extra ignored)` : "";
      return {
        primary: [trackA],
        secondary: trackB,
        announcePrimary: true,
        announceSecondary: true,
        restoreSecondaryWithUndo: true,
        statusMessage: `Loaded Track A: ${trackA.name} + Track B: ${trackB.name}${extra}`,
      };
    },
  },
  params: {
    operation: { id: "opSelect", type: "enum", values: ["intersect", "jaccard", "subtract", "merge", "complement"], default: "intersect" },
    mergeDistance: { id: "mergeDist", type: "integer", min: 0, default: 0 },
    minOverlapBp: { id: "minOverlap", type: "integer", min: 1, default: 1 },
    strandSpecific: { id: "strandSpecific", type: "boolean" },
  },
  preview: {
    kind: "intervals",
    actionLabel: "Run operation",
    missingNote: ({ file }) => (!file ? "Attach Track A (.bed or .gff3) to run interval operations." : ""),
  },
  stem: { strip: /\.(?:bed|gff3?|gtf)(?:\.gz)?$/i, fallback: "intervals" },
  beginMessage: ({ file }) => `Running interval algebra on ${file.name}…`,
  buildWorkerPayload: ({ file, secondary }, params) => ({ fileA: file, fileB: secondary, options: params }),
  plotExport: { fileName: ({ stem, params }) => `${stem}_${params.operation}.png`, view: "chroms" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawIntervalSummary(canvas, result, { mode: activeView === "lengths" ? "lengths" : "chroms", palette });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const jacText = result.jaccard ? ` · Jaccard ${result.jaccard.jaccard.toFixed(4)}` : "";
    const warnSuffix = result.warnings?.length ? ` · Notice: ${result.warnings[0]}` : "";
    return {
      primary: `${result.operation.toUpperCase()} · ${result.resultCount.toLocaleString()} intervals · ${result.totalResultBp.toLocaleString()} bp${jacText}`,
      secondary: `${result.byChrom.length} contig(s)${warnSuffix}`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const bedFile = new File([result.bedText], `${stem}_${params.operation}.bed`, { type: "text/tab-separated-values" });
    const chromCsv = serializeDelimited(
      ["chrom", "countA", "bpA", "countB", "bpB", "countResult", "bpResult", "jaccard"],
      result.byChrom.map((c) => [c.chrom, c.countA, c.bpA, c.countB, c.bpB, c.countResult, c.bpResult, c.jaccard !== null ? c.jaccard.toFixed(6) : ""]),
      ",",
    );
    const chromFile = new File([chromCsv], `${stem}_${params.operation}_by_chrom.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        operation: result.operation,
        trackACount: result.trackACount,
        trackBCount: result.trackBCount,
        resultCount: result.resultCount,
        totalResultBp: result.totalResultBp,
        intersectionBp: result.jaccard?.intersectionBp ?? null,
        unionBp: result.jaccard?.unionBp ?? null,
        jaccard: result.jaccard ? Number(result.jaccard.jaccard.toFixed(6)) : null,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    const jacStr = result.jaccard ? ` · Jaccard ${result.jaccard.jaccard.toFixed(4)}` : "";
    const warnTag = result.warnings?.length ? ` · Notice: ${result.warnings[0]}` : "";
    return {
      files: {
        resultBed: { description: "Result intervals (BED)", viewable: true, view: "report", file: bedFile },
        chromSummary: { description: "Per-chromosome summary (CSV)", viewable: true, view: "report", file: chromFile },
        plot: { description: "Coverage plot (PNG)", viewable: true, view: "chroms", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Intervals ready · ${result.resultCount} output · ${result.totalResultBp} bp${jacStr}${warnTag}`,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
