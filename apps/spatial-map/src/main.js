import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawSpatialPlot } from "@neurodesk/genomics-core/plots-wave3";
import { escapeHtml, renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "spatial-map";
const APP_TITLE = "Spatial Map";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore spatial expression and tissue coordinates locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "tissue", label: "Tissue Map", active: true },
  { id: "domains", label: "Domain Summary" },
  { id: "report", label: "Spatial Genes" },
], "Spatial Map view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "In-tissue spots", value: result.nSpots.toLocaleString() },
    { label: "Genes", value: result.nGenes.toLocaleString() },
    { label: "Domains", value: String(result.domains.length) },
    { label: "Selected gene", value: result.selectedGene },
    { label: "Moran's I", value: Number.isFinite(result.moransI) ? result.moransI.toFixed(4) : "—" },
    { label: "Moran z-score", value: Number.isFinite(result.moranZ) ? result.moranZ.toFixed(2) : "—" },
  ]);
  const domainTable = renderDataTable(
    ["Domain", "Spots", "Mean expr", "Median expr", "% positive"],
    result.domains.map((d) => [
      d.domain, d.spotCount.toLocaleString(), d.meanExpr.toFixed(3), d.medianExpr.toFixed(3), `${d.pctPositive.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  const geneTable = renderDataTable(
    ["Gene", "Moran's I", "z-score", "Mean expr", "% positive"],
    result.spatialGenes.map((g) => [
      g.gene,
      Number.isFinite(g.moransI) ? g.moransI.toFixed(4) : "—",
      Number.isFinite(g.zScore) ? g.zScore.toFixed(2) : "—",
      g.meanExpr.toFixed(3),
      `${g.pctPositive.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Domain Summary (${escapeHtml(result.selectedGene)})</h3>${domainTable}<h3>Spatially Autocorrelated Genes (k = ${result.kNeighbors})</h3>${geneTable}<p class="nd-hint">For research use only; exploratory spatial transcriptomics analysis only.</p>`;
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
  defaultView: "tissue",
  hoverInspector: true,
  redrawOn: ["colorBySelect"],
  inputs: {
    missingPrimaryError: "Load a spatial spot coordinates TSV/CSV file first.",
    secondary: {
      inputId: "maskInput",
      infoId: "countsInfo",
      role: "mask",
      label: "Expression",
      attachMessage: (f) => `Attached expression ${f.name}`,
    },
    classifyDrop: (files) => {
      if (files.length < 2) return null;
      const looksLikeCounts = (f) => /(?:expr|count|matrix|gene)/i.test(f.name || "");
      const looksLikeCoords = (f) => /(?:coord|spot|pos|tissue)/i.test(f.name || "");
      let coords = files.find((f) => looksLikeCoords(f) && !looksLikeCounts(f)) ?? null;
      let counts = files.find((f) => looksLikeCounts(f) && f !== coords) ?? null;
      if (!coords) coords = files.find((f) => f !== counts) ?? files[0];
      if (!counts) counts = files.find((f) => f !== coords) ?? null;
      return {
        primary: [coords],
        secondary: counts,
        announcePrimary: true,
        announceSecondary: true,
        statusMessage: `Loaded ${coords.name}${counts ? ` + ${counts.name}` : ""}`,
      };
    },
  },
  params: {
    colorBy: { id: "colorBySelect", type: "enum", values: ["gene", "domain"], strict: true },
    selectedGene: { id: "geneInput", type: "string", trim: true },
    kNeighbors: { id: "kNeighbors", type: "integer", min: 2, max: 30, strict: true, error: "Neighbors (k) must be between 2 and 30." },
  },
  preview: {
    kind: "spatial",
    actionLabel: "Map spatial tissue",
    missingNote: ({ file }) => (!file ? "Attach a spatial spot coordinates TSV/CSV file to map tissue." : ""),
  },
  stem: { strip: /\.(?:tsv|csv|txt)(?:\.gz)?$/i, fallback: "spatial" },
  beginMessage: ({ file }) => `Mapping ${file.name}…`,
  buildWorkerPayload: ({ file, secondary }, params) => ({ coordsFile: file, countsFile: secondary, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_tissue.png`, view: "tissue" },
  drawPlot: ({ canvas, result, activeView, palette, params, ctx }) => {
    drawSpatialPlot(canvas, result, {
      mode: activeView === "domains" ? "domains" : "tissue",
      colorBy: ctx.$("colorBySelect").value || params.colorBy,
      palette,
    });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
    return {
      primary: `${result.nSpots.toLocaleString()} spots · ${result.selectedGene} · Moran's I ${Number.isFinite(result.moransI) ? result.moransI.toFixed(3) : "—"}`,
      secondary: `${warnTag}${result.domains.length} domain(s) · ${result.nGenes.toLocaleString()} gene(s)`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const domainsCsv = new File([serializeDelimited(
      ["domain", "spotCount", "meanExpr", "medianExpr", "pctPositive"],
      result.domains.map((d) => [d.domain, d.spotCount, d.meanExpr.toFixed(4), d.medianExpr.toFixed(4), d.pctPositive.toFixed(2)]),
      ",",
    )], `${stem}_domains.csv`, { type: "text/csv" });
    const genesCsv = new File([serializeDelimited(
      ["gene", "moransI", "zScore", "meanExpr", "pctPositive"],
      result.spatialGenes.map((g) => [
        g.gene,
        Number.isFinite(g.moransI) ? g.moransI.toFixed(5) : "",
        Number.isFinite(g.zScore) ? g.zScore.toFixed(3) : "",
        g.meanExpr.toFixed(4),
        g.pctPositive.toFixed(2),
      ]),
      ",",
    )], `${stem}_spatial_genes.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        nSpots: result.nSpots,
        nGenes: result.nGenes,
        selectedGene: result.selectedGene,
        moransI: Number.isFinite(result.moransI) ? Number(result.moransI.toFixed(5)) : null,
        moranZ: Number.isFinite(result.moranZ) ? Number(result.moranZ.toFixed(3)) : null,
        domainCount: result.domains.length,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_spatial_summary.json`, { type: "application/json" });
    return {
      files: {
        domainsCsv: { description: "Domain summary (CSV)", viewable: true, view: "domains", file: domainsCsv },
        genesCsv: { description: "Spatial genes (CSV)", viewable: true, view: "report", file: genesCsv },
        plot: { description: "Tissue map (PNG)", viewable: true, view: "tissue", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Spatial ready · ${result.nSpots} spots · ${result.selectedGene} · Moran's I ${Number.isFinite(result.moransI) ? result.moransI.toFixed(3) : "—"}`,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
