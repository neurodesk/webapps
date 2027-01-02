import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { buildFilteredVcf, classifyAllele, extractFormatDepth, parseInfoField } from "@neurodesk/genomics-core/vcf";
import { drawBarHistogram } from "@neurodesk/genomics-core/plots";
import { renderDataTable, renderStatCards, renderWarningsHtml, truncateAllele } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "vcf-inspect";
const APP_TITLE = "VCF Inspector";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Streaming VCF variant filtering, Ts/Tv, and sample summaries",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "table", label: "Variants", active: true },
  { id: "qual", label: "QUAL" },
  { id: "dp", label: "Depth" },
  { id: "chroms", label: "Chroms" },
], "VCF Inspector view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function buildExportTsv(result) {
  const rows = [];
  for (const line of result.filteredLines) {
    const cols = line.split("\t");
    const [chrom, pos, id, ref, alt, qual, filter] = cols;
    const infoMap = parseInfoField(cols[7]);
    const infoDp = infoMap.DP !== undefined && infoMap.DP !== "." ? Number(infoMap.DP) : NaN;
    const formatDp = cols.length >= 10 ? extractFormatDepth(cols[8], cols.slice(9)) : null;
    const dp = Number.isFinite(infoDp) && infoDp >= 0 ? infoDp : (formatDp ?? ".");
    const af = infoMap.AF !== undefined ? String(infoMap.AF).split(",")[0] : ".";
    rows.push([chrom, pos, id, ref, alt, classifyAllele(ref, alt.split(",")[0]), qual, filter, dp, af]);
  }
  return serializeDelimited(
    ["CHROM", "POS", "ID", "REF", "ALT", "TYPE", "QUAL", "FILTER", "DP", "AF"],
    rows,
    "\t",
  );
}

