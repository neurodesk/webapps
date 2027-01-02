// Skin Chromophore: quantitative skin colorimetry & uncalibrated RGB chromophore proxy mapping.
// Pure numerics and PNG encoding live in @neurodesk/skin-chromophore and execute in src/worker.js;
// this file owns the workspace UI, canvas inspection/zoom/ROI placement, report rendering,
// outputs, and WebMCP automation.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./skin-chromophore.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { renderReport } from "@neurodesk/dermatology-core/display";
import { formatNumber as fmt, formatSigned as fmtSigned } from "@neurodesk/dermatology-core/outputs";
import {
  createZoomActionGroup,
  cssToken,
  decodeBrowserRaster,
  mountDermWorkspace,
  paintLayer,
  runWorkerTask,
} from "@neurodesk/dermatology-core/workspace";
import { ITA_UNAVAILABLE_LABEL, classifyIta } from "@neurodesk/skin-chromophore/core/colorimetry";
import workerUrl from "./worker.js?worker&url";
import {
  APP,
  MAX_ANALYSIS_SIDE,
  MAX_DECODED_BYTES,
  buildProvenance,
  collectAnalysisWarnings,
  computeAnalysisDimensions,
  readSettings,
} from "./config.js";
import { renderMapRgba, renderRoiContoursRgba } from "./display.js";
import { colorimetryCsv, itaDiagramSvg, outputStem, provenanceJson } from "./outputs.js";
import examples from "../examples.json";

const MANUAL_INPUT_IDS = ["targetX", "targetY", "targetR", "refX", "refY", "refR"];

const fmtMeanSd = (series, digits = 2) => (series && series.mean !== null && Number.isFinite(series.mean)
  ? `${fmt(series.mean, digits)} ± ${fmt(series.sd, digits)}`
  : "—");

function formatBandLabel(roi) {
  if (!roi || roi.pixelCount === 0) return "Unavailable";
  return roi.dominantItaBand ?? "Unavailable";
}

const layers = {
  base: document.createElement("canvas"),
  map: document.createElement("canvas"),
  contours: document.createElement("canvas"),
};

// Application state (committed atomically on completed runs).
let input = null; // { file, width, height, originalWidth, originalHeight, downscaled, format, rgba }
let analysis = null;
let activeWorker = null;
let currentSettings = readSettings();
let manualRoi = { target: null, reference: null };
let renderedMapView = null;
let activeTool = "inspect"; // "inspect" | "target" | "reference"
let outputs = {};
let workerMessageId = 0;
let roiRequestSeq = 0;
let drag = null;

function refreshMapLayer(force = false) {
  const view = derm.getView();
  if (!analysis) return;
  if (view === "hemoglobin" || view === "melanin" || view === "ita") {
    if (force || renderedMapView !== view) {
      const rgba = renderMapRgba(view, analysis, { opaque: false, opacity: 1 });
      paintLayer(layers.map, rgba, analysis.width, analysis.height);
      renderedMapView = view;
    }
  }
}

function refreshContourLayer() {
  if (!analysis) return;
  const contours = renderRoiContoursRgba(
    analysis.roi.targetMask,
    analysis.roi.referenceMask,
    analysis.width,
    analysis.height,
  );
  paintLayer(layers.contours, contours, analysis.width, analysis.height);
}

function updateScaleLegend() {
  const legend = $("scaleLegend");
  if (!legend) return;
  if (!input) {
    legend.textContent = "";
    return;
  }
  const view = derm.getView();
  if (analysis && view === "hemoglobin") {
    const [lo, hi] = analysis.ranges.hemoglobin;
    legend.textContent = `Hemoglobin OD proxy [${fmt(lo, 2)} – ${fmt(hi, 2)} a.u.]`;
    return;
  }
  if (analysis && view === "melanin") {
    const [lo, hi] = analysis.ranges.melanin;
    legend.textContent = `Melanin OD proxy [${fmt(lo, 2)} – ${fmt(hi, 2)} a.u.]`;
    return;
  }
  if (analysis && view === "ita") {
    legend.textContent = "ITA° bands (b* > 1; slate = outside skin domain)";
    return;
  }
  if (analysis && view === "report") {
    legend.textContent = `Strategy: ${analysis.roi.strategy}`;
    return;
  }
  legend.textContent = input.downscaled
    ? `${input.width} × ${input.height} (from ${input.originalWidth} × ${input.originalHeight})`
    : `${input.width} × ${input.height}`;
}

