import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createConsole, createInfoDialog } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { GenomicsLimitError } from "@neurodesk/genomics-core/io";
import { analyzeTree, parseNewick } from "@neurodesk/genomics-core/newick";
import { drawPhylogeneticTree } from "@neurodesk/genomics-core/plots-wave2";
import { renderNewickPreviewResult, renderStagedFilesPreviewHtml } from "@neurodesk/genomics-core/preview";
import { formatStatusWithNotice, renderDataTable, renderStatCards, renderWarningsHtml } from "@neurodesk/genomics-core/report";
import { serializeDelimited } from "@neurodesk/genomics-core/tables";
import { genomicsConsole, genomicsToolbar, mountGenomicsWorkspace } from "@neurodesk/genomics-core/workspace";
import workerUrl from "./worker.js?worker&url";
import examples from "../examples.json";
import pkg from "../package.json";

const APP_ID = "tree-view";
const APP_TITLE = "Tree View";
const PREVIEW_MAX_NODES = 5000;

function formatPreviewBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function buildMetaPreviewFromResult(result) {
  const cols = result?.metadata?.columns;
  if (!Array.isArray(cols) || !cols.length || !Array.isArray(result.tips)) return null;
  const shownCols = cols.slice(0, 7);
  const matchedTips = result.tips.filter((t) => t?.attributes && Object.keys(t.attributes).length > 0);
  if (!matchedTips.length) return null;
  const displayHeaders = ["Taxon", ...shownCols];
  const rows = matchedTips.slice(0, 10).map((tip) => [
    String(tip.name ?? ""),
    ...shownCols.map((col) => {
      const val = String(tip.attributes?.[col] ?? "").trim();
      return val.length > 48 ? `${val.slice(0, 47)}…` : val;
    }),
  ]);
  const numericColumns = new Set();
  for (let c = 1; c < displayHeaders.length; c++) {
    let seen = 0;
    let nums = 0;
    for (const row of rows) {
      const val = row[c];
      if (!val || /^(?:na|nan|null|\.|—|-)$/i.test(val)) continue;
      seen += 1;
      if (Number.isFinite(Number(val))) nums += 1;
    }
    if (seen > 0 && nums / seen >= 0.7) numericColumns.add(c);
  }
  return { displayHeaders, rows, numericColumns };
}

const workspace = mountImagingWorkspace({
  controls: "#controls",
  viewer: "#viewer",
  status: "#status",
  title: APP_TITLE,
  subtitle: "Explore, reroot, and annotate Newick phylogenetic trees locally",
  controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
});

const toolbar = createViewerToolbar(genomicsToolbar([
  { id: "rectangular", label: "Rectangular", active: true },
  { id: "radial", label: "Radial" },
  { id: "report", label: "Tips Table" },
], "Tree View layout"));

const log = createConsole(genomicsConsole());
const info = createInfoDialog();

