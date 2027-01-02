import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawVariantEffectsPlot } from "@neurodesk/genomics-core/plots-wave3";
import { renderDataTable, renderStatCards, renderWarningsHtml, truncateAllele } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "variant-effects";
const APP_TITLE = "Variant Effects";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore VEP and SnpEff functional variant annotations locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "consequences", label: "Consequences", active: true },
  { id: "genes", label: "Top Genes" },
  { id: "report", label: "Variants" },
], "Variant Effects view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function formatAlleleChange(ref, alt) {
  const full = `${ref}>${alt}`;
  if (full.length <= 28) return full;
  const rPart = truncateAllele(ref, 12);
  const aPart = truncateAllele(alt, 12);
  const rText = typeof rPart === "string" ? rPart : `${ref.slice(0, 12)}…`;
  const aText = typeof aPart === "string" ? aPart : `${alt.slice(0, 12)}…`;
  return { text: `${rText}>${aText} (${ref.length}/${alt.length} bp)`, title: full };
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Annotation source", value: result.annotationSource },
    { label: "Matched annotations", value: result.matchedCount.toLocaleString() },
    { label: "HIGH impact", value: result.impactCounts.HIGH.toLocaleString() },
    { label: "MODERATE impact", value: result.impactCounts.MODERATE.toLocaleString() },
    { label: "LOW impact", value: result.impactCounts.LOW.toLocaleString() },
    { label: "MODIFIER", value: result.impactCounts.MODIFIER.toLocaleString() },
  ]);
  const table = renderDataTable(
    ["Chrom", "Pos", "Change", "Gene", "Impact", "Consequence", "HGVSp / HGVSc", "Filter"],
    result.records.slice(0, 200).map((r) => [
      r.chrom, r.pos.toLocaleString(), formatAlleleChange(r.ref, r.alt),
      r.gene, r.impact, r.consequence, r.hgvsp || r.hgvsc || "—", r.filter,
    ]),
    { numericColumns: new Set([1]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Annotated Variants (${Math.min(200, result.records.length)} of ${result.records.length.toLocaleString()})</h3>${table}<p class="nd-hint">Strictly for research use only; displays existing VEP/SnpEff annotations without clinical classification.</p>`;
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
  operation: "inspect",
  defaultView: "consequences",
  inputs: { missingPrimaryError: "Load a VEP or SnpEff annotated VCF file first." },
  params: {
    impactFilter: { id: "impactSelect", type: "enum", values: ["ALL", "HIGH_MODERATE", "HIGH", "MODERATE", "LOW", "MODIFIER"], strict: true, exampleDefault: "ALL" },
    geneQuery: { id: "geneQuery", type: "string", trim: true, exampleDefault: "" },
    passOnly: { id: "passOnly", type: "boolean", exampleDefault: false },
    pickWorst: { id: "pickWorst", type: "boolean", exampleDefault: true },
  },
  preview: { kind: "vcf", actionLabel: "Analyze annotations" },
  stem: { strip: /\.vcf(?:\.gz)?$/i, fallback: "variants" },
  beginMessage: ({ file }) => `Parsing ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_consequences.png`, view: "consequences" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawVariantEffectsPlot(canvas, result, { mode: activeView === "genes" ? "genes" : "consequences", palette });
  },
  renderReport: renderReportHtml,
  viewerInfoEmpty: ({ file }) => ({ primary: file ? file.name : "", secondary: "" }),
  viewerInfo: (result) => ({
    primary: `${result.annotationSource} · ${result.matchedCount.toLocaleString()} annotations · ${result.impactCounts.HIGH} HIGH · ${result.impactCounts.MODERATE} MODERATE`,
    secondary: `${result.topGenes.length} gene(s) · ${result.consequences.length} SO term(s)`,
  }),
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const csvText = serializeDelimited(
      ["chrom", "pos", "id", "ref", "alt", "allele", "filter", "source", "impact", "consequence", "gene", "feature", "biotype", "hgvsc", "hgvsp", "af"],
      result.records.map((r) => [
        r.chrom, r.pos, r.id, r.ref, r.alt, r.allele ?? "", r.filter, r.source,
        r.impact, r.consequence, r.gene, r.feature, r.biotype, r.hgvsc, r.hgvsp, r.af ?? "",
      ]),
      ",",
    );
    const variantsCsv = new File([csvText], `${stem}_effects.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        annotationSource: result.annotationSource,
        totalVariants: result.totalVariants,
        annotatedVariants: result.annotatedVariants,
        matchedCount: result.matchedCount,
        impactCounts: result.impactCounts,
        topGenes: result.topGenes.slice(0, 10),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_effects_summary.json`, { type: "application/json" });
    return {
      files: {
        variantsCsv: { description: "Annotated variants (CSV)", viewable: true, view: "report", file: variantsCsv },
        plot: { description: "Consequences plot (PNG)", viewable: true, view: "consequences", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Effects ready · ${result.matchedCount} matched · ${result.impactCounts.HIGH} HIGH · ${result.impactCounts.MODERATE} MODERATE`,
      prefixWarnings: true,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