function drawCircleOverlay(ctx, viewport, circle, colorToken, ratio, dashed) {
  const cx = viewport.x + circle.cx * viewport.scale;
  const cy = viewport.y + circle.cy * viewport.scale;
  const r = circle.r * viewport.scale;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, Math.max(2 * ratio, r), 0, 2 * Math.PI);
  ctx.lineWidth = 2 * ratio;
  ctx.strokeStyle = cssToken(colorToken);
  if (dashed) ctx.setLineDash([5 * ratio, 4 * ratio]);
  ctx.stroke();
  ctx.restore();
}

function cancelActiveDrag() {
  if (!drag) return;
  const pointerId = drag.pointerId;
  drag = null;
  if (pointerId !== undefined && canvas.hasPointerCapture?.(pointerId)) {
    try {
      canvas.releasePointerCapture(pointerId);
    } catch {
      // Ignore if pointer capture already ended.
    }
  }
  derm.draw();
}

function terminateActiveWorker() {
  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }
  roiRequestSeq++;
}

const derm = mountDermWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Skin colorimetry & RGB chromophore proxies",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "image", label: "Image", active: true },
      { id: "hemoglobin", label: "Hemoglobin" },
      { id: "melanin", label: "Melanin" },
      { id: "ita", label: "ITA°" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Display",
    window: false,
    overlay: true,
    colormap: false,
    actions: [createZoomActionGroup()],
    download: false,
    screenshot: false,
  }),
  log: createConsole({
    id: "technicalLog",
    resizable: true,
    channels: [
      { id: "analysis", label: "Analysis" },
      { id: "technical", label: "Technical" },
    ],
  }),
  info: createInfoDialog(),
  initialView: "image",
  initialOverlayOpacity: 0.7,
  enableZoom: true,
  examples,
  singleFileError: (count) => `Choose one dermatology image; this selection has ${count} files.`,
  onResultView: (stage) => {
    if (stage === "colorimetry") derm.setView("report");
    else if (stage === "hemoglobin" || stage === "melanin" || stage === "ita") derm.setView(stage);
  },
  canView: (viewId) => (viewId !== "image" && !analysis ? "Analyze the image first to view maps and reports" : true),
  onViewChange: (_viewId, { showReport }) => {
    if (showReport) cancelActiveDrag();
    else refreshMapLayer(false);
    updateScaleLegend();
    derm.notifyBusy();
  },
  onOverlayChange: () => {
    if (analysis) derm.draw();
  },
  onBeforeBegin: () => cancelActiveDrag(),
  getCanvasImageSize: () => (input ? { width: input.width, height: input.height } : null),
  onDraw: ({ ctx, viewport, ratio, view, overlayOpacity }) => {
    if (!input || !viewport.width) return;
    ctx.imageSmoothingEnabled = viewport.scale < 2;
    ctx.drawImage(layers.base, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
    if (analysis) {
      if (view === "hemoglobin" || view === "melanin" || view === "ita") {
        ctx.save();
        ctx.globalAlpha = overlayOpacity;
        ctx.drawImage(layers.map, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
        ctx.restore();
      }
      ctx.drawImage(layers.contours, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
      if (manualRoi.target) drawCircleOverlay(ctx, viewport, manualRoi.target, "--nd-color-primary", ratio, false);
      if (manualRoi.reference) drawCircleOverlay(ctx, viewport, manualRoi.reference, "--nd-color-text", ratio, true);
    }
    if (drag && drag.kind === "roi") {
      const color = drag.tool === "target" ? "--nd-color-primary" : "--nd-color-text";
      drawCircleOverlay(ctx, viewport, drag.circle, color, ratio, true);
    }
  },
  onHover: ({ ix, iy, inside }) => {
    if (!inside) return "";
    const idx = iy * input.width + ix;
    if (analysis) {
      if (analysis.alphaMask && !analysis.alphaMask[idx]) {
        return `x ${ix}, y ${iy} · Transparent (excluded)`;
      }
      if (!analysis.validMask[idx]) {
        return `x ${ix}, y ${iy} · Vignette (excluded)`;
      }
      const L = analysis.maps.L[idx];
      const a = analysis.maps.a[idx];
      const b = analysis.maps.b[idx];
      const ita = analysis.maps.ita[idx];
      const ei = analysis.maps.ei[idx];
      const mi = analysis.maps.mi[idx];
      const itaText = Number.isFinite(ita)
        ? `${ita.toFixed(1)}° (${classifyIta(ita)})`
        : `n/a (${ITA_UNAVAILABLE_LABEL})`;
      return `x ${ix}, y ${iy} · L* ${L.toFixed(1)} a* ${a.toFixed(1)} b* ${b.toFixed(1)} · ITA ${itaText} · EI ${ei.toFixed(1)} · MI ${mi.toFixed(1)}`;
    }
    const base = idx << 2;
    const alpha = input.rgba[base + 3];
    return alpha < 128
      ? `x ${ix}, y ${iy} · Transparent (α ${alpha})`
      : `x ${ix}, y ${iy} · RGB ${input.rgba[base]}, ${input.rgba[base + 1]}, ${input.rgba[base + 2]}`;
  },
  onBusyChange: (busy) => {
    const ready = Boolean(analysis) && !busy;
    const canEditCanvas = ready && derm.getView() !== "report";
    $("imageInput").disabled = busy;
    $("roiMode").disabled = busy;
    $("whiteBalance").disabled = busy;
    $("maskVignette").disabled = busy;
    $("runButton").disabled = busy || !input;
    $("inspectTool").disabled = !canEditCanvas;
    $("targetRoiTool").disabled = !canEditCanvas;
    $("refRoiTool").disabled = !canEditCanvas;
    $("resetRoiButton").disabled = !ready || (!manualRoi.target && !manualRoi.reference);
    for (const id of MANUAL_INPUT_IDS) $(id).disabled = !ready;
    $("applyManualRoiButton").disabled = !ready;
    $("inspectTool").setAttribute("aria-pressed", String(activeTool === "inspect"));
    $("targetRoiTool").setAttribute("aria-pressed", String(activeTool === "target"));
    $("refRoiTool").setAttribute("aria-pressed", String(activeTool === "reference"));
    if (analysis) {
      $("roiInfo").hidden = false;
      const band = formatBandLabel(analysis.roi.target);
      $("roiInfo").textContent = `ΔE2000 ${fmt(analysis.roi.comparison.deltaE2000, 1)} · Target ${band} (${analysis.roi.target.pixelCount} px)`;
    } else {
      $("roiInfo").hidden = true;
    }
  },
  onExampleLoad: async (example, { fetchFiles, assertCurrent, signal }) => {
    await loadFiles(
      fetchFiles().then((files) => {
        assertCurrent();
        return files;
      }),
      signal,
      `Downloading ${example.label}…`,
    );
    assertCurrent();
  },
  onSingleFileLoad: async (filesPromise) => {
    await derm.cancelActiveLoad();
    return loadFiles(filesPromise);
  },
  onPageHide: (event) => {
    if (!event.persisted) terminateActiveWorker();
  },
});

const { $, canvas, progress, status, technical, reportError } = derm;

function renderColorimetryReport() {
  if (!analysis) {
    renderReport($("report"), null);
    return;
  }
  const { target, reference, comparison, strategy } = analysis.roi;
  const targetBand = formatBandLabel(target);
  const refBand = formatBandLabel(reference);
  const targetItaSummary = target.ita.mean !== null ? `${fmt(target.ita.mean, 1)}° (${targetBand})` : targetBand;
  const refItaSummary = reference.ita.mean !== null ? `${fmt(reference.ita.mean, 1)}° (${refBand})` : refBand;
  const formatMeanCoordCell = (roi) => {
    if (roi.pixelCount === 0) return "—";
    return roi.meanCoordIta !== null
      ? `${fmt(roi.meanCoordIta, 1)}° (${roi.meanCoordItaBand})`
      : `— (${ITA_UNAVAILABLE_LABEL})`;
  };
  const wbNote = currentSettings.whiteBalance
    ? `Shades of Gray (p=6) gains R=${fmt(analysis.whiteBalanceGains.r, 3)}, G=${fmt(analysis.whiteBalanceGains.g, 3)}, B=${fmt(analysis.whiteBalanceGains.b, 3)}. `
    : "No white-balance normalization. ";
  const [hbLo, hbHi] = analysis.ranges.hemoglobin;
  const [melLo, melHi] = analysis.ranges.melanin;

  renderReport($("report"), [
    {
      kind: "lead",
      text: `Target vs Reference ΔE2000 ${fmt(comparison.deltaE2000, 2)} · Target ITA ${targetItaSummary} vs Reference ${refItaSummary}`,
    },
    ...collectAnalysisWarnings(analysis).map((text) => ({ kind: "message", tone: "warning", text })),
    {
      kind: "table",
      caption: "Target vs Perilesional Reference Colorimetry & RGB Optical-Density Proxies",
      headers: ["Metric", "Target (mean ± SD)", "Target median", "Reference (mean ± SD)", "Reference median", "Δ (Target − Ref)"],
      rows: [
        { cells: ["CIE L*", fmtMeanSd(target.L, 2), fmt(target.L.median, 2), fmtMeanSd(reference.L, 2), fmt(reference.L.median, 2), fmtSigned(comparison.deltaL, 2)] },
        { cells: ["CIE a*", fmtMeanSd(target.a, 2), fmt(target.a.median, 2), fmtMeanSd(reference.a, 2), fmt(reference.a.median, 2), fmtSigned(comparison.deltaA, 2)] },
        { cells: ["CIE b*", fmtMeanSd(target.b, 2), fmt(target.b.median, 2), fmtMeanSd(reference.b, 2), fmt(reference.b.median, 2), fmtSigned(comparison.deltaB, 2)] },
        { cells: ["ITA° (pixel-wise, b* > 1)", fmtMeanSd(target.ita, 1), fmt(target.ita.median, 1), fmtMeanSd(reference.ita, 1), fmt(reference.ita.median, 1), fmtSigned(comparison.deltaITA, 1)] },
        { cells: ["ITA° at (mean L*, mean b*)", formatMeanCoordCell(target), "—", formatMeanCoordCell(reference), "—", fmtSigned(comparison.deltaMeanCoordITA, 1)] },
        { cells: ["Erythema Index proxy (RGB EI)", fmtMeanSd(target.ei, 1), fmt(target.ei.median, 1), fmtMeanSd(reference.ei, 1), fmt(reference.ei.median, 1), fmtSigned(comparison.deltaEI, 1)] },
        { cells: ["Melanin Index proxy (RGB MI)", fmtMeanSd(target.mi, 1), fmt(target.mi.median, 1), fmtMeanSd(reference.mi, 1), fmt(reference.mi.median, 1), fmtSigned(comparison.deltaMI, 1)] },
        { cells: ["Melanin OD proxy (fixed RGB basis)", fmtMeanSd(target.melanin, 3), fmt(target.melanin.median, 3), fmtMeanSd(reference.melanin, 3), fmt(reference.melanin.median, 3), fmtSigned(comparison.deltaMelanin, 3)] },
        { cells: ["Hemoglobin OD proxy (fixed RGB basis)", fmtMeanSd(target.hemoglobin, 3), fmt(target.hemoglobin.median, 3), fmtMeanSd(reference.hemoglobin, 3), fmt(reference.hemoglobin.median, 3), fmtSigned(comparison.deltaHemoglobin, 3)] },
        { cells: ["CIEDE2000 (ΔE2000)", "—", "—", "—", "—", fmt(comparison.deltaE2000, 2)], flag: "summary" },
        { cells: ["Dominant ITA° band", targetBand, target.pixelCount > 0 ? `${target.itaValidPixels}/${target.pixelCount} valid px` : "0 px", refBand, reference.pixelCount > 0 ? `${reference.itaValidPixels}/${reference.pixelCount} valid px` : "0 px", "—"] },
      ],
      numericCols: [1, 2, 3, 4, 5],
    },
    {
      kind: "figure",
      caption: "CIE L*–b* Individual Typology Angle (ITA°) zones — markers show ROI mean (L*, b*) coordinates",
      svg: itaDiagramSvg(target, reference, comparison),
    },
    {
      kind: "notes",
      text: `${wbNote}ROI strategy: ${strategy}. Valid pixels: ${analysis.validCount.toLocaleString()} (${analysis.vignetteCount.toLocaleString()} vignette, ${(analysis.alphaExcludedCount ?? 0).toLocaleString()} transparent excluded). Map scales (p2–p98): Hemoglobin OD proxy [${fmt(hbLo, 2)}–${fmt(hbHi, 2)} a.u.], Melanin OD proxy [${fmt(melLo, 2)}–${fmt(melHi, 2)} a.u.]. EI, MI, Melanin OD, and Hemoglobin OD are uncalibrated fixed-basis RGB optical-density proxies (inspired by Tsumura et al. 1999, Diffey et al. 1984, and Takiwaki et al. 1994—not per-image ICA or calibrated spectrophotometry).`,
    },
  ]);
}

function rebuildOutputs(workerPngs = null) {
  if (!analysis || !input) {
    outputs = {};
    derm.clearOutputs();
    return null;
  }
  const stem = outputStem(input.file.name);
  const record = buildProvenance({
    file: input.file,
    width: input.width,
    height: input.height,
    originalWidth: input.originalWidth,
    originalHeight: input.originalHeight,
    downscaled: input.downscaled,
    format: input.format,
    settings: currentSettings,
    analysis,
    manualRoi,
  });

  const hemoglobinFile = workerPngs
    ? new File([workerPngs.hemoglobin], `${stem}_hemoglobin.png`, { type: "image/png" })
    : outputs.hemoglobin.file;
  const melaninFile = workerPngs
    ? new File([workerPngs.melanin], `${stem}_melanin.png`, { type: "image/png" })
    : outputs.melanin.file;
  const itaFile = workerPngs
    ? new File([workerPngs.ita], `${stem}_ita.png`, { type: "image/png" })
    : outputs.ita.file;
  const csvFile = new File([colorimetryCsv(analysis)], `${stem}_colorimetry.csv`, { type: "text/csv" });
  const provFile = new File([provenanceJson(record)], `${stem}_provenance.json`, { type: "application/json" });

  outputs = {
    hemoglobin: { description: "Hemoglobin map (OD proxy PNG)", file: hemoglobinFile },
    melanin: { description: "Melanin map (OD proxy PNG)", file: melaninFile },
    ita: { description: "ITA° typology map (PNG)", file: itaFile },
    colorimetry: { description: "Colorimetry metrics (CSV)", file: csvFile },
    provenance: { description: "Provenance (JSON)", file: provFile, viewable: false },
  };
  derm.setOutputs(outputs);
  return record;
}

function syncManualRoiInputs() {
  if (!analysis) {
    for (const id of MANUAL_INPUT_IDS) {
      $(id).value = "";
      $(id).placeholder = "auto";
    }
    return;
  }
  const w = analysis.width;
  const h = analysis.height;
  const minDim = Math.min(w, h);
  const pct = (val, denom) => (denom > 0 && Number.isFinite(val) ? ((val / denom) * 100).toFixed(1) : "");

  const setGroup = (circle, autoRoi, xId, yId, rId) => {
    if (circle) {
      $(xId).value = pct(circle.cx, w);
      $(yId).value = pct(circle.cy, h);
      $(rId).value = pct(circle.r, minDim);
    } else {
      $(xId).value = "";
      $(yId).value = "";
      $(rId).value = "";
    }
    $(xId).placeholder = autoRoi?.centroid ? pct(autoRoi.centroid.x, w) : "auto";
    $(yId).placeholder = autoRoi?.centroid ? pct(autoRoi.centroid.y, h) : "auto";
    $(rId).placeholder = autoRoi?.equivalentRadius ? pct(autoRoi.equivalentRadius, minDim) : "auto";
  };

  setGroup(manualRoi.target, analysis.roi.target, "targetX", "targetY", "targetR");
  setGroup(manualRoi.reference, analysis.roi.reference, "refX", "refY", "refR");
}

function parseCircleInputs(xId, yId, rId, label) {
  const xRaw = $(xId).value.trim();
  const yRaw = $(yId).value.trim();
  const rRaw = $(rId).value.trim();
  if (!xRaw && !yRaw && !rRaw) return null;
  if (!xRaw || !yRaw || !rRaw) {
    throw new Error(`Enter X, Y, and R percentages for ${label}, or leave all three blank for Auto.`);
  }
  const xPct = Number(xRaw);
  const yPct = Number(yRaw);
  const rPct = Number(rRaw);
  if (!Number.isFinite(xPct) || !Number.isFinite(yPct) || !Number.isFinite(rPct)) {
    throw new Error(`${label} coordinates must be finite numbers.`);
  }
  if (xPct < 0 || xPct > 100 || yPct < 0 || yPct > 100 || rPct <= 0 || rPct > 100) {
    throw new Error(`${label} coordinates must have X and Y in [0, 100]% and R in (0, 100]%.`);
  }
  const minDim = Math.min(analysis.width, analysis.height);
  return {
    cx: (xPct / 100) * analysis.width,
    cy: (yPct / 100) * analysis.height,
    r: Math.max(1, (rPct / 100) * minDim),
  };
}

function setTool(tool) {
  cancelActiveDrag();
  activeTool = tool;
  derm.notifyBusy();
}

$("inspectTool").onclick = () => setTool("inspect");
$("targetRoiTool").onclick = () => setTool("target");
$("refRoiTool").onclick = () => setTool("reference");

function runWorkerRoi(worker, options) {
  return new Promise((resolve, reject) => {
    const id = ++workerMessageId;
    const onMessage = ({ data }) => {
      if (data.id !== id) return;
      cleanup();
      if (data.type === "error") reject(new Error(data.message));
      else resolve(data.roi);
    };
    const onError = (event) => {
      cleanup();
      reject(new Error(event.message || "ROI worker recomputation failed."));
    };
    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.postMessage({ type: "recomputeRoi", id, options });
  });
}

async function recomputeRoiOnly(reason, nextManualRoi = manualRoi) {
  if (!analysis || !activeWorker || derm.isBusy()) return;
  const seq = ++roiRequestSeq;
  const worker = activeWorker;
  const committedAnalysis = analysis;
  try {
    const roi = await runWorkerRoi(worker, {
      roiMode: currentSettings.roiMode,
      customTarget: nextManualRoi.target,
      customReference: nextManualRoi.reference,
    });
    if (seq !== roiRequestSeq || activeWorker !== worker || analysis !== committedAnalysis) return;
    manualRoi = {
      target: nextManualRoi.target ? { ...nextManualRoi.target } : null,
      reference: nextManualRoi.reference ? { ...nextManualRoi.reference } : null,
    };
    analysis.roi = roi;
    refreshContourLayer();
    derm.draw();
    renderColorimetryReport();
    rebuildOutputs(null);
    syncManualRoiInputs();
    updateScaleLegend();
    derm.notifyBusy();
    const { comparison, target, reference } = analysis.roi;
    status(`${reason} · ΔE2000 ${fmt(comparison.deltaE2000, 2)} · ΔEI ${fmtSigned(comparison.deltaEI, 1)} · ΔMI ${fmtSigned(comparison.deltaMI, 1)}`);
    technical(`ROI updated (${analysis.roi.strategy}): target ${target.pixelCount} px (${formatBandLabel(target)}), reference ${reference.pixelCount} px (${formatBandLabel(reference)}), overlap ${analysis.roi.overlapPixels} px`);
  } catch (error) {
    if (seq === roiRequestSeq) reportError(error);
  }
}

$("resetRoiButton").onclick = () => {
  setTool("inspect");
  void recomputeRoiOnly("Auto ROIs restored", { target: null, reference: null });
};

function applyManualRoiFromInputs() {
  if (!analysis || derm.isBusy()) return;
  try {
    const target = parseCircleInputs("targetX", "targetY", "targetR", "Target ROI");
    const reference = parseCircleInputs("refX", "refY", "refR", "Reference ROI");
    void recomputeRoiOnly("Manual ROI coordinates updated", { target, reference });
  } catch (error) {
    reportError(error);
  }
}

$("applyManualRoiButton").onclick = applyManualRoiFromInputs;
for (const id of MANUAL_INPUT_IDS) {
  $(id).addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      applyManualRoiFromInputs();
    }
  });
}