function renderReportHtml(result) {
  const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
  const cards = renderStatCards([
    { label: "Matched / Scanned", value: `${result.matchedRecords.toLocaleString()} / ${result.totalRecords.toLocaleString()}${result.truncatedByLimit ? " (partial)" : ""}` },
    { label: "Ts / Tv ratio", value: `${tstv} (${result.transitions}/${result.transversions})` },
    { label: "SNVs", value: result.typeCounts.snv.toLocaleString() },
    { label: "Indels (Ins / Del)", value: `${result.typeCounts.ins} / ${result.typeCounts.del}` },
    { label: "Samples", value: String(result.sampleCount) },
    { label: "Format", value: result.fileFormat },
  ]);
  const displayedSamples = result.samples.slice(0, 100);
  const sampleSection = displayedSamples.length
    ? `<h3>Per-sample genotypes (${displayedSamples.length} of ${result.samples.length})</h3>${renderDataTable(
      ["Sample", "Het", "HomAlt", "HomRef", "HapAlt", "Missing", "Het/Hom", "Mean DP"],
      displayedSamples.map((s) => [
        s.name, s.het, s.homAlt, s.homRef, s.haploidAlt, s.missing,
        s.hetHomRatio === null ? "—" : s.hetHomRatio.toFixed(2),
        s.meanDp === null ? "—" : s.meanDp.toFixed(1),
      ]),
      { numericColumns: new Set([1, 2, 3, 4, 5, 6, 7]) },
    )}`
    : "";
  const previewRows = result.preview.slice(0, 200);
  const variantTable = renderDataTable(
    ["CHROM", "POS", "ID", "REF", "ALT", "Type", "QUAL", "FILTER", "DP"],
    previewRows.map((v) => [
      v.chrom,
      v.pos.toLocaleString(),
      v.id,
      truncateAllele(v.ref),
      truncateAllele(v.alt),
      v.type.toUpperCase(),
      v.qual === null ? "." : v.qual.toFixed(1),
      v.filter,
      v.dp === null ? "." : String(v.dp),
    ]),
    {
      numericColumns: new Set([1, 6, 8]),
      rowFlags: previewRows.map((v) => (v.filter !== "PASS" && v.filter !== "." ? "warning" : "")),
    },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}${sampleSection}<h3>Variants (showing ${previewRows.length} of ${result.matchedRecords.toLocaleString()} matched · ${result.exportedRecords.toLocaleString()} exported)</h3>${variantTable}<p class="nd-hint">For research use only; not validated for clinical variant interpretation.</p>`;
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
  defaultView: "table",
  reportView: "table",
  plotExport: false,
  inputs: { missingPrimaryError: "Load a VCF file first." },
  params: {
    passOnly: { id: "passOnly", type: "boolean", exampleDefault: true },
    includeUnfiltered: { type: "boolean", default: true },
    minQual: { id: "minQual", type: "number", positiveOrNull: true, emptyValue: "0", exampleDefault: "0" },
    minDepth: { id: "minDepth", type: "integer", positiveOrNull: true, emptyValue: "0", exampleDefault: "0" },
    chrom: { id: "chromFilter", type: "string", trim: true, exampleDefault: "" },
  },
  preview: { kind: "vcf", actionLabel: "Inspect VCF" },
  stem: { strip: /\.vcf(?:\.gz)?$|\.gz$/i, fallback: "variants" },
  handoff: [
    {
      target: "variant-effects",
      targetTitle: "Variant Effects",
      label: "Open filtered VCF in Variant Effects",
      getFiles: (ctx) => [ctx.getCurrentRun()?.files?.filteredVcf?.file].filter(Boolean),
    },
  ],
  beginMessage: ({ file }) => `Inspecting ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  drawPlot: ({ canvas, result, activeView, palette }) => {
    if (activeView === "qual") {
      drawBarHistogram(canvas, result.qualHistogram.map((b) => ({ label: b.label ?? String(b.binStart), value: b.count })), {
        palette,
        title: "Variant QUAL distribution",
        xLabel: "QUAL bin",
        yLabel: "Variants",
        color: palette.primary,
        emptyMessage: result.matchedRecords === 0
          ? "No variants matched the active filters."
          : "No QUAL scores present among matched variants (all QUAL = '.').",
      });
    } else if (activeView === "dp") {
      drawBarHistogram(canvas, result.dpHistogram.map((b) => ({ label: b.label ?? String(b.binStart), value: b.count })), {
        palette,
        title: "Read depth (INFO/DP or FORMAT/DP) distribution",
        xLabel: "Depth (DP)",
        yLabel: "Variants",
        color: palette.strandFwd,
        emptyMessage: result.matchedRecords === 0
          ? "No variants matched the active filters."
          : "No depth values (INFO/DP or FORMAT/DP) present among matched variants.",
      });
    } else {
      drawBarHistogram(canvas, result.chromosomes.map((c) => ({ label: c.chrom, value: c.count })), {
        palette,
        title: "Variants per chromosome",
        xLabel: "Chromosome",
        yLabel: "Variants",
        color: palette.qualityHigh,
        emptyMessage: result.matchedRecords === 0
          ? "No variants matched the active filters."
          : "No variants to display.",
      });
    }
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
    const partialTag = result.truncatedByLimit ? " (partial)" : "";
    return {
      primary: `${result.matchedRecords.toLocaleString()} variants${partialTag} · Ts/Tv ${tstv}`,
      secondary: `SNV ${result.typeCounts.snv} · Indel ${result.typeCounts.ins + result.typeCounts.del}`,
    };
  },
  buildOutputs: ({ result, params, stem, makeProvenance }) => {
    const filteredVcfFile = new File([buildFilteredVcf(result)], `${stem}_filtered.vcf`, { type: "text/plain" });
    const tableFile = new File([buildExportTsv(result)], `${stem}_variants.tsv`, { type: "text/tab-separated-values" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        totalRecords: result.totalRecords,
        matchedRecords: result.matchedRecords,
        exportedRecords: result.exportedRecords,
        truncatedByLimit: result.truncatedByLimit,
        exportTruncated: result.exportTruncated,
        transitions: result.transitions,
        transversions: result.transversions,
        tsTvRatio: result.tsTvRatio,
        typeCounts: result.typeCounts,
        sampleCount: result.sampleCount,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    const partialSuffix = result.exportTruncated || result.truncatedByLimit ? " (partial)" : "";
    const tstv = result.tsTvRatio === null ? "—" : result.tsTvRatio.toFixed(2);
    const partialMsg = result.truncatedByLimit ? ` · partial: first ${result.totalRecords.toLocaleString()}` : "";
    return {
      files: {
        filteredVcf: { description: `Filtered VCF${partialSuffix}`, viewable: true, view: "table", file: filteredVcfFile },
        table: { description: `Variant table (TSV)${partialSuffix}`, viewable: true, view: "table", file: tableFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "table", file: summaryFile },
      },
      provenance,
      doneMessage: `VCF ready · ${result.matchedRecords.toLocaleString()} variants${partialMsg} · Ts/Tv ${tstv}`,
      prefixWarnings: true,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
