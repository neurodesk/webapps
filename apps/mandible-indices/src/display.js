// Viewer overlay builders and structured HTML report renderer for Mandible Indices.
import { formatLength } from "@neurodesk/dental-core/calibration";
import { dist2d } from "@neurodesk/dental-core/geometry2d";
import {
  APP,
  HABETS_POSITIONING_CAVEAT,
  LANDMARKS,
  LATERALITY,
  PANORAMIC_MAGNIFICATION_CAVEAT,
  REFERENCE_THRESHOLDS,
} from "./config.js";

/** Build viewer landmark list with side-distinguished labels and token colours. */
export function buildViewerLandmarks(landmarks, tokens = {}) {
  const rightColor = tokens.primary || "#22c55e";
  const leftColor = tokens.accent || "#38bdf8";
  const out = [];
  for (const spec of LANDMARKS) {
    const pt = landmarks?.[spec.id];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    out.push({
      id: spec.id,
      x: pt.x,
      y: pt.y,
      label: spec.shortLabel,
      color: spec.side === "R" ? rightColor : leftColor,
    });
  }
  return out;
}

/** Build geometric vector overlays (ramus heights, MF->border PMI rays, cortical width bars, laterality badges). */
export function buildViewerOverlays(landmarks, { width = 0, height = 0, calibration = null, run = null, tokens = {} } = {}) {
  const overlays = [];
  const rightColor = tokens.primary || "#22c55e";
  const leftColor = tokens.accent || "#38bdf8";
  const cortexColor = tokens.warning || "#f59e0b";
  const mutedColor = tokens.muted || "#94a3b8";

  if (width > 0 && height > 0) {
    // Midline guide & radiological laterality markers
    overlays.push({
      type: "segment",
      a: { x: width * 0.5, y: 12 },
      b: { x: width * 0.5, y: height - 12 },
      color: mutedColor,
      width: 1,
      dash: [5, 5],
    });
    overlays.push({
      type: "label",
      point: { x: 10, y: 20 },
      text: LATERALITY.R.label,
      color: rightColor,
    });
    overlays.push({
      type: "label",
      point: { x: Math.max(width * 0.5 + 10, width - 190), y: 20 },
      text: LATERALITY.L.label,
      color: leftColor,
    });
  }

  for (const [side, color] of [
    ["R", rightColor],
    ["L", leftColor],
  ]) {
    const co = landmarks?.[`${side}_CO`];
    const go = landmarks?.[`${side}_GO`];
    const mf = landmarks?.[`${side}_MF`];
    const mcIn = landmarks?.[`${side}_MC_IN`];
    const mcOut = landmarks?.[`${side}_MC_OUT`];

    if (co && go) {
      const lenPx = dist2d(co, go);
      overlays.push({
        type: "segment",
        a: co,
        b: go,
        color,
        width: 2,
        label: `${side} Ramus ${formatLength(lenPx, calibration, 1)}`,
      });
    }

    if (mf && mcOut) {
      overlays.push({
        type: "segment",
        a: mf,
        b: mcOut,
        color,
        width: 1.5,
        dash: [4, 3],
      });
    }

    if (mcIn && mcOut) {
      const miPx = dist2d(mcIn, mcOut);
      overlays.push({
        type: "segment",
        a: mcIn,
        b: mcOut,
        color: cortexColor,
        width: 3,
        label: `${side} MI ${formatLength(miPx, calibration, 2)}`,
      });
    }

    // Show sampled cortical profile ray extent if available from last run
    const profile = run?.profiles?.[side];
    if (profile && profile.samples?.length >= 2) {
      const first = profile.samples[0];
      const last = profile.samples[profile.samples.length - 1];
      overlays.push({
        type: "segment",
        a: { x: first.x, y: first.y },
        b: { x: last.x, y: last.y },
        color: mutedColor,
        width: 1,
        dash: [2, 3],
      });
    }
  }

  return overlays;
}

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const label of header) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = doc.createElement("tbody");
  for (const { cells, flag } of rows) {
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
    cells.forEach((text, index) => {
      const td = doc.createElement("td");
      if (numeric.includes(index)) td.className = "nd-numeric";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  wrapper.append(table);
  return wrapper;
}

function formatNum(value, decimals = 2, suffix = "") {
  if (!Number.isFinite(value)) return "—";
  return `${value.toFixed(decimals)}${suffix}`;
}

/** Build a token-styled SVG intensity profile plot for one side's perpendicular cortical scan. */
export function corticalProfileSvg(profile, title) {
  if (!profile || !profile.samples?.length) return "";
  const w = 320;
  const h = 150;
  const padL = 34;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const samples = profile.samples;
  const tMin = samples[0].t;
  const tMax = Math.max(tMin + 1, samples[samples.length - 1].t);
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const s of samples) {
    if (s.value < vMin) vMin = s.value;
    if (s.value > vMax) vMax = s.value;
  }
  const vSpan = Math.max(1, vMax - vMin);

  const toX = (t) => padL + ((t - tMin) / (tMax - tMin)) * plotW;
  const toY = (v) => padT + (1 - (v - vMin) / vSpan) * plotH;

  const points = samples.map((s) => `${toX(s.t).toFixed(1)},${toY(s.smoothed).toFixed(1)}`).join(" ");
  const band = profile.detectedBand;
  let bandRect = "";
  let edgeLines = "";
  if (band?.detected) {
    const x1 = toX(band.tInner);
    const x2 = toX(band.tOuter);
    bandRect = `<rect class="nd-chart-band-inner" x="${x1.toFixed(1)}" y="${padT}" width="${Math.max(1, x2 - x1).toFixed(1)}" height="${plotH}" />`;
    edgeLines = [
      `<line class="nd-chart-level" x1="${x1.toFixed(1)}" y1="${padT}" x2="${x1.toFixed(1)}" y2="${padT + plotH}" />`,
      `<line class="nd-chart-level" x1="${x2.toFixed(1)}" y1="${padT}" x2="${x2.toFixed(1)}" y2="${padT + plotH}" />`,
    ].join("");
  }

  return [
    `<svg class="nd-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${title}">`,
    `<line class="nd-chart-axis" x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" />`,
    `<line class="nd-chart-axis" x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" />`,
    bandRect,
    edgeLines,
    `<polyline class="nd-chart-median" points="${points}" />`,
    `<text x="${padL}" y="${h - 6}" text-anchor="start">MF (0 px)</text>`,
    `<text x="${padL + plotW}" y="${h - 6}" text-anchor="end">${tMax.toFixed(0)} px</text>`,
    `<text x="${padL - 4}" y="${padT + 4}" text-anchor="end">${vMax.toFixed(0)}</text>`,
    `<text x="${padL - 4}" y="${padT + plotH}" text-anchor="end">${vMin.toFixed(0)}</text>`,
    "</svg>",
  ].join("");
}

/** Populate `#report` with structured bilateral radiomorphometric tables, profiles, and caveats. */
export function renderMandibleReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { summary, mci, calibration, refinement, profiles } = run;
  const unit = summary.unit;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = APP.disclaimer;

  stack.append(warning);
  for (const msg of run.warnings ?? []) {
    const warnEl = doc.createElement("p");
    warnEl.className = "nd-message warning";
    warnEl.textContent = msg;
    stack.append(warnEl);
  }

  const caveat = doc.createElement("p");
  caveat.className = "nd-message info";
  caveat.textContent = PANORAMIC_MAGNIFICATION_CAVEAT;

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  const rMi = formatNum(summary.right.mentalIndex, 2, ` ${unit}`);
  const lMi = formatNum(summary.left.mentalIndex, 2, ` ${unit}`);
  const habetsTxt =
    summary.bilateral.habetsSignedPct !== null
      ? `${summary.bilateral.habetsSignedPct >= 0 ? "+" : ""}${summary.bilateral.habetsSignedPct.toFixed(2)}% (|${summary.bilateral.habetsAbsPct.toFixed(2)}%|)`
      : "—";
  lead.textContent = `Mental Index: ${LATERALITY.R.label} ${rMi} · ${LATERALITY.L.label} ${lMi} · Ramus height asymmetry (Co–Go, Habets-type index) ${habetsTxt}`;

  const miRefNote = (sideData) => {
    if (sideData.mentalIndex === null) return "Missing landmarks";
    if (!summary.calibrated) return "Uncalibrated (px only; ~3.0 mm reference requires vertical scale)";
    return sideData.below3mmRef
      ? `Below ${REFERENCE_THRESHOLDS.mentalIndexMm.toFixed(1)} mm research screening threshold (Klemetti/Ledgerton/Taguchi)`
      : `≥ ${REFERENCE_THRESHOLDS.mentalIndexMm.toFixed(1)} mm research screening threshold (Klemetti/Ledgerton/Taguchi)`;
  };

  const corticalTable = makeTable(
    doc,
    `Bilateral mandibular cortical indices (${inputName})`,
    ["Index", LATERALITY.R.label, LATERALITY.L.label, "Bilateral / Reference"],
    [
      {
        cells: [
          "Mental Index / MCW",
          formatNum(summary.right.mentalIndex, 2, ` ${unit}`),
          formatNum(summary.left.mentalIndex, 2, ` ${unit}`),
          `Mean ${formatNum(summary.bilateral.meanMentalIndex, 2, ` ${unit}`)} · Ref ~3.0 mm (calibrated)`,
        ],
        flag: summary.calibrated && (summary.right.below3mmRef || summary.left.below3mmRef) ? "below-ref" : undefined,
      },
      {
        cells: [
          "Mental Index (pixels)",
          formatNum(summary.right.mentalIndexPx, 1, " px"),
          formatNum(summary.left.mentalIndexPx, 1, " px"),
          calibration.note || "Uncalibrated",
        ],
      },
      {
        cells: [
          "Panoramic Mandibular Index (PMI)",
          formatNum(summary.right.pmi, 3),
          formatNum(summary.left.pmi, 3),
          `Mean ${formatNum(summary.bilateral.meanPmi, 3)} (dimensionless, calibration-independent)`,
        ],
      },
      {
        cells: [
          "Mental foramen to inferior border",
          formatNum(summary.right.mfToBorder, 2, ` ${unit}`),
          formatNum(summary.left.mfToBorder, 2, ` ${unit}`),
          "PMI denominator |MC_OUT − MF|",
        ],
      },
      {
        cells: [
          "Klemetti MCI class",
          mci.R.label,
          mci.L.label,
          "Klemetti et al. 1994 (user-selected qualitative class)",
        ],
      },
      {
        cells: [
          "Cortical width reference note",
          miRefNote(summary.right),
          miRefNote(summary.left),
          refinement.enabled ? "Auto-refined via gradient extrema" : "Manual landmark positions preserved",
        ],
      },
    ],
    { numeric: [1, 2] },
  );

  const habetsFlag = summary.bilateral.exceedsHabets3Pct ? "asymmetric" : undefined;
  const habetsNote =
    summary.bilateral.habetsAbsPct === null
      ? "Place R_CO, R_GO, L_CO, L_GO"
      : summary.bilateral.exceedsHabets3Pct
        ? `Exceeds ${REFERENCE_THRESHOLDS.habetsAsymmetryPct}% symmetry reference (> 3%); ${HABETS_POSITIONING_CAVEAT}`
        : `Within ${REFERENCE_THRESHOLDS.habetsAsymmetryPct}% symmetry reference (≤ 3%); ${HABETS_POSITIONING_CAVEAT}`;

  const ramusTable = makeTable(
    doc,
    "Ramus height (Co–Go) & Ramus height asymmetry (Co–Go, Habets-type index; formula: Habets et al. 1988)",
    ["Measurement", "Value", "Units / Pixels", "Reference / Interpretation"],
    [
      {
        cells: [
          `Ramus height (Co–Go) — ${LATERALITY.R.label}`,
          formatNum(summary.right.ramusHeight, 2, ` ${unit}`),
          formatNum(summary.right.ramusHeightPx, 1, " px"),
          "|R_CO − R_GO|",
        ],
      },
      {
        cells: [
          `Ramus height (Co–Go) — ${LATERALITY.L.label}`,
          formatNum(summary.left.ramusHeight, 2, ` ${unit}`),
          formatNum(summary.left.ramusHeightPx, 1, " px"),
          "|L_CO − L_GO|",
        ],
      },
      {
        cells: [
          "Ramus height asymmetry (Co–Go, Habets-type index) — Signed",
          summary.bilateral.habetsSignedPct !== null
            ? `${summary.bilateral.habetsSignedPct >= 0 ? "+" : ""}${summary.bilateral.habetsSignedPct.toFixed(2)}%`
            : "—",
          "%",
          "100 · (R − L) / (R + L) (+ indicates Right > Left; − indicates Left > Right)",
        ],
        flag: habetsFlag,
      },
      {
        cells: [
          "Ramus height asymmetry (Co–Go, Habets-type index) — Absolute",
          formatNum(summary.bilateral.habetsAbsPct, 2, "%"),
          "%",
          habetsNote,
        ],
        flag: habetsFlag,
      },
    ],
    { numeric: [1, 2] },
  );

  const chartGrid = doc.createElement("div");
  chartGrid.className = "nd-chart-grid";
  for (const side of ["R", "L"]) {
    const profile = profiles?.[side];
    if (!profile) continue;
    const figure = doc.createElement("figure");
    figure.className = "nd-chart-figure";
    const cap = doc.createElement("figcaption");
    const det = profile.detectedBand;
    const detLabel = det?.detected
      ? `Detected cortex band: ${det.widthPx.toFixed(1)} px (t=${det.tInner.toFixed(1)}–${det.tOuter.toFixed(1)} px)`
      : `Gradient band: ${det?.reason || "not detected"}`;
    cap.textContent = `${LATERALITY[side].label} profile · ${detLabel}`;
    figure.append(cap);
    figure.insertAdjacentHTML("beforeend", corticalProfileSvg(profile, `${LATERALITY[side].label} cortical intensity profile`));
    chartGrid.append(figure);
  }

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Radiological convention: Patient Right = Image Left (x < width/2), Patient Left = Image Right (x > width/2). Straight-line Co–Go ramus height uses the Habets et al. (1988) asymmetry index formula 100·(R−L)/(R+L) %; panoramic head positioning variation alone can introduce up to ~6% vertical asymmetry. References: Ledgerton et al. 1999, Klemetti et al. 1994 & Taguchi et al. 2006 (MI/MCW ~3.0 mm research screening threshold), Benson et al. 1991 (PMI), Klemetti et al. 1994 (MCI C1–C3), Habets et al. 1988 (asymmetry index formula).";

  stack.append(caveat, lead, corticalTable, ramusTable);
  if (chartGrid.childElementCount > 0) stack.append(chartGrid);
  stack.append(notes);
  container.replaceChildren(stack);
}