canvas.addEventListener("pointerdown", (event) => {
  if (!input || derm.isBusy() || derm.getView() === "report" || event.button !== 0) return;
  if (activeTool === "inspect") {
    if (derm.zoom.get() <= 1) return;
    const [cx, cy] = derm.toCanvasCoords(event);
    const pan = derm.zoom.getPan();
    canvas.setPointerCapture(event.pointerId);
    drag = { kind: "pan", pointerId: event.pointerId, startX: cx, startY: cy, panX: pan.x, panY: pan.y };
    return;
  }
  if (!analysis) return;
  const [x, y] = derm.toImageCoords(event);
  if (x < 0 || y < 0 || x >= input.width || y >= input.height) return;
  canvas.setPointerCapture(event.pointerId);
  drag = { kind: "roi", pointerId: event.pointerId, tool: activeTool, circle: { cx: x, cy: y, r: 0 } };
  derm.draw();
});

canvas.addEventListener("pointermove", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (drag.kind === "pan") {
    const [cx, cy] = derm.toCanvasCoords(event);
    derm.zoom.setPan(drag.panX + (cx - drag.startX), drag.panY + (cy - drag.startY));
    derm.draw();
    return;
  }
  const [x, y] = derm.toImageCoords(event);
  drag.circle.r = Math.hypot(x - drag.circle.cx, y - drag.circle.cy);
  derm.draw();
});

