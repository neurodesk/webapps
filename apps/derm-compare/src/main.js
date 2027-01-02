// DermCompare: sequential digital dermoscopy alignment and CIEDE2000 change comparator.
// Pure numerics live in @neurodesk/derm-compare and execute inside src/worker.js; this file owns
// the two-image input flow, interactive comparison views, report and automation.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./derm-compare.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createImagePair, createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { renderReport } from "@neurodesk/dermatology-core/display";
import { formatNumber as fmt, formatSigned as fmtSigned } from "@neurodesk/dermatology-core/outputs";
import {
  cssToken,
  decodeBrowserRaster,
  mountDermWorkspace,
  paintLayer,
  releaseLayer,
  runWorkerTask,
} from "@neurodesk/dermatology-core/workspace";
import {
  APP,
  DESCRIPTIVE_THRESHOLDS,
  LIMITS,
  SettingsError,
  TRANSFORM_CONVENTION,
  buildProvenance,
  clampFlickerInterval,
  readSettings,
} from "./config.js";
import {
  CONTOUR_COLORS,
  DELTA_E_SCALE_MAX,
  HEAT_STOPS,
  buildCheckerRgba,
  buildContourOverlayRgba,
  buildDeltaEHeatmapRgba,
  buildDiffUnderlayRgba,
} from "./display.js";
import { metricsCsv, outputStem, provenanceJson } from "./outputs.js";
import examples from "../examples.json";

const layers = {
  baseline: document.createElement("canvas"),
  followup: document.createElement("canvas"),
  checker: document.createElement("canvas"),
  diffUnderlay: document.createElement("canvas"),
  heatmap: document.createElement("canvas"),
  contours: document.createElement("canvas"),
};

let baseline = null;
let followup = null;
let comparison = null;
let lastFailure = null;
let settingsChanged = false;
let pair = null;

let splitRatio = 0.5;
let activePointerId = null;
let flickerTimer = null;
let flickerPaused = false;
let flickerShowFollowup = false;

