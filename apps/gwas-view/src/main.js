import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawManhattanPlot, drawQqPlot } from "@neurodesk/genomics-core/plots";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "gwas-view";
const APP_TITLE = "GWAS View";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Manhattan plots, QQ plots, and genomic inflation from GWAS summary stats",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "manhattan", label: "Manhattan", active: true },
  { id: "qq", label: "QQ Plot" },
  { id: "report", label: "Top Hits" },
], "GWAS View mode"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Variants plotted", value: `${result.validRows.toLocaleString()}${result.truncated ? " (partial)" : ""}` },
    { label: "Chromosomes", value: String(result.chromosomes.length) },
    { label: "Genome-wide hits", value: result.genomeWideCount.toLocaleString() },
    { label: "Suggestive hits", value: result.suggestiveCount.toLocaleString() },
    { label: "Genomic inflation λGC", value: result.lambdaGc.toFixed(3) },
    { label: "Skipped / underflow", value: `${result.skippedRows.toLocaleString()} / ${result.underflowCount ?? 0}` },
  ]);
  const hitTable = renderDataTable(
    ["SNP", "CHR", "BP", "P", "-log10(P)", "Tier"],
    result.topHits.slice(0, 200).map((h) => [
      h.snp,
      h.chrom,
      h.pos.toLocaleString(),
      h.p.toExponential(2),
      h.negLog10P.toFixed(2),
      h.p <= result.genomeWideP ? "Genome-wide" : "Suggestive",
    ]),
    {
      numericColumns: new Set([2, 3, 4]),
      rowFlags: result.topHits.slice(0, 200).map((h) => (h.p <= result.genomeWideP ? "warning" : "")),
    },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Lead association hits</h3>${hitTable}<p class="nd-hint">For research use only; does not compute polygenic risk scores or clinical assessments.</p>`;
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
  defaultView: "manhattan",
  hoverInspector: true,
  redrawOn: ["showLabels"],
  inputs: { missingPrimaryError: "Load a GWAS summary statistics file first." },
  params: {
    genomeWideP: { id: "genomeWideP", type: "number", min: 0, minExclusive: true, max: 0.05, fallbackOutOfRange: true, default: 5e-8 },
    suggestiveP: { id: "suggestiveP", type: "number", min: 0, minExclusive: true, max: 0.1, fallbackOutOfRange: true, default: 1e-5 },
  },
  validateParams: ({ genomeWideP, suggestiveP }) => {
    if (suggestiveP < genomeWideP) {
      throw new Error(`Suggestive p-value (${suggestiveP}) must be >= genome-wide threshold (${genomeWideP}).`);
    }
  },
  preview: { kind: "table", actionLabel: "Plot Manhattan & QQ", skipHashComments: false },
  stem: { strip: /\.(?:tsv|csv|txt)(?:\.gz)?$/i, fallback: "gwas" },
  beginMessage: ({ file }) => `Analyzing ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_manhattan.png`, view: "manhattan" },
  drawPlot: ({ canvas, result, activeView, palette, ctx }) => {
    if (activeView === "qq") {
      canvas.dataset.plotMode = "qq";
      drawQqPlot(canvas, result, { palette });
    } else {
      canvas.dataset.plotMode = "manhattan";
      drawManhattanPlot(canvas, result, { palette, showLabels: ctx.$("showLabels").checked });
    }
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const partialTag = result.truncated ? " (partial)" : "";
    const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
    return {
      primary: `${result.validRows.toLocaleString()} SNPs${partialTag} · ${result.genomeWideCount} genome-wide hit${result.genomeWideCount === 1 ? "" : "s"}`,
      secondary: `${warnTag}λGC = ${result.lambdaGc.toFixed(3)} · Lead: ${result.topHits[0]?.snp ?? "none"}`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const hitsCsv = serializeDelimited(
      ["SNP", "CHR", "BP", "P", "negLog10P"],
      result.topHits.map((h) => [h.snp, h.chrom, h.pos, h.p, h.negLog10P.toFixed(4)]),
      ",",
    );
    const hitsFile = new File([hitsCsv], `${stem}_top_hits.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        validRows: result.validRows,
        skippedRows: result.skippedRows,
        underflowCount: result.underflowCount,
        truncated: result.truncated,
        chromosomes: result.chromosomes.length,
        genomeWideCount: result.genomeWideCount,
        suggestiveCount: result.suggestiveCount,
        lambdaGc: result.lambdaGc,
        leadSnp: result.topHits[0]?.snp ?? null,
        columns: result.columns,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    const partialMsg = result.truncated ? ` · partial: first ${result.totalRows.toLocaleString()} rows` : "";
    return {
      files: {
        hits: { description: "Top hits (CSV)", viewable: true, view: "report", file: hitsFile },
        plot: { description: "Manhattan plot (PNG)", viewable: true, view: "manhattan", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "qq", file: summaryFile },
      },
      provenance,
      doneMessage: `GWAS ready · ${result.validRows.toLocaleString()} SNPs${partialMsg} · ${result.genomeWideCount} hit${result.genomeWideCount === 1 ? "" : "s"} · λGC ${result.lambdaGc.toFixed(3)}`,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
