import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createConsole,
  createExampleSelector,
  createInfoDialog,
  createResultList,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";
import { MAX_GENBANK_BYTES, parseSequenceRecord } from "@neurodesk/genomics-core/genbank";
import { canvasToPngBlob, clearCanvas, readGenomicsPalette, watchThemeChange } from "@neurodesk/genomics-core/plots";
import { drawPrimerDashboard } from "@neurodesk/genomics-core/plots-wave2";
import { createInputPreviewController } from "@neurodesk/genomics-core/preview";
import { buildProvenanceReport, escapeHtml, renderDataTable, renderStatCards } from "@neurodesk/genomics-core/report";
import { createGenomicsRunController } from "@neurodesk/genomics-core/runner";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const $ = (id) => document.getElementById(id);
const APP_ID = "primer-check";
const APP_TITLE = "Primer Check";

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Nearest-neighbor primer Tm, hairpins, dimers, and in-silico PCR",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar({
  views: [
    { id: "amplicon", label: "Amplicon & Tm", active: true },
    { id: "structures", label: "Hairpins & Dimers" },
    { id: "report", label: "QC Report" },
  ],
  viewsLabel: "Primer Check view",
  contrast: false,
  window: false,
  overlay: false,
  colormap: false,
  download: false,
  screenshot: false,
});
$("viewer").prepend(toolbar);

const log = createConsole({
  id: "technicalLog",
  resizable: true,
  channels: [
    { id: "analysis", label: "Analysis" },
    { id: "technical", label: "Technical" },
  ],
});
$("viewer").append(log);

const progress = new ProgressManager();
bindInfoTooltips(document);
const info = createInfoDialog();
$("aboutBtn").onclick = () => info.open(`About ${APP_TITLE}`, $("aboutContent"));
$("privacyBtn").onclick = () => info.open("Privacy", $("privacyContent"));

let currentFile = null;
let currentRun = null;
let activeView = "amplicon";
let lastPreviewPrimers = "";

const preview = createInputPreviewController({
  onUpdate: () => renderActiveView(),
});

function buildPrimerExtraCards() {
  const fwd = $("fwdPrimer").value.trim();
  const rev = $("revPrimer").value.trim();
  const fmt = (seq) => {
    if (!seq) return "Not set";
    const shown = seq.length > 24 ? `${seq.slice(0, 22)}…` : seq;
    return `${shown} (${seq.length} nt)`;
  };
  return [
    { label: "Forward primer", value: fmt(fwd) },
    { label: "Reverse primer", value: fmt(rev) },
  ];
}

function refreshInputPreview() {
  lastPreviewPrimers = `${$("fwdPrimer").value.trim()}|${$("revPrimer").value.trim()}`;
  if (!currentFile) {
    preview.clear();
    renderActiveView();
    return;
  }
  void preview.load([currentFile], {
    kind: "genbank",
    actionLabel: "Check primers",
    extraCards: buildPrimerExtraCards(),
    parsers: { parseSequenceRecord, maxGenbankBytes: MAX_GENBANK_BYTES },
  });
}

function status(message, isError = false, channel = "technical") {
  const el = $("statusText");
  el.textContent = message;
  el.classList.toggle("error", isError);
  if (message) log.log(message, isError ? "error" : "info", channel);
}

const runner = createGenomicsRunController({
  createWorker: () => new Worker(workerUrl, { type: "module" }),
  fileInput: $("datasetInput"),
  onStatus: (msg) => status(msg, false, "technical"),
  onLog: (msg, level) => log.log(msg, level, "analysis"),
});

