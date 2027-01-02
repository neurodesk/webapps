import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { MAX_GENBANK_BYTES, parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { drawPrimerDashboard } from "@neurodesk/genomics-core/plots-wave2";
import { escapeHtml, renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "primer-check";
const APP_TITLE = "Primer Check";
const $ = (id) => document.getElementById(id);

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Nearest-neighbor primer Tm, hairpins, dimers, and in-silico PCR",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "amplicon", label: "Amplicon & Tm", active: true },
  { id: "structures", label: "Hairpins & Dimers" },
  { id: "report", label: "QC Report" },
], "Primer Check view"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

let lastPreviewPrimers = "";

function buildPrimerExtraCards() {
  const fmt = (seq) => {
    if (!seq) return "Not set";
    const shown = seq.length > 24 ? `${seq.slice(0, 22)}…` : seq;
    return `${shown} (${seq.length} nt)`;
  };
  return [
    { label: "Forward primer", value: fmt($("fwdPrimer").value.trim()) },
    { label: "Reverse primer", value: fmt($("revPrimer").value.trim()) },
  ];
}

function formatTemplateTopology(result) {
  const templates = result.templates ?? [];
  if (!templates.length) return "None";
  const allCirc = templates.every((t) => t.isCircular);
  const allLin = templates.every((t) => !t.isCircular);
  const base = allCirc ? "Circular" : allLin ? "Linear" : "Mixed";
  return result.conditions?.topology === "auto" ? `${base} (auto)` : base;
}

function renderReportHtml(result) {
  const flagsHtml = result.flags?.length
    ? result.flags.map((f) => `<p class="nd-hint"><strong>${escapeHtml(f.severity.toUpperCase())}:</strong> ${escapeHtml(f.message)}</p>`).join("")
    : '<p class="nd-hint"><strong>PASS:</strong> No thermodynamic or specificity warnings raised.</p>';
  const cards = renderStatCards([
    { label: "Forward Tm", value: `${result.forward.tmC.toFixed(1)} °C` },
    { label: "Reverse Tm", value: `${result.reverse.tmC.toFixed(1)} °C` },
    { label: "ΔTm", value: `${result.deltaTmC.toFixed(1)} °C` },
    { label: "Heterodimer ΔG", value: `${result.heterodimer.dG37.toFixed(1)} kcal/mol` },
    { label: "Amplicons", value: String(result.amplicons.length) },
    { label: "Template topology", value: formatTemplateTopology(result) },
    { label: "Free Mg²⁺", value: `${result.conditions.freeMgMm.toFixed(2)} mM` },
  ]);
  const primerTable = renderDataTable(
    ["Primer", "Length", "GC%", "Tm (°C)", "3′ GC/5", "Hairpin ΔG", "Homodimer ΔG"],
    [
      ["Forward", `${result.forward.length} nt`, `${result.forward.gcPercent.toFixed(1)}%`, result.forward.tmC.toFixed(2), String(result.forward.gcClamp3), result.forward.hairpin.dG37.toFixed(2), result.forward.homodimer.dG37.toFixed(2)],
      ["Reverse", `${result.reverse.length} nt`, `${result.reverse.gcPercent.toFixed(1)}%`, result.reverse.tmC.toFixed(2), String(result.reverse.gcClamp3), result.reverse.hairpin.dG37.toFixed(2), result.reverse.homodimer.dG37.toFixed(2)],
    ],
    { numericColumns: new Set([1, 2, 3, 4, 5, 6]) },
  );
  const ampTable = renderDataTable(
    ["Contig", "Start (1-based)", "End", "Length (bp)", "Pair", "Mismatches", "GC%"],
    result.amplicons.slice(0, 50).map((a) => [
      a.chrom, (a.start + 1).toLocaleString(), a.end.toLocaleString(),
      a.length.toLocaleString(), a.pairType, String(a.mismatches), `${a.gcPercent.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3, 5, 6]) },
  );
  return `${renderWarningsHtml(result.warnings)}${flagsHtml}${cards}<h3>Primer Thermodynamics</h3>${primerTable}<h3>Predicted Amplicons (${result.amplicons.length})</h3>${ampTable}<p class="nd-hint">For research use only; SantaLucia (1998) + Owczarzy (2008) salt correction.</p>`;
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
  operation: "check",
  defaultView: "amplicon",
  inputs: { missingPrimaryError: "Load a FASTA or GenBank template first." },
  params: {
    forwardPrimer: { id: "fwdPrimer", type: "string", trim: true, exampleDefaultFromControl: true },
    reversePrimer: { id: "revPrimer", type: "string", trim: true, exampleDefaultFromControl: true },
    naMm: { id: "naMm", type: "number", min: 1, max: 1000, default: 50 },
    mgMm: { id: "mgMm", type: "number", min: 0, max: 20, default: 1.5 },
    dntpMm: { id: "dntpMm", type: "number", min: 0, max: 10, default: 0.2 },
    primerNm: { type: "number", min: 10, max: 10000, default: 250 },
    maxAmpliconBp: { id: "maxAmpliconBp", type: "integer", min: 50, max: 50000, default: 5000, exampleDefault: "5000" },
    maxMismatches: { id: "maxMismatch", type: "integer", min: 0, max: 5, default: 2 },
    topology: { id: "topology", type: "enum", values: ["auto", "circular", "linear"], lowercase: true, default: "auto", exampleDefault: "auto" },
  },
  preview: () => {
    lastPreviewPrimers = `${$("fwdPrimer").value.trim()}|${$("revPrimer").value.trim()}`;
    return {
      kind: "genbank",
      actionLabel: "Check primers",
      extraCards: buildPrimerExtraCards(),
      parsers: { parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
    };
  },
  stem: { strip: /\.(?:fa|fasta|fna|gb|gbk)(?:\.gz)?$/i, fallback: "primers" },
  beginMessage: ({ file }) => `Checking primers on ${file.name}…`,
  buildWorkerPayload: ({ file }, params) => ({ file, options: params }),
  plotExport: { fileName: ({ stem }) => `${stem}_primers.png`, view: "amplicon" },
  drawPlot: ({ canvas, result, activeView, palette }) => {
    drawPrimerDashboard(canvas, result, { mode: activeView === "structures" ? "structures" : "amplicon", palette });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const ampLabel = result.amplicons.length
      ? `${result.amplicons.length} amplicon(s) · lead ${result.amplicons[0].length} bp`
      : result.shortestOverLimit
        ? `no amplicon ≤${(result.conditions?.maxAmpliconBp ?? 5000).toLocaleString()} bp (candidate ${result.shortestOverLimit.length.toLocaleString()} bp)`
        : "no amplicon";
    return {
      primary: `F ${result.forward.tmC.toFixed(1)} °C · R ${result.reverse.tmC.toFixed(1)} °C · ${ampLabel}`,
      secondary: `ΔTm ${result.deltaTmC.toFixed(1)} °C · Heterodimer ${result.heterodimer.dG37.toFixed(1)} kcal/mol · Topology: ${formatTemplateTopology(result)}`,
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const ampFasta = result.amplicons.length
      ? `${result.amplicons.map((a, i) => `>amplicon_${i + 1} ${a.chrom}:${a.start + 1}-${a.end} len=${a.length} mm=${a.mismatches}\n${a.sequence}`).join("\n")}\n`
      : "; No amplicons predicted\n";
    const ampliconsFile = new File([ampFasta], `${stem}_amplicons.fasta`, { type: "text/plain" });
    const qcCsv = serializeDelimited(
      ["primer", "sequence", "length", "gcPercent", "tmC", "dG37", "hairpinDG37", "homodimerDG37"],
      [
        ["forward", result.forward.sequence, result.forward.length, result.forward.gcPercent.toFixed(2), result.forward.tmC.toFixed(2), result.forward.dG37.toFixed(2), result.forward.hairpin.dG37.toFixed(2), result.forward.homodimer.dG37.toFixed(2)],
        ["reverse", result.reverse.sequence, result.reverse.length, result.reverse.gcPercent.toFixed(2), result.reverse.tmC.toFixed(2), result.reverse.dG37.toFixed(2), result.reverse.hairpin.dG37.toFixed(2), result.reverse.homodimer.dG37.toFixed(2)],
      ],
      ",",
    );
    const qcFile = new File([qcCsv], `${stem}_primer_qc.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        forwardTmC: Number(result.forward.tmC.toFixed(2)),
        reverseTmC: Number(result.reverse.tmC.toFixed(2)),
        deltaTmC: Number(result.deltaTmC.toFixed(2)),
        heterodimerDG37: Number(result.heterodimer.dG37.toFixed(2)),
        ampliconCount: result.amplicons.length,
        leadAmpliconBp: result.amplicons[0]?.length ?? null,
        flagCount: result.flags.length,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    const overTag = !result.amplicons.length && result.shortestOverLimit
      ? ` ≤${params.maxAmpliconBp.toLocaleString()} bp (candidate ${result.shortestOverLimit.length.toLocaleString()} bp)`
      : "";
    return {
      files: {
        amplicons: { description: "Predicted amplicons (FASTA)", viewable: true, view: "report", file: ampliconsFile },
        qcTable: { description: "Primer QC table (CSV)", viewable: true, view: "report", file: qcFile },
        plot: { description: "Primer dashboard (PNG)", viewable: true, view: "amplicon", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: `Primers checked · ${result.amplicons.length} amplicon(s)${result.amplicons[0] ? ` · ${result.amplicons[0].length} bp` : overTag}`,
      logWarnings: false,
    };
  },
});

function onPrimerEdit() {
  if (app.getCurrentRun() || !app.getInputs().file) return;
  const key = `${$("fwdPrimer").value.trim()}|${$("revPrimer").value.trim()}`;
  const wasSuppressed = Boolean(app.preview.getState().suppressed);
  if (!wasSuppressed && key === lastPreviewPrimers) return;
  lastPreviewPrimers = key;
  app.preview.updateExtraCards(buildPrimerExtraCards(), { unsuppress: true });
}

for (const id of ["fwdPrimer", "revPrimer"]) {
  $(id).addEventListener("input", onPrimerEdit);
  $(id).addEventListener("change", onPrimerEdit);
}

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
