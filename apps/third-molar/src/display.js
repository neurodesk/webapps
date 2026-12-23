// Structured HTML third molar risk report renderer for `#report` (.nd-viewer-report).
import { POINT_LANDMARK_DEFS } from "./config.js";

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  header.forEach((label, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (numeric.includes(index)) th.className = "nd-numeric";
    th.textContent = label;
    headRow.append(th);
  });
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

export function renderRiskReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { analysis } = run;
  const { winter, pellGregory, canal, roodShehab } = analysis;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = analysis.disclaimer;

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent =
    `FDI #${analysis.toothFdi} · Winter ${winter.angleDeg >= 0 ? "+" : ""}${winter.angleDeg.toFixed(1)}° (${winter.classification})` +
    ` · Pell & Gregory Class ${pellGregory.ramusClass}, Level ${pellGregory.level}` +
    ` · Ganss ${pellGregory.ganssRatio.toFixed(2)}` +
    ` · Wall clearance ${canal.wallClearanceMm.toFixed(2)} mm (${canal.canalPosition})`;

  const proximityBanner = doc.createElement("p");
  proximityBanner.className =
    canal.wallClearanceMm <= 0.2 ? "nd-message warning" : "nd-message info";
  proximityBanner.textContent =
    `Mandibular canal proximity: ${canal.proximityTier} · Centerline ${canal.centerlineDistanceMm.toFixed(2)} mm (radius ${canal.canalRadiusMm.toFixed(1)} mm)` +
    ` · Rood & Shehab signs: ${roodShehab.positiveCount}/${roodShehab.totalCount} marked.`;

  const warningBanners = (analysis.warnings || []).map((msg) => {
    const p = doc.createElement("p");
    p.className = "nd-message warning";
    p.textContent = msg;
    return p;
  });

  const metricRows = analysis.measures.map((m) => ({
    cells: [
      m.label,
      m.group,
      Number.isFinite(m.value) ? m.value.toFixed(2) : "—",
      m.unit,
      m.status,
      m.citation,
    ],
    flag:
      (m.id === "canal_wall_clearance" && canal.wallClearanceMm <= 0.2) ||
      (m.id === "rood_shehab_positive_count" && roodShehab.positiveCount > 0)
        ? "outlier"
        : undefined,
  }));

  const metricsTable = makeTable(
    doc,
    `Third molar anatomical proximity & impaction metrics (${inputName} · FDI #${analysis.toothFdi})`,
    ["Measure", "Domain", "Value", "Unit", "Classification / Status", "Reference"],
    metricRows,
    { numeric: [2] },
  );

  const roodRows = roodShehab.signs.map((s) => ({
    cells: [s.label, s.category, s.status || (s.present ? "Present" : "Not marked")],
    flag: s.present ? "outlier" : undefined,
  }));

  const roodTable = makeTable(
    doc,
    `Rood & Shehab (1990) 7-sign radiographic IAN proximity checklist (${roodShehab.positiveCount}/${roodShehab.totalCount} present)`,
    ["Radiographic sign", "Category", "Finding"],
    roodRows,
  );

  const landmarkRows = POINT_LANDMARK_DEFS.map((def) => {
    const pt = analysis.landmarks[def.id];
    return {
      cells: [
        def.short,
        def.name,
        def.group,
        pt[0].toFixed(2),
        pt[1].toFixed(2),
        pt[2].toFixed(2),
      ],
    };
  });
  analysis.landmarks.canalPointsMm.forEach((pt, idx) => {
    landmarkRows.push({
      cells: [
        `IAN-${idx + 1}`,
        `Mandibular canal point ${idx + 1}`,
        "Mandibular canal",
        pt[0].toFixed(2),
        pt[1].toFixed(2),
        pt[2].toFixed(2),
      ],
    });
  });

  const landmarksTable = makeTable(
    doc,
    "3D patient-space landmarks (mm)",
    ["ID", "Landmark", "Group", "X (mm)", "Y (mm)", "Z (mm)"],
    landmarkRows,
    { numeric: [3, 4, 5] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "References: Winter GB (1926); Pell GJ & Gregory GT (1933) Dent Dig 39:330–338; Ganss C et al. (1993) Oral Surg Oral Med Oral Pathol 76(6):688–693; Rood JP & Shehab BAA (1990) Br J Oral Maxillofac Surg 28(1):20–25; Tantanapornkul W et al. (2007) Oral Surg Oral Med Oral Pathol Oral Radiol Endod 103(2):253–259. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(
    warning,
    lead,
    proximityBanner,
    ...warningBanners,
    metricsTable,
    roodTable,
    landmarksTable,
    notes,
  );
  container.replaceChildren(stack);
}
