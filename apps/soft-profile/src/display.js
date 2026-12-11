// Structured HTML soft-tissue profile report renderer for `#report` (.nd-viewer-report).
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
      return "Skipped (omitted)";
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

export function renderSoftProfileReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { analysis, landmarks } = run;
  const { summary, calibration } = analysis;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = analysis.disclaimer;

  const hStr = Number.isFinite(summary.hAngle) ? `${summary.hAngle.toFixed(1)}°` : "—";
  const zStr = Number.isFinite(summary.zAngle)
    ? `${summary.zAngle.toFixed(1)}° (${summary.merrifieldTangentLip})`
    : "— (FH omitted)";
  const eLsStr = Number.isFinite(summary.eLineLs)
    ? `${summary.eLineLs >= 0 ? "+" : ""}${summary.eLineLs.toFixed(1)} ${summary.linearUnit}`
    : "—";
  const eLiStr = Number.isFinite(summary.eLineLi)
    ? `${summary.eLineLi >= 0 ? "+" : ""}${summary.eLineLi.toFixed(1)} ${summary.linearUnit}`
    : "—";
  const calStr = analysis.calibrated
    ? `Calibrated (${calibration.pixelsPerMm.toFixed(2)} px/mm · ${calibration.kind})`
    : "Uncalibrated (linear measures in px; mm norms suppressed)";

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent = `Facing ${analysis.facing} · H-angle ${hStr} · Z-angle ${zStr} · E-line Ls ${eLsStr}, Li ${eLiStr} · ${calStr}`;

  stack.append(warning, lead);

  for (const msg of analysis.warnings) {
    const banner = doc.createElement("p");
    banner.className = "nd-message info";
    banner.textContent = msg;
    stack.append(banner);
  }

  const measureRows = analysis.measures.map((m) => {
    const valueStr = Number.isFinite(m.value) ? m.value.toFixed(2) : "—";
    const normStr =
      m.norm !== null && m.norm !== undefined && m.sd !== null && m.sd !== undefined
        ? `${m.norm.toFixed(2)} ± ${m.sd.toFixed(2)}`
        : "—";
    const zScoreStr = Number.isFinite(m.zScore)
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
        zScoreStr,
        formatStatus(m.status),
        m.citation || "",
      ],
      flag,
    };
  });

  const measuresTable = makeTable(
    doc,
    `Soft-tissue facial profile analysis (${inputName} · Merrifield tangent lip: ${analysis.merrifieldTangentLip ?? "—"})`,
    ["Measure", "Analysis", "Value", "Unit", "Norm ± SD", "Z-score", "Status", "Reference"],
    measureRows,
    { numeric: [2, 4, 5] },
  );

  const landmarkRows = LANDMARK_DEFS.map((def) => {
    const pt = landmarks?.[def.id];
    const hasPt = pt && Number.isFinite(pt.x) && Number.isFinite(pt.y);
    return {
      cells: [
        `${def.id} (${def.symbol})`,
        def.name,
        def.group,
        hasPt ? pt.x.toFixed(1) : "Omitted",
        hasPt ? pt.y.toFixed(1) : "Omitted",
      ],
    };
  });

  const landmarksTable = makeTable(
    doc,
    `Traced profile landmarks (${analysis.landmarkCount}/${analysis.totalLandmarks} · ${analysis.softTissueCount}/12 soft-tissue, ${analysis.skeletalCount}/4 skeletal)`,
    ["ID", "Landmark", "Category", "X (px)", "Y (px)"],
    landmarkRows,
    { numeric: [3, 4] },
  );

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Signed lip distances to E-line, S-line (approximated via Sn–Pn chord midpoint), and H-line are positive (+) anteriorly/protrusively and negative (−) posteriorly/retrusively regardless of patient facing direction. Holdaway superior sulcus depth (A') is measured posterior to the line perpendicular to Frankfort Horizontal through Ls (ideal 3.0 ± 1.0 mm, range 1–4 mm); inferior sulcus depth (B') is measured posterior to the H-line. Citations: Holdaway RA (1983) Am J Orthod 84:1–28; Ricketts RM (1968) Am J Orthod 54:272–289; Steiner CC (1960) Am J Orthod 46:721–735; Merrifield LL (1966) Am J Orthod 52:804–822. Research and educational tool only; not a medical device or clinical diagnosis.";

  stack.append(measuresTable, landmarksTable, notes);
  container.replaceChildren(stack);
}
