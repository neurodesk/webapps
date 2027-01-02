// Wound Planimetry: calibrated digital wound planimetry and color-based
// Red-Yellow-Black (RYB) tissue estimation in CIE L*a*b* and HSV colour space.
import "@neurodesk/webapp-components/styles/imaging-workspace.css";
import "./wound-planimetry.css";
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import { createInfoDialog, createConsole } from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { renderReport } from "@neurodesk/dermatology-core/display";
import { formatNumber, formatPercent } from "@neurodesk/dermatology-core/outputs";
import {
  cssToken,
  decodeBrowserRaster,
  mountDermWorkspace,
  paintLayer,
  runWorkerTask,
} from "@neurodesk/dermatology-core/workspace";
import { calibrationFromRuler } from "@neurodesk/wound-planimetry/core/planimetry";
import workerUrl from "./worker.js?worker&url";
import { APP, MAX_IMAGE_BYTES, PARAMETER_BOUNDS, SettingsError, readReferenceMm, readSettings } from "./config.js";
import { RYB_CLASS_NAMES, imagePixel, overlayLayerRgba } from "./display.js";
import {
  RYB_CHART_SERIES,
  buildProvenance,
  outputStem,
  planimetryCsv,
  rybStackedBarSvg,
} from "./outputs.js";
import examples from "../examples.json";

const DRAG_PIXELS = 4;
const SETTING_IDS = ["pixelsPerMm", "sensitivity", "escharL", "granulationA", "sloughB"];
const RYB_SETTING_IDS = new Set(["escharL", "granulationA", "sloughB"]);
const COORD_INPUT_IDS = ["seedX", "seedY", "rulerX1", "rulerY1", "rulerX2", "rulerY2"];

const layers = {
  base: document.createElement("canvas"),
  overlay: document.createElement("canvas"),
};

let input = null; // { file, width, height, format, rgba }
let run = null;
let activeTool = "inspect"; // "inspect" | "ruler" | "seed"
let ruler = null; // { p1, p2, pixelDist, referenceMm, pixelsPerMm }
let rulerPending = null; // [x, y]
let seed = null; // [x, y]
let drag = null;

function refreshOverlay() {
  if (!input) return;
  const rgba = overlayLayerRgba({
    rybLabels: run?.rybLabels ?? null,
    boundary: run?.boundary ?? null,
    width: input.width,
    height: input.height,
    mode: derm.getView(),
    opacity: derm.getOverlayOpacity(),
  });
  paintLayer(layers.overlay, rgba, input.width, input.height);
}

function drawRulerLine(ctx, p1, p2, labelText, ratio, dashed = false) {
  const [x1, y1] = derm.toCanvasPoint(p1);
  const [x2, y2] = derm.toCanvasPoint(p2);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);

  ctx.save();
  ctx.lineWidth = 2.5 * ratio;
  ctx.strokeStyle = cssToken("--nd-color-bg");
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();

  ctx.setLineDash(dashed ? [5 * ratio, 4 * ratio] : []);
  ctx.lineWidth = 1.75 * ratio;
  ctx.strokeStyle = cssToken("--nd-color-primary");
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);

  if (len > 0) {
    const nx = (-dy / len) * 6 * ratio;
    const ny = (dx / len) * 6 * ratio;
    ctx.beginPath();
    ctx.moveTo(x1 - nx, y1 - ny);
    ctx.lineTo(x1 + nx, y1 + ny);
    ctx.moveTo(x2 - nx, y2 - ny);
    ctx.lineTo(x2 + nx, y2 + ny);
    ctx.stroke();
  }

  for (const [cx, cy] of [[x1, y1], [x2, y2]]) {
    ctx.beginPath();
    ctx.arc(cx, cy, 4 * ratio, 0, Math.PI * 2);
    ctx.fillStyle = cssToken("--nd-color-primary");
    ctx.fill();
    ctx.lineWidth = 1.5 * ratio;
    ctx.strokeStyle = cssToken("--nd-color-bg");
    ctx.stroke();
  }

  if (labelText) {
    const mx = (x1 + x2) * 0.5;
    const my = (y1 + y2) * 0.5 - 10 * ratio;
    ctx.font = `600 ${Math.round(11 * ratio)}px Inter, sans-serif`;
    const metrics = ctx.measureText(labelText);
    const padX = 6 * ratio;
    const padY = 4 * ratio;
    const boxW = metrics.width + padX * 2;
    const boxH = 14 * ratio + padY * 2;
    ctx.fillStyle = cssToken("--nd-color-surface");
    ctx.strokeStyle = cssToken("--nd-color-primary");
    ctx.lineWidth = 1 * ratio;
    ctx.fillRect(mx - boxW / 2, my - boxH / 2, boxW, boxH);
    ctx.strokeRect(mx - boxW / 2, my - boxH / 2, boxW, boxH);
    ctx.fillStyle = cssToken("--nd-color-text");
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(labelText, mx, my);
  }
  ctx.restore();
}

