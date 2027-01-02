import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { drawBarHistogram, drawBaseComposition, drawPerBaseQuality } from "@neurodesk/genomics-core/plots";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { formatByteSize, genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "fastq-qc";
const APP_TITLE = "FASTQ QC";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Streaming FASTQ read quality, GC, and adapter report",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "quality", label: "Quality", active: true },
  { id: "composition", label: "Bases" },
  { id: "gc", label: "GC%" },
  { id: "report", label: "Report" },
], "FASTQ QC view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Total reads", value: `${result.totalReads.toLocaleString()}${result.truncatedByLimit ? " (partial)" : ""}` },
    { label: "Total bases", value: result.totalBases.toLocaleString() },
    { label: "Read length N50", value: `${result.n50.toLocaleString()} bp` },
    { label: "Mean quality", value: `Q${result.meanQuality.toFixed(1)} (Phred+${result.phredOffset})` },
    { label: "Q20 / Q30 bases", value: `${(result.q20Rate * 100).toFixed(1)}% / ${(result.q30Rate * 100).toFixed(1)}%` },
    { label: "GC / N content", value: `${(result.gcRate * 100).toFixed(1)}% / ${(result.nBaseRate * 100).toFixed(2)}%` },
  ]);
  const moduleTable = renderDataTable(
    ["Module", "Status", "Summary"],
    result.modules.map((m) => [m.label, m.status.toUpperCase(), m.detail]),
    { rowFlags: result.modules.map((m) => (m.status === "fail" ? "error" : m.status === "warn" ? "warning" : "")) },
  );
  const adapterTable = renderDataTable(
    ["Adapter", "Sequence", "Hits", "Rate (%)"],
    result.adapters.map((a) => [a.name, a.sequence, a.count.toLocaleString(), (a.rate * 100).toFixed(2)]),
    { numericColumns: new Set([2, 3]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>QC Modules</h3>${moduleTable}<h3>Adapter Screening</h3>${adapterTable}<p class="nd-hint">For research use only; not validated for clinical diagnosis.</p>`;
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
  defaultView: "quality",
  inputs: {
    missingPrimaryError: "Load a FASTQ file first.",
    formatFileInfo: (files) => (files[0] ? `${files[0].name} (${formatByteSize(files[0].size)})` : ""),
  },
  params: {
    maxReads: { id: "maxReads", type: "integer", min: 100, max: 2000000, default: 250000 },
    phredOffset: { id: "phredOffset", parse: (v) => (String(v) === "33" ? 33 : String(v) === "64" ? 64 : "auto") },
  },
  preview: { kind: "fastq", actionLabel: "Run FASTQ QC" },
  stem: { strip: /\.(?:fastq|fq)(?:\.gz)?$|\.gz$/i, fallback: "reads" },
  beginMessage: ({ file }) => `Analyzing ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  onProgress: (msg, { progress, statusText }) => {
    if (msg.totalBytes > 0 && typeof msg.rawBytes === "number") {
      progress.setProgress(Math.min(0.99, msg.rawBytes / msg.totalBytes));
    }
    if (typeof msg.readsProcessed === "number") {
      statusText.textContent = `Scanned ${msg.readsProcessed.toLocaleString()} reads…`;
    }
  },
  plotExport: { fileName: ({ stem }) => `${stem}_quality_plot.png`, view: "quality" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    if (activeView === "composition") {
      drawBaseComposition(canvas, result.perBaseComposition, { palette });
    } else if (activeView === "gc") {
      const bars = result.gcDistribution
        .filter((d) => d.count > 0)
        .map((d) => ({ label: `${d.gcPercent}%`, value: d.count }));
      drawBarHistogram(canvas, bars, {
        palette,
        title: "Per-read GC content distribution",
        xLabel: "GC (%)",
        yLabel: "Reads",
        color: palette.strandFwd,
      });
    } else {
      drawPerBaseQuality(canvas, result.perBaseQuality, { palette });
    }
  },
  renderReport: renderReportHtml,
  viewerInfoEmpty: ({ file }) => ({
    primary: file ? file.name : "",
    secondary: file ? formatByteSize(file.size) : "",
  }),
  viewerInfo: (result) => {
    const partialTag = result.truncatedByLimit ? " (partial)" : "";
    return {
      primary: `${result.totalReads.toLocaleString()} reads${partialTag} · N50 ${result.n50} bp · Mean Q${result.meanQuality.toFixed(1)}`,
      secondary: `GC ${(result.gcRate * 100).toFixed(1)}% · Phred+${result.phredOffset}`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance, elapsedSec }) => {
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        totalReads: result.totalReads,
        totalBases: result.totalBases,
        n50: result.n50,
        meanQuality: result.meanQuality,
        q20Rate: result.q20Rate,
        q30Rate: result.q30Rate,
        gcRate: result.gcRate,
        duplicationRate: result.duplicationRate,
        phredOffset: result.phredOffset,
        phredAmbiguous: result.phredAmbiguous,
        truncatedByLimit: result.truncatedByLimit,
        maxReadsLimit: result.maxReadsLimit,
        warnings: result.warnings,
        modules: result.modules,
        adapters: result.adapters,
      },
    });
    const reportFile = new File([JSON.stringify({ ...provenance, result }, null, 2)], `${stem}_fastq_qc.json`, { type: "application/json" });
    const perBaseTsv = serializeDelimited(
      ["position", "count", "mean_q", "q25", "median_q", "q75", "frac_a", "frac_c", "frac_g", "frac_t", "frac_n"],
      result.perBaseQuality.map((q, idx) => {
        const b = result.perBaseComposition[idx] ?? { a: 0, c: 0, g: 0, t: 0, n: 0 };
        return [q.position, q.count, q.mean.toFixed(3), q.q25, q.median, q.q75, b.a.toFixed(4), b.c.toFixed(4), b.g.toFixed(4), b.t.toFixed(4), b.n.toFixed(4)];
      }),
      "\t",
    );
    const perBaseFile = new File([perBaseTsv], `${stem}_per_base_qc.tsv`, { type: "text/tab-separated-values" });
    const partialNote = result.truncatedByLimit ? ` · partial: first ${result.totalReads.toLocaleString()}` : "";
    const doneMessage = `QC complete · ${result.totalReads.toLocaleString()} reads${partialNote} · Mean Q${result.meanQuality.toFixed(1)} · N50 ${result.n50} bp`;
    return {
      files: {
        qcReport: { description: "QC report (JSON)", viewable: true, view: "report", file: reportFile },
        perBase: { description: "Per-base metrics (TSV)", viewable: true, view: "composition", file: perBaseFile },
        plot: { description: "Quality plot (PNG)", viewable: true, view: "quality", file: plotFile },
      },
      provenance,
      doneMessage,
      logMessage: `${doneMessage} (${elapsedSec}s)`,
      logWarnings: false,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