function normalizeParams(raw = {}) {
  const na = raw.naMm !== undefined ? Number(raw.naMm) : Number($("naMm").value);
  const mg = raw.mgMm !== undefined ? Number(raw.mgMm) : Number($("mgMm").value);
  const dntp = raw.dntpMm !== undefined ? Number(raw.dntpMm) : Number($("dntpMm").value);
  const mm = raw.maxMismatches !== undefined ? Number(raw.maxMismatches) : Number($("maxMismatch").value);
  const pNm = raw.primerNm !== undefined ? Number(raw.primerNm) : 250;
  const maxAmp = raw.maxAmpliconBp !== undefined ? Number(raw.maxAmpliconBp) : Number($("maxAmpliconBp").value);
  const rawTopo = String(raw.topology ?? $("topology").value).toLowerCase();
  const topology = ["auto", "circular", "linear"].includes(rawTopo) ? rawTopo : "auto";
  return {
    forwardPrimer: String(raw.forwardPrimer ?? $("fwdPrimer").value).trim(),
    reversePrimer: String(raw.reversePrimer ?? $("revPrimer").value).trim(),
    naMm: Number.isFinite(na) ? Math.max(1, Math.min(1000, na)) : 50,
    mgMm: Number.isFinite(mg) ? Math.max(0, Math.min(20, mg)) : 1.5,
    dntpMm: Number.isFinite(dntp) ? Math.max(0, Math.min(10, dntp)) : 0.2,
    primerNm: Number.isFinite(pNm) ? Math.max(10, Math.min(10000, pNm)) : 250,
    maxAmpliconBp: Number.isFinite(maxAmp) ? Math.max(50, Math.min(50000, Math.round(maxAmp))) : 5000,
    maxMismatches: Number.isFinite(mm) ? Math.max(0, Math.min(5, Math.round(mm))) : 2,
    topology,
  };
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
  const warningsHtml = result.warnings?.length
    ? result.warnings.map((w) => `<p class="nd-hint"><strong>Notice:</strong> ${escapeHtml(w)}</p>`).join("")
    : "";
  const flagsHtml = result.flags?.length
    ? result.flags.map((f) => `<p class="nd-hint"><strong>${escapeHtml(f.severity.toUpperCase())}:</strong> ${escapeHtml(f.message)}</p>`).join("")
    : '<p class="nd-hint"><strong>PASS:</strong> No thermodynamic or specificity warnings raised.</p>';
  const topoLabel = formatTemplateTopology(result);
  const cards = renderStatCards([
    { label: "Forward Tm", value: `${result.forward.tmC.toFixed(1)} °C` },
    { label: "Reverse Tm", value: `${result.reverse.tmC.toFixed(1)} °C` },
    { label: "ΔTm", value: `${result.deltaTmC.toFixed(1)} °C` },
    { label: "Heterodimer ΔG", value: `${result.heterodimer.dG37.toFixed(1)} kcal/mol` },
    { label: "Amplicons", value: String(result.amplicons.length) },
    { label: "Template topology", value: topoLabel },
    { label: "Free Mg²⁺", value: `${result.conditions.freeMgMm.toFixed(2)} mM` },
  ]);
  const primerTable = renderDataTable(
    ["Primer", "Length", "GC%", "Tm (°C)", "3′ GC/5", "Hairpin ΔG", "Homodimer ΔG"],
    [
      [
        "Forward",
        `${result.forward.length} nt`,
        `${result.forward.gcPercent.toFixed(1)}%`,
        result.forward.tmC.toFixed(2),
        String(result.forward.gcClamp3),
        result.forward.hairpin.dG37.toFixed(2),
        result.forward.homodimer.dG37.toFixed(2),
      ],
      [
        "Reverse",
        `${result.reverse.length} nt`,
        `${result.reverse.gcPercent.toFixed(1)}%`,
        result.reverse.tmC.toFixed(2),
        String(result.reverse.gcClamp3),
        result.reverse.hairpin.dG37.toFixed(2),
        result.reverse.homodimer.dG37.toFixed(2),
      ],
    ],
    { numericColumns: new Set([1, 2, 3, 4, 5, 6]) },
  );
  const ampTable = renderDataTable(
    ["Contig", "Start (1-based)", "End", "Length (bp)", "Pair", "Mismatches", "GC%"],
    result.amplicons.slice(0, 50).map((a) => [
      a.chrom,
      (a.start + 1).toLocaleString(),
      a.end.toLocaleString(),
      a.length.toLocaleString(),
      a.pairType,
      String(a.mismatches),
      `${a.gcPercent.toFixed(1)}%`,
    ]),
    { numericColumns: new Set([1, 2, 3, 5, 6]) },
  );
  return `${warningsHtml}${flagsHtml}${cards}<h3>Primer Thermodynamics</h3>${primerTable}<h3>Predicted Amplicons (${result.amplicons.length})</h3>${ampTable}<p class="nd-hint">For research use only; SantaLucia (1998) + Owczarzy (2008) salt correction.</p>`;
}

