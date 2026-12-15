// Structured HTML PA frontal cephalometry report renderer for `#report` (.nd-viewer-report).
import { LANDMARK_DEFS } from "./config.js";

function fmt(val, digits = 2) {
  return Number.isFinite(val) ? val.toFixed(digits) : "—";
}

function fmtSigned(val, digits = 2) {
  if (!Number.isFinite(val)) return "—";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(digits)}`;
}

function formatStatus(status) {
  switch (status) {
    case "uncalibrated-px":
      return "Uncalibrated (px)";
    case "missing-landmarks":
      return "Missing landmarks";
    default:
      return "Measured";
  }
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

export function renderPaCephReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { analysis, landmarks } = run;
  const { summary, calibration } = analysis;
  const u = analysis.linearUnit;
  const au = analysis.areaUnit;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = analysis.disclaimer;

  const meStr = Number.isFinite(summary.mentonDeviation)
    ? `${fmtSigned(summary.mentonDeviation, 2)} ${summary.mentonUnit} (${summary.mentonDirection})`
    : "—";
  const occStr = Number.isFinite(summary.occlusalCantDeg)
    ? `${fmtSigned(summary.occlusalCantDeg, 2)}°`
    : "—";
  const mandStr = Number.isFinite(summary.mandibularCantDeg)
    ? `${fmtSigned(summary.mandibularCantDeg, 2)}°`
    : "—";
  const asymStr = Number.isFinite(summary.maxTriangleAsymmetryPct)
    ? `${summary.maxTriangleAsymmetryPct.toFixed(1)}%`
    : "—";
  const calStr = analysis.calibrated
    ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
    : "Uncalibrated (linear measures in px, areas in px²; mm not fabricated)";
  const orientStr = analysis.viewerLeftIsPatientRight
    ? "Standard PA (viewer left = Patient Right)"
    : "Mirrored PA (viewer left = Patient Left)";

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `Menton ${meStr} · Occlusal cant ${occStr} · Mandibular cant ${mandStr} · Max triangle asymmetry ${asymStr} · ${calStr}`;

  const metaBanner = doc.createElement("p");
  metaBanner.className = "nd-message info";
  metaBanner.textContent = `MSR: ${analysis.msrMode === "cg-ans" ? "Cg–ANS axis" : "Grummons Z-perpendicular (Cg ⊥ ZR–ZL)"} · Orientation: ${orientStr}`;

  stack.append(warning, lead, metaBanner);

  for (const w of analysis.warnings || []) {
    const noteEl = doc.createElement("p");
    noteEl.className = "nd-message warning";
    noteEl.textContent = w;
    stack.append(noteEl);
  }

  // 1. Grummons Paired Triangles table
  const triRows = analysis.triangles.map((t) => ({
    cells: [
      t.label,
      `${fmt(t.legRight, 2)} ${u}`,
      `${fmt(t.legLeft, 2)} ${u}`,
      `${fmt(t.asymmetryIndexPct, 2)}%`,
      `${fmt(t.perpRight, 2)} ${u}`,
      `${fmt(t.perpLeft, 2)} ${u}`,
      `${fmtSigned(t.deltaZ, 2)} ${u}`,
      `${fmt(t.area, 1)} ${au}`,
      formatStatus(t.status),
    ],
    flag: Number.isFinite(t.asymmetryIndexPct) && t.asymmetryIndexPct >= 5 ? "outlier" : undefined,
  }));

  const triTable = makeTable(
    doc,
    `Grummons Paired Triangles (1987) — ${inputName}`,
    [
      "Triangle",
      "Right leg",
      "Left leg",
      "Asymmetry %",
      "dR (MSR)",
      "dL (MSR)",
      "Δz (zR − zL)",
      "Area",
      "Status",
    ],
    triRows,
    { numeric: [1, 2, 3, 4, 5, 6, 7] },
  );

  // 2. Horizontal Plane Cants table
  const cantRows = analysis.cants.map((c) => ({
    cells: [
      c.label,
      `${fmtSigned(c.angleDeg, 2)}°`,
      c.higherSide,
      formatStatus(c.status),
      c.citation,
    ],
    flag: Number.isFinite(c.angleDeg) && Math.abs(c.angleDeg) >= 2 ? "outlier" : undefined,
  }));

  const cantTable = makeTable(
    doc,
    "Horizontal Plane Cants (relative to Z-plane ZR–ZL; + = Patient Left higher)",
    ["Plane", "Signed cant", "Tilt direction", "Status", "Citation"],
    cantRows,
    { numeric: [1] },
  );

  // 3. Midline Deviations from MSR table
  const midlineRows = analysis.midline.map((m) => ({
    cells: [
      m.label,
      fmtSigned(m.value, 2),
      m.unit,
      m.direction,
      formatStatus(m.status),
      m.citation,
    ],
    flag:
      Number.isFinite(m.value) &&
      ((analysis.calibrated && Math.abs(m.value) >= 2) ||
        (!analysis.calibrated && Math.abs(m.value) >= 8))
        ? "outlier"
        : undefined,
  }));

  const midlineTable = makeTable(
    doc,
    "Midline Linear Deviations from MSR (+ = Patient Left, − = Patient Right)",
    ["Midline landmark", "Signed deviation", "Unit", "Direction", "Status", "Citation"],
    midlineRows,
    { numeric: [1] },
  );

  // 4. Ricketts Frontal Transverse Widths table
  const rickettsRows = analysis.ricketts.map((r) => ({
    cells: [
      r.label,
      fmt(r.value, 2),
      r.unit,
      formatStatus(r.status),
      r.note || "—",
      r.citation,
    ],
  }));

  const rickettsTable = makeTable(
    doc,
    "Ricketts Frontal Transverse Widths & Maxillomandibular Relation (1978, 1981)",
    ["Measure", "Value", "Unit", "Status", "Reference note", "Citation"],
    rickettsRows,
    { numeric: [1] },
  );

  // 5. Traced PA Landmarks table
  const landmarkRows = LANDMARK_DEFS.map((def) => {
    const pt = landmarks?.[def.id];
    const hasPt = pt && Number.isFinite(pt.x) && Number.isFinite(pt.y);
    return {
      cells: [
        def.id,
        def.name,
        def.group,
        hasPt ? pt.x.toFixed(1) : "—",
        hasPt ? pt.y.toFixed(1) : "—",
      ],
    };
  });

  const landmarksTable = makeTable(
    doc,
    `Traced PA frontal landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks})`,
    ["ID", "Landmark", "Region", "X (px)", "Y (px)"],
    landmarkRows,
    { numeric: [3, 4] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Ricketts Frontal Maxillomandibular Width (JR to ZR–AgR and JL to ZL–AgL) is age-dependent (~10 mm at age 9, ~12–14 mm in adults) and varies with age and sex. Citations: Grummons DC & Kappeyne van de Coppello MA (1987) J Clin Orthod 21(7):448–465; Ricketts RM (1978) Aust Orthod J 5(3):89–104; Ricketts RM (1981) Angle Orthod 51(2):115–150. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(triTable, cantTable, midlineTable, rickettsTable, landmarksTable, notes);
  container.replaceChildren(stack);
}