canvas.addEventListener("pointerup", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const finished = drag;
  drag = null;
  if (canvas.hasPointerCapture?.(event.pointerId)) {
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture already ended.
    }
  }
  if (finished.kind === "pan") return;
  if (!analysis || derm.isBusy() || derm.getView() === "report") {
    derm.draw();
    return;
  }
  const [x, y] = derm.toImageCoords(event);
  const r = Math.hypot(x - finished.circle.cx, y - finished.circle.cy);
  const finalRadius = r >= 3 ? r : Math.max(8, Math.round(Math.min(input.width, input.height) * 0.08));
  const placed = { cx: finished.circle.cx, cy: finished.circle.cy, r: finalRadius };
  const nextManual = {
    target: finished.tool === "target" ? placed : manualRoi.target,
    reference: finished.tool === "reference" ? placed : manualRoi.reference,
  };
  void recomputeRoiOnly(
    finished.tool === "target" ? "Target ROI updated" : "Reference ROI updated",
    nextManual,
  );
});

canvas.addEventListener("pointercancel", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  cancelActiveDrag();
});

function clearAnalysis() {
  cancelActiveDrag();
  terminateActiveWorker();
  analysis = null;
  renderedMapView = null;
  manualRoi = { target: null, reference: null };
  activeTool = "inspect";
  outputs = {};
  derm.clearOutputs();
  derm.setView("image", { force: true });
  syncManualRoiInputs();
  updateScaleLegend();
}

