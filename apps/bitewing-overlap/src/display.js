// Interactive canvas landmark/overlay builders and HTML report renderer for Bitewing Contact Overlap.
import { formatLength, formatTooth, isCalibrated } from "@neurodesk/dental-core";
import { analyzeContact } from "./core/overlap.js";

const GRADE_COLORS = Object.freeze({
  open: "#22c55e",
  minimal: "#38bdf8",
  moderate: "#f59e0b",
  severe: "#ef4444",
  invalid: "#94a3b8",
});

const TOOTH_A_COLOR = "#38bdf8";
const TOOTH_B_COLOR = "#a78bfa";
const RULER_COLOR = "#eab308";

function addTick(overlays, pt, normal, halfLen, color, width = 1.5) {
  overlays.push({
    type: "segment",
    a: { x: pt.x - normal.x * halfLen, y: pt.y - normal.y * halfLen },
    b: { x: pt.x + normal.x * halfLen, y: pt.y + normal.y * halfLen },
    color,
    width,
  });
}

/** Build draggable canvas landmarks for all contacts and optional calibration bar. */
export function buildViewerLandmarks(
  contacts,
  { activeContactId = null, showRuler = false, ruler = null, notation = "fdi" } = {},
) {
  const landmarks = [];
  for (const contact of contacts) {
    const labelA = formatTooth(contact.toothAFdi, notation);
    const labelB = formatTooth(contact.toothBFdi, notation);
    const selected = contact.id === activeContactId;
    landmarks.push(
      {
        id: `${contact.id}:aLeft`,
        x: contact.aLeft.x,
        y: contact.aLeft.y,
        label: selected ? `${labelA} L` : "",
        color: TOOTH_A_COLOR,
      },
      {
        id: `${contact.id}:aRight`,
        x: contact.aRight.x,
        y: contact.aRight.y,
        label: selected ? `${labelA} R` : "",
        color: TOOTH_A_COLOR,
      },
      {
        id: `${contact.id}:bLeft`,
        x: contact.bLeft.x,
        y: contact.bLeft.y,
        label: selected ? `${labelB} L` : "",
        color: TOOTH_B_COLOR,
      },
      {
        id: `${contact.id}:bRight`,
        x: contact.bRight.x,
        y: contact.bRight.y,
        label: selected ? `${labelB} R` : "",
        color: TOOTH_B_COLOR,
      },
    );
  }

  if (showRuler && ruler?.p1 && ruler?.p2) {
    landmarks.push(
      { id: "ruler:p1", x: ruler.p1.x, y: ruler.p1.y, label: "CAL 1", color: RULER_COLOR },
      { id: "ruler:p2", x: ruler.p2.x, y: ruler.p2.y, label: "CAL 2", color: RULER_COLOR },
    );
  }

  return landmarks;
}