function renderActiveView() {
  const canvas = $("canvas");
  const reportEl = $("report");
  const emptyEl = $("emptyState");
  const hasRun = Boolean(currentRun);
  if (!hasRun) {
    if (preview.hasPreview()) {
      const pv = preview.getState();
      emptyEl.hidden = true;
      canvas.hidden = true;
      reportEl.hidden = false;
      reportEl.innerHTML = pv.html;
      $("viewerPrimary").textContent = pv.primaryText || (currentFile ? currentFile.name : "");
      $("viewerSecondary").textContent = pv.secondaryText || (currentFile ? `${currentFile.size.toLocaleString()} bytes` : "");
      return;
    }
    emptyEl.hidden = false;
    canvas.hidden = false;
    reportEl.hidden = true;
    clearCanvas(canvas, { palette: readGenomicsPalette(document) });
    $("viewerPrimary").textContent = currentFile ? currentFile.name : "";
    $("viewerSecondary").textContent = currentFile ? `${currentFile.size.toLocaleString()} bytes` : "";
    return;
  }
  emptyEl.hidden = true;

  const { result } = currentRun;
  const palette = readGenomicsPalette(document);
  const showReport = activeView === "report";
  canvas.hidden = showReport;
  reportEl.hidden = !showReport;

  if (showReport) {
    reportEl.innerHTML = renderReportHtml(result);
  } else {
    drawPrimerDashboard(canvas, result, { mode: activeView === "structures" ? "structures" : "amplicon", palette });
  }

  const ampLabel = result.amplicons.length
    ? `${result.amplicons.length} amplicon(s) · lead ${result.amplicons[0].length} bp`
    : result.shortestOverLimit
      ? `no amplicon ≤${(result.conditions?.maxAmpliconBp ?? 5000).toLocaleString()} bp (candidate ${result.shortestOverLimit.length.toLocaleString()} bp)`
      : "no amplicon";
  $("viewerPrimary").textContent = `F ${result.forward.tmC.toFixed(1)} °C · R ${result.reverse.tmC.toFixed(1)} °C · ${ampLabel}`;
  $("viewerSecondary").textContent = `ΔTm ${result.deltaTmC.toFixed(1)} °C · Heterodimer ${result.heterodimer.dG37.toFixed(1)} kcal/mol · Topology: ${formatTemplateTopology(result)}`;
}

const results = createResultList({
  element: $("resultList"),
  onView: (stage) => {
    const view = currentRun?.files?.[stage]?.view;
    if (!view) return;
    activeView = view;
    toolbar.setActive(activeView);
    renderActiveView();
  },
  onDownload: (_stage, entry) => downloadFile(entry.file),
});

toolbar.addEventListener("nd-view-change", ({ detail }) => {
  activeView = detail.value;
  renderActiveView();
});

function setFile(file, { announce = true } = {}) {
  runner.supersedeActive();
  currentFile = file ?? null;
  currentRun = null;
  results.render();
  $("outputSection").open = false;
  $("fileInfo").textContent = currentFile ? `${currentFile.name} (${currentFile.size.toLocaleString()} B)` : "";
  $("fileInfo").hidden = !currentFile;
  $("runButton").disabled = !currentFile;
  progress.reset(currentFile ? "Ready" : "Drag and drop files");
  refreshInputPreview();
  if (announce) runner.announceFiles(currentFile ? [currentFile] : []);
}

