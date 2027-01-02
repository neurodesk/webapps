import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { previewMsaFile } from "@neurodesk/genomics-core/msa";
import { drawIdentityMatrix, drawMsaAlignment } from "@neurodesk/genomics-core/plots-wave2";
import { renderMsaPreviewResult } from "@neurodesk/genomics-core/preview";
import { escapeHtml, renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "seq-align";
const APP_TITLE = "Seq Align";
const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Inspect existing FASTA and Clustal multiple sequence alignments locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "alignment", label: "Alignment", active: true },
  { id: "identity", label: "Identity Matrix" },
  { id: "report", label: "Summary" },
], "Seq Align view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function updateWindowNav(alignmentResult) {
  const prevBtn = $("prevWindowBtn");
  const nextBtn = $("nextWindowBtn");
  if (!alignmentResult || alignmentResult.columnCount <= 60) {
    prevBtn.disabled = true;
    nextBtn.disabled = true;
    return;
  }
  const maxStart = Math.max(1, alignmentResult.columnCount - 59);
  const currentStart = Math.max(1, Math.min(maxStart, Math.round(Number($("windowStart").value) || 1)));
  prevBtn.disabled = currentStart <= 1;
  nextBtn.disabled = currentStart >= maxStart;
}

function drawMsaView(canvas, alignmentResult, activeView, palette) {
  if (activeView === "identity") {
    drawIdentityMatrix(canvas, alignmentResult, { palette });
  } else {
    const maxStart = Math.max(1, alignmentResult.columnCount - 59);
    const startCol = Math.max(1, Math.min(maxStart, Math.round(Number($("windowStart").value) || 1)));
    drawMsaAlignment(canvas, alignmentResult, {
      windowStart: startCol,
      windowWidth: Math.min(60, alignmentResult.columnCount),
      colorScheme: $("schemeSelect").value,
      palette,
    });
  }
  updateWindowNav(alignmentResult);
}

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Sequences", value: result.sequenceCount.toLocaleString() },
    { label: "Columns", value: result.columnCount.toLocaleString() },
    { label: "Alphabet", value: result.alphabet.toUpperCase() },
    { label: "Mean conservation", value: `${(result.meanConservation * 100).toFixed(1)}%` },
    { label: "Mean pairwise ID", value: `${result.meanPairwiseIdentity.toFixed(1)}%` },
    { label: "Invariant sites", value: result.invariantSites.toLocaleString() },
  ]);
  const seqTable = renderDataTable(
    ["Sequence", "Ungapped len", "Gap %", "Identity to consensus %"],
    result.seqStats.slice(0, 200).map((s) => [
      s.id, s.length.toLocaleString(), `${s.gapPercent.toFixed(1)}%`, `${s.consensusIdentityPercent.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Consensus (first 120 cols)</h3><pre>${escapeHtml(result.consensus.slice(0, 120))}</pre><h3>Per-Sequence Statistics</h3>${seqTable}<p class="nd-hint">For research use only; displays pre-aligned FASTA or Clustal alignments.</p>`;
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
  defaultView: "alignment",
  redrawOn: [
    "schemeSelect",
    { id: "windowStart", events: ["input", "change"] },
  ],
  inputs: { missingPrimaryError: "Load an aligned FASTA or Clustal file first." },
  params: {
    alphabet: { id: "alphabetSelect", type: "enum", values: ["auto", "dna", "protein"], default: "auto" },
    consensusThreshold: { id: "consensusThreshold", type: "number", min: 0.1, max: 1, default: 0.5 },
    colorScheme: { id: "schemeSelect", type: "enum", values: ["chemistry", "conservation", "mismatch"], default: "chemistry" },
    windowStart: { id: "windowStart", type: "integer", min: 1, max: 50000, default: 1 },
  },
  preview: {
    kind: "msa",
    actionLabel: "Inspect alignment",
    parseViewer: async (files, { signal, maxDecompressedBytes }) => {
      const stagedFile = files[0];
      if (!stagedFile) return null;
      try {
        signal?.throwIfAborted();
        const result = await previewMsaFile(stagedFile, {
          alphabet: "auto",
          maxDecompressedBytes: Math.min(maxDecompressedBytes ?? (1024 * 1024), 1024 * 1024),
          maxSequences: 120,
          maxColumns: 2000,
          signal,
        });
        signal?.throwIfAborted();
        return {
          viewerData: { kind: "seq-align", result },
          ...renderMsaPreviewResult(result, stagedFile, { actionLabel: "Inspect alignment" }),
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      }
    },
  },
  stem: { strip: /\.(?:afa|aln|clustal|fa|fasta|fna|faa)(?:\.gz)?$/i, fallback: "msa" },
  beginMessage: ({ file }) => `Analyzing ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  onInputsChanged: () => { $("windowStart").value = "1"; },
  onRenderEmpty: () => updateWindowNav(null),
  renderPreviewCanvas: ({ canvas, preview: pv, activeView, palette }) => {
    const vd = pv.viewerData;
    if (vd?.kind === "seq-align" && vd.result && activeView !== "report") {
      drawMsaView(canvas, vd.result, activeView, palette);
      return true;
    }
    updateWindowNav(vd?.kind === "seq-align" ? vd.result : null);
    return false;
  },
  onResult: ({ result, params }) => {
    const maxStart = Math.max(1, result.columnCount - 59);
    const effectiveWindowStart = Math.max(1, Math.min(maxStart, params.windowStart));
    params.windowStart = effectiveWindowStart;
    $("windowStart").value = String(effectiveWindowStart);
  },
  plotExport: { fileName: ({ stem }) => `${stem}_alignment.png`, view: "alignment" },
  drawPlot: ({ canvas, result, activeView, palette }) => drawMsaView(canvas, result, activeView, palette),
  renderReport: (result) => {
    updateWindowNav(result);
    return renderReportHtml(result);
  },
  viewerInfo: (result) => ({
    primary: `${result.sequenceCount} seqs × ${result.columnCount} cols (${result.alphabet.toUpperCase()}) · ${result.invariantSites} invariant`,
    secondary: `Mean ID ${result.meanPairwiseIdentity.toFixed(1)}% · Mean conservation ${(result.meanConservation * 100).toFixed(1)}%`,
  }),
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const consensusFile = new File([`>${stem}_consensus\n${result.consensus}\n`], `${stem}_consensus.fasta`, { type: "text/plain" });
    const consCsv = serializeDelimited(
      ["column", "consensus", "modalResidue", "modalFrequency", "gapFraction", "conservation"],
      result.columns.map((c) => [c.position, c.consensus, c.modalChar, c.modalFreq.toFixed(4), c.gapFraction.toFixed(4), c.conservation.toFixed(4)]),
      ",",
    );
    const conservationFile = new File([consCsv], `${stem}_conservation.csv`, { type: "text/csv" });
    const idCsv = serializeDelimited(
      ["sequence", ...result.identityMatrix.ids],
      result.identityMatrix.ids.map((id, i) => [id, ...result.identityMatrix.values[i].map((v) => v.toFixed(2))]),
      ",",
    );
    const identityFile = new File([idCsv], `${stem}_pairwise_identity.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        format: result.format,
        alphabet: result.alphabet,
        sequenceCount: result.sequenceCount,
        columnCount: result.columnCount,
        invariantSites: result.invariantSites,
        meanConservation: Number(result.meanConservation.toFixed(4)),
        meanPairwiseIdentity: Number(result.meanPairwiseIdentity.toFixed(2)),
        overallGapPercent: Number(result.overallGapPercent.toFixed(2)),
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    return {
      files: {
        consensus: { description: "Consensus sequence (FASTA)", viewable: true, view: "report", file: consensusFile },
        conservation: { description: "Column conservation (CSV)", viewable: true, view: "report", file: conservationFile },
        identity: { description: "Pairwise identity (CSV)", viewable: true, view: "identity", file: identityFile },
        plot: { description: "Alignment view (PNG)", viewable: true, view: "alignment", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Alignment ready · ${result.sequenceCount} seqs × ${result.columnCount} cols · ${result.invariantSites} invariant`,
      logWarnings: false,
    };
  },
});

function activeAlignmentResult() {
  const run = app.getCurrentRun();
  if (run?.result) return run.result;
  if (app.preview.hasPreview()) {
    const vd = app.preview.getState().viewerData;
    if (vd?.kind === "seq-align" && vd.result) return vd.result;
  }
  return null;
}

function shiftWindow(delta) {
  const alignmentResult = activeAlignmentResult();
  if (!alignmentResult) return;
  const maxStart = Math.max(1, alignmentResult.columnCount - 59);
  const current = Math.max(1, Math.min(maxStart, Math.round(Number($("windowStart").value) || 1)));
  $("windowStart").value = String(Math.max(1, Math.min(maxStart, current + delta)));
  app.renderActiveView();
}

$("prevWindowBtn").addEventListener("click", () => shiftWindow(-30));
$("nextWindowBtn").addEventListener("click", () => shiftWindow(30));

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
