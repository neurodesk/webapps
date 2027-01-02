import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawSyntenyPlot } from "@neurodesk/genomics-core/plots-wave3";
import { formatStatusWithNotice, renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "block-map";
const APP_TITLE = "Block Map";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Visualize comparative genomic synteny blocks locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "dotplot", label: "Dotplot", active: true },
  { id: "ribbons", label: "Synteny Ribbons" },
  { id: "report", label: "Blocks" },
], "Block Map view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Kept blocks", value: `${result.keptBlocks.toLocaleString()} / ${result.validLines.toLocaleString()}` },
    { label: "Weighted identity", value: `${result.weightedIdentity.toFixed(2)}%` },
    { label: "Inverted fraction", value: `${result.inversionPct.toFixed(1)}%` },
    { label: "Target contigs", value: String(result.targetContigs.length) },
    { label: "Query contigs", value: String(result.queryContigs.length) },
    { label: "Aligned block bp", value: result.totalBlockBp.toLocaleString() },
  ]);
  const table = renderDataTable(
    ["Target", "T start", "T end", "Strand", "Query", "Q start", "Q end", "Block bp", "Identity", "MAPQ"],
    result.blocks.slice(0, 200).map((b) => [
      b.tName, b.tStart.toLocaleString(), b.tEnd.toLocaleString(), b.strand,
      b.qName, b.qStart.toLocaleString(), b.qEnd.toLocaleString(),
      b.blockLen.toLocaleString(), `${(b.identity * 100).toFixed(2)}%`,
      b.mapq === 255 ? "Unavailable" : String(b.mapq),
    ]),
    { numericColumns: new Set([1, 2, 5, 6, 7, 8, 9]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Filtered Synteny Blocks (${Math.min(200, result.blocks.length)} of ${result.blocks.length.toLocaleString()})</h3>${table}<p class="nd-hint">For research use only; coordinates follow 0-based half-open PAF conventions.</p>`;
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
  operation: "plot",
  defaultView: "dotplot",
  hoverInspector: true,
  inputs: { missingPrimaryError: "Load a PAF alignment file first." },
  params: {
    minMapq: { id: "minMapq", type: "integer", min: 0, max: 60, strict: true, error: "Min MAPQ must be between 0 and 60." },
    minBlockLen: { id: "minBlockLen", type: "integer", min: 1, strict: true, error: "Min block length must be >= 1 bp." },
    primaryOnly: { id: "primaryOnly", type: "boolean" },
  },
  preview: { kind: "paf", actionLabel: "Plot synteny" },
  stem: { strip: /\.paf(?:\.gz)?$/i, fallback: "synteny" },
  beginMessage: ({ file }) => `Parsing ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_dotplot.png`, view: "dotplot" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawSyntenyPlot(canvas, result, { mode: activeView === "ribbons" ? "ribbons" : "dotplot", palette });
  },
  renderReport: renderReportHtml,
  viewerInfoEmpty: ({ file }) => ({ primary: file ? file.name : "", secondary: "" }),
  viewerInfo: (result) => ({
    primary: `${result.keptBlocks.toLocaleString()} blocks · ${result.weightedIdentity.toFixed(2)}% identity · ${result.inversionPct.toFixed(1)}% inverted`,
    secondary: formatStatusWithNotice(
      `${result.targetContigs.length} target × ${result.queryContigs.length} query contigs`,
      result.warnings,
    ),
  }),
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const tsvText = serializeDelimited(
      ["qName", "qLen", "qStart", "qEnd", "strand", "tName", "tLen", "tStart", "tEnd", "nMatch", "blockLen", "mapq", "identityPct", "tp"],
      result.blocks.map((b) => [
        b.qName, b.qLen, b.qStart, b.qEnd, b.strand,
        b.tName, b.tLen, b.tStart, b.tEnd, b.nMatch, b.blockLen, b.mapq, (b.identity * 100).toFixed(3), b.tp,
      ]),
      "\t",
    );
    const blocksTsv = new File([tsvText], `${stem}_blocks.tsv`, { type: "text/tab-separated-values" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        validLines: result.validLines,
        keptBlocks: result.keptBlocks,
        targetContigs: result.targetContigs.length,
        queryContigs: result.queryContigs.length,
        weightedIdentity: Number(result.weightedIdentity.toFixed(3)),
        inversionPct: Number(result.inversionPct.toFixed(2)),
        totalBlockBp: result.totalBlockBp,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_synteny_summary.json`, { type: "application/json" });
    return {
      files: {
        blocksTsv: { description: "Filtered blocks (TSV)", viewable: true, view: "report", file: blocksTsv },
        plot: { description: "Synteny plot (PNG)", viewable: true, view: "dotplot", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: formatStatusWithNotice(
        `Synteny ready · ${result.keptBlocks} blocks · ${result.weightedIdentity.toFixed(1)}% identity · ${result.inversionPct.toFixed(1)}% inverted`,
        result.warnings,
      ),
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