function loadFiles(filesPromise, signal, initialMessage = "Reading image…") {
  const operation = derm.beginOperation(initialMessage, signal, {
    kind: "load",
    cancellable: true,
    supersedeLoad: true,
  });
  return derm.trackLoadingPromise((async () => {
    try {
      const file = await derm.resolveSingleFile(filesPromise, operation.signal);
      progress.setIndeterminate(`Decoding ${file.name}…`);
      const decoded = await decodeBrowserRaster(file, {
        mode: "srgb",
        maxBytes: MAX_DECODED_BYTES,
        maxSide: MAX_ANALYSIS_SIDE,
        computeDimensions: computeAnalysisDimensions,
        signal: operation.signal,
      });
      operation.signal.throwIfAborted();
      input = {
        file,
        width: decoded.width,
        height: decoded.height,
        originalWidth: decoded.originalWidth,
        originalHeight: decoded.originalHeight,
        downscaled: decoded.downscaled,
        format: decoded.format,
        rgba: decoded.data,
      };
      clearAnalysis();
      derm.zoom.reset(false);
      paintLayer(layers.base, input.rgba, input.width, input.height);
      derm.showFileInfo(
        decoded.downscaled
          ? `${file.name} · ${decoded.originalWidth} × ${decoded.originalHeight} (analyzed at ${decoded.width} × ${decoded.height}) · ${decoded.format.toUpperCase()}`
          : `${file.name} · ${decoded.width} × ${decoded.height} · ${decoded.format.toUpperCase()}`,
      );
      derm.draw();
      derm.syncCommittedFiles(file);
      updateScaleLegend();
      progress.setProgress(0);
      status(`${file.name} loaded · click Analyze chromophores`);
      technical(`Decoded color-managed sRGB ${decoded.format.toUpperCase()}: ${decoded.originalWidth} × ${decoded.originalHeight}${decoded.downscaled ? ` -> ${decoded.width} × ${decoded.height}` : ""} (${file.size} bytes)`);
    } catch (error) {
      progress.stopTimer(true);
      progress.setCancellable(false);
      progress.setProgress(0);
      derm.syncCommittedFiles(input?.file ?? null);
      throw error;
    } finally {
      derm.finishOperation(operation);
    }
  })());
}