function drawPointMarker(ctx, pt, colorToken, ratio, cross = false) {
  const [cx, cy] = derm.toCanvasPoint(pt);
  ctx.save();
  ctx.strokeStyle = cssToken("--nd-color-bg");
  ctx.lineWidth = 3 * ratio;
  if (cross) {
    const arm = 8 * ratio;
    ctx.beginPath();
    ctx.moveTo(cx - arm, cy);
    ctx.lineTo(cx + arm, cy);
    ctx.moveTo(cx, cy - arm);
    ctx.lineTo(cx, cy + arm);
    ctx.stroke();
    ctx.strokeStyle = cssToken(colorToken);
    ctx.lineWidth = 1.75 * ratio;
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(cx, cy, 4.5 * ratio, 0, Math.PI * 2);
  ctx.fillStyle = cssToken(colorToken);
  ctx.fill();
  ctx.lineWidth = 1.5 * ratio;
  ctx.strokeStyle = cssToken("--nd-color-bg");
  ctx.stroke();
  ctx.restore();
}

function drawPrincipalAxes(ctx, axes, ratio) {
  if (!axes) return;
  ctx.save();
  ctx.setLineDash([4 * ratio, 3 * ratio]);
  ctx.lineWidth = 1.5 * ratio;
  ctx.strokeStyle = cssToken("--nd-color-primary");
  for (const segment of [axes.major, axes.minor]) {
    const [x1, y1] = derm.toCanvasPoint(segment[0]);
    const [x2, y2] = derm.toCanvasPoint(segment[1]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }
  ctx.restore();
}

const derm = mountDermWorkspace({
  app: APP,
  aboutTitle: "About Wound Planimetry",
  workspace: mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: APP.title,
    subtitle: "Calibrated wound area & RYB tissue estimates",
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  }),
  toolbar: createViewerToolbar({
    views: [
      { id: "ryb", label: "RYB", active: true },
      { id: "boundary", label: "Boundary" },
      { id: "image", label: "Image" },
      { id: "report", label: "Report" },
    ],
    viewsLabel: "View",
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
  initialView: "ryb",
  initialOverlayOpacity: 0.5,
  examples,
  destroyExampleOnPagehide: true,
  singleFileError: (count) => `Choose one wound photo (PNG or JPEG); received ${count} files.`,
  onSettingsError: (error) => {
    if (error instanceof SettingsError) {
      if (RYB_SETTING_IDS.has(error.field)) $("rybSettings").open = true;
      $(error.field)?.focus();
    }
  },
  onResultView: (stage) => {
    if (stage === "rybOverlay") derm.setView("ryb");
    else if (stage === "mask") derm.setView("boundary");
    else derm.setView("report");
  },
  canView: (viewId) => (viewId === "report" && !run ? "Run Measure wound to view the planimetry report" : true),
  onViewChange: (_viewId, { showReport }) => {
    if (showReport) $("location").textContent = "";
    else refreshOverlay();
  },
  onOverlayChange: () => {
    if (input && derm.getView() !== "report") {
      refreshOverlay();
      derm.draw();
    }
  },
  getCanvasImageSize: () => (input && derm.getView() !== "report" ? { width: input.width, height: input.height } : null),
  onDraw: ({ ctx, viewport, ratio, view }) => {
    if (!input || !viewport.width || view === "report") return;
    ctx.imageSmoothingEnabled = viewport.scale < 2;
    ctx.drawImage(layers.base, viewport.x, viewport.y, viewport.drawW, viewport.drawH);
    ctx.drawImage(layers.overlay, viewport.x, viewport.y, viewport.drawW, viewport.drawH);

    if (view === "boundary" && run?.planimetry?.axes) {
      drawPrincipalAxes(ctx, run.planimetry.axes, ratio);
    }
    if (ruler) {
      drawRulerLine(
        ctx,
        ruler.p1,
        ruler.p2,
        `${ruler.referenceMm} mm (${ruler.pixelsPerMm.toFixed(2)} px/mm)`,
        ratio,
        false,
      );
    }
    if (drag?.moved) {
      const dist = Math.hypot(drag.end[0] - drag.start[0], drag.end[1] - drag.start[1]);
      drawRulerLine(ctx, drag.start, drag.end, `${dist.toFixed(1)} px`, ratio, true);
    } else if (rulerPending) {
      drawPointMarker(ctx, rulerPending, "--nd-color-primary", ratio, false);
    }
    if (seed) {
      drawPointMarker(ctx, [seed[0] + 0.5, seed[1] + 0.5], "--nd-color-warning", ratio, true);
    }
  },
  onHover: ({ fx, fy }) => {
    const pixel = imagePixel(fx, fy, input.width, input.height);
    if (!pixel) return "";
    const idx = pixel[1] * input.width + pixel[0];
    const clsName = run ? ` · ${RYB_CLASS_NAMES[run.rybLabels[idx]]}` : "";
    const scaleNote = ruler ? ` · ${ruler.pixelsPerMm.toFixed(2)} px/mm` : "";
    return `x ${pixel[0]} · y ${pixel[1]}${clsName}${scaleNote}`;
  },
  onBusyChange: (busy) => {
    // Keep file input enabled during loading so a newer file pick can supersede a pending load.
    $("imageInput").disabled = derm.isRunning();
    for (const id of [...SETTING_IDS, "referenceMm"]) $(id).disabled = busy;
    $("runButton").disabled = busy || !input;
    const toolsDisabled = busy || !input;
    $("inspectTool").disabled = toolsDisabled;
    $("rulerTool").disabled = toolsDisabled;
    $("seedTool").disabled = toolsDisabled;
    $("clearAnnotationsButton").disabled = busy || (!ruler && !seed);
    for (const id of COORD_INPUT_IDS) $(id).disabled = toolsDisabled;
    $("applySeedButton").disabled = toolsDisabled;
    $("applyRulerButton").disabled = toolsDisabled;
  },
  onExampleLoad: async (_example, { fetchFiles, assertCurrent, signal }) => {
    await loadFiles(fetchFiles(), signal, { label: "Loading example wound photo…" });
    assertCurrent();
  },
  onSingleFileLoad: (filesPromise) => loadFiles(filesPromise),
});

const { $, canvas, progress, status, reportError } = derm;

function renderWoundReport() {
  if (!run) {
    renderReport($("report"), null);
    return;
  }
  const { planimetry: p, ryb, seedFallback } = run;
  const woundDetected = p.areaPx > 0;
  const areaHeadline = p.calibrated
    ? `${formatNumber(p.areaCm2, 2)} cm² (${formatNumber(p.areaMm2, 1)} mm², ${p.areaPx} px²)`
    : `${p.areaPx} px² (uncalibrated)`;

  const ratioLabel = !woundDetected
    ? "—"
    : ryb.granulationToDevitalizedRatio !== null
      ? `${formatNumber(ryb.granulationToDevitalizedRatio, 2)} : 1`
      : ryb.classes.red.pixels > 0 ? "∞ (no devitalized)" : "—";

  renderReport($("report"), [
    {
      kind: "lead",
      text: !woundDetected
        ? "No wound bed detected · Red — · Yellow — · Black — · Unclassified —"
        : `Wound bed: ${areaHeadline} · Red ${formatPercent(ryb.classes.red.percent)} · Yellow ${formatPercent(ryb.classes.yellow.percent)} · Black ${formatPercent(ryb.classes.black.percent)} · Unclassified ${formatPercent(ryb.classes.unclassified.percent)}`,
    },
    !woundDetected
      ? {
        kind: "message",
        tone: "warning",
        text: "No wound bed detected. Adjust Sensitivity or place a seed point inside the wound bed, then run Measure wound again.",
      }
      : seedFallback
        ? {
          kind: "message",
          tone: "warning",
          text: "Placed seed fell outside all segmented components; fell back to the nearest component.",
        }
        : null,
    {
      kind: "table",
      caption: "Planimetry Geometry",
      headers: ["Metric", "Pixel / index", "Calibrated physical"],
      rows: [
        ["Calibration scale", p.calibrated ? `${formatNumber(p.pixelsPerMm, 3)} px/mm` : "Uncalibrated (0 px/mm)", ""],
        ["Area", `${p.areaPx} px²`, p.calibrated ? `${formatNumber(p.areaMm2, 2)} mm² (${formatNumber(p.areaCm2, 3)} cm²)` : "—"],
        ["Boundary perimeter", `${formatNumber(p.perimeterPx, 2)} px`, p.calibrated ? `${formatNumber(p.perimeterMm, 2)} mm` : "—"],
        ["Major length × perp. width", `${formatNumber(p.lengthPx, 1)} × ${formatNumber(p.widthPx, 1)} px`, p.calibrated ? `${formatNumber(p.lengthMm, 2)} × ${formatNumber(p.widthMm, 2)} mm` : "—"],
        ["Kundin ellipsoid area (π/4·L·W)", `${formatNumber(p.kundinAreaPx, 1)} px²`, p.calibrated ? `${formatNumber(p.kundinAreaMm2, 2)} mm² (${formatNumber(p.kundinAreaCm2, 3)} cm²)` : "—"],
        ["Circularity (4πA / P²)", woundDetected ? formatNumber(p.circularity, 3) : "—", "≤ 1.0 (circle)"],
        ["Compactness (P² / 4πA)", woundDetected ? formatNumber(p.compactness, 3) : "—", "≥ 1.0 (circle)"],
        ["Major axis orientation", woundDetected ? `${formatNumber(p.orientationDeg, 1)}°` : "—", ""],
      ],
      numericCols: [1, 2],
    },
    {
      kind: "table",
      caption: "Color-based RYB Tissue Estimates",
      headers: ["Tissue class", "Area (px²)", "Share", "Area (cm²)"],
      rows: [
        ...Object.values(ryb.classes).map((cls) => [
          cls.label,
          woundDetected ? `${cls.pixels} px²` : "—",
          formatPercent(cls.percent),
          p.calibrated && woundDetected ? `${formatNumber(cls.areaCm2, 3)} cm²` : "—",
        ]),
        [
          "Devitalized (Yellow + Black)",
          woundDetected ? `${ryb.devitalizedPx} px²` : "—",
          formatPercent(ryb.devitalizedPercent),
          p.calibrated && woundDetected ? `${formatNumber(ryb.devitalizedAreaCm2, 3)} cm²` : "—",
        ],
        ["Granulation / devitalized ratio", ratioLabel, "", ""],
      ],
      numericCols: [1, 2, 3],
    },
    {
      kind: "figure",
      caption: "Color-based RYB tissue estimates (% of segmented wound bed)",
      svg: rybStackedBarSvg(ryb),
      legendItems: RYB_CHART_SERIES.map((item) => ({
        fill: item.fill,
        text: `${item.label} (${formatPercent(ryb.classes[item.key].percent)})`,
      })),
    },
    {
      kind: "notes",
      className: "wp-disclaimer",
      text: "Research use only. Automated digital planimetry and color-based RYB estimates are heuristic approximations (not trained clinical tissue classification) and are not validated for clinical diagnosis, staging, or treatment decisions.",
    },
  ]);
}

function setTool(tool) {
  activeTool = tool;
  rulerPending = null;
  canvas.dataset.tool = tool;
  $("inspectTool").setAttribute("aria-pressed", String(tool === "inspect"));
  $("rulerTool").setAttribute("aria-pressed", String(tool === "ruler"));
  $("seedTool").setAttribute("aria-pressed", String(tool === "seed"));
  if (input && derm.getView() === "report" && tool !== "inspect") {
    derm.setView(run ? "ryb" : "image");
  }
  derm.draw();
}

function syncCoordinateInputs() {
  $("seedX").value = seed ? String(seed[0]) : "";
  $("seedY").value = seed ? String(seed[1]) : "";
  $("rulerX1").value = ruler ? String(Number(ruler.p1[0].toFixed(2))) : "";
  $("rulerY1").value = ruler ? String(Number(ruler.p1[1].toFixed(2))) : "";
  $("rulerX2").value = ruler ? String(Number(ruler.p2[0].toFixed(2))) : "";
  $("rulerY2").value = ruler ? String(Number(ruler.p2[1].toFixed(2))) : "";
}

function syncCoordinateBounds() {
  const maxX = input ? String(input.width - 1) : "";
  const maxY = input ? String(input.height - 1) : "";
  const maxRulerX = input ? String(input.width) : "";
  const maxRulerY = input ? String(input.height) : "";
  $("seedX").max = maxX;
  $("seedY").max = maxY;
  $("rulerX1").max = maxRulerX;
  $("rulerX2").max = maxRulerX;
  $("rulerY1").max = maxRulerY;
  $("rulerY2").max = maxRulerY;
}

function clearRun() {
  run = null;
  derm.clearOutputs();
  if (derm.getView() === "report") derm.setView("ryb", { force: true });
}

function invalidateRun() {
  if (!run) return;
  clearRun();
  refreshOverlay();
  derm.draw();
}

function applySeedPoint(pixel) {
  seed = pixel;
  syncCoordinateInputs();
  invalidateRun();
  derm.notifyBusy();
  derm.draw();
  status(`Seed placed at (${seed[0]}, ${seed[1]}) · click Measure wound to segment`);
}

function validateCalibratedScale(cal) {
  const { min, max } = PARAMETER_BOUNDS.pixelsPerMm;
  if (!Number.isFinite(cal.pixelsPerMm) || cal.pixelsPerMm <= min || cal.pixelsPerMm > max) {
    throw new SettingsError("pixelsPerMm", `Calibrated scale (${cal.pixelsPerMm.toFixed(1)} px/mm) must be between ${min} and ${max} px/mm.`);
  }
  return cal;
}

function applyRulerPoints(p1, p2) {
  try {
    const refMm = readReferenceMm($("referenceMm").value);
    const cal = validateCalibratedScale(calibrationFromRuler(p1, p2, refMm));
    ruler = { p1, p2, ...cal };
    rulerPending = null;
    $("pixelsPerMm").value = String(Number(cal.pixelsPerMm.toFixed(4)));
    syncCoordinateInputs();
    invalidateRun();
    derm.notifyBusy();
    derm.draw();
    status(`Calibrated: ${cal.pixelsPerMm.toFixed(2)} px/mm (${cal.pixelDist.toFixed(1)} px = ${refMm} mm)`);
  } catch (error) {
    rulerPending = null;
    derm.draw();
    reportError(error);
  }
}

$("inspectTool").onclick = () => setTool("inspect");
$("rulerTool").onclick = () => {
  setTool("ruler");
  if (input) status("Calibrate ruler: click or drag two points across the reference length");
};
$("seedTool").onclick = () => {
  setTool("seed");
  if (input) status("Place seed: click inside the wound bed");
};
$("clearAnnotationsButton").onclick = () => {
  ruler = null;
  rulerPending = null;
  seed = null;
  $("pixelsPerMm").value = "0";
  syncCoordinateInputs();
  invalidateRun();
  derm.notifyBusy();
  derm.draw();
  status("Cleared ruler calibration and seed point");
};

$("applySeedButton").onclick = () => {
  if (!input || derm.isBusy()) return;
  const x = Number($("seedX").value);
  const y = Number($("seedY").value);
  if ($("seedX").value === "" || $("seedY").value === "" || !Number.isFinite(x) || !Number.isFinite(y)) {
    status("Enter numeric seed X and Y coordinates.", true);
    return;
  }
  const pixel = imagePixel(x, y, input.width, input.height);
  if (!pixel) {
    status(`Seed must be inside 0–${input.width - 1} × 0–${input.height - 1}.`, true);
    return;
  }
  applySeedPoint(pixel);
};

$("applyRulerButton").onclick = () => {
  if (!input || derm.isBusy()) return;
  const raw = [$("rulerX1").value, $("rulerY1").value, $("rulerX2").value, $("rulerY2").value];
  const nums = raw.map(Number);
  if (raw.some((v) => v === "") || nums.some((n) => !Number.isFinite(n))) {
    status("Enter numeric coordinates for both ruler endpoints.", true);
    return;
  }
  const [x1, y1, x2, y2] = nums;
  if (x1 < 0 || x1 > input.width || x2 < 0 || x2 > input.width || y1 < 0 || y1 > input.height || y2 < 0 || y2 > input.height) {
    status(`Ruler endpoints must lie within 0–${input.width} × 0–${input.height}.`, true);
    return;
  }
  applyRulerPoints([x1, y1], [x2, y2]);
};

for (const id of SETTING_IDS) {
  const onSettingChange = () => {
    if (id === "pixelsPerMm" && (ruler || rulerPending)) {
      ruler = null;
      rulerPending = null;
      syncCoordinateInputs();
      derm.notifyBusy();
      derm.draw();
    }
    invalidateRun();
  };
  $(id).addEventListener("input", onSettingChange);
  $(id).addEventListener("change", onSettingChange);
}

const onReferenceChange = (reportInvalid) => {
  if (!ruler) return;
  invalidateRun();
  try {
    const refMm = readReferenceMm($("referenceMm").value);
    const updated = validateCalibratedScale(calibrationFromRuler(ruler.p1, ruler.p2, refMm));
    ruler = { p1: ruler.p1, p2: ruler.p2, ...updated };
    $("pixelsPerMm").value = String(Number(ruler.pixelsPerMm.toFixed(4)));
    derm.draw();
    if (reportInvalid) {
      status(`Calibrated: ${ruler.pixelsPerMm.toFixed(2)} px/mm (${ruler.pixelDist.toFixed(1)} px = ${refMm} mm)`);
    }
  } catch (error) {
    $("pixelsPerMm").value = "0";
    ruler = { p1: ruler.p1, p2: ruler.p2, pixelDist: ruler.pixelDist, pixelsPerMm: 0, referenceMm: 0 };
    derm.draw();
    if (reportInvalid) reportError(error);
  }
};
$("referenceMm").addEventListener("input", () => onReferenceChange(false));
$("referenceMm").addEventListener("change", () => onReferenceChange(true));

canvas.addEventListener("pointerdown", (event) => {
  if (!input || derm.isBusy() || event.button !== 0 || derm.getView() === "report") return;
  const pt = derm.toImageCoords(event);
  const pixel = imagePixel(pt[0], pt[1], input.width, input.height);
  if (!pixel) return;

  if (activeTool === "seed") {
    applySeedPoint(pixel);
    return;
  }

  if (activeTool === "ruler" && !drag) {
    canvas.setPointerCapture(event.pointerId);
    drag = {
      pointerId: event.pointerId,
      start: pt,
      end: pt,
      screen: [event.clientX, event.clientY],
      moved: false,
    };
  }
});

canvas.addEventListener("pointermove", (event) => {
  if (!drag || event.pointerId !== drag.pointerId || !input) return;
  const pt = derm.toImageCoords(event);
  drag.end = [
    Math.max(0, Math.min(input.width, pt[0])),
    Math.max(0, Math.min(input.height, pt[1])),
  ];
  drag.moved ||= Math.hypot(event.clientX - drag.screen[0], event.clientY - drag.screen[1]) > DRAG_PIXELS;
  if (drag.moved) derm.draw();
});

canvas.addEventListener("pointerup", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (canvas.hasPointerCapture?.(event.pointerId)) {
    canvas.releasePointerCapture(event.pointerId);
  }
  const currentDrag = drag;
  drag = null;
  if (currentDrag.moved) {
    const pt = derm.toImageCoords(event);
    const end = [
      Math.max(0, Math.min(input.width, pt[0])),
      Math.max(0, Math.min(input.height, pt[1])),
    ];
    applyRulerPoints(currentDrag.start, end);
    return;
  }
  if (!rulerPending) {
    rulerPending = currentDrag.start;
    derm.draw();
    status("First ruler point set · click the second point across the ruler");
  } else {
    applyRulerPoints(rulerPending, currentDrag.start);
  }
});

canvas.addEventListener("pointercancel", (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (canvas.hasPointerCapture?.(event.pointerId)) {
    canvas.releasePointerCapture(event.pointerId);
  }
  drag = null;
  derm.draw();
});

function formValues() {
  return Object.fromEntries(SETTING_IDS.map((id) => [id, $(id).value]));
}

function showSettings(settings) {
  for (const id of SETTING_IDS) {
    if (settings[id] !== undefined && settings[id] !== null) $(id).value = String(settings[id]);
  }
}

async function loadFiles(filesPromise, signal, { label = "Reading wound image…" } = {}) {
  const operation = derm.beginOperation(label, signal, {
    kind: "load",
    cancellable: true,
    supersedeLoad: true,
  });
  try {
    const file = await derm.resolveSingleFile(filesPromise, operation.signal);
    const decoded = await decodeBrowserRaster(file, {
      mode: "raw",
      maxBytes: MAX_IMAGE_BYTES,
      signal: operation.signal,
    });
    operation.signal.throwIfAborted();
    input = {
      file,
      width: decoded.width,
      height: decoded.height,
      format: decoded.format,
      rgba: decoded.data,
    };
    if (drag) {
      if (canvas.hasPointerCapture?.(drag.pointerId)) {
        canvas.releasePointerCapture(drag.pointerId);
      }
      drag = null;
    }
    ruler = null;
    rulerPending = null;
    seed = null;
    $("pixelsPerMm").value = "0";
    $("location").textContent = "";
    syncCoordinateInputs();
    syncCoordinateBounds();
    clearRun();
    paintLayer(layers.base, new Uint8ClampedArray(input.rgba), input.width, input.height);
    refreshOverlay();
    derm.showFileInfo(`${file.name} · ${input.width} × ${input.height} · ${input.format.toUpperCase()}`);
    setTool("inspect");
    derm.setView("ryb", { force: true });
    derm.syncCommittedFiles(file);
    progress.setProgress(0);
    status(`${file.name} loaded · click Measure wound to analyse`);
    derm.log.log(`Loaded ${file.name}: ${input.width} × ${input.height} (${input.format})`, "info", "analysis");
  } catch (error) {
    if (!operation.signal.aborted) {
      progress.reset(input ? "Ready" : "Drag and drop files");
    }
    derm.syncCommittedFiles(input?.file ?? null);
    throw error;
  } finally {
    derm.finishOperation(operation);
  }
}

async function measureWound(signal, settings) {
  if (!input) throw new Error("Load a wound photo before measuring.");
  const operation = derm.beginOperation(`Measuring ${input.file.name}…`, signal, {
    kind: "run",
    cancellable: true,
  });
  try {
    const rgbaCopy = input.rgba.slice();
    const result = await runWorkerTask(
      () => new Worker(workerUrl, { type: "module" }),
      {
        id: 1,
        type: "measure",
        rgba: rgbaCopy,
        width: input.width,
        height: input.height,
        params: settings,
        seed,
        overlayOpacity: 0.55,
      },
      {
        transfer: [rgbaCopy.buffer],
        signal: operation.signal,
        workerErrorMessage: "The wound planimetry worker failed.",
        onProgress: (value, message) => progress.setProgress(value, message),
      },
    );
    operation.signal.throwIfAborted();

    const stem = outputStem(input.file.name);
    const csvText = planimetryCsv({
      filename: input.file.name,
      width: input.width,
      height: input.height,
      planimetry: result.planimetry,
      ryb: result.ryb,
      settings,
      seed: result.seedUsed,
      seedFallback: result.seedFallback,
    });
    const provenance = buildProvenance({
      app: APP,
      input,
      settings,
      seed: result.seedUsed,
      seedFallback: result.seedFallback,
      ruler,
      threshold: result.threshold,
      otsuThreshold: result.otsuThreshold,
      planimetry: result.planimetry,
      ryb: result.ryb,
      elapsedMs: result.elapsedMs,
    });

    const files = {
      rybOverlay: {
        description: "RYB tissue overlay (PNG)",
        file: new File([result.rybPngBytes], `${stem}_wound-ryb-overlay.png`, { type: "image/png" }),
      },
      mask: {
        description: "Wound mask (PNG)",
        file: new File([result.maskPngBytes], `${stem}_wound-mask.png`, { type: "image/png" }),
      },
      planimetry: {
        description: "Planimetry table (CSV)",
        file: new File([csvText], `${stem}_wound-planimetry.csv`, { type: "text/csv" }),
      },
      provenance: {
        description: "Provenance report (JSON)",
        file: new File([`${JSON.stringify(provenance, null, 2)}\n`], `${stem}_wound-provenance.json`, { type: "application/json" }),
      },
    };

    run = { ...result, settings, files, provenance };
    derm.setOutputs(files);
    renderWoundReport();
    refreshOverlay();
    derm.draw();

    const woundDetected = result.planimetry.areaPx > 0;
    if (!woundDetected) {
      const warning = "No wound bed detected · R — / Y — / B — / U —";
      derm.log.log(`${warning} (${result.elapsedMs.toFixed(0)} ms)`, "warn", "analysis");
      progress.end(warning, { success: false });
      status(warning, true, "analysis");
    } else {
      const areaText = result.planimetry.calibrated
        ? `${result.planimetry.areaCm2.toFixed(2)} cm² (${result.planimetry.areaMm2.toFixed(1)} mm²)`
        : `${result.planimetry.areaPx} px²`;
      const summary =
        `Wound measured · ${areaText} · ` +
        `R ${result.ryb.classes.red.percent.toFixed(0)}% / ` +
        `Y ${result.ryb.classes.yellow.percent.toFixed(0)}% / ` +
        `B ${result.ryb.classes.black.percent.toFixed(0)}% / ` +
        `U ${result.ryb.classes.unclassified.percent.toFixed(0)}%`;
      derm.log.log(`${summary} (threshold ${result.threshold.toFixed(3)}, ${result.elapsedMs.toFixed(0)} ms)`, "info", "analysis");
      if (result.seedFallback) {
        derm.log.log("Placed seed fell outside all segmented components; fell back to nearest component.", "warn", "analysis");
      }
      progress.end(summary);
      status(summary);
    }

    return {
      artifacts: Object.entries(files).map(([role, { file }]) => ({ role, file })),
      provenance,
    };
  } catch (error) {
    progress.reset(input ? "Ready" : "Drag and drop files");
    throw error;
  } finally {
    derm.finishOperation(operation);
  }
}

$("runButton").addEventListener("click", () => {
  try {
    const settings = readSettings(formValues());
    void measureWound(undefined, settings).catch(reportError);
  } catch (error) {
    reportError(error);
  }
});

derm.registerAutomation({
  measure: async ({ inputs, parameters, signal }) => {
    await loadFiles(Promise.resolve(inputs.image), signal);
    const settings = readSettings({ ...formValues(), ...parameters });
    showSettings(settings);
    return measureWound(signal, settings);
  },
});

setTool("inspect");
derm.notifyBusy();

export default Object.freeze({
  workspace: derm.workspace,
  toolbar: derm.toolbar,
  log: derm.log,
  info: derm.info,
  results: derm.results,
  run: () => run,
});