/** Build vector overlays highlighting each crown span, shaded overlap bands, and badges. */
export function buildViewerOverlays(
  contacts,
  analysisResult,
  {
    activeContactId = null,
    showRuler = false,
    ruler = null,
    rulerPlaced = true,
    calibration = null,
    axisMode = "local",
    notation = "fdi",
    bandHalfPx = 12,
  } = {},
) {
  const overlays = [];
  const analyzedById = new Map((analysisResult?.contacts || []).map((item) => [item.id, item]));

  for (const contact of contacts) {
    const item =
      analyzedById.get(contact.id) ||
      analyzeContact(contact, {
        calibration,
        axisMode,
        notation,
        bandHalfPx,
      });

    const isSelected = contact.id === activeContactId;
    const lineWidth = isSelected ? 2.5 : 1.8;
    const gradeColor = GRADE_COLORS[item.grade] || GRADE_COLORS.open;
    const { frame, overlapPolygon, gapSegment, labelPoint, effectiveBandHalf } = item.geometry;
    const tickHalf = Math.max(6, Math.min(12, effectiveBandHalf));

    // Crown A proximal span + perpendicular end brackets
    overlays.push({
      type: "segment",
      a: contact.aLeft,
      b: contact.aRight,
      color: TOOTH_A_COLOR,
      width: lineWidth,
    });
    addTick(overlays, contact.aLeft, frame.normal, tickHalf, TOOTH_A_COLOR, lineWidth);
    addTick(overlays, contact.aRight, frame.normal, tickHalf, TOOTH_A_COLOR, lineWidth);

    // Crown B proximal span + perpendicular end brackets
    overlays.push({
      type: "segment",
      a: contact.bLeft,
      b: contact.bRight,
      color: TOOTH_B_COLOR,
      width: lineWidth,
    });
    addTick(overlays, contact.bLeft, frame.normal, tickHalf, TOOTH_B_COLOR, lineWidth);
    addTick(overlays, contact.bRight, frame.normal, tickHalf, TOOTH_B_COLOR, lineWidth);

    // Shaded overlap band or open-contact gap indicator
    if (overlapPolygon) {
      overlays.push({
        type: "polyline",
        points: overlapPolygon,
        closed: true,
        color: gradeColor,
        fill: gradeColor,
        fillAlpha: 0.34,
        width: isSelected ? 2.2 : 1.7,
      });
    } else if (gapSegment) {
      overlays.push({
        type: "segment",
        a: gapSegment.a,
        b: gapSegment.b,
        color: gradeColor,
        dash: [4, 3],
        width: 2,
      });
    }

    // Concise badge for this contact pair
    const valueText =
      item.grade === "invalid"
        ? "Invalid · collapsed crown span"
        : item.overlapPx > 1e-6
          ? `${formatLength(item.overlapPx, calibration, 2)} (${item.normalizedByMinPct.toFixed(1)}%) ${item.gradeLabel}`
          : `Open · ${formatLength(item.gapPx, calibration, 2)} gap`;
    overlays.push({
      type: "label",
      point: labelPoint,
      text: `${item.pairLabel}: ${valueText}`,
      color: gradeColor,
    });
  }

  if (showRuler && ruler?.p1 && ruler?.p2) {
    const pxLen = Math.hypot(ruler.p2.x - ruler.p1.x, ruler.p2.y - ruler.p1.y);
    overlays.push({
      type: "segment",
      a: ruler.p1,
      b: ruler.p2,
      color: RULER_COLOR,
      width: 2.2,
      dash: [6, 3],
      label: rulerPlaced && calibration?.kind === "ruler" && isCalibrated(calibration)
        ? `${calibration.referenceMm} mm (${pxLen.toFixed(1)} px)`
        : `Calibration bar (${pxLen.toFixed(1)} px, ${rulerPlaced ? "inactive" : "not placed"})`,
    });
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

function fmtSpan(px, mm, calibrated) {
  if (calibrated && Number.isFinite(mm)) {
    return `${mm.toFixed(2)} mm (${px.toFixed(1)} px)`;
  }
  return `${px.toFixed(1)} px`;
}

/** Populate `#report` with structured interproximal contact overlap tables and QC notes. */
export function renderOverlapReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { summary, contacts, calibration, calibrated } = run;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = run.disclaimer;

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  const maxText = calibrated && summary.maxOverlapMm !== null
    ? `${summary.maxOverlapMm.toFixed(2)} mm (${summary.maxOverlapPx.toFixed(1)} px)`
    : `${summary.maxOverlapPx.toFixed(1)} px`;
  const flagText = summary.severeOverlapFlag
    ? " · Severe overlap QC flag (horizontal angulation review)"
    : " · No severe overlap flagged";
  const invalidPart = summary.invalidCount > 0 ? `, ${summary.invalidCount} invalid` : "";
  lead.textContent =
    `${summary.contactCount} contacts analyzed (${summary.openCount} open, ${summary.minimalCount} minimal, ` +
    `${summary.moderateCount} moderate, ${summary.severeCount} severe${invalidPart}) · Max overlap ${maxText}${flagText}`;

  const contactRows = contacts.map((c) => {
    const isInvalid = c.grade === "invalid";
    const boostText =
      !isInvalid && c.overlapPx > 1e-6 && Number.isFinite(c.intensityBoostRatio)
        ? `${c.intensityBoostRatio.toFixed(2)}× (${c.radiopacityConfirmed ? "confirmed" : "low boost"})`
        : "—";
    return {
      cells: [
        `${c.pairLabel}${c.pairLabel !== c.pairLabelFdi ? ` (FDI ${c.pairLabelFdi})` : ""}`,
        c.arch,
        fmtSpan(c.spanAPx, c.spanAMm, calibrated),
        fmtSpan(c.spanBPx, c.spanBMm, calibrated),
        isInvalid ? "—" : c.overlapPx > 1e-6 ? fmtSpan(c.overlapPx, c.overlapMm, calibrated) : "0",
        isInvalid ? "—" : c.gapPx > 1e-6 ? fmtSpan(c.gapPx, c.gapMm, calibrated) : "0",
        isInvalid ? "—" : `${c.normalizedByMinPct.toFixed(1)}% / ${c.normalizedByMeanPct.toFixed(1)}%`,
        boostText,
        `${c.gradeLabel} — ${c.qcNote}`,
      ],
      flag:
        c.grade === "severe"
          ? "severe"
          : c.grade === "moderate"
            ? "moderate"
            : isInvalid
              ? "invalid"
              : undefined,
    };
  });

  const contactsTable = makeTable(
    doc,
    `Interproximal contact overlap & crown spans (${inputName})`,
    [
      "Tooth pair",
      "Arch",
      "Crown A span",
      "Crown B span",
      "Overlap",
      "Gap",
      "% Min / % Mean",
      "Radiopacity boost",
      "QC grade & note",
    ],
    contactRows,
    { numeric: [2, 3, 4, 5, 6, 7] },
  );

  const calSummary = isCalibrated(calibration)
    ? `${calibration.kind} · ${calibration.pixelsPerMm.toFixed(3)} px/mm (${calibration.mmPerPixel.toFixed(4)} mm/px)`
    : `Uncalibrated (${calibration?.note || "pixels only"})`;

  const provenanceTable = makeTable(
    doc,
    "Acquisition & analysis parameters",
    ["Parameter", "Value"],
    [
      { cells: ["Input image", `${inputName} (${run.width} × ${run.height} px)`] },
      { cells: ["Spatial calibration", calSummary] },
      { cells: ["Projection axis", run.axisMode === "local" ? "Local interproximal occlusal axis" : "Image horizontal axis"] },
      { cells: ["Display notation", `${run.notation.toUpperCase()} (FDI ISO 3950 stored internally)`] },
      { cells: ["Intensity sampling band", `±${run.bandHalfPx} px transverse half-height (boost ≥ 1.15× confirmation)`] },
    ],
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Horizontal X-ray beam angulation error projects adjacent proximal enamel surfaces over each other (Sewerin, 1981). " +
    "App-defined heuristic QC bands (not published clinical guidelines): open (0), minimal (<5% or <0.5 mm), moderate (5–15%), severe (>15%); collapsed crown spans (<2 px) are marked invalid.";

  stack.append(warning);
  for (const msg of run.warnings ?? []) {
    const warnEl = doc.createElement("p");
    warnEl.className = "nd-message warning";
    warnEl.textContent = msg;
    stack.append(warnEl);
  }
  stack.append(lead, contactsTable, provenanceTable, notes);
  container.replaceChildren(stack);
}
