// Structured HTML cephalometric report renderer for `#report` (.nd-viewer-report).
import { LANDMARK_DEFS } from "./config.js";

function formatStatus(status) {
  switch (status) {
    case "within-1sd":
      return "Within ±1 SD";
    case "within-2sd":
      return "Within ±2 SD";
    case "above-2sd":
      return "Above +2 SD";
    case "below-2sd":
      return "Below −2 SD";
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

export function renderCephReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { analysis, landmarks } = run;
  const { summary, calibration } = analysis;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = analysis.disclaimer;

  const snaStr = Number.isFinite(summary.sna) ? `${summary.sna.toFixed(1)}°` : "—";
  const snbStr = Number.isFinite(summary.snb) ? `${summary.snb.toFixed(1)}°` : "—";
  const anbStr = Number.isFinite(summary.anb) ? `${summary.anb.toFixed(1)}°` : "—";
  const calStr = calibration?.anisotropic
    ? `Calibrated (anisotropic DICOM ${calibration.rowMmPerPx.toFixed(4)}×${calibration.colMmPerPx.toFixed(4)} mm/px)`
    : analysis.calibrated
      ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
      : "Uncalibrated (linear measures in px; mm not fabricated)";

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `SNA ${snaStr} · SNB ${snbStr} · ANB ${anbStr} · ${summary.skeletalClass} (${summary.skeletalRangeLabel}) · ${calStr}`;

  const skeletalBanner = doc.createElement("p");
  skeletalBanner.className = "nd-message info";
  skeletalBanner.textContent = summary.skeletalNote;

  const measureRows = analysis.measures.map((m) => {
    const valueStr = Number.isFinite(m.value) ? m.value.toFixed(2) : "—";
    const normStr =
      m.norm !== null && m.norm !== undefined && m.sd !== null && m.sd !== undefined
        ? `${m.norm.toFixed(1)} ± ${m.sd.toFixed(1)}`
        : "—";
    const zStr = Number.isFinite(m.zScore)
      ? `${m.zScore >= 0 ? "+" : ""}${m.zScore.toFixed(2)}`
      : "—";
    const flag =
      m.status === "above-2sd" || m.status === "below-2sd" ? "outlier" : undefined;
    return {
      cells: [
        m.label,
        m.group || "",
        valueStr,
        m.unit || "",
        normStr,
        zStr,
        formatStatus(m.status),
        m.citation || "",
      ],
      flag,
    };
  });

  const measuresTable = makeTable(
    doc,
    `Cephalometric analysis (${inputName} · preset: ${analysis.preset})`,
    ["Measure", "School", "Value", "Unit", "Norm ± SD", "Z-score", "Status", "Citation"],
    measureRows,
    { numeric: [2, 4, 5] },
  );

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
    `Traced lateral cephalometric landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks})`,
    ["ID", "Landmark", "Region", "X (px)", "Y (px)"],
    landmarkRows,
    { numeric: [3, 4] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Built-in adult reference norms (including Wits, LAFH, N-Perp–Pg, Co–A, Co–Gn, and Co–Gn − Co–A) are pooled adult approximations; sex- and age-specific norms vary. Citations: Steiner CC (1953) Am J Orthod 39:729–755; Downs WB (1948) Am J Orthod 34:812–840; Tweed CH (1954) Angle Orthod 24:121–169; McNamara JA Jr (1984) Am J Orthod 86:449–469; Jarabak JR & Fizzell JA (1972); Jacobson A (1975) Am J Orthod 67:125–138. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(warning);
  for (const msg of analysis.warnings ?? []) {
    const warnEl = doc.createElement("p");
    warnEl.className = "nd-message warning";
    warnEl.textContent = msg;
    stack.append(warnEl);
  }
  stack.append(lead, skeletalBanner, measuresTable, landmarksTable, notes);
  container.replaceChildren(stack);
}
