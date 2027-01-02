import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { MAX_AB1_BYTES, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { MAX_GENBANK_BYTES, parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { drawReadMapperPlot } from "@neurodesk/genomics-core/plots-wave4";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "read-mapper";
const APP_TITLE = "Read Mapper";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Map sequencing reads to small references locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "coverage", label: "Depth Profile", active: true },
  { id: "identity", label: "Identity / MAPQ" },
  { id: "report", label: "Alignments" },
], "Read Mapper view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Mapped reads", value: `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()}` },
    { label: "Mapping rate", value: `${result.mappingRatePct.toFixed(1)}%` },
    { label: "Mean identity", value: `${result.meanIdentity.toFixed(2)}%` },
    { label: "Mean MAPQ", value: result.meanMapq.toFixed(1) },
    { label: "Mean depth", value: `${result.meanDepth.toFixed(1)}×` },
    { label: "Breadth ≥1×", value: `${result.breadth1x.toFixed(1)}%` },
  ]);
  const contigTable = renderDataTable(
    ["Contig", "Length (bp)", "Mapped reads", "Mean depth", "Max depth", "≥1× (%)", "≥10× (%)"],
    result.perContig.map((c) => [
      c.name, c.length.toLocaleString(), c.reads.toLocaleString(),
      c.meanDepth.toFixed(2), String(c.maxDepth), c.breadth1x.toFixed(1), c.breadth10x.toFixed(1),
    ]),
    { numericColumns: new Set([1, 2, 3, 4, 5, 6]) },
  );
  const alnTable = renderDataTable(
    ["Read", "Contig", "Pos (1-based)", "Strand", "MAPQ", "Identity", "CIGAR"],
    result.alignments.slice(0, 150).map((a) => [
      a.name,
      a.mapped ? a.refName : "*",
      a.mapped ? (a.pos + 1).toLocaleString() : "—",
      a.mapped ? a.strand : "—",
      String(a.mapq),
      a.mapped ? `${(a.identity * 100).toFixed(1)}%` : "Unmapped",
      a.cigarStr,
    ]),
    { numericColumns: new Set([2, 4, 5]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Per-Contig Coverage</h3>${contigTable}<h3>Read Alignments (${Math.min(150, result.alignments.length)} of ${result.alignments.length.toLocaleString()})</h3>${alnTable}<p class="nd-hint">For research use only; not validated for clinical diagnostic sequencing.</p>`;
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
  operation: "map",
  defaultView: "coverage",
  hoverInspector: true,
  inputs: {
    multiple: true,
    missingPrimaryError: "Load sequencing reads (.fastq, .fasta, or .ab1) first.",
    missingSecondaryError: "Load a reference sequence (.fasta or .gb) first.",
    missingExamplePairError: "Example requires both reads and reference files.",
    secondary: {
      inputId: "maskInput",
      infoId: "refInfo",
      role: "mask",
      required: true,
      label: "Reference",
      attachMessage: (f) => `Loaded reference ${f.name}`,
    },
    classifyDrop: (files) => {
      if (files.length < 2) return null;
      const isGenbank = (f) => /\.(?:gb|gbk|gbff)(?:\.gz)?$/i.test(f.name || "");
      const isFasta = (f) => /\.(?:fasta|fa|fna)(?:\.gz)?$/i.test(f.name || "");
      const isFastqOrAb1 = (f) => /\.(?:fastq|fq|ab1)(?:\.gz)?$/i.test(f.name || "");
      const looksLikeNamedRef = (f) => isFasta(f) && /(?:ref|amplicon|genome|plasmid|target|chr)/i.test(f.name || "");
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
    k: { id: "kmerSize", type: "integer", min: 7, max: 15, strict: true, error: "Seed k-mer must be between 7 and 15." },
    minMapq: { id: "minMapq", type: "integer", min: 0, max: 60, strict: true, error: "Min MAPQ must be between 0 and 60." },
    circular: { id: "circularRef", type: "boolean" },
  },
  preview: {
    kind: "reads-ref",
    actionLabel: "Map reads",
    missingNote: ({ files, secondary }) => (
      files.length && !secondary
        ? "Attach a reference sequence (.fasta or .gb) to map reads."
        : !files.length && secondary
          ? "Attach sequencing reads (.fastq, .fasta, or .ab1) to map."
          : ""
    ),
    parsers: { parseAb1, maxAb1Bytes: MAX_AB1_BYTES, parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
  },
  handoff: [
    {
      target: "coverage-qc",
      targetTitle: "Coverage QC",
      label: "Open BAM+BAI in Coverage QC",
      getFiles: (ctx) => [ctx.getCurrentRun()?.files?.bam?.file, ctx.getCurrentRun()?.files?.bai?.file].filter(Boolean),
    },
    {
      target: "genome-tracks",
      targetTitle: "Genome Tracks",
      label: "Open BAM+BAI in Genome Tracks",
      getFiles: (ctx) => [ctx.getCurrentRun()?.files?.bam?.file, ctx.getCurrentRun()?.files?.bai?.file].filter(Boolean),
    },
  ],
  stem: { strip: /\.(?:fastq|fq|fasta|fa|fna|ab1)(?:\.gz)?$/i, fallback: "mapped" },
  beginMessage: ({ files }) => `Mapping ${files[0].name}…`,
  buildWorkerPayload: ({ files, secondary }, params) => ({ readFiles: files, referenceFile: secondary, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_depth.png`, view: "coverage" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawReadMapperPlot(canvas, result, { mode: activeView === "identity" ? "identity" : "coverage", palette });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => ({
    primary: `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()} mapped (${result.mappingRatePct.toFixed(1)}%) · ${result.meanIdentity.toFixed(1)}% identity`,
    secondary: `${result.profileContig} · mean ${result.meanDepth.toFixed(1)}× · breadth ≥1× ${result.breadth1x.toFixed(1)}%`,
  }),
  buildOutputs: ({ result, params, inputs, stem, plotFile, makeProvenance }) => {
    const bamFile = new File([result.bamBytes], `${stem}.bam`, { type: "application/octet-stream" });
    const baiFile = new File([result.baiBytes], `${stem}.bam.bai`, { type: "application/octet-stream" });
    const samFile = new File([result.samText], `${stem}.sam`, { type: "text/plain" });
    const provenance = makeProvenance({
      inputName: `${inputs.files.map((f) => f.name).join(", ")} -> ${inputs.secondary.name}`,
      parameters: params,
      summary: {
        totalReads: result.totalReads,
        mappedReads: result.mappedReads,
        unmappedReads: result.unmappedReads,
        mappingRatePct: Number(result.mappingRatePct.toFixed(2)),
        meanIdentity: Number(result.meanIdentity.toFixed(2)),
        meanMapq: Number(result.meanMapq.toFixed(2)),
        meanDepth: Number(result.meanDepth.toFixed(3)),
        breadth1x: Number(result.breadth1x.toFixed(2)),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_mapping_summary.json`, { type: "application/json" });
    return {
      files: {
        bam: { description: "Aligned reads (BAM)", viewable: true, view: "coverage", file: bamFile },
        bai: { description: "BAM index (BAI)", viewable: false, file: baiFile },
        sam: { description: "Alignments (SAM)", viewable: true, view: "report", file: samFile },
        plot: { description: "Depth plot (PNG)", viewable: true, view: "coverage", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Mapped ${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()} reads (${result.mappingRatePct.toFixed(1)}%)`,
      prefixWarnings: true,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
