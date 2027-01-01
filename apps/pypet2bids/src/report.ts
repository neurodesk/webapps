/**
 * Renders the PET-BIDS conversion report inside `.nd-viewer-report`:
 * volume metrics, theme-aware Time-Activity Curve (TAC) & blood radioactivity
 * canvas charts with legends, frame timing table, BIDS PET schema checklist,
 * explicit validation & blood issues, and formatted JSON preview.
 */

import type { BloodConversionResult } from "./core/blood.ts";
import type { NiftiSummary } from "./core/nifti-stats.ts";
import type { SidecarValidationReport } from "./core/pet-metadata.ts";

export interface PetReportData {
  sourceKind: "dicom" | "ecat7";
  petStem: string;
  niftiFilename: string;
  niftiSummary: NiftiSummary;
  sidecar: Record<string, unknown>;
  validation: SidecarValidationReport;
  warnings: string[];
  blood?: BloodConversionResult | null;
}

interface ChartSeries {
  label: string;
  xs: number[];
  ys: number[];
  token: string;
  dashed?: boolean;
}

interface ChartSpec {
  canvas: HTMLCanvasElement;
  series: ChartSeries[];
  xLabel: string;
  yLabel: string;
}

const activeCharts: ChartSpec[] = [];
let themeObserver: MutationObserver | null = null;

function ensureThemeObserver(): void {
  if (themeObserver || typeof MutationObserver !== "function") return;
  themeObserver = new MutationObserver(() => {
    for (const chart of activeCharts) {
      if (chart.canvas.isConnected) {
        drawLineChart(chart.canvas, chart.series, chart.xLabel, chart.yLabel);
      }
    }
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-neurodesk-theme", "data-neurodesk-brand"],
  });
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fmtNum(v: number | null, digits = 4): string {
  if (v === null || !Number.isFinite(v)) return "—";
  if (v === 0) return "0";
  const abs = Math.abs(v);
  if (abs >= 1e4 || abs < 1e-3) return v.toExponential(3);
  return Number(v.toPrecision(digits)).toString();
}

function fmtValue(v: unknown): string {
  if (v === undefined || v === null || v === "") return "—";
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    if (v.length <= 4) return JSON.stringify(v);
    return `[${v.slice(0, 3).map((x) => (typeof x === "number" ? fmtNum(x, 3) : String(x))).join(", ")}, … (${v.length})]`;
  }
  if (typeof v === "number") return fmtNum(v, 5);
  return String(v);
}

function resolveCssToken(
  styles: CSSStyleDeclaration,
  token: string,
  fallbackToken: string,
): string {
  const v = styles.getPropertyValue(token).trim();
  if (v) return v;
  const f = styles.getPropertyValue(fallbackToken).trim();
  if (f) return f;
  return getComputedStyle(document.body).color || "CanvasText";
}

