import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { MAX_AB1_BYTES, parseAb1 } from "@neurodesk/genomics-core/ab1";
import { drawSangerTrace } from "@neurodesk/genomics-core/plots";
import { renderAb1PreviewResult } from "@neurodesk/genomics-core/preview";
import { escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "sanger-trace";
const APP_TITLE = "Sanger Trace";
const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "AB1 chromatogram viewer, Mott trimming, and reference alignment",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "trace", label: "Trace", active: true },
  { id: "report", label: "Calls & Alignment" },
], "Sanger Trace view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function splitBundle(files) {
  const traces = [];
  const refs = [];
  for (const file of files) {
    if (/\.ab1$/i.test(file.name)) traces.push(file);
    else if (/\.(?:fa|fasta|fna|gb|gbk|genbank|txt)$/i.test(file.name)) refs.push(file);
    else traces.push(file);
  }
  if (traces.length > 1) {
    throw new Error(`Ambiguous upload: selected ${traces.length} chromatogram files. Drop one .ab1 trace (and at most one optional reference).`);
  }
  if (refs.length > 1) {
    throw new Error(`Ambiguous upload: selected ${refs.length} reference files. Drop at most one FASTA or GenBank reference.`);
  }
  return { trace: traces[0] ?? null, ref: refs[0] ?? null };
}

