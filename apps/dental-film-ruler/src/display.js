// HTML report renderer for Dental Film Ruler inside section#report.nd-viewer-report.
import { DISCLAIMER } from "./config.js";

function makeTable(doc, caption, headers, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const label of headers) {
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

function fmtNum(val, decimals = 2, suffix = "") {
  if (!Number.isFinite(val)) return "—";
  return `${val.toFixed(decimals)}${suffix}`;
}

export function renderMeasurementReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { measurement, calibration, settings, landmarks, extraPoints = [] } = run;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = DISCLAIMER;

  const effectiveMag = Number(calibration.magnificationFactor ?? 1);
  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  if (measurement.calibrated) {
    lead.textContent = `Calibrated (${calibration.kind}, ${calibration.pixelsPerMm.toFixed(3)} px/mm, mag ×${effectiveMag.toFixed(2)}) · |P1-P2| ${fmtNum(measurement.segments.p1p2.mm, 2, " mm")} · |P2-P3| ${fmtNum(measurement.segments.p2p3.mm, 2, " mm")} · |P1-P3| ${fmtNum(measurement.segments.p1p3.mm, 2, " mm")} · ∠P1-P2-P3 ${fmtNum(measurement.angles.p1p2p3.deg, 1, "°")}`;
  } else {
    lead.textContent = `Uncalibrated (pixel-only) · |P1-P2| ${fmtNum(measurement.segments.p1p2.px, 1, " px")} · |P2-P3| ${fmtNum(measurement.segments.p2p3.px, 1, " px")} · |P1-P3| ${fmtNum(measurement.segments.p1p3.px, 1, " px")} · ∠P1-P2-P3 ${fmtNum(measurement.angles.p1p2p3.deg, 1, "°")}`;
  }

  const linearEntries = [
    measurement.segments.p1p2,
    measurement.segments.p2p3,
    measurement.segments.p1p3,
    ...measurement.segments.extra,
    measurement.polyline,
    ...(extraPoints.length > 0 ? [measurement.totalPolyline] : []),
    measurement.perimeter,
  ];

  const distanceTable = makeTable(
    doc,
    `Linear distances & perimeter (${inputName})`,
    ["Measurement", "Calibrated (mm)", "Image pixels (px)", "Status"],
    linearEntries.map((item) => ({
      cells: [
        item.label,
        measurement.calibrated ? fmtNum(item.mm, 3, " mm") : "—",
        fmtNum(item.px, 2, " px"),
        item.status,
      ],
      flag: item.id === "triangle_perimeter" ? "summary" : undefined,
    })),
    { numeric: [1, 2] },
  );

  const angleTable = makeTable(
    doc,
    "3-point interior angles (P1–P2–P3)",
    ["Angle", "Degrees (°)", "Status"],
    [
      {
        cells: [
          "∠P1-P2-P3 (vertex P2)",
          fmtNum(measurement.angles.p1p2p3.deg, 2, "°"),
          measurement.angles.p1p2p3.status,
        ],
        flag: "primary",
      },
      {
        cells: [
          "∠P2-P1-P3 (vertex P1)",
          fmtNum(measurement.angles.p2p1p3.deg, 2, "°"),
          measurement.angles.p2p1p3.status,
        ],
      },
      {
        cells: [
          "∠P1-P3-P2 (vertex P3)",
          fmtNum(measurement.angles.p1p3p2.deg, 2, "°"),
          measurement.angles.p1p3p2.status,
        ],
      },
      {
        cells: [
          "Interior angle sum",
          fmtNum(measurement.angles.sumDeg, 2, "°"),
          measurement.angles.sumDeg !== null ? "verified-180" : "degenerate",
        ],
      },
    ],
    { numeric: [1] },
  );

  const calibrationTable = makeTable(
    doc,
    "Spatial calibration provenance",
    ["Field", "Value"],
    [
      { cells: ["Requested mode", settings.calibrationMode] },
      { cells: ["Calibration kind", calibration.kind] },
      { cells: ["Effective scale", measurement.calibrated ? `${calibration.pixelsPerMm.toFixed(4)} px/mm (${calibration.mmPerPixel.toFixed(5)} mm/px)` : "Uncalibrated (px only)"] },
      { cells: ["Raw scale (pre-mag)", measurement.calibrated ? `${(calibration.rawPixelsPerMm ?? calibration.pixelsPerMm).toFixed(4)} px/mm` : "—"] },
      { cells: ["Effective magnification", `×${effectiveMag.toFixed(3)}`] },
      { cells: ["Reference plane", calibration.plane || settings.referencePlane || "—"] },
      { cells: ["Reference length", measurement.refLengthPx !== null ? `${measurement.refLengthPx.toFixed(2)} px${measurement.refLengthMm !== null ? ` (${measurement.refLengthMm.toFixed(3)} mm)` : ""}` : "—"] },
      { cells: ["Provenance note", calibration.note || "—"] },
    ],
  );

  const allPoints = [
    { id: "REF_1", role: "Calibration start", pt: landmarks.REF_1 },
    { id: "REF_2", role: "Calibration end", pt: landmarks.REF_2 },
    { id: "P1", role: "Measurement vertex 1", pt: landmarks.P1 },
    { id: "P2", role: "Measurement angle vertex 2", pt: landmarks.P2 },
    { id: "P3", role: "Measurement vertex 3", pt: landmarks.P3 },
    ...extraPoints.map((pt) => ({ id: pt.id, role: "Extra polyline point", pt })),
  ];

  const coordTable = makeTable(
    doc,
    "Landmark coordinates (image pixel space)",
    ["Point", "Role", "x (px)", "y (px)"],
    allPoints.map(({ id, role, pt }) => ({
      cells: [id, role, fmtNum(pt?.x, 2), fmtNum(pt?.y, 2)],
    })),
    { numeric: [2, 3] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent = measurement.warnings.length
    ? `${measurement.warnings.join(" ")} ${DISCLAIMER}`
    : DISCLAIMER;

  stack.append(warning, lead, distanceTable, angleTable, calibrationTable, coordTable, notes);
  container.replaceChildren(stack);
}
