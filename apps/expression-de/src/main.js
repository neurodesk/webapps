import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawDePlot } from "@neurodesk/genomics-core/plots-wave4";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "expression-de";
const APP_TITLE = "Expression DE";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Differential gene expression from raw counts locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "volcano", label: "Volcano", active: true },
  { id: "ma", label: "MA Plot" },
  { id: "report", label: "Top Genes" },
], "Expression DE view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function csvCell(v, { text = false } = {}) {
  let s = String(v ?? "");
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function buildDeCsv(result) {
  const header = "gene,baseMean,log2FoldChange,lfcSE,stat,pvalue,padj,direction";
  const rows = result.genes.map((g) => [
    csvCell(g.gene, { text: true }),
    csvCell(g.baseMean.toFixed(4)),
    csvCell(g.log2FoldChange.toFixed(6)),
    csvCell(g.lfcSE.toFixed(6)),
    csvCell(g.stat.toFixed(6)),
    csvCell(g.pvalue.toExponential(6)),
    csvCell(g.padj.toExponential(6)),
    csvCell(g.direction, { text: true }),
  ].join(","));
  return `${[header, ...rows].join("\n")}\n`;
}

function formatPval(p) {
  if (!Number.isFinite(p)) return "—";
  return p < 1e-3 ? p.toExponential(2) : p.toFixed(4);
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Contrast", value: result.contrastLabel },
    { label: "Tested genes", value: `${result.testedGeneCount.toLocaleString()} / ${result.totalInputGenes.toLocaleString()}` },
    { label: "Up-regulated", value: result.upRegulated.toLocaleString() },
    { label: "Down-regulated", value: result.downRegulated.toLocaleString() },
    { label: "Prior df (d₀)", value: Number.isFinite(result.priorDf) ? result.priorDf.toFixed(2) : "∞" },
    { label: "Normalization", value: result.normalization },
  ]);
  const sampleTable = renderDataTable(
    ["Sample", "Group", "Library size", "Size factor"],
    result.samples.map((s) => [
      s.sample, s.group, Math.round(s.librarySize).toLocaleString(), s.sizeFactor.toFixed(3),
    ]),
    { numericColumns: new Set([2, 3]) },
  );
  const topGenes = result.genes.slice(0, 150);
  const geneTable = renderDataTable(
    ["Gene", "Direction", "log2FC", "SE", "baseMean", "t-stat", "p-value", "FDR (padj)"],
    topGenes.map((g) => [
      g.gene, g.direction, g.log2FoldChange.toFixed(3), g.lfcSE.toFixed(3),
      g.baseMean.toFixed(1), g.stat.toFixed(2), formatPval(g.pvalue), formatPval(g.padj),
    ]),
    { numericColumns: new Set([2, 3, 4, 5, 6, 7]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Sample Size Factors (${result.samples.length})</h3>${sampleTable}<h3>Top Differential Genes (${topGenes.length} of ${result.genes.length.toLocaleString()})</h3>${geneTable}<p class="nd-hint">For research use only; not validated for clinical diagnostic use.</p>`;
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
  operation: "analyze",
  defaultView: "volcano",
  hoverInspector: true,
  inputs: {
    missingPrimaryError: "Load a gene count matrix (.tsv or .csv) first.",
    missingSecondaryError: "Load a sample design table (.tsv or .csv) first.",
    missingExamplePairError: "Example requires both counts and sample design files.",
    secondary: {
      inputId: "maskInput",
      infoId: "designInfo",
      role: "mask",
      required: true,
      label: "Design",
      attachMessage: (f) => `Loaded design ${f.name}`,
    },
    classifyDrop: (files) => {
      if (files.length < 2) return null;
      const looksLikeCounts = (f) => /(?:counts?|matrix|expr|tpm|fpkm|reads)/i.test(f.name || "");
      const looksLikeDesign = (f) => !looksLikeCounts(f)
        && /(?:design|coldata|samplesheet|sample_sheet|metadata|meta|pheno|group|manifest|annot)/i.test(f.name || "");
      const design = files.find(looksLikeDesign)
        ?? (files.find(looksLikeCounts) ? files.find((f) => !looksLikeCounts(f)) : null)
        ?? (files[0].size < files[1].size ? files[0] : files[1]);
      const counts = files.find((f) => f !== design) ?? files[0];
      return {
        primary: [counts],
        secondary: design,
        announcePrimary: true,
        announceSecondary: true,
        restoreSecondaryWithUndo: true,
        statusMessage: `Loaded ${counts.name} + ${design.name}`,
      };
    },
  },
  params: {
    normalization: { id: "normalization", type: "enum", values: ["median-of-ratios", "cpm"], strict: true, error: "Normalization must be 'median-of-ratios' or 'cpm'." },
    fdrThreshold: { id: "fdrThreshold", type: "number", min: 0, minExclusive: true, max: 0.5, strict: true, error: "FDR cutoff must be between 0.0001 and 0.5." },
    lfcThreshold: { id: "lfcThreshold", type: "number", min: 0, max: 10, strict: true, error: "|log2FC| threshold must be between 0 and 10." },
    minTotalCount: { id: "minTotalCount", type: "integer", min: 0, max: 10000, strict: true, error: "Min total count must be between 0 and 10000." },
    groupColumn: { id: "groupColumn", type: "string", trim: true, exampleDefault: "" },
    controlGroup: { id: "controlGroup", type: "string", trim: true, exampleDefault: "" },
    treatedGroup: { id: "treatedGroup", type: "string", trim: true, exampleDefault: "" },
  },
  preview: {
    kind: "counts-design",
    actionLabel: "Run DE analysis",
    missingNote: ({ file, secondary }) => (
      file && !secondary
        ? "Attach a sample design table (.tsv or .csv) to run DE."
        : !file && secondary
          ? "Attach a gene count matrix (.tsv or .csv) to run DE."
          : ""
    ),
  },
  handoff: [
    {
      target: "volcano",
      targetTitle: "Volcano Plot",
      label: "Open DE CSV in Volcano Plot",
      getFiles: (ctx) => [ctx.getCurrentRun()?.files?.deTableCsv?.file].filter(Boolean),
    },
  ],
  stem: { strip: /\.(?:tsv|csv|txt)(?:\.gz)?$/i, fallback: "expression_de" },
  beginMessage: ({ file }) => `Analyzing ${file.name}…`,
  buildWorkerPayload: ({ file, secondary }, params) => ({ countsFile: file, designFile: secondary, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_volcano.png`, view: "volcano" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawDePlot(canvas, result, { mode: activeView === "ma" ? "ma" : "volcano", palette });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
    return {
      primary: `${result.contrastLabel} · ${result.upRegulated} up · ${result.downRegulated} down (FDR ≤ ${result.fdrThreshold}, |log2FC| ≥ ${result.lfcThreshold})`,
      secondary: `${warnTag}${result.testedGeneCount.toLocaleString()} tested · ${result.normalization} · d₀ = ${Number.isFinite(result.priorDf) ? result.priorDf.toFixed(1) : "∞"}`,
    };
  },
  buildOutputs: ({ result, params, inputs, stem, plotFile, makeProvenance }) => {
    const csvFile = new File([buildDeCsv(result)], `${stem}_de_results.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      inputName: `${inputs.file.name} + ${inputs.secondary.name}`,
      parameters: params,
      summary: {
        contrastLabel: result.contrastLabel,
        normalization: result.normalization,
        totalInputGenes: result.totalInputGenes,
        testedGeneCount: result.testedGeneCount,
        filteredLowCount: result.filteredLowCount,
        upRegulated: result.upRegulated,
        downRegulated: result.downRegulated,
        priorDf: Number.isFinite(result.priorDf) ? Number(result.priorDf.toFixed(4)) : null,
        priorVar: Number(result.priorVar.toFixed(6)),
        samples: result.samples,
        topGenes: result.genes.slice(0, 20),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_de_summary.json`, { type: "application/json" });
    return {
      files: {
        deTableCsv: { description: "DE results table (CSV)", viewable: true, view: "report", file: csvFile },
        plot: { description: "Volcano plot (PNG)", viewable: true, view: "volcano", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `${result.contrastLabel}: ${result.upRegulated} up, ${result.downRegulated} down (${result.testedGeneCount.toLocaleString()} tested)`,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
