import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawExpressionHeatmap, drawSamplePca } from "@neurodesk/genomics-core/plots-wave2";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "expression-map";
const APP_TITLE = "Expression Map";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Clustered expression heatmaps and sample PCA in your browser",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "heatmap", label: "Heatmap", active: true },
  { id: "pca", label: "Sample PCA" },
  { id: "report", label: "Loadings" },
], "Expression Map view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const pc1 = (result.pca.varianceExplained[0] ?? 0).toFixed(1);
  const pc2 = (result.pca.varianceExplained[1] ?? 0).toFixed(1);
  const cards = renderStatCards([
    { label: "Genes parsed", value: result.totalGenes.toLocaleString() },
    { label: "Samples", value: String(result.totalSamples) },
    { label: "PC1 variance", value: `${pc1}%` },
    { label: "PC2 variance", value: `${pc2}%` },
    { label: "Normalization", value: result.normalization },
    { label: "Skipped rows", value: String(result.skippedRows) },
  ]);
  const sampleTable = renderDataTable(
    ["Sample", "Group", "PC1", "PC2", "Library size"],
    result.pca.scores.map((s, idx) => [
      s.sample, s.group, s.pc1.toFixed(3), s.pc2.toFixed(3), Math.round(result.librarySizes[idx] || 0).toLocaleString(),
    ]),
    { numericColumns: new Set([2, 3, 4]) },
  );
  const loadTable = renderDataTable(
    ["Gene", "PC1 loading"],
    (result.pca.topLoadings[0] || []).map((l) => [l.gene, l.loading.toFixed(4)]),
    { numericColumns: new Set([1]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Sample PCA Scores</h3>${sampleTable}<h3>Top PC1 Gene Loadings</h3>${loadTable}<p class="nd-hint">For research use only; exploratory clustering and PCA only.</p>`;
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
  defaultView: "heatmap",
  hoverInspector: true,
  inputs: {
    missingPrimaryError: "Load an expression matrix TSV or CSV first.",
    secondary: {
      inputId: "metadataInput",
      infoId: "metaInfo",
      role: "metadata",
      label: "Metadata",
      attachMessage: (f) => `Attached metadata ${f.name}`,
    },
    classifyDrop: (files) => {
      if (files.length < 2) return null;
      const looksLikeMeta = (f) => /(?:meta|design|sample|coldata|pheno|annot|sheet)/i.test(f.name || "");
      const looksLikeCounts = (f) => /(?:expr|count|matrix|gene|tpm|fpkm|cpm|rpkm)/i.test(f.name || "");
      let meta = files.find((f) => looksLikeMeta(f) && !looksLikeCounts(f)) ?? null;
      let counts = files.find((f) => looksLikeCounts(f) && f !== meta) ?? null;
      if (!counts) counts = files.find((f) => f !== meta) ?? files[0];
      if (!meta) meta = files.find((f) => f !== counts) ?? null;
      const extra = files.length > 2 ? ` (${files.length - 2} extra ignored)` : "";
      return {
        primary: [counts],
        secondary: meta,
        announcePrimary: true,
        announceSecondary: true,
        restoreSecondaryWithUndo: true,
        statusMessage: `Loaded ${counts.name}${meta ? ` + ${meta.name}` : ""}${extra}`,
      };
    },
  },
  params: {
    normalization: { id: "normSelect", type: "enum", values: ["log2cpm", "log2", "none"], default: "log2cpm" },
    topGenes: { id: "topGenes", type: "integer", min: 5, max: 500, default: 50 },
    scaleRows: { id: "scaleSelect", type: "enum", values: ["zscore", "none"], default: "zscore" },
    linkage: { id: "linkageSelect", type: "enum", values: ["average", "complete"], default: "average" },
  },
  preview: {
    kind: "counts-design",
    actionLabel: "Analyze expression",
    missingNote: ({ file, secondary }) => (!file && secondary ? "Drop an expression matrix (.tsv or .csv) to analyze." : ""),
  },
  stem: { strip: /\.(?:tsv|csv|txt)(?:\.gz)?$/i, fallback: "expression" },
  beginMessage: ({ file }) => `Clustering ${file.name}…`,
  buildWorkerPayload: ({ file, secondary }, params) => ({ file, metadataFile: secondary, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_heatmap.png`, view: "heatmap" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    if (activeView === "pca") {
      drawSamplePca(canvas, result, { palette });
    } else {
      drawExpressionHeatmap(canvas, result, {
        colorScale: result.scaleRows === "zscore" ? "diverging" : "sequential",
        palette,
      });
    }
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const pc1 = (result.pca.varianceExplained[0] ?? 0).toFixed(1);
    const pc2 = (result.pca.varianceExplained[1] ?? 0).toFixed(1);
    const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
    return {
      primary: `${result.heatmap.genes.length} genes × ${result.totalSamples} samples · PC1 ${pc1}% · PC2 ${pc2}%`,
      secondary: `${warnTag}${result.normalization} · ${result.scaleRows} · ${result.linkage} linkage`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const pcaCsv = serializeDelimited(
      ["sample", "group", "pc1", "pc2", "pc3"],
      result.pca.scores.map((s) => [s.sample, s.group, s.pc1.toFixed(6), s.pc2.toFixed(6), s.pc3.toFixed(6)]),
      ",",
    );
    const pcaFile = new File([pcaCsv], `${stem}_pca_scores.csv`, { type: "text/csv" });
    const heatTsv = serializeDelimited(
      ["gene", ...result.heatmap.samples],
      result.heatmap.genes.map((g, ri) => [g, ...result.heatmap.values[ri].map((v) => v.toFixed(4))]),
      "\t",
    );
    const matrixFile = new File([heatTsv], `${stem}_clustered_matrix.tsv`, { type: "text/tab-separated-values" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        totalGenes: result.totalGenes,
        totalSamples: result.totalSamples,
        heatmapGenes: result.heatmap.genes.length,
        normalization: result.normalization,
        pc1VariancePercent: Number((result.pca.varianceExplained[0] ?? 0).toFixed(2)),
        pc2VariancePercent: Number((result.pca.varianceExplained[1] ?? 0).toFixed(2)),
        metadataMatched: result.metadata?.matchedCount ?? 0,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    return {
      files: {
        pcaScores: { description: "Sample PCA scores (CSV)", viewable: true, view: "pca", file: pcaFile },
        matrix: { description: "Clustered matrix (TSV)", viewable: true, view: "heatmap", file: matrixFile },
        plot: { description: "Heatmap image (PNG)", viewable: true, view: "heatmap", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Expression ready · ${result.totalGenes} genes · ${result.totalSamples} samples · PC1 ${(result.pca.varianceExplained[0] ?? 0).toFixed(1)}%`,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