function renderReportHtml(result) {
  const cards = renderStatCards([
    { label: "Tips (taxa)", value: result.tipCount.toLocaleString() },
    { label: "Total nodes", value: result.nodeCount.toLocaleString() },
    { label: "Rooting", value: result.rooting },
    { label: "Max root-to-tip", value: result.hasBranchLengths ? result.maxDepth.toFixed(4) : "cladogram" },
    { label: "Total branch len", value: result.hasBranchLengths ? result.totalBranchLength.toFixed(4) : "—" },
    { label: "Metadata matched", value: result.metadata ? `${result.metadata.matchedCount}/${result.tipCount}` : "none" },
  ]);
  const table = renderDataTable(
    ["Taxon", "Group", "Terminal length", "Root-to-tip"],
    result.tips.slice(0, 250).map((t) => [
      t.name,
      t.group || "—",
      t.branchLength !== null ? t.branchLength.toFixed(5) : "—",
      t.rootToTipDistance.toFixed(5),
    ]),
    { numericColumns: new Set([2, 3]) },
  );
  return `${renderWarningsHtml(result.warnings)}${cards}<h3>Taxa (${result.tips.length})</h3>${table}<p class="nd-hint">For research use only; displays existing Newick topologies.</p>`;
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
  operation: "render",
  defaultView: "rectangular",
  hoverInspector: true,
  redrawOn: ["showSupport"],
  inputs: {
    missingPrimaryError: "Load a Newick tree file first.",
    secondary: {
      inputId: "metadataInput",
      infoId: "metaInfo",
      role: "metadata",
      label: "Metadata",
      attachMessage: (f) => `Attached metadata ${f.name}`,
    },
  },
  params: {
    rooting: { id: "rootingSelect", type: "enum", values: ["as-is", "midpoint", "outgroup"], default: "as-is" },
    outgroupTip: { id: "outgroupInput", type: "string", trim: true },
    showBranchLengths: { id: "useLengths", type: "boolean" },
  },
  preview: ({ file, secondary }) => {
    const missingNote = !file && secondary ? "Drop a Newick tree (.nwk or .tre) to render." : "";
    return {
      kind: "newick",
      actionLabel: "Render tree",
      missingNote,
      parsers: {
        maxNodes: PREVIEW_MAX_NODES,
        parseNewick: (text, opts) => parseNewick(text, { ...opts, maxNodes: PREVIEW_MAX_NODES }),
      },
      parseViewer: file
        ? async (allFiles, { signal, maxDecompressedBytes }) => {
          const treeFile = allFiles[0] ?? null;
          const metaFile = allFiles[1] ?? null;
          if (!treeFile) return null;
          try {
            signal?.throwIfAborted();
            const result = await analyzeTree(treeFile, {
              metadataFile: metaFile,
              rooting: "as-is",
              maxDecompressedBytes,
              maxNodes: PREVIEW_MAX_NODES,
              signal,
            });
            signal?.throwIfAborted();
            const metaPreview = metaFile ? buildMetaPreviewFromResult(result) : null;
            return {
              viewerData: { kind: "tree-view", result },
              ...renderNewickPreviewResult(result, treeFile, metaPreview, metaFile, { actionLabel: "Render tree", missingNote }),
            };
          } catch (err) {
            if (signal?.aborted) throw err;
            const isNodeLimit = /exceeds .* nodes/i.test(err?.message || "");
            const isByteLimit = err instanceof GenomicsLimitError || err?.name === "GenomicsLimitError";
            if (isNodeLimit || isByteLimit) {
              const previewCard = {
                label: "Preview",
                value: isNodeLimit
                  ? "Large tree (>5,000 nodes — click Render tree)"
                  : "Large input (>2 MB — click Render tree)",
              };
              const renderHtml = (extraCards = []) => renderStagedFilesPreviewHtml(allFiles, {
                actionLabel: "Render tree",
                missingNote,
                extraCards: [previewCard, ...(Array.isArray(extraCards) ? extraCards : [])],
              });
              const totalBytes = allFiles.reduce((sum, f) => sum + (Number(f?.size) || 0), 0);
              const sizeText = formatPreviewBytes(totalBytes);
              return {
                viewerData: null,
                html: renderHtml(),
                renderHtml,
                primaryText: `${treeFile.name} · large tree staged`,
                secondaryText: metaFile ? `${sizeText} · Meta: ${metaFile.name}` : sizeText,
              };
            }
            return null;
          }
        }
        : undefined,
    };
  },
  stem: { strip: /\.(?:nwk|newick|tre|tree|txt)(?:\.gz)?$/i, fallback: "tree" },
  beginMessage: ({ file }) => `Parsing ${file.name}…`,
  buildWorkerPayload: ({ file, secondary }, params) => ({ file, metadataFile: secondary, options: params }),
  renderPreviewCanvas: ({ canvas, preview: pv, activeView, palette, ctx }) => {
    if (!pv.viewerData?.result || activeView === "report") return false;
    drawPhylogeneticTree(canvas, pv.viewerData.result, {
      layoutMode: activeView === "radial" ? "radial" : "rectangular",
      showSupport: ctx.$("showSupport").checked,
      palette,
    });
    return true;
  },
  plotExport: { fileName: ({ stem }) => `${stem}_tree.png`, view: "rectangular" },
  drawPlot: ({ canvas, result, activeView, palette, ctx }) => {
    drawPhylogeneticTree(canvas, result, {
      layoutMode: activeView === "radial" ? "radial" : "rectangular",
      showSupport: ctx.$("showSupport").checked,
      palette,
    });
  },
  renderReport: renderReportHtml,
  viewerInfo: (result) => {
    const secBase = result.hasBranchLengths
      ? `Max depth ${result.maxDepth.toFixed(3)} · total length ${result.totalBranchLength.toFixed(3)}`
      : "Cladogram (no branch lengths)";
    return {
      primary: `${result.tipCount} taxa · ${result.rooting} rooting`,
      secondary: formatStatusWithNotice(secBase, result.warnings),
    };
  },
  buildOutputs: ({ result, params, stem, plotFile, makeProvenance }) => {
    const newickFile = new File([result.newick], `${stem}_${result.rooting}.nwk`, { type: "text/plain" });
    const tipCsv = serializeDelimited(
      ["taxon", "group", "branchLength", "rootToTipDistance"],
      result.tips.map((t) => [t.name, t.group || "", t.branchLength ?? "", t.rootToTipDistance.toFixed(6)]),
      ",",
    );
    const tipsFile = new File([tipCsv], `${stem}_tips.csv`, { type: "text/csv" });
    const provenance = makeProvenance({
      parameters: params,
      summary: {
        tipCount: result.tipCount,
        nodeCount: result.nodeCount,
        rooting: result.rooting,
        hasBranchLengths: result.hasBranchLengths,
        maxDepth: Number(result.maxDepth.toFixed(6)),
        totalBranchLength: Number(result.totalBranchLength.toFixed(6)),
        metadataMatched: result.metadata?.matchedCount ?? 0,
        groups: result.groups,
        warnings: result.warnings,
      },
    });
    const summaryFile = new File([JSON.stringify(provenance, null, 2)], `${stem}_summary.json`, { type: "application/json" });
    return {
      files: {
        newick: { description: "Rerooted tree (Newick)", viewable: true, view: "rectangular", file: newickFile },
        tips: { description: "Tip annotations (CSV)", viewable: true, view: "report", file: tipsFile },
        plot: { description: "Tree image (PNG)", viewable: true, view: "rectangular", file: plotFile },
        summary: { description: "Summary report (JSON)", viewable: true, view: "report", file: summaryFile },
      },
      provenance,
      doneMessage: formatStatusWithNotice(`Tree ready · ${result.tipCount} tips · ${result.rooting} rooting`, result.warnings),
    };
  },
});

export default Object.freeze({ workspace, toolbar, log, info, results: app.results });