async function runAnalysis(externalSignal, overrideParams) {
  if (!currentFile) throw new Error("Load a FASTA or GenBank template first.");
  const runFile = currentFile;
  const run = runner.beginRun(externalSignal);
  const previewWasLoading = preview.getState().status === "loading";
  preview.cancel();
  $("runButton").disabled = true;
  progress.begin(`Checking primers on ${runFile.name}…`);

  try {
    const params = normalizeParams(overrideParams);
    const result = await run.executeWorker({ file: runFile, options: params });
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");

    const stem = runFile.name.replace(/\.(?:fa|fasta|fna|gb|gbk)(?:\.gz)?$/i, "") || "primers";
    const ampFasta = result.amplicons.length
      ? result.amplicons.map((a, i) => `>amplicon_${i + 1} ${a.chrom}:${a.start + 1}-${a.end} len=${a.length} mm=${a.mismatches}\n${a.sequence}`).join("\n") + "\n"
      : `; No amplicons predicted\n`;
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
    const provenance = buildProvenanceReport({
      app: APP_ID,
      version: pkg.version,
      inputName: runFile.name,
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

    currentRun = { result, files: {} };
    activeView = "amplicon";
    toolbar.setActive("amplicon");
    renderActiveView();
    const plotBlob = await canvasToPngBlob($("canvas"));
    if (!run.isActive()) throw new DOMException("Cancelled", "AbortError");
    const plotFile = new File([plotBlob], `${stem}_primers.png`, { type: "image/png" });

    currentRun = {
      result,
      files: {
        amplicons: { description: "Predicted amplicons (FASTA)", viewable: true, view: "report", file: ampliconsFile },
        qcTable: { description: "Primer QC table (CSV)", viewable: true, view: "report", file: qcFile },
        plot: { description: "Primer dashboard (PNG)", viewable: true, view: "amplicon", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
    };
    results.render(currentRun.files);
    $("outputSection").open = true;

    const overTag = !result.amplicons.length && result.shortestOverLimit
      ? ` ≤${params.maxAmpliconBp.toLocaleString()} bp (candidate ${result.shortestOverLimit.length.toLocaleString()} bp)`
      : "";
    const doneMsg = `Primers checked · ${result.amplicons.length} amplicon(s)${result.amplicons[0] ? ` · ${result.amplicons[0].length} bp` : overTag}`;
    log.log(doneMsg, "info", "analysis");
    progress.end(doneMsg);
    status(doneMsg, false, "technical");

    return {
      artifacts: [
        { role: "amplicons", file: ampliconsFile },
        { role: "qcTable", file: qcFile },
        { role: "plot", file: plotFile },
        { role: "summary", file: summaryFile },
      ],
      provenance,
    };
  } catch (error) {
    if (run.isOwner()) {
      currentRun = null;
      results.render();
      $("outputSection").open = false;
      if (error?.name !== "AbortError") {
        preview.suppress();
      } else if (previewWasLoading) {
        void preview.reload();
      }
      renderActiveView();
      progress.reset(currentFile ? "Ready" : "Drag and drop files");
      if (error?.name !== "AbortError") status(error?.message || String(error), true, "analysis");
      else status("Cancelled", false, "technical");
    }
    throw error;
  } finally {
    run.dispose();
    if (run.isOwner()) {
      $("runButton").disabled = !currentFile;
    }
  }
}

$("cancelButton").onclick = () => {
  exampleControl.cancel();
  runner.cancelActive();
};

$("datasetInput").addEventListener("change", (event) => {
  const files = Array.from(event.target.files ?? []);
  event.target.value = "";
  if (!files.length) return;
  exampleControl.cancel();
  setFile(files[0]);
  status(`Loaded ${files[0].name}`, false, "technical");
});

$("datasetInput").addEventListener("nd-replace", () => {
  exampleControl.cancel();
  setFile(null, { announce: false });
});

const exampleControl = createExampleSelector({
  examples,
  onStatus: (message, error) => status(message, error, "technical"),
  onLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    const files = await fetchFiles();
    assertCurrent();
    signal?.throwIfAborted();
    if (!files.length) throw new Error("Example returned no files");
    const exParams = example.automation?.parameters ?? {};
    $("fwdPrimer").value = exParams.forwardPrimer ?? $("fwdPrimer").defaultValue;
    $("revPrimer").value = exParams.reversePrimer ?? $("revPrimer").defaultValue;
    $("maxAmpliconBp").value = String(exParams.maxAmpliconBp ?? 5000);
    $("topology").value = exParams.topology ?? "auto";
    setFile(files[0]);
    status(`Ready · ${files[0].name}`, false, "technical");
  },
});
$("exampleControl").append(exampleControl);

function onPrimerEdit() {
  if (currentRun || !currentFile) return;
  const key = `${$("fwdPrimer").value.trim()}|${$("revPrimer").value.trim()}`;
  const wasSuppressed = Boolean(preview.getState().suppressed);
  if (!wasSuppressed && key === lastPreviewPrimers) return;
  lastPreviewPrimers = key;
  preview.updateExtraCards(buildPrimerExtraCards(), { unsuppress: true });
}

$("fwdPrimer").addEventListener("input", onPrimerEdit);
$("fwdPrimer").addEventListener("change", onPrimerEdit);
$("revPrimer").addEventListener("input", onPrimerEdit);
$("revPrimer").addEventListener("change", onPrimerEdit);

$("runButton").addEventListener("click", () => {
  void runAnalysis().catch(() => {});
});

const stopThemeWatch = watchThemeChange(() => renderActiveView(), document);
const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => renderActiveView()) : null;
resizeObserver?.observe($("viewer"));

registerAppAutomation({
  app: APP_ID,
  operations: {
    check: async ({ inputs, parameters, signal }) => {
      const files = inputs.dataset ?? [];
      if (!files.length) throw new Error("Missing template sequence input");
      const params = normalizeParams(parameters);
      $("fwdPrimer").value = params.forwardPrimer;
      $("revPrimer").value = params.reversePrimer;
      $("naMm").value = String(params.naMm);
      $("mgMm").value = String(params.mgMm);
      $("dntpMm").value = String(params.dntpMm);
      $("maxMismatch").value = String(params.maxMismatches);
      $("maxAmpliconBp").value = String(params.maxAmpliconBp);
      $("topology").value = params.topology;
      setFile(files[0]);
      return runAnalysis(signal, params);
    },
  },
});

window.addEventListener("pagehide", () => {
  preview.cancel();
  exampleControl.destroy();
  runner.supersedeActive();
  stopThemeWatch();
  resizeObserver?.disconnect();
});

export default Object.freeze({ workspace, toolbar, log, info, results });
