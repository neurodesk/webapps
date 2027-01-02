import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { parseBamHeader } from "@neurodesk/genomics-core/indexed";
import { canvasToPngBlob, readGenomicsPalette } from "@neurodesk/genomics-core/plots";
import { drawCoveragePlot } from "@neurodesk/genomics-core/plots-wave3";
import { renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import {
  buildCoverageCsv,
  buildCoverageProvenanceSummary,
  buildCoverageReportSpec,
  formatCoverageDoneMessage,
  formatCoverageHeadline,
} from "./summary.js";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "coverage-qc";
const APP_TITLE = "Coverage QC";
const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore sequencing depth and coverage distributions locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "profile", label: "Depth Profile", active: true },
  { id: "breadth", label: "Breadth Curve" },
  { id: "report", label: "Summary" },
], "Coverage QC view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

let exportVersion = 0;
let activeAnalysisRunId = 0;
let committedRun = null;
let committedDepthScale = null;

function logScaleForMode(mode) {
  if (mode === "log") return true;
  if (mode === "linear") return false;
  return "auto";
}

function renderReportHtml(result) {
  const spec = buildCoverageReportSpec(result);
  const cards = renderStatCards(spec.cards);
  const table = renderDataTable(spec.tableHeaders, spec.tableRows, { numericColumns: new Set([2, 3, 4, 5, 6, 7, 8]) });
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>${spec.tableTitle}</h3>${table}<p class="nd-hint">For research use only; not validated for clinical diagnostic sequencing QA.</p>`;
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
  defaultView: "profile",
  inputs: {
    multiple: true,
    missingPrimaryError: "Load a BAM file first.",
    secondary: {
      inputId: "maskInput",
      infoId: "targetInfo",
      role: "mask",
      label: "Targets",
      attachMessage: (f) => `Attached targets ${f.name}`,
    },
    classifyDrop: (files, current) => {
      const isTargetFile = (f) => /\.(?:bed|gff3?|gtf)(?:\.gz)?$/i.test(f.name || "");
      const droppedTarget = files.find(isTargetFile) ?? null;
      const bamFiles = files.filter((f) => !isTargetFile(f));
      if (droppedTarget && bamFiles.length > 0) {
        return {
          primary: bamFiles,
          secondary: droppedTarget,
          announcePrimary: true,
          announceSecondary: true,
          statusMessage: `Loaded ${bamFiles.map((f) => f.name).join(", ")} + ${droppedTarget.name}`,
        };
      }
      if (droppedTarget && bamFiles.length === 0 && current.files.length > 0) {
        return {
          primary: current.files,
          secondary: droppedTarget,
          announcePrimary: false,
          announceSecondary: true,
          statusMessage: `Attached targets ${droppedTarget.name}`,
        };
      }
      return null;
    },
    classifyExample: (files) => ({
      primary: files.filter((f) => /\.(?:bam|bai)$/i.test(f.name)),
      secondary: files.find((f) => /\.(?:bed|gff3?|gtf)(?:\.gz)?$/i.test(f.name)) ?? null,
    }),
  },
  params: {
    minMapq: { id: "minMapq", type: "integer", min: 0, max: 60, strict: true, error: "Min MAPQ must be between 0 and 60." },
    targetDepth: { id: "targetDepth", type: "integer", min: 1, max: 500, strict: true, error: "Target depth must be between 1 and 500." },
    excludeDups: { id: "excludeDups", type: "boolean" },
    depthScale: { id: "depthScale", type: "enum", values: ["auto", "linear", "log"], default: "auto" },
  },
  preview: {
    kind: "bam",
    actionLabel: "Compute coverage",
    missingNote: ({ files }) => (!files.length ? "Attach a BAM alignment file (.bam) to compute coverage." : ""),
    parsers: { parseBamHeader },
  },
  handoff: [
    {
      target: "genome-tracks",
      targetTitle: "Genome Tracks",
      label: (ctx) => {
        const { files, secondary } = ctx.getInputs();
        const parts = ["BAM"];
        if (files.some((f) => /\.bai$/i.test(f.name))) parts.push("BAI");
        if (secondary) {
          const clean = secondary.name.replace(/\.gz$/i, "");
          if (/\.gff3?$/i.test(clean)) parts.push("GFF");
          else if (/\.gtf$/i.test(clean)) parts.push("GTF");
          else parts.push("BED");
        }
        return `Open ${parts.join("+")} in Genome Tracks`;
      },
      getFiles: (ctx) => {
        if (!ctx.getCurrentRun()) return [];
        const { files, secondary } = ctx.getInputs();
        return [...new Set([...files, ...(secondary ? [secondary] : [])])].filter(Boolean);
      },
    },
  ],
  stem: ({ files }) => (files.find((f) => /\.bam$/i.test(f.name)) || files[0])?.name.replace(/\.bam$/i, "") || "coverage",
  beginMessage: ({ files }) => `Analyzing ${files[0].name}…`,
  buildWorkerPayload: ({ files, secondary }, params) => ({ files, targetFile: secondary, options: params }),
  onInputsChanged: () => {
    activeAnalysisRunId = 0;
    $("depthScale").disabled = false;
    exportVersion += 1;
  },
  onRunStart: ({ run }) => {
    activeAnalysisRunId = run.runId;
    exportVersion += 1;
    $("depthScale").disabled = true;
    committedRun = null;
    committedDepthScale = null;
  },
  onAfterParams: ({ params }) => {
    $("depthScale").value = params.depthScale;
  },
  onRunError: () => { exportVersion += 1; },
  onCommitted: ({ currentRun, params }) => {
    exportVersion += 1;
    committedRun = currentRun;
    committedDepthScale = params.depthScale;
  },
  onRunFinally: ({ run, isOwner, ctx }) => {
    if (activeAnalysisRunId === run.runId) {
      activeAnalysisRunId = 0;
      $("depthScale").disabled = false;
    }
    if (isOwner && committedRun && ctx.getCurrentRun() === committedRun && $("depthScale").value !== committedDepthScale) {
      ctx.renderActiveView();
      void refreshDepthScaleExport();
    }
  },
  plotExport: { fileName: ({ stem }) => `${stem}_coverage.png`, view: "profile" },
  drawPlot: ({ canvas, result, activeView, palette, params, isCapturingPlot }) => {
    drawCoveragePlot(canvas, result, {
      mode: activeView === "breadth" ? "breadth" : "profile",
      palette,
      logScale: logScaleForMode(isCapturingPlot ? params.depthScale : $("depthScale")?.value),
    });
  },
  renderReport: renderReportHtml,
  viewerInfoEmpty: ({ files, secondary }) => ({
    primary: files.length ? files.map((f) => f.name).join(" + ") : "",
    secondary: secondary ? `Targets: ${secondary.name}` : "",
  }),
  viewerInfo: (result) => {
    const readScopeLabel = result.qcScope === "targets" ? "target reads" : "mapped";
    const dupScopeLabel = result.qcScope === "targets" ? "target dup" : "dup";
    return {
      primary: formatCoverageHeadline(result),
      secondary: `${result.mappedReads.toLocaleString()} ${readScopeLabel} · ${result.duplicateReads.toLocaleString()} ${dupScopeLabel} · ${result.hasTargets ? `${result.perTarget.length} BED targets` : `${result.perContig.length} contigs`}`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const coverageCsv = new File([buildCoverageCsv(result)], `${stem}_coverage.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: buildCoverageProvenanceSummary(result, params.targetDepth),
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_coverage_summary.json`, { type: "application/json" });
    return {
      files: {
        coverageCsv: { description: "Coverage table (CSV)", viewable: true, view: "report", file: coverageCsv },
        plot: { description: "Coverage plot (PNG)", viewable: true, view: "profile", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: formatCoverageDoneMessage(result, params.targetDepth),
      logWarnings: false,
    };
  },
});

async function refreshDepthScaleExport() {
  const runRef = app.getCurrentRun();
  if (!runRef?.result || !runRef.files?.plot || !runRef.files?.summary || !runRef.provenance) return;
  const ver = ++exportVersion;
  const rawScale = $("depthScale").value;
  const depthScale = ["auto", "linear", "log"].includes(rawScale) ? rawScale : "auto";
  const logScale = logScaleForMode(depthScale);

  let exportCanvas = $("canvas");
  if (app.getActiveView() !== "profile") {
    exportCanvas = document.createElement("canvas");
    drawCoveragePlot(exportCanvas, runRef.result, {
      mode: "profile",
      palette: readGenomicsPalette(document),
      logScale,
    });
  }

  try {
    const plotBlob = await canvasToPngBlob(exportCanvas);
    if (ver !== exportVersion || app.getCurrentRun() !== runRef) return;
    const plotFile = new File([plotBlob], runRef.files.plot.file.name, { type: "image/png" });
    const updatedProvenance = {
      ...runRef.provenance,
      parameters: { ...runRef.provenance.parameters, depthScale },
    };
    const summaryFile = new File(
      [JSON.stringify(updatedProvenance, null, 2)],
      runRef.files.summary.file.name,
      { type: "application/json" },
    );
    app.updateRunOutputs(
      {
        ...runRef.files,
        plot: { ...runRef.files.plot, file: plotFile },
        summary: { ...runRef.files.summary, file: summaryFile },
      },
      updatedProvenance,
    );
  } catch (error) {
    if (ver !== exportVersion || app.getCurrentRun() !== runRef) return;
    app.status(`Could not update coverage PNG: ${error?.message || String(error)}`, true, "technical");
  }
}

$("depthScale").addEventListener("change", () => {
  if (activeAnalysisRunId !== 0) return;
  app.renderActiveView();
  void refreshDepthScaleExport();
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