function drawLineChart(
  canvas: HTMLCanvasElement,
  series: ChartSeries[],
  xLabel: string,
  yLabel: string,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const styles = getComputedStyle(document.documentElement);
  const bg = resolveCssToken(styles, "--nd-color-surface", "--nd-color-bg");
  const text = resolveCssToken(styles, "--nd-color-text", "--nd-color-text-primary");
  const muted = resolveCssToken(styles, "--nd-color-text-muted", "--nd-color-text");
  const border = resolveCssToken(styles, "--nd-color-border", "--nd-color-text-muted");

  const width = canvas.width;
  const height = canvas.height;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  const padL = 62;
  const padR = 20;
  const padT = 26;
  const padB = 38;
  const plotW = Math.max(10, width - padL - padR);
  const plotH = Math.max(10, height - padT - padB);

  const allX = series.flatMap((s) => s.xs).filter(Number.isFinite);
  const allY = series.flatMap((s) => s.ys).filter(Number.isFinite);
  if (allX.length === 0 || allY.length === 0) return;

  let minX = Math.min(...allX);
  let maxX = Math.max(...allX);
  if (maxX <= minX) {
    minX = Math.max(0, minX - 1);
    maxX = minX + 2;
  }
  let minY = Math.min(0, ...allY);
  let maxY = Math.max(...allY);
  if (maxY <= minY) maxY = minY + 1;

  const mapX = (x: number) => padL + ((x - minX) / (maxX - minX)) * plotW;
  const mapY = (y: number) => padT + plotH - ((y - minY) / (maxY - minY)) * plotH;

  // Axes
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT);
  ctx.lineTo(padL, padT + plotH);
  ctx.lineTo(padL + plotW, padT + plotH);
  ctx.stroke();

  ctx.fillStyle = muted;
  ctx.font = "11px Inter, system-ui, sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let i = 0; i <= 4; i += 1) {
    const val = minY + ((maxY - minY) * i) / 4;
    ctx.fillText(fmtNum(val, 3), padL - 6, mapY(val));
  }

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (let i = 0; i <= 4; i += 1) {
    const val = minX + ((maxX - minX) * i) / 4;
    ctx.fillText(fmtNum(val, 3), mapX(val), padT + plotH + 6);
  }

  ctx.fillStyle = text;
  ctx.textAlign = "center";
  ctx.fillText(xLabel, padL + plotW / 2, height - 14);

  ctx.save();
  ctx.translate(14, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(yLabel, 0, 0);
  ctx.restore();

  // Top-right drawn legend with swatches & labels
  let legendX = padL;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (const s of series) {
    const color = resolveCssToken(styles, s.token, "--nd-color-primary");
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash(s.dashed ? [5, 3] : []);
    ctx.beginPath();
    ctx.moveTo(legendX, 11);
    ctx.lineTo(legendX + 14, 11);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(legendX + 7, 11, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = text;
    ctx.fillText(s.label, legendX + 20, 11);
    legendX += Math.ceil(ctx.measureText(s.label).width) + 34;
  }

  // Plot curves
  for (const s of series) {
    const color = resolveCssToken(styles, s.token, "--nd-color-primary");
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash(s.dashed ? [5, 3] : []);
    if (s.xs.length > 1) {
      ctx.beginPath();
      for (let i = 0; i < s.xs.length; i += 1) {
        const px = mapX(s.xs[i]);
        const py = mapY(s.ys[i]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    for (let i = 0; i < s.xs.length; i += 1) {
      const px = mapX(s.xs[i]);
      const py = mapY(s.ys[i]);
      ctx.beginPath();
      ctx.arc(px, py, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export function renderPetReport(container: HTMLElement, data: PetReportData): void {
  activeCharts.length = 0;
  ensureThemeObserver();
  container.replaceChildren();
  const stack = el("div", "nd-report-stack");

  const { niftiSummary, sidecar, validation, blood } = data;
  const [nx, ny, nz, nt] = niftiSummary.dims;
  const [vx, vy, vz] = niftiSummary.zooms;
  const units = typeof sidecar.Units === "string" && sidecar.Units ? sidecar.Units : "a.u.";
  const errorCount = validation.issues.filter((i) => i.severity === "error").length;

  const summaryStatus = el(
    "p",
    validation.valid ? "nd-message success" : "nd-message warning",
    validation.valid
      ? `BIDS PET sidecar valid (${validation.mandatoryPresent}/${validation.mandatoryTotal} mandatory, ${validation.recommendedPresent}/${validation.recommendedTotal} recommended).`
      : `Converted ${data.petStem}: ${validation.mandatoryPresent}/${validation.mandatoryTotal} mandatory fields present, ${errorCount} BIDS validation error(s) — see checklist and issues below.`,
  );
  stack.append(summaryStatus);

  // Explicit validation issues table (structural errors, invalid types/clocks, warnings)
  const nonMissingIssues = validation.issues.filter(
    (issue) => !issue.message.includes("is mandatory in BIDS PET and missing") && !issue.message.includes("present but empty or null"),
  );
  if (nonMissingIssues.length > 0) {
    const issueWrap = el("div", "nd-table-scroll");
    const issueTable = el("table", "nd-data-table nd-wrap-words");
    issueTable.append(el("caption", undefined, "BIDS PET schema & structural validation issues"));
    const iHead = el("thead");
    const iHr = el("tr");
    for (const col of ["Severity", "Field", "Detail"]) iHr.append(el("th", undefined, col));
    iHead.append(iHr);
    const iBody = el("tbody");
    for (const issue of nonMissingIssues) {
      const tr = el("tr");
      tr.dataset.flag = issue.severity === "error" ? "error" : "warning";
      tr.append(
        el("td", undefined, issue.severity.toUpperCase()),
        el("td", undefined, issue.field),
        el("td", undefined, issue.message),
      );
      iBody.append(tr);
    }
    issueTable.append(iHead, iBody);
    issueWrap.append(issueTable);
    stack.append(issueWrap);
  }

  // Volume & Scanner Summary table
  const overviewWrap = el("div", "nd-table-scroll");
  const overviewTable = el("table", "nd-data-table nd-wrap-words");
  overviewTable.append(el("caption", undefined, "Converted PET volume & acquisition summary"));
  const overviewBody = el("tbody");
  const overviewRows: Array<[string, string]> = [
    ["Input format", data.sourceKind === "ecat7" ? "Siemens ECAT 7" : "PET DICOM (dcm2niix)"],
    ["Output NIfTI", data.niftiFilename],
    ["Matrix dimensions", `${nx} × ${ny} × ${nz}${nt > 1 ? ` × ${nt} frames` : " (3D static)"}`],
    ["Voxel spacing (mm)", `${fmtNum(vx, 4)} × ${fmtNum(vy, 4)} × ${fmtNum(vz, 4)}`],
    ["Intensity range", `${fmtNum(niftiSummary.min, 4)} to ${fmtNum(niftiSummary.max, 4)} ${units} (mean ${fmtNum(niftiSummary.mean, 4)})`],
    ["Scanner", `${fmtValue(sidecar.Manufacturer)} ${fmtValue(sidecar.ManufacturersModelName)}`.trim()],
    ["Radiotracer", `${fmtValue(sidecar.TracerName)} (${fmtValue(sidecar.TracerRadionuclide)})`],
    ["Injected radioactivity", sidecar.InjectedRadioactivity !== undefined && sidecar.InjectedRadioactivity !== "" ? `${fmtValue(sidecar.InjectedRadioactivity)} ${fmtValue(sidecar.InjectedRadioactivityUnits)}` : "—"],
    ["TimeZero / ScanStart", `${fmtValue(sidecar.TimeZero)} / ${fmtValue(sidecar.ScanStart)} s`],
    ["Reconstruction", fmtValue(sidecar.ReconMethodName)],
  ];
  for (const [k, v] of overviewRows) {
    const tr = el("tr");
    tr.append(el("th", undefined, k), el("td", undefined, v));
    overviewBody.append(tr);
  }
  overviewTable.append(overviewBody);
  overviewWrap.append(overviewTable);
  stack.append(overviewWrap);

  // Time-Activity Summary chart + optional Blood chart
  const hasRealTiming = niftiSummary.frames.every((f) => f.midSec !== null);
  const xs = niftiSummary.frames.map((f) => (hasRealTiming ? f.midSec! : f.frameIndex + 1));
  const chartGrid = el("div", "nd-chart-grid");

  const tacFigure = el("figure", "nd-chart-figure");
  const tacCanvas = el("canvas", "nd-chart") as HTMLCanvasElement;
  tacCanvas.width = 560;
  tacCanvas.height = 228;
  tacCanvas.setAttribute("aria-label", "PET frame time-activity summary chart");
  const tacSeries: ChartSeries[] = [
    {
      label: "Positive-voxel mean",
      xs,
      ys: niftiSummary.frames.map((f) => f.positiveMean),
      token: "--nd-color-primary",
    },
    {
      label: "95th percentile",
      xs,
      ys: niftiSummary.frames.map((f) => f.p95Activity),
      token: "--nd-color-warning",
      dashed: true,
    },
  ];
  const tacXLabel = hasRealTiming ? "Mid-frame time (s)" : "Frame index";
  drawLineChart(tacCanvas, tacSeries, tacXLabel, `Activity (${units})`);
  activeCharts.push({ canvas: tacCanvas, series: tacSeries, xLabel: tacXLabel, yLabel: `Activity (${units})` });
  tacFigure.append(
    tacCanvas,
    el(
      "figcaption",
      "nd-chart-legend",
      `Time-activity summary across ${niftiSummary.frames.length} frame(s): solid = positive-voxel mean, dashed = 95th percentile (${units}).`,
    ),
  );
  chartGrid.append(tacFigure);

  if (blood && blood.curve.length > 0) {
    const bloodFig = el("figure", "nd-chart-figure");
    const bloodCanvas = el("canvas", "nd-chart") as HTMLCanvasElement;
    bloodCanvas.width = 560;
    bloodCanvas.height = 228;
    bloodCanvas.setAttribute("aria-label", "Blood radioactivity curve chart");
    const bloodSeries: ChartSeries[] = [];
    const wbPts = blood.curve.filter((p) => p.wholeBlood !== undefined);
    if (wbPts.length > 0) {
      bloodSeries.push({
        label: "Whole blood",
        xs: wbPts.map((p) => p.time),
        ys: wbPts.map((p) => p.wholeBlood!),
        token: "--nd-color-primary",
      });
    }
    const plPts = blood.curve.filter((p) => p.plasma !== undefined);
    if (plPts.length > 0) {
      bloodSeries.push({
        label: "Plasma",
        xs: plPts.map((p) => p.time),
        ys: plPts.map((p) => p.plasma!),
        token: "--nd-color-info",
        dashed: true,
      });
    }
    if (bloodSeries.length === 0) {
      const pfPts = blood.curve.filter((p) => p.parentFraction !== undefined);
      bloodSeries.push({
        label: "Parent fraction",
        xs: pfPts.map((p) => p.time),
        ys: pfPts.map((p) => p.parentFraction!),
        token: "--nd-color-warning",
      });
    }
    const bloodYLabel = bloodSeries[0]?.label === "Parent fraction" ? "Parent fraction" : `Blood (${blood.units})`;
    drawLineChart(bloodCanvas, bloodSeries, "Time (s)", bloodYLabel);
    activeCharts.push({ canvas: bloodCanvas, series: bloodSeries, xLabel: "Time (s)", yLabel: bloodYLabel });
    bloodFig.append(
      bloodCanvas,
      el(
        "figcaption",
        "nd-chart-legend",
        `Blood curve (${blood.recordingType}, ${blood.rows.length} samples, ${blood.units}).`,
      ),
    );
    chartGrid.append(bloodFig);
  }
  stack.append(chartGrid);

  // Frame timing table
  const frameWrap = el("div", "nd-table-scroll");
  const frameTable = el("table", "nd-data-table nd-wrap-words");
  frameTable.append(el("caption", undefined, "Frame timing & activity summary"));
  const fHead = el("thead");
  const fHr = el("tr");
  for (const col of ["Frame", "Start (s)", "Duration (s)", "Mean", "Positive mean", "P95", "Max"]) {
    fHr.append(el("th", undefined, col));
  }
  fHead.append(fHr);
  const fBody = el("tbody");
  for (const f of niftiSummary.frames) {
    const tr = el("tr");
    tr.append(
      el("td", undefined, String(f.frameIndex + 1)),
      el("td", undefined, fmtNum(f.startSec, 5)),
      el("td", undefined, fmtNum(f.durationSec, 5)),
      el("td", undefined, fmtNum(f.meanActivity, 4)),
      el("td", undefined, fmtNum(f.positiveMean, 4)),
      el("td", undefined, fmtNum(f.p95Activity, 4)),
      el("td", undefined, fmtNum(f.maxActivity, 4)),
    );
    fBody.append(tr);
  }
  frameTable.append(fHead, fBody);
  frameWrap.append(frameTable);
  stack.append(frameWrap);

  // BIDS PET Mandatory Schema Checklist
  const checkWrap = el("div", "nd-table-scroll");
  const checkTable = el("table", "nd-data-table nd-wrap-words");
  checkTable.append(el("caption", undefined, "BIDS PET mandatory metadata checklist"));
  const cHead = el("thead");
  const cHr = el("tr");
  for (const col of ["Field", "Status", "Value"]) {
    cHr.append(el("th", undefined, col));
  }
  cHead.append(cHr);
  const cBody = el("tbody");
  const fieldErrors = new Map<string, string>();
  for (const issue of validation.issues) {
    if (issue.severity === "error" && !fieldErrors.has(issue.field)) {
      fieldErrors.set(issue.field, issue.message);
    }
  }
  for (const field of validation.fields.filter((f) => f.level === "mandatory")) {
    const tr = el("tr");
    const err = fieldErrors.get(field.field);
    if (!field.populated || err) tr.dataset.flag = err && field.populated ? "error" : "warning";
    tr.append(
      el("td", undefined, field.field),
      el("td", undefined, !field.populated ? "Missing" : err ? "Invalid" : "OK"),
      el("td", undefined, fmtValue(field.value)),
    );
    cBody.append(tr);
  }
  checkTable.append(cHead, cBody);
  checkWrap.append(checkTable);
  stack.append(checkWrap);

  // Blood validation summary & explicit issues (including warnings when valid=true)
  if (blood) {
    const hasBloodIssues = blood.issues.length > 0;
    const bMsg = el(
      "p",
      blood.valid && !hasBloodIssues ? "nd-message success" : "nd-message warning",
      blood.valid && !hasBloodIssues
        ? `Blood TSV/JSON valid (${blood.recordingType}, ${blood.rows.length} rows, columns: ${blood.columns.join(", ")}).`
        : `Blood validation (${blood.recordingType}, ${blood.rows.length} rows): ${blood.issues.map((i) => `[${i.severity.toUpperCase()} ${i.field}] ${i.message}`).join(" ")}`,
    );
    stack.append(bMsg);
  }

  if (data.warnings.length > 0) {
    stack.append(
      el("p", "nd-message warning", `Notes: ${data.warnings.join(" ")}`),
    );
  }

  const jsonDetails = el("details", "nd-sidebar-section");
  jsonDetails.append(el("summary", "nd-section-title", "PET-BIDS sidecar JSON"));
  const jsonContent = el("div", "nd-section-content");
  const pre = el("pre", "nd-command", JSON.stringify(sidecar, null, 2));
  jsonContent.append(pre);
  jsonDetails.append(jsonContent);
  stack.append(jsonDetails);

  container.append(stack);
}