const rgbCss = (rgb) => `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;

function stopFlicker() {
  if (flickerTimer !== null) {
    clearInterval(flickerTimer);
    flickerTimer = null;
  }
}

function syncFlicker() {
  stopFlicker();
  const canFlicker = derm.getView() === "flicker" && Boolean(comparison) && !flickerPaused && !document.hidden;
  if (canFlicker) {
    const interval = clampFlickerInterval($("flickerInterval").value);
    flickerTimer = setInterval(() => {
      if (derm.getView() !== "flicker" || !comparison || document.hidden) {
        stopFlicker();
        return;
      }
      flickerShowFollowup = !flickerShowFollowup;
      derm.draw();
    }, interval);
  }
  updatePlaybackControls();
}

function updatePlaybackControls() {
  const busy = derm.isBusy();
  const flickerBtn = $("flickerToggle");
  const inFlicker = Boolean(comparison) && derm.getView() === "flicker";
  flickerBtn.disabled = busy || !comparison;
  flickerBtn.textContent = !inFlicker ? "Play flicker" : flickerPaused ? "Resume flicker" : "Pause flicker";
  $("flickerHelp").hidden = Boolean(comparison);

  const curtainSlider = $("curtainSplit");
  const pct = Math.round(splitRatio * 100);
  curtainSlider.value = String(pct);
  curtainSlider.setAttribute("aria-valuetext", `${pct}%`);
  curtainSlider.disabled = busy || !comparison || derm.getView() !== "curtain";
}

function updateViewHint() {
  if (!baseline && !followup) {
    $("viewHint").textContent = "";
    return;
  }
  if (!comparison) {
    if (lastFailure) {
      $("viewHint").textContent = `Registration failed · ${lastFailure}`;
      return;
    }
    $("viewHint").textContent = baseline && followup
      ? "Unaligned preview"
      : (baseline ? "Baseline loaded · add follow-up" : "Follow-up loaded · add baseline");
    return;
  }
  const view = derm.getView();
  if (view === "curtain") {
    $("viewHint").textContent = `Curtain ${Math.round(splitRatio * 100)}% · drag or use slider`;
  } else if (view === "flicker") {
    const frame = flickerShowFollowup ? "Aligned follow-up" : "Baseline";
    $("viewHint").textContent = `Flicker${flickerPaused ? " (paused)" : ""}: ${frame}`;
  } else if (view === "checker") {
    $("viewHint").textContent = "Checkerboard: baseline / aligned follow-up";
  } else if (view === "diff") {
    const op = derm.getOverlayOpacity();
    const heatText = op === 0 ? "heatmap hidden" : `overlay ${Math.round(op * 100)}%`;
    $("viewHint").textContent = `ΔE2000 (0–${DELTA_E_SCALE_MAX}) · ${heatText} · cyan baseline / lime follow-up`;
  } else {
    $("viewHint").textContent = "Quantitative comparison report";
  }
}

function drawBadge(ctx, text, x, y, ratio) {
  ctx.save();
  ctx.font = `600 ${Math.round(11 * ratio)}px Inter, system-ui, sans-serif`;
  const padX = 6 * ratio;
  const padY = 3 * ratio;
  const metrics = ctx.measureText(text);
  const w = metrics.width + padX * 2;
  const h = 16 * ratio + padY;
  ctx.fillStyle = cssToken("--nd-color-surface");
  ctx.globalAlpha = 0.88;
  ctx.fillRect(x, y, w, h);
  ctx.globalAlpha = 1;
  ctx.fillStyle = cssToken("--nd-color-text");
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + padX, y + h / 2);
  ctx.restore();
}

function drawDiffLegend(ctx, x0, y0, drawW, drawH, ratio) {
  const pad = 8 * ratio;
  const barW = Math.min(140 * ratio, Math.max(72 * ratio, drawW * 0.28));
  const barH = 10 * ratio;
  const lineH = 14 * ratio;
  const boxW = Math.max(barW + pad * 2, 168 * ratio);
  const boxH = pad * 2 + lineH + barH + lineH + 4 * ratio;
  if (drawW < boxW + 16 * ratio || drawH < boxH + 36 * ratio) return;

  const lx = x0 + 8 * ratio;
  const ly = y0 + drawH - boxH - 8 * ratio;

  ctx.save();
  ctx.fillStyle = cssToken("--nd-color-surface");
  ctx.globalAlpha = 0.9;
  ctx.fillRect(lx, ly, boxW, boxH);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = cssToken("--nd-color-border");
  ctx.lineWidth = Math.max(1, ratio);
  ctx.strokeRect(lx, ly, boxW, boxH);

  ctx.font = `600 ${Math.round(10 * ratio)}px Inter, system-ui, sans-serif`;
  ctx.fillStyle = cssToken("--nd-color-text");
  ctx.textBaseline = "top";
  ctx.fillText(`0–${DELTA_E_SCALE_MAX} ΔE2000`, lx + pad, ly + pad);

  const barY = ly + pad + lineH;
  const grad = ctx.createLinearGradient(lx + pad, barY, lx + pad + barW, barY);
  for (const [stopVal, r, g, b] of HEAT_STOPS) {
    grad.addColorStop(stopVal / DELTA_E_SCALE_MAX, rgbCss([r, g, b]));
  }
  ctx.fillStyle = grad;
  ctx.fillRect(lx + pad, barY, barW, barH);

  const contourY = barY + barH + 5 * ratio;
  const swatch = 8 * ratio;
  ctx.fillStyle = rgbCss(CONTOUR_COLORS.baseline);
  ctx.fillRect(lx + pad, contourY + 2 * ratio, swatch, swatch);
  ctx.fillStyle = cssToken("--nd-color-text");
  ctx.fillText("Baseline", lx + pad + swatch + 4 * ratio, contourY);

  const follX = lx + pad + swatch + 56 * ratio;
  ctx.fillStyle = rgbCss(CONTOUR_COLORS.followup);
  ctx.fillRect(follX, contourY + 2 * ratio, swatch, swatch);
  ctx.fillStyle = cssToken("--nd-color-text");
  ctx.fillText("Follow-up", follX + swatch + 4 * ratio, contourY);
  ctx.restore();
}

const derm = mountDermWorkspace({
  app: APP,
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Sequential digital dermoscopy comparator",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "curtain", label: "Curtain", active: true },
      { id: "flicker", label: "Flicker" },
      { id: "checker", label: "Checker" },
      { id: "diff", label: "ΔE2000" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "Comparison view",
    window: false,
    overlay: true,
    colormap: false,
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
  initialView: "curtain",
  initialOverlayOpacity: 0.5,
  inputMode: "custom",
  onSettingsError: (error) => {
    if (error instanceof SettingsError) {
      $("advancedSettings").open = true;
      $(error.field)?.focus();
    }
  },
  onResultView: (stage) => {
    if (!comparison) return;
    if (stage === "aligned") derm.setView("curtain");
    else if (stage === "changeMap") derm.setView("diff");
    else derm.setView("report");
  },
  canView: (viewId) => (viewId === "report" && !comparison && !lastFailure ? "Run alignment and comparison to view the report" : true),
  onViewChange: () => {
    syncFlicker();
    updateViewHint();
  },
  onOverlayChange: () => derm.draw(),
  getCanvasImageSize: () => {
    const preview = baseline ?? followup;
    if (!preview) return null;
    return comparison
      ? { width: comparison.width, height: comparison.height }
      : { width: preview.width, height: preview.height };
  },
  onDraw: ({ ctx, canvas: el, viewport, ratio, view, overlayOpacity }) => {
    el.dataset.mode = comparison ? view : "preview";
    updateViewHint();
    if (view === "report" && (comparison || lastFailure)) return;
    if (!viewport.width) return;

    const { x: x0, y: y0, drawW, drawH } = viewport;
    ctx.imageSmoothingEnabled = true;

    if (!comparison) {
      const src = baseline ? layers.baseline : layers.followup;
      ctx.drawImage(src, x0, y0, drawW, drawH);
      drawBadge(ctx, baseline ? "Baseline" : "Follow-up", x0 + 8 * ratio, y0 + 8 * ratio, ratio);
      return;
    }

    if (view === "curtain") {
      const splitPx = x0 + drawW * splitRatio;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, y0, Math.max(0, splitPx - x0), drawH);
      ctx.clip();
      ctx.drawImage(layers.baseline, x0, y0, drawW, drawH);
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.rect(splitPx, y0, Math.max(0, x0 + drawW - splitPx), drawH);
      ctx.clip();
      ctx.drawImage(layers.followup, x0, y0, drawW, drawH);
      ctx.restore();

      if (overlayOpacity > 0) {
        ctx.save();
        ctx.globalAlpha = overlayOpacity;
        ctx.drawImage(layers.contours, x0, y0, drawW, drawH);
        ctx.restore();
      }

      ctx.save();
      ctx.strokeStyle = cssToken("--nd-color-primary");
      ctx.lineWidth = 2 * ratio;
      ctx.beginPath();
      ctx.moveTo(splitPx, y0);
      ctx.lineTo(splitPx, y0 + drawH);
      ctx.stroke();

      const handleY = y0 + drawH * 0.5;
      ctx.fillStyle = cssToken("--nd-color-primary");
      ctx.beginPath();
      ctx.arc(splitPx, handleY, 7 * ratio, 0, 2 * Math.PI);
      ctx.fill();
      ctx.lineWidth = 1.5 * ratio;
      ctx.strokeStyle = cssToken("--nd-color-bg");
      ctx.stroke();
      ctx.restore();

      drawBadge(ctx, "Baseline", x0 + 8 * ratio, y0 + 8 * ratio, ratio);
      const rightLabel = "Aligned follow-up";
      ctx.font = `600 ${Math.round(11 * ratio)}px Inter, system-ui, sans-serif`;
      const rw = ctx.measureText(rightLabel).width + 12 * ratio;
      drawBadge(ctx, rightLabel, x0 + drawW - rw - 8 * ratio, y0 + 8 * ratio, ratio);
    } else if (view === "flicker") {
      const layer = flickerShowFollowup ? layers.followup : layers.baseline;
      ctx.drawImage(layer, x0, y0, drawW, drawH);
      if (overlayOpacity > 0) {
        ctx.save();
        ctx.globalAlpha = overlayOpacity;
        ctx.drawImage(layers.contours, x0, y0, drawW, drawH);
        ctx.restore();
      }
      drawBadge(ctx, flickerShowFollowup ? "Aligned follow-up" : "Baseline", x0 + 8 * ratio, y0 + 8 * ratio, ratio);
    } else if (view === "checker") {
      ctx.drawImage(layers.checker, x0, y0, drawW, drawH);
      if (overlayOpacity > 0) {
        ctx.save();
        ctx.globalAlpha = overlayOpacity;
        ctx.drawImage(layers.contours, x0, y0, drawW, drawH);
        ctx.restore();
      }
      drawBadge(ctx, "Checkerboard", x0 + 8 * ratio, y0 + 8 * ratio, ratio);
    } else if (view === "diff") {
      ctx.drawImage(layers.diffUnderlay, x0, y0, drawW, drawH);
      if (overlayOpacity > 0) {
        ctx.save();
        ctx.globalAlpha = overlayOpacity;
        ctx.drawImage(layers.heatmap, x0, y0, drawW, drawH);
        ctx.restore();
      }
      ctx.drawImage(layers.contours, x0, y0, drawW, drawH);
      drawBadge(ctx, `CIEDE2000 (0–${DELTA_E_SCALE_MAX} ΔE2000)`, x0 + 8 * ratio, y0 + 8 * ratio, ratio);
      drawDiffLegend(ctx, x0, y0, drawW, drawH, ratio);
    }
  },
  onHover: ({ ix, iy, inside }) => {
    if (!inside) return "";
    if (comparison) {
      const idx = iy * comparison.width + ix;
      const inValid = comparison.validMask[idx] === 1;
      const inDeltaE = comparison.deltaEMask[idx] === 1;
      const dEText = !inValid
        ? "outside valid FOV"
        : (inDeltaE ? comparison.deltaEMap[idx].toFixed(2) : "hair excluded");
      const region = comparison.baselineMask[idx] && comparison.followupMask[idx]
        ? "lesion (both)"
        : comparison.baselineMask[idx]
          ? "lesion (baseline)"
          : comparison.followupMask[idx]
            ? "lesion (follow-up)"
            : "skin";
      return `x ${ix} · y ${iy} · ΔE2000 ${dEText}${inValid ? ` · ${region}` : ""}`;
    }
    return `x ${ix} · y ${iy}`;
  },
  onBusyChange: (busy) => {
    if (pair) pair.disabled = busy;
    for (const id of ["normalizeColor", "suppressHair", "allowScale", "maxAngle"]) {
      $(id).disabled = busy;
    }
    updateRunButton();
    updatePlaybackControls();
  },
  onPageHide: () => stopFlicker(),
  onPageShow: (event) => {
    if (event.persisted) {
      syncFlicker();
      derm.draw();
    }
  },
});

const { $, canvas, progress, status, technical, reportError } = derm;

function refreshBaselineLayer() {
  if (comparison?.baselineRgba) {
    paintLayer(layers.baseline, comparison.baselineRgba, comparison.width, comparison.height);
    return;
  }
  if (!baseline) {
    releaseLayer(layers.baseline);
    return;
  }
  paintLayer(layers.baseline, baseline.rgba, baseline.width, baseline.height);
}

function refreshFollowupPreviewLayer() {
  if (!followup) {
    releaseLayer(layers.followup);
    return;
  }
  paintLayer(layers.followup, followup.rgba, followup.width, followup.height);
}

function refreshComparisonLayers() {
  if (!comparison || !baseline) return;
  const { width, height } = comparison;
  const baseRgba = comparison.baselineRgba ?? baseline.rgba;
  paintLayer(layers.followup, comparison.warpedFollowupRgba, width, height);
  paintLayer(
    layers.checker,
    buildCheckerRgba({
      baselineRgba: baseRgba,
      warpedFollowupRgba: comparison.warpedFollowupRgba,
      validMask: comparison.validMask,
      width,
      height,
    }),
    width,
    height,
  );
  paintLayer(
    layers.diffUnderlay,
    buildDiffUnderlayRgba({ baselineRgba: baseRgba, validMask: comparison.validMask, width, height }),
    width,
    height,
  );
  paintLayer(
    layers.heatmap,
    buildDeltaEHeatmapRgba({
      deltaEMap: comparison.deltaEMap,
      deltaEMask: comparison.deltaEMask,
      validMask: comparison.validMask,
      width,
      height,
    }),
    width,
    height,
  );
  paintLayer(
    layers.contours,
    buildContourOverlayRgba({
      baselineMask: comparison.baselineMask,
      followupMask: comparison.followupMask,
      width,
      height,
      opacity: 1,
    }),
    width,
    height,
  );
}

$("curtainSplit").addEventListener("input", (event) => {
  const pct = Math.max(0, Math.min(100, Number(event.target.value) || 0));
  splitRatio = pct / 100;
  event.target.setAttribute("aria-valuetext", `${Math.round(pct)}%`);
  derm.draw();
});

$("flickerInterval").addEventListener("change", () => {
  const clamped = clampFlickerInterval($("flickerInterval").value);
  $("flickerInterval").value = String(clamped);
  if (derm.getView() === "flicker") syncFlicker();
});

$("flickerToggle").addEventListener("click", () => {
  if (derm.getView() !== "flicker") {
    flickerPaused = false;
    derm.setView("flicker");
    return;
  }
  flickerPaused = !flickerPaused;
  syncFlicker();
  derm.draw();
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopFlicker();
  else if (derm.getView() === "flicker" && comparison && !flickerPaused) syncFlicker();
});

function updateSplitFromPointer(event) {
  const viewBox = derm.getViewport();
  if (!viewBox.drawW) return;
  const [cx] = derm.toCanvasCoords(event);
  splitRatio = Math.max(0, Math.min(1, (cx - viewBox.x) / viewBox.drawW));
  updatePlaybackControls();
  derm.draw();
}

canvas.addEventListener("pointerdown", (event) => {
  if (!comparison || derm.getView() !== "curtain" || event.button !== 0 || activePointerId !== null) return;
  activePointerId = event.pointerId;
  canvas.setPointerCapture(event.pointerId);
  updateSplitFromPointer(event);
});

canvas.addEventListener("pointermove", (event) => {
  if (activePointerId === event.pointerId) updateSplitFromPointer(event);
});

function releasePointer(event) {
  if (event.pointerId === activePointerId) activePointerId = null;
}

canvas.addEventListener("pointerup", releasePointer);
canvas.addEventListener("pointercancel", releasePointer);
canvas.addEventListener("lostpointercapture", releasePointer);

function segmentationStatusLabel(code) {
  if (code === "baseline-empty") return "Unavailable (baseline lesion mask empty)";
  if (code === "followup-empty") return "Unavailable (follow-up lesion mask empty)";
  if (code === "both-empty") return "Unavailable (no lesion segmented in either image)";
  return "Segmented in both images";
}

function growthStatusLabel(code) {
  if (code === "indeterminate-scale-fitted") return "Indeterminate (similarity scaling enabled — fitted magnification can absorb real lesion growth)";
  if (code === "indeterminate-fov-clipped") return "Indeterminate (lesion touches common valid FOV boundary)";
  if (code === "unavailable-empty-segmentation") return "Unavailable (lesion segmentation empty)";
  return "Measured at unit scale inside valid FOV";
}

function renderComparisonReport() {
  if (!comparison) {
    if (lastFailure) {
      renderReport($("report"), [
        {
          kind: "message",
          tone: "error",
          role: "alert",
          text: `Registration failed: ${lastFailure}. Scientific metrics and downloads are suppressed.`,
        },
        {
          kind: "notes",
          text: "Provide two dermoscopic images with overlapping field of view and visible surface texture.",
        },
      ]);
    } else {
      renderReport($("report"), null);
    }
    return;
  }

  const { registration: reg, metrics: m, preprocessing: prep, settings, warnings = [] } = comparison;
  const scaleFitted = Boolean(settings.allowScale || m.growthStatus === "indeterminate-scale-fitted");
  const segOk = m.segmentationStatus === "ok";
  const areaLead = !segOk
    ? "Area change Unavailable"
    : scaleFitted
      ? `Post-alignment area diff ${fmtSigned(m.areaChangePct, 1)}% (scale-fitted, physical growth indeterminate)`
      : `Area change ${fmtSigned(m.areaChangePct, 1)}%`;

  const areaRowLabel = scaleFitted ? "Post-alignment area difference (scale-fitted)" : "Area change";
  const diceRowLabel = scaleFitted ? "Post-alignment shape agreement (Dice)" : "Dice overlap";
  const jaccardRowLabel = scaleFitted ? "Post-alignment shape agreement (Jaccard)" : "Jaccard IoU";
  const areaFlag = segOk && !scaleFitted && !m.clippedByFov && Math.abs(m.areaChangePct) >= DESCRIPTIVE_THRESHOLDS.areaChangePct
    ? `descriptive threshold: |area| >= ${DESCRIPTIVE_THRESHOLDS.areaChangePct}%`
    : undefined;
  const p95Flag = m.lesionP95DeltaE !== null && m.lesionP95DeltaE > DESCRIPTIVE_THRESHOLDS.lesionP95DeltaE
    ? `descriptive threshold: p95 > ${DESCRIPTIVE_THRESHOLDS.lesionP95DeltaE}`
    : undefined;

  renderReport($("report"), [
    ...warnings.map((text) => ({ kind: "message", tone: "warning", text })),
    {
      kind: "lead",
      text: `NCC ${fmt(reg.initialNcc, 3)} → ${fmt(reg.alignedNcc, 3)} · ${areaLead} · Lesion mean ΔE2000 ${fmt(m.lesionMeanDeltaE, 2)} (95th pct ${fmt(m.lesionP95DeltaE, 2)})`,
    },
    {
      kind: "table",
      caption: "Registration",
      headers: ["Metric", "Value", "Units"],
      rows: [
        { cells: ["Initial NCC", fmt(reg.initialNcc, 4), ""] },
        { cells: ["Aligned NCC", fmt(reg.alignedNcc, 4), ""] },
        { cells: ["Shift dx (sampling offset)", fmt(reg.dx, 2), "px"] },
        { cells: ["Shift dy (sampling offset)", fmt(reg.dy, 2), "px"] },
        { cells: ["Rotation (clockwise)", fmt(reg.angleDeg, 2), "°"] },
        { cells: ["Scale", fmt(reg.scale, 4), "×"] },
        { cells: ["Valid analysis overlap", String(m.validOverlapPx), "px²"] },
        { cells: ["Warped FOV overlap", fmt(reg.overlapPct, 1), "%"] },
      ],
      numericCols: [1],
    },
    {
      kind: "table",
      caption: scaleFitted ? "Post-alignment shape agreement & CIEDE2000 color change" : "Lesion morphometry & CIEDE2000 color change",
      headers: ["Metric", "Value", "Units"],
      rows: [
        { cells: ["Segmentation status", segmentationStatusLabel(m.segmentationStatus), ""], flag: segOk ? undefined : "unavailable" },
        { cells: ["Growth interpretation", growthStatusLabel(m.growthStatus), ""], flag: m.growthStatus !== "measured" ? m.growthStatus : undefined },
        { cells: ["FOV boundary clipping", m.clippedByFov ? "Yes — lesion touches common valid FOV edge" : "No", ""], flag: m.clippedByFov ? "fov-clipped" : undefined },
        { cells: ["Baseline lesion area", String(m.baselineAreaPx), "px²"] },
        { cells: ["Follow-up lesion area", String(m.followupAreaPx), "px²"] },
        { cells: [areaRowLabel, fmtSigned(m.areaChangePct, 1), segOk ? "%" : ""], flag: areaFlag },
        { cells: [diceRowLabel, fmt(m.dice, 3), ""] },
        { cells: [jaccardRowLabel, fmt(m.jaccard, 3), ""] },
        { cells: ["Centroid shift", fmt(m.centroidShiftPx, 2), segOk ? "px" : ""] },
        { cells: ["Lesion mean ΔE2000 (normalized)", fmt(m.lesionMeanDeltaE, 2), "ΔE2000"] },
        { cells: ["Lesion mean ΔE2000 (raw)", fmt(m.rawLesionMeanDeltaE, 2), "ΔE2000"] },
        { cells: ["Lesion 95th-pct ΔE2000", fmt(m.lesionP95DeltaE, 2), "ΔE2000"], flag: p95Flag },
        { cells: ["Lesion pixels ΔE2000 > 10", fmt(m.lesionDeltaEOver10Pct, 1), "%"] },
        { cells: ["Surrounding skin mean ΔE2000", fmt(m.skinMeanDeltaE, 2), "ΔE2000"] },
        { cells: ["Surrounding skin 95th-pct ΔE2000", fmt(m.skinP95DeltaE, 2), "ΔE2000"] },
        { cells: ["Overlap mean ΔE2000 (normalized / raw)", `${fmt(m.overlapMeanDeltaE, 2)} / ${fmt(m.rawOverlapMeanDeltaE, 2)}`, "ΔE2000"] },
        { cells: ["Hair-excluded ΔE2000 pixels", String(m.hairExcludedPx ?? 0), "px²"] },
      ],
      numericCols: [1],
    },
    {
      kind: "notes",
      text: `Preprocessing: color constancy ${settings.normalizeColor ? `on (baseline RGB gains ${prep.baselineGains.join("/")}, follow-up ${prep.followupGains.join("/")})` : "off"}, hair suppression ${settings.suppressHair ? `on (baseline ${fmt(prep.baselineHairPct, 1)}%, follow-up ${fmt(prep.followupHairPct, 1)}%, excluded from ΔE2000)` : "off"}, scale ${settings.allowScale ? "allowed (0.85–1.15×)" : "rigid (1.0×)"}, max angle ±${settings.maxAngle}°. ${TRANSFORM_CONVENTION} Descriptive thresholds (|area| ≥ ${DESCRIPTIVE_THRESHOLDS.areaChangePct}%, p95 ΔE2000 > ${DESCRIPTIVE_THRESHOLDS.lesionP95DeltaE}) are descriptive review cues, not standalone clinical diagnostic criteria. References: Kittler et al. (2000, 2006), Korotkov & Garcia (2012), Sharma et al. (2005).`,
    },
  ]);
}

function updateRunButton() {
  const runButton = $("runButton");
  runButton.disabled = derm.isBusy() || !baseline || !followup;
  runButton.textContent = settingsChanged ? "Rerun Align & compare" : "Align & compare";
}

function clearOutputs() {
  stopFlicker();
  comparison = null;
  lastFailure = null;
  derm.clearOutputs();
  $("location").textContent = "";
  releaseLayer(layers.checker);
  releaseLayer(layers.diffUnderlay);
  releaseLayer(layers.heatmap);
  releaseLayer(layers.contours);
  refreshBaselineLayer();
  refreshFollowupPreviewLayer();
  if (derm.getView() === "report") {
    derm.setView("curtain", { force: true });
  }
  $("emptyState").hidden = Boolean(baseline || followup);
  updatePlaybackControls();
  derm.draw();
}

function decodeImageFile(file, signal) {
  return decodeBrowserRaster(file, {
    mode: "bitmap",
    maxFileBytes: LIMITS.maxFileBytes,
    minDimension: LIMITS.minDimension,
    maxDimension: LIMITS.maxDimension,
    maxDecodedPixels: LIMITS.maxDecodedPixels,
    signal,
  });
}

pair = createImagePair({
  examples,
  slotLabels: { fixed: "Baseline", moving: "Follow-up" },
  exampleRoles: { fixed: "baseline", moving: "followup" },
  showFolder: false,
  read: (files) => {
    if (!files.length) throw new Error("Choose a PNG or JPEG dermoscopy image.");
    if (files.length > 1) {
      throw new Error("Select one image for baseline (and one for follow-up in its slot).");
    }
    return [{ name: files[0].name, file: files[0] }];
  },
  open: async (slot, candidate, { signal }) => {
    const decoded = candidate.decoded ?? await decodeImageFile(candidate.file, signal);
    candidate.decoded = decoded;
    if (slot === "fixed") {
      baseline = decoded;
      refreshBaselineLayer();
    } else {
      followup = decoded;
      refreshFollowupPreviewLayer();
    }
    return {
      name: decoded.file.name,
      dims: [decoded.width, decoded.height],
      dimensionality: 2,
    };
  },
  clear: (slot) => {
    if (slot === "fixed") {
      baseline = null;
      refreshBaselineLayer();
    } else {
      followup = null;
      refreshFollowupPreviewLayer();
    }
  },
  perform: async (message, task) => {
    const operation = derm.beginOperation(message, undefined, { kind: "load", cancellable: true });
    try {
      const out = await task(operation.signal);
      progress.setProgress(0);
      return out;
    } catch (error) {
      progress.setProgress(0);
      throw error;
    } finally {
      derm.finishOperation(operation);
    }
  },
  onStatus: (message, isError) => {
    if (isError) reportError(new Error(message));
    else status(message, false, "technical");
  },
  onChange: ({ slot, fixed, moving }) => {
    settingsChanged = false;
    clearOutputs();
    $("emptyState").hidden = Boolean(baseline || followup);
    derm.draw();
    derm.notifyBusy();
    const loaded = slot === "fixed" ? fixed : moving;
    if (loaded) {
      const label = slot === "fixed" ? "Baseline" : "Follow-up";
      derm.log.log(`${label}: ${loaded.image.name} · ${loaded.image.dims.join(" × ")}`, "info", "analysis");
    }
    if (baseline && followup) {
      status(`${loaded?.image.name ?? baseline.file.name} loaded · ready to compare`);
    } else if (baseline || followup) {
      const missing = baseline ? "follow-up" : "baseline";
      status(`${loaded?.image.name ?? (baseline || followup).file.name} loaded · add ${missing} image`);
    } else {
      progress.reset("Drag and drop files");
    }
  },
});
$("imagePair").replaceWith(pair);
derm.setExternalCancelHandler(() => pair.exampleControl?.cancel());

function invalidateForSettingsChange() {
  if (!comparison && !lastFailure) return;
  settingsChanged = true;
  clearOutputs();
  updateRunButton();
  const message = "Settings changed · rerun Align & compare";
  progress.reset(message);
  derm.log.log(message, "info", "analysis");
}

for (const id of ["normalizeColor", "suppressHair", "allowScale", "maxAngle"]) {
  $(id).addEventListener("change", invalidateForSettingsChange);
}
$("maxAngle").addEventListener("input", invalidateForSettingsChange);

function readFormSettings() {
  return readSettings({
    normalizeColor: $("normalizeColor").checked,
    suppressHair: $("suppressHair").checked,
    allowScale: $("allowScale").checked,
    maxAngle: $("maxAngle").value,
  });
}

function applyFormSettings(settings) {
  $("normalizeColor").checked = settings.normalizeColor;
  $("suppressHair").checked = settings.suppressHair;
  $("allowScale").checked = settings.allowScale;
  $("maxAngle").value = String(settings.maxAngle);
}

async function executeComparisonLocked(current, settings, onAutomationProgress) {
  technical(`Starting comparison: baseline ${baseline.file.name} vs follow-up ${followup.file.name} (normalizeColor=${settings.normalizeColor}, suppressHair=${settings.suppressHair}, allowScale=${settings.allowScale}, maxAngle=${settings.maxAngle}°)`);
  const bCopy = new Uint8ClampedArray(baseline.rgba);
  const fCopy = new Uint8ClampedArray(followup.rgba);
  const result = await runWorkerTask(
    () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
    {
      type: "compare",
      baselineRgba: bCopy,
      baselineWidth: baseline.width,
      baselineHeight: baseline.height,
      followupRgba: fCopy,
      followupWidth: followup.width,
      followupHeight: followup.height,
      settings,
    },
    {
      transfer: [bCopy.buffer, fCopy.buffer],
      signal: current,
      workerErrorMessage: "Comparison worker failed to start.",
      unreadableMessage: "Comparison worker returned an unreadable message.",
      onProgress: (value, message) => {
        progress.setProgress(value, message);
        onAutomationProgress?.({ value, message });
      },
    },
  );
  current.throwIfAborted();

  const provenance = buildProvenance({
    baseline: {
      name: baseline.file.name,
      width: result.width,
      height: result.height,
      originalWidth: baseline.originalWidth,
      originalHeight: baseline.originalHeight,
    },
    followup: {
      name: followup.file.name,
      width: result.followupWidth ?? followup.width,
      height: result.followupHeight ?? followup.height,
      originalWidth: followup.originalWidth,
      originalHeight: followup.originalHeight,
    },
    settings,
    preprocessing: result.preprocessing,
    registration: result.registration,
    metrics: result.metrics,
    warnings: result.warnings ?? [],
    elapsedSeconds: result.elapsedSeconds,
  });

  const stem = `${outputStem(baseline.file.name)}_vs_${outputStem(followup.file.name)}`;
  const alignedFile = new File([result.alignedPng], `${stem}_aligned.png`, { type: "image/png" });
  const changeMapFile = new File([result.changeMapPng], `${stem}_deltaE2000.png`, { type: "image/png" });
  const metricsFile = new File([metricsCsv({ ...result, settings })], `${stem}_metrics.csv`, { type: "text/csv" });
  const provenanceFile = new File([provenanceJson(provenance)], `${stem}_provenance.json`, { type: "application/json" });

  comparison = { ...result, settings, provenance };
  lastFailure = null;
  const outputs = {
    aligned: { description: "Aligned follow-up · PNG", file: alignedFile },
    changeMap: { description: "ΔE2000 change map · PNG", file: changeMapFile },
    metrics: { description: "Comparison metrics · CSV", file: metricsFile },
    provenance: { description: "Provenance report · JSON", file: provenanceFile },
  };

  refreshBaselineLayer();
  refreshComparisonLayers();
  renderComparisonReport();
  derm.setOutputs(outputs);
  $("emptyState").hidden = true;
  updatePlaybackControls();
  syncFlicker();
  derm.draw();

  const areaSummary = result.metrics.segmentationStatus !== "ok"
    ? "area Unavailable"
    : settings.allowScale
      ? `post-align area diff ${fmtSigned(result.metrics.areaChangePct, 1)}% (scale-fitted)`
      : `area ${fmtSigned(result.metrics.areaChangePct, 1)}%`;
  const warningSuffix = result.warnings?.length ? " · warning: verify alignment" : "";
  const summary = `Aligned (NCC ${fmt(result.registration.initialNcc, 3)} → ${fmt(result.registration.alignedNcc, 3)}, ${areaSummary}, mean ΔE2000 ${fmt(result.metrics.lesionMeanDeltaE, 2)})${warningSuffix}`;
  settingsChanged = false;
  progress.end(summary);
  status(summary);
  for (const warningText of result.warnings ?? []) {
    derm.log.log(warningText, "warn", "analysis");
  }
  technical(`Transform: dx=${fmt(result.registration.dx, 3)} px, dy=${fmt(result.registration.dy, 3)} px, angle=${fmt(result.registration.angleDeg, 3)}°, scale=${fmt(result.registration.scale, 4)}×, overlap=${fmt(result.registration.overlapPct, 2)}% (${result.elapsedSeconds.toFixed(2)} s)`);

  return {
    artifacts: [
      { role: "aligned", file: alignedFile },
      { role: "changeMap", file: changeMapFile },
      { role: "metrics", file: metricsFile },
      { role: "provenance", file: provenanceFile },
    ],
    provenance,
    measurements: {
      ...result.registration,
      ...result.metrics,
    },
  };
}

function handleComparisonError(error) {
  clearOutputs();
  if (error?.code === "REGISTRATION_FAILED") {
    lastFailure = error.message;
    renderComparisonReport();
    derm.draw();
    progress.end(error.message, { success: false });
  } else {
    progress.reset(baseline && followup ? "Ready" : "Drag and drop files");
  }
}

async function runCompare(signal, requestedSettings = null, onAutomationProgress = null) {
  if (!baseline || !followup) throw new Error("Load both a baseline and a follow-up image before comparing.");
  const settings = requestedSettings ?? readFormSettings();
  const operation = derm.beginOperation("Aligning and comparing dermoscopy pair…", signal, {
    kind: "run",
    cancellable: true,
  });
  clearOutputs();

  try {
    return await executeComparisonLocked(operation.signal, settings, onAutomationProgress);
  } catch (error) {
    handleComparisonError(error);
    throw error;
  } finally {
    derm.finishOperation(operation);
  }
}

$("runButton").addEventListener("click", () => {
  let settings;
  try {
    settings = readFormSettings();
  } catch (error) {
    reportError(error);
    return;
  }
  void runCompare(undefined, settings).catch(reportError);
});

derm.registerAutomation({
  compare: async ({ inputs, parameters, signal, progress: reportProgress }) => {
    const settings = readSettings({ ...readFormSettings(), ...parameters });
    const baseFile = inputs?.baseline?.[0];
    const follFile = inputs?.followup?.[0];
    if (!baseFile || !follFile) {
      throw new Error("Both baseline and followup image files are required.");
    }

    const operation = derm.beginOperation("Aligning and comparing dermoscopy pair…", signal, {
      kind: "run",
      cancellable: true,
    });
    try {
      applyFormSettings(settings);
      const [bDecoded, fDecoded] = await Promise.all([
        decodeImageFile(baseFile, operation.signal),
        decodeImageFile(follFile, operation.signal),
      ]);
      operation.signal.throwIfAborted();
      await pair.useWithin("fixed", { name: baseFile.name, file: baseFile, decoded: bDecoded }, operation.signal);
      await pair.useWithin("moving", { name: follFile.name, file: follFile, decoded: fDecoded }, operation.signal);
      operation.signal.throwIfAborted();

      return await executeComparisonLocked(operation.signal, settings, reportProgress);
    } catch (error) {
      handleComparisonError(error);
      throw error;
    } finally {
      derm.finishOperation(operation);
    }
  },
});

derm.notifyBusy();

export default Object.freeze({
  workspace: derm.workspace,
  toolbar: derm.toolbar,
  log: derm.log,
  info: derm.info,
  results: derm.results,
  comparison: () => comparison,
});
