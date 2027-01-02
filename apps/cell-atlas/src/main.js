import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawSingleCellPlot } from "@neurodesk/genomics-core/plots-wave3";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "cell-atlas";
const APP_TITLE = "Cell Atlas";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore single-cell embeddings and marker genes locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "embedding", label: "Embedding", active: true },
  { id: "dotplot", label: "Marker Dotplot" },
  { id: "report", label: "Clusters" },
], "Cell Atlas view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Cells", value: result.nCells.toLocaleString() },
    { label: "Genes", value: result.nGenes.toLocaleString() },
    { label: "Clusters", value: String(result.clusters.length) },
    { label: "Median UMI", value: Math.round(result.medianUmi).toLocaleString() },
    { label: "Median genes/cell", value: Math.round(result.medianGenes).toLocaleString() },
    { label: "Selected gene", value: result.selectedGene },
  ]);
  const clusterTable = renderDataTable(
    ["Cluster", "Cells", "Mean UMI", "Mean genes", "Mean %MT", "Top marker"],
    result.clusters.map((c) => [
      c.name, c.cellCount.toLocaleString(), c.meanUmi.toFixed(1),
      c.meanDetectedGenes.toFixed(1), `${c.meanMitoPct.toFixed(1)}%`, c.topMarker,
    ]),
    { numericColumns: new Set([1, 2, 3, 4]) },
  );
  const markerTable = renderDataTable(
    ["Cluster", "Gene", "Mean in", "Mean out", "% expressing", "Welch t"],
    result.markers.slice(0, 60).map((m) => [
      m.cluster, m.gene, m.meanIn.toFixed(3), m.meanOut.toFixed(3),
      `${m.pctIn.toFixed(1)}%`, Number.isFinite(m.tStat) ? m.tStat.toFixed(2) : "—",
    ]),
    { numericColumns: new Set([2, 3, 4, 5]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Cluster Summary</h3>${clusterTable}<h3>Top Marker Genes</h3>${markerTable}<p class="nd-hint">For research use only; exploratory single-cell visualization only.</p>`;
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
  operation: "explore",
  defaultView: "embedding",
  hoverInspector: true,
  redrawOn: ["colorBySelect"],
  inputs: {
    multiple: true,
    missingPrimaryError: "Load a single-cell MatrixMarket bundle or TSV table first.",
  },
  params: {
    colorBy: { id: "colorBySelect", type: "enum", values: ["cluster", "gene"], strict: true },
    selectedGene: { id: "geneInput", type: "string", trim: true },
  },
  preview: { kind: "singlecell", actionLabel: "Explore atlas" },
  beginMessage: ({ files }) => `Loading ${files.length} single-cell file(s)…`,
  buildWorkerPayload: ({ files }, params) => ({ files, options: params }),
  plotExport: { fileName: "cell_atlas_embedding.png", view: "embedding" },
  drawPlot: ({ canvas, result, activeView, palette, params, ctx }) => {
    drawSingleCellPlot(canvas, result, {
      mode: activeView === "dotplot" ? "dotplot" : "embedding",
      colorBy: ctx.$("colorBySelect").value || params.colorBy,
      palette,
    });
  },
  renderReport: renderReportHtml,
  viewerInfoEmpty: ({ files }) => ({
    primary: files.length ? `${files.length} file(s) staged` : "",
    secondary: files.map((f) => f.name).join(", "),
  }),
  viewerInfo: (result) => ({
    primary: `${result.nCells.toLocaleString()} cells × ${result.nGenes.toLocaleString()} genes · ${result.clusters.length} clusters`,
    secondary: result.warnings?.length
      ? `Notice: ${result.warnings[0]} · Selected gene: ${result.selectedGene}`
      : `Selected gene: ${result.selectedGene} · ${result.nnz.toLocaleString()} non-zero entries`,
  }),
  buildOutputs: ({ result, params, plotFile, makeProvenance }) => {
    const clustersCsv = new File([serializeDelimited(
      ["cluster", "cellCount", "meanUmi", "meanDetectedGenes", "meanMitoPct", "topMarker"],
      result.clusters.map((c) => [c.name, c.cellCount, c.meanUmi.toFixed(3), c.meanDetectedGenes.toFixed(2), c.meanMitoPct.toFixed(2), c.topMarker]),
      ",",
    )], "cell_atlas_clusters.csv", { type: "text/csv" });
    const markersCsv = new File([serializeDelimited(
      ["cluster", "gene", "meanIn", "meanOut", "pctExpressing", "welchT"],
      result.markers.map((m) => [m.cluster, m.gene, m.meanIn.toFixed(4), m.meanOut.toFixed(4), m.pctIn.toFixed(2), Number.isFinite(m.tStat) ? m.tStat.toFixed(3) : ""]),
      ",",
    )], "cell_atlas_markers.csv", { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        nCells: result.nCells,
        nGenes: result.nGenes,
        nnz: result.nnz,
        clusterCount: result.clusters.length,
        selectedGene: result.selectedGene,
        topMarkersByCluster: Object.fromEntries(result.clusters.map((c) => [c.name, c.topMarker])),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], "cell_atlas_summary.json", { type: "application/json" });
    const warnTag = result.warnings?.length ? ` · Notice: ${result.warnings[0]}` : "";
    return {
      files: {
        clustersCsv: { description: "Cluster summary (CSV)", viewable: true, view: "report", file: clustersCsv },
        markersCsv: { description: "Top markers (CSV)", viewable: true, view: "report", file: markersCsv },
        plot: { description: "Embedding plot (PNG)", viewable: true, view: "embedding", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Atlas ready · ${result.nCells.toLocaleString()} cells · ${result.clusters.length} clusters · ${result.selectedGene}${warnTag}`,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
