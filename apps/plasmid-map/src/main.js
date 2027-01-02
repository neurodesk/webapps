import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { MAX_GENBANK_BYTES, parseSequenceRecord, serializeGenBank } from "@neurodesk/genomics-core/genbank";
import { readBoundedText } from "@neurodesk/genomics-core/io";
import { drawPlasmidMap } from "@neurodesk/genomics-core/plots";
import { MAX_VIEWER_PREVIEW_BYTES, renderGenbankPreviewResult } from "@neurodesk/genomics-core/preview";
import { escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "plasmid-map";
const APP_TITLE = "Plasmid Map";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Annotated circular and linear plasmid maps, ORFs, and restriction sites",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "circular", label: "Circular", active: true },
  { id: "linear", label: "Linear" },
  { id: "report", label: "Features & Sites" },
], "Plasmid Map view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

let userPickedView = false;

function renderReportHtml(result) {
  const { record, gcPercent, orfs, restrictionSites, enzymeDigests = [] } = result;
  const skippedNotice = record.skippedFeatures > 0
    ? `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(String(record.skippedFeatures))} feature(s) with unsupported GenBank location syntax were skipped and omitted from export.</p>`
    : "";
  const cards = renderStatCards([
    { label: "Construct", value: record.name },
    { label: "Length", value: `${record.length.toLocaleString()} bp` },
    { label: "Topology", value: record.topology },
    { label: "GC content", value: `${gcPercent.toFixed(1)}%` },
    { label: "Features / ORFs", value: `${record.features.length} / ${orfs.length}` },
    { label: "Restriction sites", value: String(restrictionSites.length) },
  ]);
  const shownFeatures = record.features.slice(0, 200);
  const featTable = renderDataTable(
    ["Label", "Type", "Location", "Span (bp)", "Strand"],
    shownFeatures.map((f) => [
      f.label, f.type, f.rawLocation || `${f.start}..${f.end}`, f.spanBp ?? (f.end - f.start + 1), f.strand >= 0 ? "+" : "-",
    ]),
    { numericColumns: new Set([3]) },
  );
  const shownSites = restrictionSites.slice(0, 200);
  const siteTable = renderDataTable(
    ["Enzyme", "Recognition", "Cut pos", "Strand", "Overhang", "Total cuts"],
    shownSites.map((s) => [s.enzyme, s.motif, s.cutPos, s.strand ?? "+", s.overhang, s.cutCount]),
    { numericColumns: new Set([2, 5]) },
  );
  const shownDigests = enzymeDigests.slice(0, 50);
  const digestSection = shownDigests.length
    ? `<h3>Virtual single-enzyme digests</h3>${renderDataTable(
      ["Enzyme", "Cuts", "Fragment sizes (bp)"],
      shownDigests.map((d) => [d.enzyme, d.cutCount, d.fragments.map((bp) => bp.toLocaleString()).join(", ")]),
      { numericColumns: new Set([1]) },
    )}`
    : "";
  const shownOrfs = orfs.slice(0, 50);
  const orfTable = renderDataTable(
    ["Frame", "Start", "End", "Length (aa)", "Start codon"],
    shownOrfs.map((o) => [o.frame > 0 ? `+${o.frame}` : String(o.frame), o.start, o.end, o.lengthAa, o.startCodon]),
    { numericColumns: new Set([1, 2, 3]) },
  );
  return `${skippedNotice}${cards}<h3>Annotated features (${shownFeatures.length} of ${record.features.length})</h3>${featTable}<h3>Restriction sites (${shownSites.length} of ${restrictionSites.length})</h3>${siteTable}${digestSection}<h3>Detected ORFs (${shownOrfs.length} of ${orfs.length})</h3>${orfTable}<p class="nd-hint">For research use only; verify constructs experimentally.</p>`;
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
  defaultView: "circular",
  inputs: { missingPrimaryError: "Load a GenBank or FASTA file first." },
  params: {
    minOrfAa: { id: "minOrfAa", type: "integer", min: 20, max: 1000, default: 100 },
    geneticCode: { id: "geneticCode", parse: (v) => (Number(v) === 1 ? 1 : 11) },
    topology: { id: "topology", type: "enum", values: ["auto", "circular", "linear"], lowercase: true, default: "auto" },
    uniqueCuttersOnly: { id: "uniqueCuttersOnly", type: "boolean" },
  },
  preview: {
    kind: "genbank",
    actionLabel: "Build plasmid map",
    parsers: { parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
    parseViewer: async (files, { signal, maxDecompressedBytes }) => {
      const stagedFile = files[0];
      if (!stagedFile) return null;
      try {
        const cap = Math.min(maxDecompressedBytes ?? MAX_VIEWER_PREVIEW_BYTES, MAX_VIEWER_PREVIEW_BYTES);
        const text = await readBoundedText(stagedFile, { maxDecompressedBytes: cap, signal });
        signal?.throwIfAborted();
        const record = parseSequenceRecord(text);
        return {
          viewerData: { kind: "plasmid-map", record },
          ...renderGenbankPreviewResult(record, stagedFile, { actionLabel: "Build plasmid map" }),
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      }
    },
  },
  stem: (_inputs, result) => result?.record?.name || "plasmid",
  beginMessage: ({ file }) => `Mapping ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  onInputsChanged: () => { userPickedView = false; },
  onViewChange: () => { userPickedView = true; },
  onPreviewUpdate: (pv, ctx) => {
    if (!ctx.getCurrentRun() && pv.status === "ready" && pv.viewerData?.record && !userPickedView) {
      ctx.setActiveView(pv.viewerData.record.topology === "circular" ? "circular" : "linear", { render: false });
    }
  },
  renderPreviewCanvas: ({ canvas, preview: pv, activeView, palette }) => {
    if (!pv.viewerData?.record || activeView === "report") return false;
    drawPlasmidMap(canvas, pv.viewerData.record, {
      palette,
      mode: activeView === "linear" ? "linear" : "circular",
      orfs: [],
      restrictionSites: [],
      showOrfs: false,
      showSites: false,
    });
    return true;
  },
  onResult: ({ result }) => ({ initialView: result.record.topology === "circular" ? "circular" : "linear" }),
  plotExport: { fileName: ({ stem }) => `${stem}_map.png` },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawPlasmidMap(canvas, result.record, {
      palette,
      mode: activeView === "linear" ? "linear" : "circular",
      orfs: result.orfs,
      restrictionSites: result.restrictionSites,
    });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => ({
    primary: `${result.record.name} · ${result.record.length.toLocaleString()} bp · GC ${result.gcPercent.toFixed(1)}%`,
    secondary: `${result.record.features.length} features · ${result.orfs.length} ORFs · ${result.restrictionSites.length} cut sites`,
  }),
  buildOutputs: ({ result, params, stem, plotFile, plotView, makeProvenance }) => {
    const orfFeatures = result.orfs.map((o, idx) => ({
      type: "CDS",
      start: o.start,
      end: o.end,
      strand: o.strand,
      segments: o.segments,
      label: `ORF_${idx + 1}`,
      qualifiers: {
        label: `ORF_${idx + 1}`,
        note: `Detected ORF (${o.lengthAa} aa, frame ${o.frame > 0 ? `+${o.frame}` : o.frame}, start ${o.startCodon})`,
      },
    }));
    const genbankFile = new File([serializeGenBank(result.record, orfFeatures)], `${stem}_annotated.gb`, { type: "text/plain" });
    const featTsv = serializeDelimited(
      ["kind", "name", "start", "end", "strand", "detail"],
      [
        ...result.record.features.map((f) => ["feature", f.label, f.start, f.end, f.strand >= 0 ? "+" : "-", f.rawLocation || f.type]),
        ...result.restrictionSites.map((s) => ["restriction", s.enzyme, s.start, s.cutPos, s.strand ?? "+", s.motif]),
        ...result.orfs.map((o, idx) => ["orf", `ORF_${idx + 1}`, o.start, o.end, o.strand >= 0 ? "+" : "-", `${o.lengthAa} aa`]),
      ],
      "\t",
    );
    const featuresFile = new File([featTsv], `${stem}_features.tsv`, { type: "text/tab-separated-values" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        name: result.record.name,
        length: result.record.length,
        topology: result.record.topology,
        gcPercent: result.gcPercent,
        featureCount: result.record.features.length,
        skippedFeatures: result.record.skippedFeatures ?? 0,
        orfCount: result.orfs.length,
        restrictionSiteCount: result.restrictionSites.length,
        enzymeDigestCount: result.enzymeDigests?.length ?? 0,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    const skippedTag = result.record.skippedFeatures > 0 ? ` · ${result.record.skippedFeatures} unsupported feature(s) skipped` : "";
    return {
      files: {
        genbank: { description: "Annotated GenBank (.gb)", viewable: true, view: "report", file: genbankFile },
        features: { description: "Features & sites (TSV)", viewable: true, view: "report", file: featuresFile },
        plot: { description: "Plasmid map (PNG)", viewable: true, view: plotView, file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Map ready · ${result.record.name} (${result.record.length.toLocaleString()} bp) · ${result.restrictionSites.length} cut sites${skippedTag}`,
      logWarnings: false,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