function formSettings() {
  return readSettings({
    whiteBalance: $("whiteBalance").checked,
    maskVignette: $("maskVignette").checked,
    roiMode: $("roiMode").value,
  });
}

function applySettingsToForm(settings) {
  $("whiteBalance").checked = settings.whiteBalance;
  $("maskVignette").checked = settings.maskVignette;
  $("roiMode").value = settings.roiMode;
}

async function runAnalysis(signal, settings = formSettings(), onAutomationProgress = null) {
  if (!input) throw new Error("Load a dermatology photo before analyzing.");
  const operation = derm.beginOperation(`Analyzing ${input.file.name}…`, signal, { kind: "run" });
  let candidateWorker = null;
  try {
    const started = performance.now();
    const id = ++workerMessageId;
    const rgbaCopy = new Uint8ClampedArray(input.rgba);
    const completed = await runWorkerTask(
      () => new Worker(workerUrl, { type: "module" }),
      { type: "analyze", id, rgba: rgbaCopy, width: input.width, height: input.height, options: settings },
      {
        transfer: [rgbaCopy.buffer],
        matchId: id,
        keepAlive: true,
        signal: operation.signal,
        workerErrorMessage: "The skin chromophore worker failed.",
        onProgress: (value, message) => {
          progress.setProgress(value, message);
          onAutomationProgress?.({ value, message });
        },
      },
    );
    candidateWorker = completed.worker;
    operation.signal.throwIfAborted();

    terminateActiveWorker();
    activeWorker = candidateWorker;
    candidateWorker = null;
    analysis = completed.result;
    currentSettings = settings;
    manualRoi = { target: null, reference: null };
    renderedMapView = null;

    const record = rebuildOutputs(completed.pngs);
    refreshMapLayer(true);
    refreshContourLayer();
    renderColorimetryReport();
    syncManualRoiInputs();
    const nextView = derm.getView() === "image" ? "hemoglobin" : derm.getView();
    derm.setView(nextView);

    const seconds = (performance.now() - started) / 1000;
    const { target, reference, comparison } = analysis.roi;
    technical(`Analysis finished in ${seconds.toFixed(2)} s · valid ${analysis.validCount} px · vignette ${analysis.vignetteCount} px (guard ${analysis.vignetteGuardTriggered}) · transparent ${analysis.alphaExcludedCount} px · strategy ${analysis.roi.strategy}`);
    const targetBand = formatBandLabel(target);
    const targetItaNote = target.ita.mean !== null ? `${fmt(target.ita.mean, 1)}°` : "n/a";
    const summaryLine = `Analysis ready · ΔE2000 ${fmt(comparison.deltaE2000, 2)} · Target ${targetBand} (${targetItaNote})`;
    progress.end(summaryLine);
    status(summaryLine);
    derm.log.log(`Target (${targetBand}): L*=${fmt(target.L.mean, 1)}, a*=${fmt(target.a.mean, 1)}, b*=${fmt(target.b.mean, 1)}, EI proxy=${fmt(target.ei.mean, 1)}, MI proxy=${fmt(target.mi.mean, 1)}`, "info", "analysis");
    derm.log.log(`Reference (${formatBandLabel(reference)}): L*=${fmt(reference.L.mean, 1)}, a*=${fmt(reference.a.mean, 1)}, b*=${fmt(reference.b.mean, 1)}, EI proxy=${fmt(reference.ei.mean, 1)}, MI proxy=${fmt(reference.mi.mean, 1)}`, "info", "analysis");
    return {
      artifacts: [
        { role: "hemoglobin", file: outputs.hemoglobin.file },
        { role: "melanin", file: outputs.melanin.file },
        { role: "ita", file: outputs.ita.file },
        { role: "colorimetry", file: outputs.colorimetry.file },
        { role: "provenance", file: outputs.provenance.file },
      ],
      provenance: record,
      measurements: { target, reference, comparison },
    };
  } catch (error) {
    if (candidateWorker) candidateWorker.terminate();
    progress.reset(input ? "Ready" : undefined);
    throw error;
  } finally {
    derm.finishOperation(operation);
  }
}

$("runButton").addEventListener("click", () => {
  if (input && !derm.isBusy()) {
    void runAnalysis(undefined, formSettings()).catch(reportError);
  }
});

derm.registerAutomation({
  analyze: async ({ inputs, parameters, signal, progress: reportProgress }) => {
    await loadFiles(Promise.resolve(inputs.image), signal);
    const settings = readSettings({ ...formSettings(), ...parameters });
    applySettingsToForm(settings);
    return runAnalysis(signal, settings, reportProgress);
  },
});

derm.notifyBusy();

export default Object.freeze({
  workspace: derm.workspace,
  toolbar: derm.toolbar,
  log: derm.log,
  info: derm.info,
  results: derm.results,
});
