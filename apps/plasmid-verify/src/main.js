import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { MAX_AB1_BYTES, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { MAX_GENBANK_BYTES, parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { drawPlasmidVerifyPlot } from "@neurodesk/genomics-core/plots-wave4";
import { renderDataTable, renderStatCards, renderWarningsHtml, truncateAllele } from "@neurodesk/genomics-core/report";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "plasmid-verify";
const APP_TITLE = "Plasmid Verify";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Verify circular or linear plasmids against Sanger or sequencing reads",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "circle", label: "Circular Map", active: true },
  { id: "coverage", label: "Coverage Track" },
  { id: "report", label: "Discrepancies" },
], "Plasmid Verify view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function csvCell(v, { text = false } = {}) {
  let s = String(v ?? "");
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function buildVariantsCsv(result) {
  const header = "plasmid,pos_1based,type,ref,alt,depth,alt_count,alt_fraction,features";
  const rows = result.variants.map((v) => [
    csvCell(result.plasmidName, { text: true }),
    csvCell(v.pos),
    csvCell(v.type, { text: true }),
    csvCell(v.ref, { text: true }),
    csvCell(v.alt, { text: true }),
    csvCell(v.depth),
    csvCell(v.altCount),
    csvCell(v.altFraction.toFixed(4)),
    csvCell(v.features.join(";"), { text: true }),
  ].join(","));
  return `${[header, ...rows].join("\n")}\n`;
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Status", value: result.verdict },
    { label: "Plasmid length", value: `${result.length.toLocaleString()} bp` },
    { label: "Mapped reads", value: `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()}` },
    { label: "Origin-spanning", value: String(result.originSpanningReads) },
    { label: "Mean depth", value: `${result.meanDepth.toFixed(1)}×` },
    { label: `Covered ≥${result.minDepth}×`, value: `${result.coveredMinDepthPct.toFixed(1)}%` },
    { label: "Discrepancies", value: String(result.variants.length) },
    { label: "Dropouts", value: String(result.dropoutRegions.length) },
  ]);
  const variantTable = result.variants.length
    ? renderDataTable(
      ["Pos (1-based)", "Type", "Ref", "Alt", "Depth", "Alt AF", "Features"],
      result.variants.map((v) => [
        v.pos.toLocaleString(), v.type, truncateAllele(v.ref), truncateAllele(v.alt),
        String(v.depth), `${(v.altFraction * 100).toFixed(1)}%`, v.features.length ? v.features.join(", ") : "—",
      ]),
      { numericColumns: new Set([0, 4, 5]) },
    )
    : `<p class="nd-hint">No SNP or indel discrepancies detected at min depth ${result.minDepth}× and min alt AF ${(result.minAltFraction * 100).toFixed(0)}%.</p>`;
  const dropoutTable = result.dropoutRegions.length
    ? renderDataTable(
      ["Start (1-based)", "End (1-based)", "Length (bp)", "Features"],
      result.dropoutRegions.map((d) => [
        (d.start + 1).toLocaleString(), d.end.toLocaleString(), (d.end - d.start).toLocaleString(),
        d.features?.length ? d.features.join(", ") : "—",
      ]),
      { numericColumns: new Set([0, 1, 2]) },
    )
    : `<p class="nd-hint">No coverage dropout regions below ${result.minDepth}×.</p>`;
  const structuralAlerts = result.structuralAlerts ?? [];
  const structuralSection = structuralAlerts.length
    ? `<h3>Structural Discrepancy Signals (${structuralAlerts.length})</h3>${renderDataTable(
      ["Pos (1-based)", "Signal", "Support reads", "Depth", "Support %", "Est. size / clip (bp)", "Features"],
      structuralAlerts.map((a) => [
        a.pos.toLocaleString(),
        a.kind === "ANCHOR_INS"
          ? "Insertion (split)"
          : a.kind === "ANCHOR_DEL"
            ? "Deletion (split)"
            : a.kind === "MIXED_INS"
              ? "Mixed insertions"
              : `Soft-clip (${a.side})`,
        String(a.clipCount), String(a.depth), `${(a.clipFraction * 100).toFixed(1)}%`,
        a.estimatedSize ? `~${a.estimatedSize}` : String(a.medianClipLength),
        a.features?.length ? a.features.join(", ") : "—",
      ]),
      { numericColumns: new Set([0, 2, 3, 4, 5]) },
    )}`
    : "";
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Discrepancies (${result.variants.length})</h3>${variantTable}${structuralSection}<h3>Coverage Dropouts (${result.dropoutRegions.length})</h3>${dropoutTable}<p class="nd-hint">For research use only; not validated for GMP or clinical construct release.</p>`;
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
  operation: "verify",
  defaultView: "circle",
  hoverInspector: true,
  inputs: {
    multiple: true,
    missingPrimaryError: "Load sequencing reads (.fastq, .fasta, or .ab1) first.",
    missingSecondaryError: "Load a reference plasmid (.gb or .fasta) first.",
    missingExamplePairError: "Example requires both reads and plasmid reference files.",
    secondary: {
      inputId: "maskInput",
      infoId: "refInfo",
      role: "mask",
      required: true,
      label: "Plasmid",
      attachMessage: (f) => `Loaded plasmid ${f.name}`,
    },
    classifyDrop: (files) => {
      if (files.length < 2) return null;
      const isGenbank = (f) => /\.(?:gb|gbk|gbff)(?:\.gz)?$/i.test(f.name || "");
      const isFasta = (f) => /\.(?:fasta|fa|fna)(?:\.gz)?$/i.test(f.name || "");
      const isFastqOrAb1 = (f) => /\.(?:fastq|fq|ab1)(?:\.gz)?$/i.test(f.name || "");
      const looksLikeNamedRef = (f) => isFasta(f) && /(?:ref|plasmid|vector|construct)/i.test(f.name || "");
      const droppedRef = files.find(isGenbank)
        ?? (files.some(isFastqOrAb1) ? files.find(isFasta) : null)
        ?? files.find(looksLikeNamedRef)
        ?? null;
      const droppedReads = files.filter((f) => f !== droppedRef);
      if (!droppedRef || !droppedReads.length) return null;
      return {
        primary: droppedReads,
        secondary: droppedRef,
        announcePrimary: true,
        announceSecondary: true,
        restoreSecondaryWithUndo: true,
        statusMessage: `Loaded ${droppedReads.length} read file(s) + ${droppedRef.name}`,
      };
    },
  },
  params: {
    minDepth: { id: "minDepth", type: "integer", min: 1, max: 100, strict: true, error: "Min depth must be between 1 and 100." },
    minAltFraction: { id: "minAltFraction", type: "number", min: 0.05, max: 1, strict: true, error: "Min alt allele fraction must be between 0.05 and 1.0." },
    circular: { id: "circularToggle", type: "boolean" },
  },
  preview: {
    kind: "reads-ref",
    actionLabel: "Verify plasmid",
    missingNote: ({ files, secondary }) => (
      !secondary
        ? "Attach a reference plasmid (.gb or .fasta) to enable verification."
        : !files.length
          ? "Attach sequencing reads (.fastq, .fasta, or .ab1) to enable verification."
          : ""
    ),
    parsers: { parseAb1, maxAb1Bytes: MAX_AB1_BYTES, parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
  },
  handoff: [
    {
      target: "plasmid-map",
      targetTitle: "Plasmid Map",
      label: "Open consensus FASTA in Plasmid Map",
      getFiles: (ctx) => [ctx.getCurrentRun()?.files?.consensusFasta?.file].filter(Boolean),
    },
    {
      target: "vcf-inspect",
      targetTitle: "VCF Inspector",
      label: "Open discrepancies VCF in VCF Inspector",
      getFiles: (ctx) => [ctx.getCurrentRun()?.files?.variantsVcf?.file].filter(Boolean),
    },
  ],
  stem: (inputs, result) => (result?.plasmidName || inputs.secondary?.name.replace(/\.(?:gb|gbk|gbff|fasta|fa|fna)(?:\.gz)?$/i, "")) || "plasmid",
  beginMessage: ({ secondary }) => `Verifying ${secondary.name}…`,
  buildWorkerPayload: ({ files, secondary }, params) => ({ readFiles: files, referenceFile: secondary, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_verification.png`, view: "circle" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawPlasmidVerifyPlot(canvas, result, { mode: activeView === "coverage" ? "coverage" : "circle", palette });
  },
  renderReport: renderReportHtml,
  viewerInfoEmpty: ({ files, secondary }) => ({
    primary: files.length ? files.map((f) => f.name).join(", ") : (secondary ? secondary.name : ""),
    secondary: secondary ? `Plasmid: ${secondary.name}` : "",
  }),
  viewerInfo: (result) => ({
    primary: `${result.plasmidName} (${result.length.toLocaleString()} bp) · ${result.verdict}`,
    secondary: `${result.variants.length} discrepancy(ies) · ${result.dropoutRegions.length} dropout(s) · mean ${result.meanDepth.toFixed(1)}× · ${result.originSpanningReads} origin-spanning`,
  }),
  buildOutputs: ({ result, params, inputs, stem, plotFile, makeProvenance }) => {
    const consensusFile = new File([result.consensusFasta], `${stem}_consensus.fasta`, { type: "text/plain" });
    const vcfFile = new File([result.variantsVcf], `${stem}_discrepancies.vcf`, { type: "text/plain" });
    const csvFile = new File([buildVariantsCsv(result)], `${stem}_discrepancies.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      inputName: `${inputs.secondary.name} <- ${inputs.files.map((f) => f.name).join(", ")}`,
      parameters: params,
      summary: {
        plasmidName: result.plasmidName,
        length: result.length,
        circular: result.circular,
        verdict: result.verdict,
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        originSpanningReads: result.originSpanningReads,
        meanDepth: Number(result.meanDepth.toFixed(2)),
        coveredMinDepthPct: Number(result.coveredMinDepthPct.toFixed(2)),
        variantCount: result.variants.length,
        dropoutCount: result.dropoutRegions.length,
        structuralAlertCount: result.structuralAlerts?.length ?? 0,
        variants: result.variants,
        dropoutRegions: result.dropoutRegions,
        structuralAlerts: result.structuralAlerts ?? [],
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_verification_summary.json`, { type: "application/json" });
    const alertTag = result.structuralAlerts?.length ? `, ${result.structuralAlerts.length} structural alert(s)` : "";
    return {
      files: {
        consensusFasta: { description: "Consensus sequence (FASTA)", viewable: true, view: "circle", file: consensusFile },
        variantsVcf: { description: "Discrepancies (VCF)", viewable: true, view: "report", file: vcfFile },
        variantsCsv: { description: "Discrepancies (CSV)", viewable: true, view: "report", file: csvFile },
        plot: { description: "Circular map (PNG)", viewable: true, view: "circle", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Verified ${result.plasmidName}: ${result.variants.length} discrepancy(ies), ${result.dropoutRegions.length} dropout(s)${alertTag}`,
      prefixWarnings: true,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
