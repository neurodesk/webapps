import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawVolcanoOrMa } from "@neurodesk/genomics-core/plots";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "volcano";
const APP_TITLE = "Volcano & MA";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Interactive Volcano and MA plots from differential expression tables",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "volcano", label: "Volcano", active: true },
  { id: "ma", label: "MA" },
  { id: "report", label: "Hits Table" },
], "Volcano & MA view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function updateMaTabState(hasBaseMean) {
  const maBtn = toolbar.querySelector('button[data-view="ma"], button[value="ma"]');
  if (maBtn) {
    maBtn.disabled = !hasBaseMean;
    maBtn.title = hasBaseMean ? "Switch to MA plot" : "MA plot requires a baseMean, AveExpr, or logCPM column";
  }
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Features tested", value: `${result.validRows.toLocaleString()}${result.truncated ? " (partial)" : ""}` },
    { label: "Up-regulated", value: result.upCount.toLocaleString() },
    { label: "Down-regulated", value: result.downCount.toLocaleString() },
    { label: "Not significant", value: result.nsCount.toLocaleString() },
    { label: "Skipped / NA", value: result.skippedRows.toLocaleString() },
    { label: "p-value column", value: `${result.columns.pvalue} (${result.pvalueType})` },
  ]);
  const sigRows = result.points
    .filter((p) => p.direction !== "ns")
    .sort((a, b) => a.pvalue - b.pvalue)
    .slice(0, 200);
  const table = renderDataTable(
    ["Gene", "Direction", "log2FC", `${result.columns.pvalue}`, "-log10(p)", result.columns.baseMean || "baseMean"],
    sigRows.map((p) => [
      p.gene,
      p.direction.toUpperCase(),
      p.log2fc.toFixed(3),
      p.pvalue.toExponential(2),
      p.negLog10P.toFixed(2),
      p.baseMean === null ? "—" : p.baseMean.toFixed(1),
    ]),
    { numericColumns: new Set([2, 3, 4, 5]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Significant features (${sigRows.length} shown of ${result.upCount + result.downCount})</h3>${table}<p class="nd-hint">For research use only; precomputed differential statistics are not re-estimated here.</p>`;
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
  defaultView: "volcano",
  hoverInspector: true,
  redrawOn: ["showLabels"],
  inputs: { missingPrimaryError: "Load a CSV or TSV table first." },
  params: {
    fcThreshold: { id: "fcThreshold", type: "number", min: 0, max: 20, default: 1 },
    pThreshold: { id: "pThreshold", type: "number", min: 1e-12, max: 1, positiveOnly: true, default: 0.05 },
  },
  preview: { kind: "table", actionLabel: "Plot Volcano & MA", skipHashComments: false },
  stem: { strip: /\.(?:tsv|csv|txt)(?:\.gz)?$/i, fallback: "de" },
  beginMessage: ({ file }) => `Plotting ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  onInputsChanged: () => updateMaTabState(true),
  onResult: ({ result }) => { updateMaTabState(result.hasBaseMean); },
  onBeforeRender: ({ hasRun, currentRun, activeView, ctx }) => {
    if (hasRun && activeView === "ma" && !currentRun.result.hasBaseMean) {
      ctx.setActiveView("volcano", { render: false });
      ctx.status("MA plot unavailable: input table lacks a baseMean/AveExpr/logCPM column.", false, "technical");
    }
  },
  plotExport: { fileName: ({ stem }) => `${stem}_volcano.png`, view: "volcano" },
  drawPlot: ({ canvas, result, activeView, palette, ctx }) => {
    const plotMode = activeView === "ma" && result.hasBaseMean ? "ma" : "volcano";
    canvas.dataset.plotMode = plotMode;
    drawVolcanoOrMa(canvas, result, { palette, mode: plotMode, showLabels: ctx.$("showLabels").checked });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result, ctx) => {
    const view = ctx.getActiveView();
    const modeLabel = view === "ma" ? "MA" : view === "report" ? "Table" : "Volcano";
    const partialTag = result.truncated ? " (partial)" : "";
    const warnTag = result.warnings?.length ? `Notice: ${result.warnings[0]} · ` : "";
    return {
      primary: `${modeLabel} · ${result.upCount} up · ${result.downCount} down · ${result.nsCount} ns${partialTag}`,
      secondary: `${warnTag}|log2FC| ≥ ${result.fcThreshold} · ${result.columns.pvalue} (${result.pvalueType}) ≤ ${result.pThreshold}`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const sigRows = result.points.filter((p) => p.direction !== "ns").sort((a, b) => a.pvalue - b.pvalue);
    const hitsCsv = serializeDelimited(
      ["gene", "direction", "log2fc", "pvalue", "negLog10P", "baseMean"],
      sigRows.map((p) => [p.gene, p.direction, p.log2fc, p.pvalue, p.negLog10P.toFixed(4), p.baseMean ?? ""]),
      ",",
    );
    const hitsFile = new File([hitsCsv], `${stem}_significant_hits.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        validRows: result.validRows,
        skippedRows: result.skippedRows,
        truncated: result.truncated,
        hasBaseMean: result.hasBaseMean,
        baseMeanScale: result.baseMeanScale,
        pvalueType: result.pvalueType,
        columns: result.columns,
        upCount: result.upCount,
        downCount: result.downCount,
        nsCount: result.nsCount,
        topGene: result.topHits[0]?.gene ?? null,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    const partialMsg = result.truncated ? ` · partial: first ${result.totalRows.toLocaleString()} rows` : "";
    return {
      files: {
        hits: { description: "Significant hits (CSV)", viewable: true, view: "report", file: hitsFile },
        plot: { description: "Volcano plot (PNG)", viewable: true, view: "volcano", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Plot ready · ${result.upCount} up · ${result.downCount} down${partialMsg}`,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