function renderReportHtml(result) {
  const mixed = result.secondaryCalls.filter((c) => c.isMixed);
  const meanQLabel = result.trim.meanQuality === null ? "Unavailable (no PCON)" : `Q${result.trim.meanQuality.toFixed(1)}`;
  const refStatus = result.alignment
    ? `${(result.alignment.identity * 100).toFixed(1)}% (${result.alignment.strand})`
    : result.alignmentSkippedReason
      ? "Skipped"
      : "No reference";
  const cards = renderStatCards([
    { label: "Sample", value: result.ab1.sampleName || "Unnamed" },
    { label: "Raw / Trimmed", value: `${result.ab1.sequence.length} / ${result.trim.trimmedLength} bp` },
    { label: "Trimmed mean Q", value: meanQLabel },
    { label: "Mixed peaks", value: String(mixed.length) },
    { label: "Ref identity", value: refStatus },
  ]);
  const seqBlock = result.trim.trimmedLength > 0
    ? `<h3>Trimmed sequence (raw bases ${result.trim.start + 1}..${result.trim.end})</h3><pre class="nd-sequence-block">${escapeHtml(result.trimmedSequence)}</pre>`
    : `<p class="nd-hint"><strong>Notice:</strong> ${
      result.trim.status === "unavailable"
        ? "No PCON quality scores were present in the AB1 file; quality trimming is unavailable."
        : "No bases passed the selected Mott quality cutoff (0 trimmed bases)."
    }</p>`;
  const mixedSection = mixed.length
    ? `<h3>Secondary / heterozygous peaks (raw trace coordinates)</h3>${renderDataTable(
      ["Raw base #", "Primary", "Secondary", "IUPAC", "Ratio", "Q"],
      mixed.map((m) => [m.index, m.primaryBase, m.secondaryBase, m.iupac, m.ratio.toFixed(2), m.quality ?? "—"]),
      { numericColumns: new Set([0, 4, 5]) },
    )}`
    : '<p class="nd-hint">No secondary peaks above threshold.</p>';
  let alnSection = "";
  if (result.alignment) {
    const queryCoordLabel = result.alignment.strand === "-" ? "Trimmed rev-comp pos" : "Trimmed query pos";
    const alnNoteHtml = result.alignment.alignmentNote
      ? `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(result.alignment.alignmentNote)}</p>`
      : "";
    alnSection = `<h3>Reference alignment (${escapeHtml(result.referenceName || "reference")}, strand ${result.alignment.strand}, ${result.alignment.mismatches.length} mismatches)</h3>${alnNoteHtml}${
      result.alignment.mismatches.length
        ? renderDataTable(
          ["Ref pos", queryCoordLabel, "Ref", "Query", "Kind"],
          result.alignment.mismatches.map((m) => [m.refPos, m.queryPos, m.refBase, m.queryBase, m.kind]),
          { numericColumns: new Set([0, 1]) },
        )
        : '<p class="nd-hint">Exact match across aligned region.</p>'
    }`;
  } else if (result.alignmentSkippedReason) {
    alnSection = `<h3>Reference alignment (${escapeHtml(result.referenceName || "reference")})</h3><p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(result.alignmentSkippedReason)}</p>`;
  }
  return `${cards}${seqBlock}${mixedSection}${alnSection}<p class="nd-hint">For research use only; not validated for clinical diagnosis.</p>`;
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
  defaultView: "trace",
  redrawOn: [{ id: "windowStart", events: ["input"] }],
  inputs: {
    missingPrimaryError: "Load an .ab1 chromatogram first.",
    secondary: { label: "Ref" },
    formatFileInfo: (files, secondary) => [files[0]?.name, secondary ? `Ref: ${secondary.name}` : null].filter(Boolean).join(" · "),
    classifyDrop: (files, current, { fromAutomation } = {}) => {
      const { trace, ref } = splitBundle(files);
      if (fromAutomation && !trace) throw new Error("Missing .ab1 chromatogram in dataset input.");
      const nextTrace = fromAutomation ? trace : (trace ?? current.file);
      const nextRef = fromAutomation ? ref : (trace ? ref : (ref ?? current.secondary));
      if (!nextTrace) throw new Error("Load an .ab1 chromatogram file (optionally alongside a FASTA or GenBank reference).");
      return {
        primary: [nextTrace],
        secondary: nextRef,
        statusMessage: `Loaded ${nextTrace.name}`,
      };
    },
  },
  params: {
    trimCutoff: { id: "trimCutoff", type: "number", min: 0.001, max: 0.25, default: 0.05 },
    secondaryRatio: { id: "secondaryRatio", type: "number", min: 0.1, max: 0.9, default: 0.33 },
  },
  preview: {
    kind: "ab1",
    actionLabel: "Analyze trace",
    parsers: { parseAb1, maxAb1Bytes: MAX_AB1_BYTES },
    parseViewer: async (allFiles, { signal, maxDecompressedBytes }) => {
      const traceFile = allFiles.find((f) => /\.ab1$/i.test(f.name || "")) ?? allFiles[0];
      const optionalRef = allFiles.find((f) => f !== traceFile) ?? null;
      const cap = Math.min(maxDecompressedBytes ?? MAX_AB1_BYTES, MAX_AB1_BYTES);
      if (!traceFile || (Number(traceFile.size) || 0) > cap) return null;
      try {
        signal?.throwIfAborted();
        const ab1 = parseAb1(await traceFile.arrayBuffer());
        signal?.throwIfAborted();
        return {
          viewerData: { kind: "sanger-trace", ab1 },
          ...renderAb1PreviewResult(ab1, traceFile, optionalRef, { actionLabel: "Analyze trace" }),
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        return null;
      }
    },
  },
  stem: { strip: /\.ab1$/i, fallback: "trace" },
  beginMessage: ({ file }) => `Analyzing ${file.name}…`,
  buildWorkerPayload: ({ file, secondary }, params) => ({ ab1File: file, refFile: secondary, options: params }),
  onInputsChanged: () => {
    $("windowStart").disabled = true;
    $("windowStart").value = "0";
  },
  onRenderEmpty: () => {
    $("windowStart").disabled = true;
  },
  renderPreviewCanvas: ({ canvas, preview: pv, activeView, palette, inputs }) => {
    if (pv.viewerData?.ab1 && activeView !== "report") {
      const maxStart = Math.max(0, pv.viewerData.ab1.sequence.length - 40);
      $("windowStart").max = String(maxStart);
      if (Number($("windowStart").value) > maxStart) $("windowStart").value = "0";
      $("windowStart").disabled = false;
      drawSangerTrace(canvas, pv.viewerData.ab1, {
        palette,
        windowStart: Number($("windowStart").value) || 0,
        windowBases: 80,
        title: `${pv.viewerData.ab1.sampleName || inputs.file?.name || "Trace"} (${pv.viewerData.ab1.sequence.length} bp · preview)`,
      });
      return true;
    }
    if (!pv.viewerData?.ab1) $("windowStart").disabled = true;
    return false;
  },
  onResult: ({ result }) => {
    $("windowStart").max = String(Math.max(0, result.ab1.sequence.length - 40));
    $("windowStart").value = "0";
    $("windowStart").disabled = false;
  },
  plotExport: { fileName: ({ stem }) => `${stem}_trace.png`, view: "trace" },
  drawPlot: ({ canvas, result, palette, ctx }) => {
    drawSangerTrace(canvas, result.ab1, {
      palette,
      trim: result.trim,
      secondaryCalls: result.secondaryCalls,
      windowStart: Number($("windowStart").value) || 0,
      windowBases: 80,
      title: `${result.ab1.sampleName || ctx.getInputs().file?.name || "Trace"} (${result.ab1.sequence.length} bp)`,
    });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const mixedCount = result.secondaryCalls.filter((c) => c.isMixed).length;
    const qSummary = result.trim.meanQuality === null ? "No Q" : `Mean Q${result.trim.meanQuality.toFixed(1)}`;
    const refPart = result.alignment
      ? ` · ${result.alignment.mismatches.length} ref mismatch(es)`
      : result.alignmentSkippedReason
        ? " · ref alignment skipped"
        : "";
    return {
      primary: `${result.trim.trimmedLength} trimmed bp · ${qSummary}`,
      secondary: `${mixedCount} mixed peak(s)${refPart}`,
    };
  },
  buildOutputs: ({ result, params, inputs, stem, plotFile, makeProvenance }) => {
    const fastaHeader = result.trim.trimmedLength > 0
      ? `>${result.ab1.sampleName || stem} trimmed=${result.trim.start + 1}..${result.trim.end} meanQ=${result.trim.meanQuality.toFixed(1)}`
      : `>${result.ab1.sampleName || stem} trimmed=none status=${result.trim.status}`;
    const trimmedFastaFile = new File([`${fastaHeader}\n${result.trimmedSequence}\n`], `${stem}_trimmed.fasta`, { type: "text/plain" });
    const callsTsv = serializeDelimited(
      ["raw_position", "called", "primary", "secondary", "iupac", "quality", "ratio", "mixed"],
      result.secondaryCalls.map((c) => [c.index, c.calledBase, c.primaryBase, c.secondaryBase ?? "", c.iupac, c.quality ?? "", c.ratio.toFixed(3), c.isMixed ? "yes" : "no"]),
      "\t",
    );
    const callsFile = new File([callsTsv], `${stem}_calls.tsv`, { type: "text/tab-separated-values" });
    const mixedCount = result.secondaryCalls.filter((c) => c.isMixed).length;
    const provenance = makeProvenance({
      inputName: inputs.file.name,
      parameters: params,
      summary: {
        rawLength: result.ab1.sequence.length,
        hasQualities: result.ab1.hasQualities,
        trimStatus: result.trim.status,
        trimmedStart: result.trim.start,
        trimmedEnd: result.trim.end,
        trimmedLength: result.trim.trimmedLength,
        trimmedMeanQuality: result.trim.meanQuality,
        mixedPeaks: mixedCount,
        referenceName: result.referenceName,
        referenceMismatches: result.alignment ? result.alignment.mismatches.length : null,
        alignmentSkippedReason: result.alignmentSkippedReason,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    if (result.alignmentSkippedReason) {
      log.log(`Notice: ${result.alignmentSkippedReason}`, "warn", "analysis");
    }
    const alnTag = result.alignment
      ? ` · ${result.alignment.mismatches.length} ref mismatch(es)`
      : result.alignmentSkippedReason
        ? " · ref alignment skipped"
        : "";
    return {
      files: {
        trimmedFasta: { description: "Trimmed sequence (FASTA)", viewable: true, view: "report", file: trimmedFastaFile },
        calls: { description: "Base & peak calls (TSV)", viewable: true, view: "report", file: callsFile },
        plot: { description: "Chromatogram (PNG)", viewable: true, view: "trace", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Trace ready · ${result.trim.trimmedLength} trimmed bp · ${mixedCount} mixed peak(s)${alnTag}`,
      logWarnings: false,
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
